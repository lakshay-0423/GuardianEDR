namespace Guardian.Agent.Models;

public enum AgentEventTransmissionFailure
{
    AuthenticationRejected,
    AuthorizationDenied,
    BackendUnavailable,
    RateLimited,
    InvalidPayload,
    RequestTimedOut,
    UnexpectedResponse,
}

public sealed record AgentEventTransmissionResult(
    bool Succeeded,
    AgentEventTransmissionFailure? Failure)
{
    public static AgentEventTransmissionResult Success() => new(true, null);

    public static AgentEventTransmissionResult Failed(AgentEventTransmissionFailure failure) => new(false, failure);
}
