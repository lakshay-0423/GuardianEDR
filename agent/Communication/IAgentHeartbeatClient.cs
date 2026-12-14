using Guardian.Agent.Models;

namespace Guardian.Agent.Communication;

public interface IAgentHeartbeatClient
{
    Task<AgentHeartbeatResult> OpenStreamAsync(AgentCredentials credentials, CancellationToken cancellationToken);

    Task<AgentHeartbeatResult> SendAsync(
        AgentCredentials credentials,
        AgentHeartbeatRequest heartbeat,
        CancellationToken cancellationToken);
}
