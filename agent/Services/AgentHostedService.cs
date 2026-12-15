using Guardian.Agent.Configuration;
using Guardian.Agent.Communication;
using Guardian.Agent.Models;
using Microsoft.Extensions.Options;

namespace Guardian.Agent.Services;

public sealed class AgentHostedService(
    ILogger<AgentHostedService> logger,
    ISystemInformationCollector systemInformationCollector,
    IAgentCredentialStore credentialStore,
    IAgentRegistrationService registrationService,
    IOptions<AgentOptions> agentOptions,
    IOptions<AgentRegistrationOptions> registrationOptions,
    AgentCredentialManager credentialManager,
    IAgentCredentialClient credentialClient) : IHostedService
{
    private readonly ILogger<AgentHostedService> _logger = logger;
    private readonly ISystemInformationCollector _systemInformationCollector = systemInformationCollector;
    private readonly IAgentCredentialStore _credentialStore = credentialStore;
    private readonly IAgentRegistrationService _registrationService = registrationService;
    private readonly AgentOptions _agentOptions = agentOptions.Value;

    public async Task StartAsync(CancellationToken cancellationToken)
    {
        var options = registrationOptions.Value;
        if (options.RecoveryToken is not null || options.RecoveryEndpoint is not null)
        {
            if (!AgentRegistrationOptions.IsValidEnrollmentToken(options.RecoveryToken) ||
                !Guid.TryParse(options.RecoveryEndpoint, out var endpointId) || endpointId == Guid.Empty ||
                !Guid.TryParse(_systemInformationCollector.Collect().DeviceIdentifier, out var deviceUuid))
            {
                throw new InvalidOperationException("Valid recovery configuration and device identity are required.");
            }

            var recovered = await credentialClient.RecoverAsync(endpointId, deviceUuid, options.RecoveryToken!, cancellationToken);
            if (!recovered.Succeeded || recovered.Credentials is null || recovered.Credentials.EndpointId != endpointId)
                throw new InvalidOperationException("Endpoint recovery did not complete. Contact the endpoint owner.");
            await AgentCredentialManager.PersistAsync(_credentialStore, recovered.Credentials, cancellationToken);
            return;
        }
        var storedCredentials = await _credentialStore.LoadAsync(cancellationToken);

        if (storedCredentials.Status == AgentCredentialLoadStatus.Available)
        {
            // Temporary renewal failure leaves delivery offline while allowing same-identity local spooling.
            await credentialManager.GetAsync(cancellationToken);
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

        var enrollmentToken = options.EnrollmentToken;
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
