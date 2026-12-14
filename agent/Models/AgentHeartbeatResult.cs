namespace Guardian.Agent.Models;

public sealed record AgentHeartbeatResult(
    bool Succeeded,
    AgentHeartbeatFailure? Failure = null,
    TimeSpan? RetryAfter = null,
    Guid? StreamId = null,
    bool StreamCurrent = true)
{
    public static AgentHeartbeatResult Success(Guid? streamId = null, bool streamCurrent = true) =>
        new(true, StreamId: streamId, StreamCurrent: streamCurrent);

    public static AgentHeartbeatResult Failed(AgentHeartbeatFailure failure, TimeSpan? retryAfter = null) =>
        new(false, failure, retryAfter);
}

public enum AgentHeartbeatFailure
{
    AuthenticationRejected,
    AuthorizationDenied,
    BackendUnavailable,
    RateLimited,
    RequestTimedOut,
    UnexpectedResponse,
}
