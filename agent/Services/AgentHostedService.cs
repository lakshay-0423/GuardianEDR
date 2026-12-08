using Guardian.Agent.Configuration;
using Guardian.Agent.Models;
using Microsoft.Extensions.Options;

namespace Guardian.Agent.Services;

public sealed class AgentHostedService(
    ILogger<AgentHostedService> logger,
    ISystemInformationCollector systemInformationCollector,
    IAgentCredentialStore credentialStore,
    IAgentRegistrationService registrationService,
    IOptions<AgentOptions> agentOptions,
    IOptions<AgentRegistrationOptions> registrationOptions) : IHostedService
{
    private readonly ILogger<AgentHostedService> _logger = logger;
    private readonly ISystemInformationCollector _systemInformationCollector = systemInformationCollector;
    private readonly IAgentCredentialStore _credentialStore = credentialStore;
    private readonly IAgentRegistrationService _registrationService = registrationService;
    private readonly AgentOptions _agentOptions = agentOptions.Value;

    public async Task StartAsync(CancellationToken cancellationToken)
    {
        var storedCredentials = await _credentialStore.LoadAsync(cancellationToken);

        if (storedCredentials.Status == AgentCredentialLoadStatus.Available)
        {
            _logger.LogInformation(
                "Recovered protected agent credentials. AgentId: {AgentId}; HeartbeatIntervalSeconds: {HeartbeatIntervalSeconds}",
                storedCredentials.Credentials!.AgentId,
                storedCredentials.Credentials.HeartbeatIntervalSeconds);
            return;
        }

        if (storedCredentials.Status != AgentCredentialLoadStatus.Missing)
        {
            throw new InvalidOperationException(
                "Stored agent credentials cannot be used. Contact the endpoint administrator for recovery.");
        }

        var enrollmentToken = registrationOptions.Value.EnrollmentToken;
        if (!AgentRegistrationOptions.IsValidEnrollmentToken(enrollmentToken))
        {
            throw new InvalidOperationException(
                $"Initial enrollment requires a valid {AgentRegistrationOptions.EnrollmentTokenVariable} value.");
        }

        var systemInformation = _systemInformationCollector.Collect();
        var registration = await _registrationService.RegisterAsync(systemInformation, enrollmentToken!, cancellationToken);

        if (!registration.Succeeded)
        {
            throw new InvalidOperationException($"Endpoint enrollment failed. {registration.FailureReason}");
        }

        _logger.LogInformation(
            "Endpoint registration completed. AgentId: {AgentId}; HeartbeatIntervalSeconds: {HeartbeatIntervalSeconds}",
            registration.AgentId,
            registration.HeartbeatIntervalSeconds);
    }

    public Task StopAsync(CancellationToken cancellationToken)
    {
        _logger.LogInformation("{ServiceName} is shutting down gracefully.", _agentOptions.ServiceName);
        return Task.CompletedTask;
    }
}
