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
    .AddOptions<TelemetryDeliveryOptions>()
    .Bind(builder.Configuration.GetSection("TelemetryDelivery"))
    .ValidateDataAnnotations()
    .ValidateOnStart();

builder.Services
    .AddOptions<FileMonitoringOptions>()
    .Bind(builder.Configuration.GetSection(FileMonitoringOptions.SectionName))
    .ValidateDataAnnotations()
    .ValidateOnStart();

builder.Services.AddOptions<NetworkMonitoringOptions>()
    .Bind(builder.Configuration.GetSection(NetworkMonitoringOptions.SectionName))
    .ValidateDataAnnotations()
    .Validate(options => !options.Enabled || ((options.IncludeTcp || options.IncludeUdp)
        && (options.IncludeIPv4 || options.IncludeIPv6)), "Enabled network monitoring requires a protocol and an address family.")
    .Validate(options => options.LoopbackFixtureProcessId is null || builder.Environment.IsDevelopment(),
        "The network fixture filter requires Development.")
    .ValidateOnStart();
builder.Services.AddSingleton<INetworkObservationProvider>(services =>
    new WindowsNetworkProvider(services.GetRequiredService<IOptions<NetworkMonitoringOptions>>().Value));
builder.Services.AddSingleton<INetworkTelemetrySink, NetworkTelemetrySubmissionSink>();
builder.Services.AddSingleton<NetworkCollector>();
builder.Services.AddOptions<SecurityMonitoringOptions>()
    .Bind(builder.Configuration.GetSection(SecurityMonitoringOptions.SectionName), binding => binding.ErrorOnUnknownConfiguration = true)
    .Validate(options => options.FixtureProcessName is null || (builder.Environment.IsDevelopment() &&
        System.Text.RegularExpressions.Regex.IsMatch(options.FixtureProcessName,
            "\\Aguardianfixture[0-9a-f]{12}\\.exe\\z")),
        "Security fixture filtering requires a synthetic executable name in Development.")
    .ValidateOnStart();
builder.Services.AddSingleton<IWindowsSecuritySink, WindowsSecuritySubmissionSink>();
builder.Services.AddSingleton<WindowsSecuritySubscription>();

builder.Services.AddSingleton<ISystemInformationCollector, SystemInformationCollector>();
builder.Services.AddSingleton<IAgentCredentialStore>(_ => new WindowsAgentCredentialStore(AgentStoragePaths.Credentials(builder.Configuration)));
builder.Services.AddSingleton(TimeProvider.System);
builder.Services.AddSingleton<AgentCredentialManager>();
builder.Services.AddSingleton<IAgentRegistrationService, AgentRegistrationService>();
builder.Services.AddSingleton<IHeartbeatMetricsCollector, SystemHeartbeatMetricsCollector>();
builder.Services.AddSingleton<IProcessMonitor, WmiProcessMonitor>();
builder.Services.AddSingleton<IFileMonitoringPathResolver, WindowsFileMonitoringPathResolver>();
builder.Services.AddSingleton<IFileMonitor>(services => new FileSystemWatcherMonitor(
    services.GetRequiredService<ILogger<FileSystemWatcherMonitor>>(),
    services.GetRequiredService<IFileMonitoringPathResolver>(),
    services.GetRequiredService<IOptions<FileMonitoringOptions>>())
{
    Exclusions = new FileTelemetryExclusions(AgentStoragePaths.Credentials(builder.Configuration)),
});
builder.Services.AddSingleton<StructuredFileTelemetryLogger>();
builder.Services.AddSingleton<IFileTelemetrySink, FileTelemetrySubmissionSink>();
builder.Services.AddSingleton<StructuredProcessTelemetryLogger>();
builder.Services.AddSingleton<TelemetryDeliveryWorker>();
builder.Services.AddSingleton<ITelemetrySubmission>(services => services.GetRequiredService<TelemetryDeliveryWorker>());
builder.Services.AddSingleton<IProcessTelemetrySink, CompositeProcessTelemetrySink>();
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
builder.Services.AddHttpClient<TelemetryBatchClient>(ConfigureCredentialClient)
  .ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler { AllowAutoRedirect = false })
  .RedactLoggedHeaders(_ => true);
builder.Services.Configure<HostOptions>(options => options.ServicesStartConcurrently = false);
builder.Services.AddHostedService<AgentHostedService>();
builder.Services.AddHostedService<AgentRenewalHostedService>();
builder.Services.AddHostedService<HeartbeatHostedService>();
if (builder.Configuration.GetValue<bool>("Response:HealthEnabled"))
{
    builder.Services.AddHttpClient<ResponseDelivery>((services, client) =>
    {
        ConfigureCredentialClient(services, client);
        client.Timeout = TimeSpan.FromSeconds(5);
        client.MaxResponseContentBufferSize = 4096;
    }).ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler { AllowAutoRedirect = false })
      .RedactLoggedHeaders(_ => true);
    builder.Services.AddHostedService<ResponseWorker>();
}
builder.Services.AddHostedService<TelemetryDeliveryWorker>(services => services.GetRequiredService<TelemetryDeliveryWorker>());
builder.Services.AddHostedService<ProcessMonitoringHostedService>();
builder.Services.AddHostedService<FileMonitoringHostedService>();
builder.Services.AddHostedService<NetworkMonitoringHostedService>();
builder.Services.AddHostedService<WindowsSecurityHostedService>();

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
