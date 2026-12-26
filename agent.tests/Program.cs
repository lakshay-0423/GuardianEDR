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

if (args is ["--response-fixture"]) return await ResponseFixture.Run();
if (args is ["--journal-crash"]) return ResponseJournalChecks.Child();

var checks = new (string Name, Func<Task> Run)[]
{
    ("response journal signed validation and scope", ResponseJournalChecks.Validation),
    ("response journal replay, conflict and corruption", ResponseJournalChecks.Replay),
    ("response journal crash boundaries", ResponseJournalChecks.Crashes),
    ("response journal bounded retention", ResponseJournalChecks.Capacity),
    ("security collector parses the bounded Windows audit contract", SecurityCollectorChecks.UnitAsync),
    ("network collector parses bounded tables and correlates snapshots", NetworkCollectorChecks.UnitAsync),
    ("file ingestion preserves observation identity and excludes agent storage boundaries", FileIngestionChecks.RunAsync),
    ("durable telemetry spool protects records and recovers across reopen", DurableDeliveryChecks.SpoolAsync),
    ("batch acknowledgments reject miscorrelation and preserve partial results", DurableDeliveryChecks.AcknowledgmentsAsync),
    ("telemetry matches shared fixtures and keeps identity through retry and renewed credentials", TelemetryChecks.RunAsync),
    ("process queue drops new events at capacity and supports cancellation", ProcessCollectorChecks.QueueAsync),
    ("WMI termination correlates missing names while preserving the fixture filter", ProcessCollectorChecks.TerminationCorrelationAsync),
    ("environment binding and HTTPS policy", CheckConfiguration),
    ("missing and malformed secrets stop startup before inventory collection", CheckMissingToken),
    ("rejected enrollment stops startup without persisting credentials", CheckRejection),
    ("successful enrollment serializes inventory and persists credentials via DPAPI", CheckPersistence),
    ("stored credentials bypass enrollment and inventory collection", CheckStoredCredentials),
    ("persistence failure keeps dependent workers stopped", CheckPersistenceFailure),
    ("corrupt DPAPI data cannot become an authenticated session", CheckCorruptedCredentials),
    ("expired and near-expiry access credentials renew once under concurrent demand", CheckRenewal),
    ("temporary renewal outage retains valid access, backs off and supports cancellation", CheckRenewalOutage),
    ("permanent rejection and invalid renewal responses fail closed", CheckRenewalRejection),
    ("a rotated credential is withheld when persistence fails", CheckRenewalPersistenceFailure),
    ("explicit recovery config exchanges authorization and persists credentials before workers start", CheckRecovery),
    ("unsupported credential storage schema requires recovery", CheckLegacyStorage),
    ("renewal HTTP uses a JSON body and classifies transient and invalid responses", CheckRenewalHttp),
    ("heartbeat HTTP serializes the contract and handles Retry-After, timeouts and cancellation", HeartbeatChecks.HttpAsync),
    ("heartbeat metrics handle initial sampling, native failure and numeric bounds", HeartbeatChecks.MetricsAsync),
    ("heartbeat worker recovers from outage and renewal with fresh, sequential requests", HeartbeatChecks.RecoveryAsync),
    ("heartbeat worker fails closed when renewal is revoked", HeartbeatChecks.RevocationAsync),
};
if (args is ["--emit-telemetry-contracts"])
{
    TelemetryContractCorpus.Emit();
    return 0;
}
if (args is ["--emit-native-correlation", var nodePath])
{
    await NativeCorrelationChecks.EmitAsync(nodePath);
    return 0;
}
if (args is ["--telemetry-workload"])
{
    await TelemetryWorkload.RunAsync();
    return 0;
}
if (Environment.GetEnvironmentVariable("GUARDIAN_WINDOWS_COLLECTOR_TESTS") == "1")
    checks = [.. checks,
        ("security collector receives a real Security 4688 process fixture", SecurityCollectorChecks.RuntimeAsync),
        ("network collector observes real IPv4 and IPv6 loopback sockets", NetworkCollectorChecks.RuntimeAsync),
        ("file collector delivers real Windows notifications to its structured sink", FileCollectorChecks.RunAsync),
        ("process snapshot fallback observes real Windows fixtures after simulated WMI failure", ProcessCollectorChecks.FallbackAsync),
        ("WMI process tracing observes real Windows fixture start and termination", ProcessCollectorChecks.WmiAsync)];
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
Console.WriteLine($"Agent checks: {checks.Length} executed, {checks.Length - failures} passed, {failures} failed, 0 skipped");
return failures == 0 ? 0 : 1;

static string GenerateToken() => Convert.ToBase64String(RandomNumberGenerator.GetBytes(32))
    .TrimEnd('=').Replace('+', '-').Replace('/', '_');

static async Task CheckRenewal()
{
    foreach (var seconds in new[] { -1, 10 })
    {
        using var directory = new TestDirectory();
        var store = new WindowsAgentCredentialStore(directory.Path);
        var clock = new FixtureClock();
        var original = FixtureCredentials.Create() with { AccessExpiresAt = clock.GetUtcNow().AddSeconds(seconds) };
        var rotated = original with
        {
            AgentToken = "rotated.fixture.token", AccessExpiresAt = clock.GetUtcNow().AddMinutes(10), RenewableCredential = GenerateToken(),
        };
        await store.StoreAsync(original, default);
        var client = new FixtureCredentialClient { Result = AgentRegistrationResponse.Success(rotated) };
        using var manager = new AgentCredentialManager(store, client, clock);
        var results = await Task.WhenAll(Enumerable.Range(0, 8).Select(_ => manager.GetAsync(default)));
        Require(client.Refreshes == 1 && results.All(value => value == rotated), "Concurrent renewal was not single flight.");
        Require((await store.LoadAsync(default)).Credentials == rotated, "Rotation was not persisted with DPAPI.");
    }
}

static async Task CheckRenewalOutage()
{
    using var directory = new TestDirectory();
    var store = new WindowsAgentCredentialStore(directory.Path);
    var clock = new FixtureClock();
    var original = FixtureCredentials.Create() with { AccessExpiresAt = clock.GetUtcNow().AddSeconds(10) };
    await store.StoreAsync(original, default);
    var client = new FixtureCredentialClient { Result = AgentRegistrationResponse.Failure("fixture outage", true, TimeSpan.FromSeconds(20)) };
    using var manager = new AgentCredentialManager(store, client, clock);
    Require(await manager.GetAsync(default) == original && client.Refreshes == 1, "Outage should preserve valid access.");
    clock.Advance(TimeSpan.FromSeconds(12));
    Require(await manager.GetAsync(default) is null && client.Refreshes == 1, "Expired access or backoff was ignored.");
    clock.Advance(TimeSpan.FromSeconds(9));
    client.Result = AgentRegistrationResponse.Failure("fixture outage", true);
    Require(await manager.GetAsync(default) is null && client.Refreshes == 2, "Renewal did not resume after backoff.");
    clock.Advance(TimeSpan.FromMilliseconds(600));
    Require(await manager.GetAsync(default) is null && client.Refreshes == 2, "Consecutive failures did not increase the backoff.");
    using var stop = new CancellationTokenSource();
    stop.Cancel();
    try { await manager.GetAsync(stop.Token); }
    catch (OperationCanceledException) { return; }
    throw new InvalidOperationException("Renewal ignored cancellation.");
}

static async Task CheckRenewalRejection()
{
    using var directory = new TestDirectory();
    var store = new WindowsAgentCredentialStore(directory.Path);
    var clock = new FixtureClock();
    var initial = FixtureCredentials.Create() with { AccessExpiresAt = clock.GetUtcNow().AddSeconds(-1) };
    await store.StoreAsync(initial, default);
    foreach (var response in new[] {
        AgentRegistrationResponse.Failure("fixture revoked"),
        AgentRegistrationResponse.Success(FixtureCredentials.Create()),
    })
    {
        var client = new FixtureCredentialClient { Result = response };
        using var manager = new AgentCredentialManager(store, client, clock);
        await RequireRecovery(manager);
        await RequireRecovery(manager);
        Require(client.Refreshes == 1, "A permanent failure was retried.");
        Require((await store.LoadAsync(default)).Credentials == initial, "Rejected data overwrote the stored credential.");
    }
}

static async Task CheckRenewalPersistenceFailure()
{
    var clock = new FixtureClock();
    var expired = FixtureCredentials.Create() with { AccessExpiresAt = clock.GetUtcNow().AddSeconds(-1) };
    var store = new FailingRotationStore(expired);
    var client = new FixtureCredentialClient
    {
        Result = AgentRegistrationResponse.Success(expired with { AccessExpiresAt = clock.GetUtcNow().AddMinutes(5) }),
    };
    using var manager = new AgentCredentialManager(store, client, clock);
    await RequireRecovery(manager);
    await RequireRecovery(manager);
    Require(client.Refreshes == 1, "Persistence failure triggered replay of the consumed secret.");
}

static async Task RequireRecovery(AgentCredentialManager manager)
{
    try { await manager.GetAsync(default); }
    catch (InvalidOperationException error) when (error.Message.Contains("recovery", StringComparison.OrdinalIgnoreCase)) { return; }
    throw new InvalidOperationException("Expected fail-closed recovery state.");
}

static async Task CheckRecovery()
{
    using var directory = new TestDirectory();
    var store = new WindowsAgentCredentialStore(directory.Path);
    var replacement = FixtureCredentials.Create();
    var client = new FixtureCredentialClient { Result = AgentRegistrationResponse.Success(replacement) };
    using var manager = new AgentCredentialManager(store, client, TimeProvider.System);
    var options = Options.Create(new AgentRegistrationOptions
    {
        RecoveryEndpoint = replacement.EndpointId.ToString(), RecoveryToken = GenerateToken(),
    });
    using var unusedHttp = new HttpClient();
    var startup = new AgentHostedService(new FixtureLogger(), new FixtureCollector(), store,
        new AgentRegistrationService(new AgentRegistrationClient(unusedHttp), store),
        Options.Create(new AgentOptions()), options, manager, client);
    await startup.StartAsync(default);
    Require(client.Recoveries == 1 && (await store.LoadAsync(default)).Credentials == replacement,
        "Explicit recovery did not persist the replacement credential.");
}

static async Task CheckLegacyStorage()
{
    using var directory = new TestDirectory();
    var store = new WindowsAgentCredentialStore(directory.Path);
    await store.StoreAsync(FixtureCredentials.Create() with { StorageVersion = 0 }, default);
    var result = await store.LoadAsync(default);
    Require(result.Status == AgentCredentialLoadStatus.Corrupted, "Unsupported storage version was accepted.");
}

static async Task CheckRenewalHttp()
{
    var original = FixtureCredentials.Create();
    var calls = 0;
    using var http = new HttpClient(new FixtureExchangeHandler(async (request, cancellationToken) =>
    {
        Require(request.RequestUri?.AbsolutePath == "/api/agent/credentials/refresh"
            && request.RequestUri.Query.Length == 0 && request.Headers.Authorization is null,
            "The renewable credential must travel in the request body.");
        using var json = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(cancellationToken));
        Require(json.RootElement.GetProperty("renewableCredential").GetString() == original.RenewableCredential,
            "The renewal request body did not contain the expected fixture credential.");
        if (++calls == 1)
        {
            var limited = new HttpResponseMessage(HttpStatusCode.TooManyRequests);
            limited.Headers.RetryAfter = new System.Net.Http.Headers.RetryConditionHeaderValue(TimeSpan.FromSeconds(12));
            return limited;
        }
        return new HttpResponseMessage(HttpStatusCode.OK) { Content = JsonContent.Create(new { success = true, data = new { } }) };
    })) { BaseAddress = new Uri("https://fixture.example.test/") };
    var client = new AgentRegistrationClient(http);
    var limited = await client.RefreshAsync(original, default);
    Require(limited.Transient && limited.RetryAfter == TimeSpan.FromSeconds(12), "Retry-After was not classified.");
    var invalid = await client.RefreshAsync(original, default);
    Require(!invalid.Succeeded && !invalid.Transient && invalid.Credentials is null, "Invalid credential response was accepted.");
}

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
    await store.StoreAsync(FixtureCredentials.Create(), default);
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
    var credentialClient = new AgentRegistrationClient(client);
    var startup = new AgentHostedService(
        log, collector, store,
        new AgentRegistrationService(credentialClient, store),
        Options.Create(new AgentOptions()), Options.Create(new AgentRegistrationOptions { EnrollmentToken = token }),
        new AgentCredentialManager(store, credentialClient, TimeProvider.System), credentialClient);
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
                data = FixtureCredentials.Create(AgentId, AgentToken),
            }),
        };
    }
}

static class FixtureCredentials
{
    public static AgentCredentials Create(string? id = null, string? jwt = null) => new(
        id ?? Guid.NewGuid().ToString(), jwt ?? "synthetic.stored.credential", 300, DateTimeOffset.UtcNow,
        Guid.NewGuid(), Guid.NewGuid(), DateTimeOffset.UtcNow.AddMinutes(15),
        Convert.ToBase64String(RandomNumberGenerator.GetBytes(32)).TrimEnd('=').Replace('+', '-').Replace('/', '_'),
        DateTimeOffset.UtcNow.AddDays(30), 1);
}

sealed class FixtureClock : TimeProvider
{
    private DateTimeOffset _now = DateTimeOffset.UtcNow;
    public override DateTimeOffset GetUtcNow() => _now;
    public void Advance(TimeSpan delta) => _now += delta;
}

sealed class FixtureCredentialClient : IAgentCredentialClient
{
    public required AgentRegistrationResponse Result { get; set; }
    public int Refreshes { get; private set; }
    public int Recoveries { get; private set; }

    public Task<AgentRegistrationResponse> RefreshAsync(AgentCredentials credentials, CancellationToken cancellationToken)
    {
        Refreshes++;
        return Task.FromResult(Result);
    }

    public Task<AgentRegistrationResponse> RecoverAsync(Guid endpointId, Guid deviceUuid, string recoveryCredential,
        CancellationToken cancellationToken)
    {
        if (endpointId != Result.Credentials?.EndpointId || deviceUuid != FixtureCollector.DeviceId ||
            !AgentRegistrationOptions.IsValidEnrollmentToken(recoveryCredential))
            throw new InvalidOperationException("Incorrect recovery request.");
        Recoveries++;
        return Task.FromResult(Result);
    }
}

sealed class FailingRotationStore(AgentCredentials credential) : IAgentCredentialStore
{
    public Task<AgentCredentialLoadResult> LoadAsync(CancellationToken cancellationToken) =>
        Task.FromResult(AgentCredentialLoadResult.Available(credential));

    public Task StoreAsync(AgentCredentials credentials, CancellationToken cancellationToken) =>
        throw new IOException("Synthetic persistence failure.");
}

sealed class FixtureExchangeHandler(Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> exchange) : HttpMessageHandler
{
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
        exchange(request, cancellationToken);
}
