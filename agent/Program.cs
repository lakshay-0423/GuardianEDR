using Guardian.Agent.Communication;
using Guardian.Agent.Configuration;
using Guardian.Agent.Logging;
using Guardian.Agent.Services;
using Microsoft.Extensions.Options;

var builder = Host.CreateApplicationBuilder(args);

if (!OperatingSystem.IsWindows())
{
    Console.Error.WriteLine("Guardian Agent can only run on Windows.");
    Environment.ExitCode = 1;
    return;
}

builder.Configuration.AddEnvironmentVariables(prefix: "GUARDIAN_AGENT_");
builder.Logging.ConfigureGuardianLogging(builder.Configuration);

builder.Services
    .AddOptions<AgentOptions>()
    .Bind(builder.Configuration.GetSection(AgentOptions.SectionName))
    .ValidateDataAnnotations()
    .ValidateOnStart();

builder.Services
    .AddOptions<AgentRegistrationOptions>()
    .Bind(builder.Configuration.GetSection(AgentRegistrationOptions.SectionName))
    .PostConfigure(options => options.LoadEnrollmentToken())
    .ValidateDataAnnotations()
    .Validate(
        options => options.AcceptsBackendUrl(builder.Environment.IsDevelopment()),
        "Registration:BackendBaseUrl must use HTTPS. Direct loopback HTTP requires explicit development opt-in.")
    .ValidateOnStart();

builder.Services
    .AddOptions<HeartbeatOptions>()
    .Bind(builder.Configuration.GetSection(HeartbeatOptions.SectionName))
    .ValidateDataAnnotations()
    .ValidateOnStart();

builder.Services
    .AddOptions<ProcessMonitoringOptions>()
    .Bind(builder.Configuration.GetSection(ProcessMonitoringOptions.SectionName))
    .ValidateOnStart();

builder.Services
    .AddOptions<ProcessEventTransmissionOptions>()
    .Bind(builder.Configuration.GetSection(ProcessEventTransmissionOptions.SectionName))
    .ValidateDataAnnotations()
    .ValidateOnStart();

builder.Services
    .AddOptions<FileMonitoringOptions>()
    .Bind(builder.Configuration.GetSection(FileMonitoringOptions.SectionName))
    .ValidateDataAnnotations()
    .ValidateOnStart();

builder.Services.AddSingleton<ISystemInformationCollector, SystemInformationCollector>();
builder.Services.AddSingleton<IAgentCredentialStore>(_ =>
    builder.Configuration["Registration:CredentialDirectory"] is { Length: > 0 } directory
        ? new WindowsAgentCredentialStore(Path.GetFullPath(directory))
        : new WindowsAgentCredentialStore());
builder.Services.AddSingleton(TimeProvider.System);
builder.Services.AddSingleton<AgentCredentialManager>();
builder.Services.AddSingleton<IAgentRegistrationService, AgentRegistrationService>();
builder.Services.AddSingleton<IHeartbeatMetricsCollector, SystemHeartbeatMetricsCollector>();
builder.Services.AddSingleton<IProcessMonitor, WmiProcessMonitor>();
builder.Services.AddSingleton<IFileMonitoringPathResolver, WindowsFileMonitoringPathResolver>();
builder.Services.AddSingleton<IFileMonitor, FileSystemWatcherMonitor>();
builder.Services.AddSingleton<IFileTelemetrySink, StructuredFileTelemetryLogger>();
builder.Services.AddSingleton<StructuredProcessTelemetryLogger>();
builder.Services.AddSingleton<IProcessEventBuffer, ProcessEventBuffer>();
builder.Services.AddSingleton<IProcessTelemetrySink>(serviceProvider =>
{
    var telemetryLogger = serviceProvider.GetRequiredService<StructuredProcessTelemetryLogger>();
    var eventBuffer = serviceProvider.GetRequiredService<IProcessEventBuffer>();
    return new CompositeProcessTelemetrySink(telemetryLogger, eventBuffer);
});
static void ConfigureCredentialClient(IServiceProvider serviceProvider, HttpClient client)
{
    var options = serviceProvider.GetRequiredService<IOptions<AgentRegistrationOptions>>().Value;
    client.BaseAddress = new Uri($"{options.BackendBaseUrl.TrimEnd('/')}/");
    client.Timeout = TimeSpan.FromSeconds(options.TimeoutSeconds);
    client.MaxResponseContentBufferSize = 64 * 1024;
}
builder.Services.AddHttpClient<IAgentRegistrationClient, AgentRegistrationClient>(ConfigureCredentialClient)
    .ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler { AllowAutoRedirect = false })
    .RedactLoggedHeaders(_ => true);
builder.Services.AddHttpClient<IAgentCredentialClient, AgentRegistrationClient>(ConfigureCredentialClient)
    .ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler { AllowAutoRedirect = false })
  .RedactLoggedHeaders(_ => true);
builder.Services.AddHttpClient<IAgentHeartbeatClient, AgentHeartbeatClient>((serviceProvider, client) =>
{
    var options = serviceProvider.GetRequiredService<IOptions<AgentRegistrationOptions>>().Value;
    client.BaseAddress = new Uri($"{options.BackendBaseUrl.TrimEnd('/')}/");
    client.Timeout = TimeSpan.FromSeconds(options.TimeoutSeconds);
}).ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler { AllowAutoRedirect = false })
  .RedactLoggedHeaders(_ => true);
builder.Services.AddHttpClient<IAgentEventClient, AgentEventClient>((serviceProvider, client) =>
{
    var options = serviceProvider.GetRequiredService<IOptions<AgentRegistrationOptions>>().Value;
    client.BaseAddress = new Uri($"{options.BackendBaseUrl.TrimEnd('/')}/");
    client.Timeout = TimeSpan.FromSeconds(options.TimeoutSeconds);
}).ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler { AllowAutoRedirect = false })
  .RedactLoggedHeaders(_ => true);
builder.Services.Configure<HostOptions>(options => options.ServicesStartConcurrently = false);
builder.Services.AddHostedService<AgentHostedService>();
builder.Services.AddHostedService<AgentRenewalHostedService>();
builder.Services.AddHostedService<HeartbeatHostedService>();
builder.Services.AddHostedService<ProcessMonitoringHostedService>();
builder.Services.AddHostedService<ProcessEventTransmissionHostedService>();
builder.Services.AddHostedService<FileMonitoringHostedService>();

using var host = builder.Build();
if (builder.Environment.IsDevelopment() && builder.Configuration.GetValue<bool>("Agent:StopOnInputClosed"))
{
    var lifetime = host.Services.GetRequiredService<IHostApplicationLifetime>();
    _ = Task.Run(async () =>
    {
        while (await Console.In.ReadLineAsync() is not null) { }
        lifetime.StopApplication();
    });
}
await host.RunAsync();
