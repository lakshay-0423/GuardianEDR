using Guardian.Agent.Communication;
using Guardian.Agent.Configuration;
using Guardian.Agent.Models;
using Microsoft.Extensions.Options;

namespace Guardian.Agent.Services;

public sealed class HeartbeatHostedService(
    ILogger<HeartbeatHostedService> logger,
    AgentCredentialManager credentialManager,
    IAgentHeartbeatClient heartbeatClient,
    IHeartbeatMetricsCollector metricsCollector,
    IOptions<HeartbeatOptions> heartbeatOptions) : BackgroundService
{
    private readonly ILogger<HeartbeatHostedService> _logger = logger;
    private readonly IAgentHeartbeatClient _heartbeatClient = heartbeatClient;
    private readonly IHeartbeatMetricsCollector _metricsCollector = metricsCollector;
    private readonly HeartbeatOptions _heartbeatOptions = heartbeatOptions.Value;

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            var credentials = await credentialManager.GetAsync(stoppingToken);
            if (credentials is null)
            {
                await Task.Delay(TimeSpan.FromSeconds(5), stoppingToken);
                continue;
            }
            var heartbeat = await _heartbeatClient.SendAsync(
                credentials,
                _metricsCollector.Collect(),
                stoppingToken);

            if (heartbeat.Succeeded)
            {
                await credentialManager.AcceptAsync(credentials.AgentToken, stoppingToken);
                _logger.LogInformation("Heartbeat sent successfully. AgentId: {AgentId}", credentials.AgentId);
            }
            else
            {
                if (heartbeat.Failure == AgentHeartbeatFailure.AuthorizationDenied)
                    throw new InvalidOperationException("Heartbeat authorization denied. Contact the endpoint owner.");
                if (heartbeat.Failure == AgentHeartbeatFailure.AuthenticationRejected)
                {
                    await credentialManager.RejectAsync(credentials.AgentToken, stoppingToken);
                    await Task.Delay(TimeSpan.FromSeconds(1), stoppingToken);
                    continue;
                }
                _logger.LogWarning(
                    "Heartbeat was not delivered. AgentId: {AgentId}; Reason: {Reason}",
                    credentials.AgentId,
                    heartbeat.Failure);
            }

            var interval = credentials.HeartbeatIntervalSeconds > 0
                ? credentials.HeartbeatIntervalSeconds : _heartbeatOptions.FallbackIntervalSeconds;
            await Task.Delay(TimeSpan.FromSeconds(interval), stoppingToken);
        }
    }
}
