using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Guardian.Agent.Communication;
using Guardian.Agent.Configuration;
using Guardian.Agent.Models;
using Guardian.Agent.Services;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

if (!OperatingSystem.IsWindows())
{
    Console.Error.WriteLine("The agent enrollment checks require Windows DPAPI.");
    return 1;
}

var checks = new (string Name, Func<Task> Run)[]
{
    ("environment binding and HTTPS policy", CheckConfiguration),
    ("missing and malformed secrets stop startup before inventory collection", CheckMissingToken),
    ("rejected enrollment stops startup without persisting credentials", CheckRejection),
    ("successful enrollment serializes inventory and persists credentials via DPAPI", CheckPersistence),
    ("stored credentials bypass enrollment and inventory collection", CheckStoredCredentials),
    ("persistence failure keeps dependent workers stopped", CheckPersistenceFailure),
    ("corrupt DPAPI data cannot become an authenticated session", CheckCorruptedCredentials),
};
if (args is ["--list"])
{
    foreach (var check in checks) Console.WriteLine(check.Name);
    return 0;
}
if (args is ["--filter", var filter])
{
    checks = checks.Where(check => check.Name.Contains(filter, StringComparison.OrdinalIgnoreCase)).ToArray();
}
else if (args.Length != 0)
{
    Console.Error.WriteLine("Use --list or --filter <name>.");
    return 1;
}
if (checks.Length == 0)
{
    Console.Error.WriteLine("No Windows enrollment checks matched.");
    return 1;
}
var failures = 0;
foreach (var (name, run) in checks)
{
    try
    {
        await run();
        Console.WriteLine($"PASS {name}");
    }
    catch (Exception error)
    {
        failures++;
        Console.Error.WriteLine($"FAIL {name} ({error.GetType().Name}): {error.Message}");
    }
}
Console.WriteLine($"Agent enrollment checks: {checks.Length} executed, {checks.Length - failures} passed, {failures} failed, 0 skipped");
return failures == 0 ? 0 : 1;

static string GenerateToken() => Convert.ToBase64String(RandomNumberGenerator.GetBytes(32))
    .TrimEnd('=').Replace('+', '-').Replace('/', '_');

static async Task CheckCorruptedCredentials()
{
    using var fixtureDirectory = new TestDirectory();
    var store = new WindowsAgentCredentialStore(fixtureDirectory.Path);
    await File.WriteAllTextAsync(Path.Combine(fixtureDirectory.Path, "agent-credentials.dat"), "synthetic corrupt payload");
    var loaded = await store.LoadAsync(default);
    Require(loaded.Status == AgentCredentialLoadStatus.Corrupted && loaded.Credentials is null,
        "Corrupt protected data must not return an agent credential.");
}

static Task CheckConfiguration()
{
    var variable = AgentRegistrationOptions.EnrollmentTokenVariable;
    var original = Environment.GetEnvironmentVariable(variable);
    var secret = GenerateToken();
    var loopback = new AgentRegistrationOptions { BackendBaseUrl = "http://localhost:3000", AllowLoopbackHttp = true };
    try
    {
        Environment.SetEnvironmentVariable(variable, secret);
        loopback.LoadEnrollmentToken();
        Require(loopback.EnrollmentToken == secret, "Agent did not read its bootstrap environment variable.");
        Require(AgentRegistrationOptions.IsValidEnrollmentToken(secret), "Canonical token was rejected.");
        Require(loopback.AcceptsBackendUrl(true) && !loopback.AcceptsBackendUrl(false), "Loopback HTTP is not development-only.");
        Require(!new AgentRegistrationOptions { BackendBaseUrl = "http://localhost:3000" }
            .AcceptsBackendUrl(true), "Loopback HTTP requires an explicit opt-in.");
        Require(!new AgentRegistrationOptions { BackendBaseUrl = "http://example.test", AllowLoopbackHttp = true }
            .AcceptsBackendUrl(true), "Remote HTTP was accepted.");
        Require(new AgentRegistrationOptions { BackendBaseUrl = "https://example.test" }
            .AcceptsBackendUrl(false), "HTTPS was rejected.");
        Require(!new AgentRegistrationOptions { BackendBaseUrl = "https://example.test/?secret=fixture" }
            .AcceptsBackendUrl(false), "Backend URL accepted a query string.");
    }
    finally
    {
        Environment.SetEnvironmentVariable(variable, original);
    }
    return Task.CompletedTask;
}

static async Task CheckMissingToken()
{
    using var directory = new TestDirectory();
    var store = new WindowsAgentCredentialStore(directory.Path);
    foreach (var token in new[] { null, "invalid" })
    {
        using var fixture = CreateFixture(store, token);
        await ExpectStartupFailure(fixture.Host);
        Require(fixture.Collector.Collections == 0 && fixture.Http.Requests == 0, "Invalid enrollment collected inventory or sent a request.");
        Require(!fixture.Worker.Started, "Dependent worker started without enrollment.");
    }
}

static async Task CheckRejection()
{
    using var directory = new TestDirectory();
    var store = new WindowsAgentCredentialStore(directory.Path);
    using var fixture = CreateFixture(store, GenerateToken(), HttpStatusCode.Unauthorized);
    await ExpectStartupFailure(fixture.Host);
    Require(fixture.Http.Requests == 1, "Expected one enrollment attempt.");
    Require(!fixture.Worker.Started, "Dependent worker started after rejected enrollment.");
    Require((await store.LoadAsync(default)).Status == AgentCredentialLoadStatus.Missing, "Rejected enrollment persisted credentials.");
}

static async Task CheckPersistence()
{
    using var directory = new TestDirectory();
    var store = new WindowsAgentCredentialStore(directory.Path);
    var token = GenerateToken();
    using var fixture = CreateFixture(store, token);
    await fixture.Host.StartAsync();
    Require(fixture.Worker.Started && fixture.Http.Requests == 1, "Expected enrollment followed by dependent startup.");
    var loaded = await store.LoadAsync(default);
    Require(loaded.Status == AgentCredentialLoadStatus.Available, "DPAPI credentials could not be read.");
    Require(loaded.Credentials?.AgentId == fixture.Http.AgentId && loaded.Credentials?.AgentToken == fixture.Http.AgentToken,
        "Stored credentials differ from the registration response.");
    var contents = Encoding.UTF8.GetString(await File.ReadAllBytesAsync(System.IO.Path.Combine(directory.Path, "agent-credentials.dat")));
    Require(!contents.Contains(token) && !contents.Contains(fixture.Http.AgentToken), "Credential file contains a plaintext secret.");
    await fixture.Host.StopAsync();
    Require(fixture.Log.Messages.Count > 0 && fixture.Log.Messages.All(
        message => !message.Contains(token) && !message.Contains(fixture.Http.AgentToken)), "Agent startup logs leaked a fixture credential.");
}

static async Task CheckStoredCredentials()
{
    using var directory = new TestDirectory();
    var store = new WindowsAgentCredentialStore(directory.Path);
    await store.StoreAsync(new AgentCredentials(Guid.NewGuid().ToString(), "synthetic.stored.credential", 300, DateTimeOffset.UtcNow), default);
    using var fixture = CreateFixture(store, GenerateToken());
    await fixture.Host.StartAsync();
    Require(fixture.Worker.Started && fixture.Collector.Collections == 0 && fixture.Http.Requests == 0,
        "Stored credentials did not bypass enrollment.");
    await fixture.Host.StopAsync();
}

static async Task CheckPersistenceFailure()
{
    using var directory = new TestDirectory();
    var path = System.IO.Path.Combine(directory.Path, "unwritable-as-directory");
    await File.WriteAllTextAsync(path, "fixture");
    using var fixture = CreateFixture(new WindowsAgentCredentialStore(path), GenerateToken());
    await ExpectStartupFailure(fixture.Host, "credentials could not be stored");
    Require(fixture.Http.Requests == 1 && !fixture.Worker.Started, "Credential persistence failure did not stop dependent startup.");
}

static async Task ExpectStartupFailure(IHost host, string? message = null)
{
    try
    {
        await host.StartAsync();
    }
    catch (InvalidOperationException error) when (message is null || error.Message.Contains(message))
    {
        return;
    }
    throw new InvalidOperationException("Expected the host to reject startup.");
}

static Fixture CreateFixture(WindowsAgentCredentialStore store, string? token, HttpStatusCode status = HttpStatusCode.Created)
{
    var collector = new FixtureCollector();
    var handler = new FixtureHandler(token, status);
    var worker = new FixtureWorker();
    var log = new FixtureLogger();
    var client = new HttpClient(handler) { BaseAddress = new Uri("https://fixture.example.test/") };
    var startup = new AgentHostedService(
        log, collector, store,
        new AgentRegistrationService(new AgentRegistrationClient(client), store),
        Options.Create(new AgentOptions()), Options.Create(new AgentRegistrationOptions { EnrollmentToken = token }));
    var builder = Host.CreateApplicationBuilder();
    builder.Logging.ClearProviders();
    builder.Services.Configure<HostOptions>(options => options.ServicesStartConcurrently = false);
    builder.Services.AddHostedService(_ => startup);
    builder.Services.AddHostedService(_ => worker);
    return new Fixture(builder.Build(), client, collector, handler, worker, log);
}

static void Require(bool condition, string message)
{
    if (!condition) throw new InvalidOperationException(message);
}

sealed record Fixture(
    IHost Host, HttpClient Client, FixtureCollector Collector, FixtureHandler Http, FixtureWorker Worker, FixtureLogger Log) : IDisposable
{
    public void Dispose()
    {
        Host.Dispose();
        Client.Dispose();
    }
}

sealed class FixtureLogger : ILogger<AgentHostedService>
{
    public List<string> Messages { get; } = [];

    public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;

    public bool IsEnabled(LogLevel logLevel) => true;

    public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter) =>
        Messages.Add(formatter(state, exception));
}

sealed class TestDirectory : IDisposable
{
    private readonly DirectoryInfo _directory = Directory.CreateTempSubdirectory("guardian-agent-enrollment-");
    public string Path => _directory.FullName;
    public void Dispose() => _directory.Delete(recursive: true);
}

sealed class FixtureCollector : ISystemInformationCollector
{
    public int Collections { get; private set; }
    public static Guid DeviceId { get; } = Guid.NewGuid();

    public EndpointSystemInformation Collect()
    {
        Collections++;
        return new("fixture", "Synthetic Windows", "1", "X64", "fixture", "1.0", DeviceId.ToString(), null);
    }
}

sealed class FixtureWorker : IHostedService
{
    public bool Started { get; private set; }
    public Task StartAsync(CancellationToken cancellationToken)
    {
        Started = true;
        return Task.CompletedTask;
    }
    public Task StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;
}

sealed class FixtureHandler(string? enrollmentToken, HttpStatusCode status) : HttpMessageHandler
{
    public int Requests { get; private set; }
    public string AgentId { get; } = Guid.NewGuid().ToString();
    public string AgentToken { get; } = $"synthetic.{Guid.NewGuid():N}.credential";

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        Requests++;
        if (request.Method != HttpMethod.Post
            || request.RequestUri?.AbsoluteUri != "https://fixture.example.test/api/agent/register"
            || request.Headers.GetValues("X-Enrollment-Token").Single() != enrollmentToken)
        {
            throw new InvalidOperationException("Enrollment request did not use the expected path and header.");
        }

        var body = await request.Content!.ReadAsStringAsync(cancellationToken);
        using var json = JsonDocument.Parse(body);
        if (body.Contains(enrollmentToken!) || json.RootElement.GetProperty("deviceUuid").GetGuid() != FixtureCollector.DeviceId
            || json.RootElement.GetProperty("hostname").GetString() != "fixture")
        {
            throw new InvalidOperationException("Enrollment request did not serialize the expected inventory safely.");
        }

        return new HttpResponseMessage(status)
        {
            Content = JsonContent.Create(new
            {
                success = status == HttpStatusCode.Created,
                data = new { agentId = AgentId, agentToken = AgentToken, heartbeatInterval = 300 },
            }),
        };
    }
}
