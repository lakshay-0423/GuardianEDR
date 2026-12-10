using Guardian.Agent.Models;

namespace Guardian.Agent.Communication;

public interface IAgentCredentialClient
{
    Task<AgentRegistrationResponse> RefreshAsync(AgentCredentials credentials, CancellationToken cancellationToken);
    Task<AgentRegistrationResponse> RecoverAsync(Guid endpointId, Guid deviceUuid, string recoveryCredential, CancellationToken cancellationToken);
}
