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
    IOptions<HeartbeatOptions> heartbeatOptions,
    TimeProvider clock) : BackgroundService
{
    private readonly ILogger<HeartbeatHostedService> _logger = logger;
    private readonly IAgentHeartbeatClient _heartbeatClient = heartbeatClient;
    private readonly IHeartbeatMetricsCollector _metricsCollector = metricsCollector;
    private readonly HeartbeatOptions _heartbeatOptions = heartbeatOptions.Value;

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        Guid? streamId = null;
        Guid? sessionId = null;
        var sequence = 0;
        var failures = 0;

        while (!stoppingToken.IsCancellationRequested)
        {
            var credentials = await credentialManager.GetAsync(stoppingToken);
            if (credentials is null)
            {
                await Task.Delay(RetryDelay(failures++, null), clock, stoppingToken);
                continue;
            }

            if (sessionId != credentials.CredentialSessionId || sequence == int.MaxValue)
                streamId = null;
            if (streamId is null)
            {
                var stream = await _heartbeatClient.OpenStreamAsync(credentials, stoppingToken);
                if (!stream.Succeeded)
                {
                    await WaitAfterFailureAsync(stream, credentials, failures++, stoppingToken);
                    continue;
                }
                streamId = stream.StreamId ?? throw new InvalidOperationException("Invalid heartbeat stream response.");
                sessionId = credentials.CredentialSessionId;
                sequence = 0;
            }

            stoppingToken.ThrowIfCancellationRequested();
            var metrics = _metricsCollector.Collect();
            var request = new AgentHeartbeatRequest(
                HeartbeatMetrics.ValidPercentage(metrics.CpuUsage),
                HeartbeatMetrics.ValidPercentage(metrics.MemoryUsage),
                clock.GetUtcNow(), streamId.Value, ++sequence);
            var heartbeat = await _heartbeatClient.SendAsync(credentials, request, stoppingToken);

            if (!heartbeat.Succeeded)
            {
                await WaitAfterFailureAsync(heartbeat, credentials, failures++, stoppingToken);
                continue;
            }

            await credentialManager.AcceptAsync(credentials.AgentToken, stoppingToken);
            failures = 0;
            if (!heartbeat.StreamCurrent) streamId = null;
            _logger.LogDebug("Heartbeat delivered. AgentId: {AgentId}", credentials.AgentId);
            var interval = credentials.HeartbeatIntervalSeconds > 0
                ? credentials.HeartbeatIntervalSeconds : _heartbeatOptions.FallbackIntervalSeconds;
            await Task.Delay(TimeSpan.FromSeconds(interval), clock, stoppingToken);
        }
    }

    private async Task WaitAfterFailureAsync(AgentHeartbeatResult result, AgentCredentials credentials,
        int failures, CancellationToken cancellationToken)
    {
        if (result.Failure == AgentHeartbeatFailure.AuthorizationDenied)
            throw new InvalidOperationException("Heartbeat authorization denied. Contact the endpoint owner.");
        if (result.Failure == AgentHeartbeatFailure.AuthenticationRejected)
            await credentialManager.RejectAsync(credentials.AgentToken, cancellationToken);

        _logger.LogWarning("Heartbeat operation failed. AgentId: {AgentId}; Reason: {Reason}",
            credentials.AgentId, result.Failure);
        await Task.Delay(RetryDelay(failures, result.RetryAfter), clock, cancellationToken);
    }

    internal static TimeSpan RetryDelay(int failures, TimeSpan? retryAfter)
    {
        var backoff = Math.Min(120, Math.Pow(2, Math.Clamp(failures, 0, 7))) *
            (0.5 + Random.Shared.NextDouble() * 0.5);
        return TimeSpan.FromSeconds(Math.Max(backoff, Math.Min(300, retryAfter?.TotalSeconds ?? 0)));
    }
}
