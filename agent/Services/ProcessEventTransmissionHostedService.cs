using Guardian.Agent.Communication;
using Guardian.Agent.Configuration;
using Guardian.Agent.Models;
using Microsoft.Extensions.Options;

namespace Guardian.Agent.Services;

public sealed class ProcessEventTransmissionHostedService(
    ILogger<ProcessEventTransmissionHostedService> logger,
    IProcessEventBuffer eventBuffer,
    AgentCredentialManager credentialManager,
    IAgentEventClient eventClient,
    IOptions<ProcessEventTransmissionOptions> options) : BackgroundService
{
    private readonly ILogger<ProcessEventTransmissionHostedService> _logger = logger;
    private readonly IProcessEventBuffer _eventBuffer = eventBuffer;
    private readonly IAgentEventClient _eventClient = eventClient;
    private readonly ProcessEventTransmissionOptions _options = options.Value;

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        await foreach (var processEvent in _eventBuffer.ReadAllAsync(stoppingToken))
        {
            await DeliverAsync(processEvent, stoppingToken);
        }
    }

    public override Task StopAsync(CancellationToken cancellationToken)
    {
        _eventBuffer.Complete();
        return base.StopAsync(cancellationToken);
    }

    private async Task DeliverAsync(ProcessTelemetryEvent processEvent, CancellationToken cancellationToken)
    {
        while (!cancellationToken.IsCancellationRequested)
        {
            var credentials = await credentialManager.GetAsync(cancellationToken);

            if (credentials is null)
            {
                _logger.LogWarning(
                    "Process event delivery is waiting for agent credentials.");
                await DelayBeforeRetry(cancellationToken);
                continue;
            }

            var result = await _eventClient.SendAsync(
                credentials,
                processEvent,
                cancellationToken);

            if (result.Succeeded)
            {
                await credentialManager.AcceptAsync(credentials.AgentToken, cancellationToken);
                _logger.LogDebug(
                    "Process event transmitted. EventType: {EventType}; ProcessId: {ProcessId}",
                    processEvent.EventType,
                    processEvent.ProcessId);
                return;
            }

            if (result.Failure == AgentEventTransmissionFailure.InvalidPayload)
            {
                _logger.LogWarning(
                    "Process event was rejected as invalid and will be discarded. EventType: {EventType}; ProcessId: {ProcessId}",
                    processEvent.EventType,
                    processEvent.ProcessId);
                return;
            }

            if (result.Failure == AgentEventTransmissionFailure.AuthenticationRejected)
                await credentialManager.RejectAsync(credentials.AgentToken, cancellationToken);
            if (result.Failure == AgentEventTransmissionFailure.AuthorizationDenied)
                throw new InvalidOperationException("Telemetry authorization denied. Contact the endpoint owner.");

            _logger.LogWarning(
                "Process event was not delivered and will be retried. EventType: {EventType}; ProcessId: {ProcessId}; Reason: {Reason}",
                processEvent.EventType,
                processEvent.ProcessId,
                result.Failure);
            await DelayBeforeRetry(cancellationToken);
        }
    }

    private Task DelayBeforeRetry(CancellationToken cancellationToken) =>
        Task.Delay(TimeSpan.FromSeconds(_options.RetryDelaySeconds), cancellationToken);
}
