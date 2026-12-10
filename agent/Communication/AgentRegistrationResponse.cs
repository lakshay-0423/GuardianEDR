namespace Guardian.Agent.Communication;

public sealed record AgentRegistrationResponse(
    bool Succeeded,
    string? AgentId = null,
    string? AgentToken = null,
    int? HeartbeatIntervalSeconds = null,
    string? FailureReason = null,
    Models.AgentCredentials? Credentials = null,
    bool Transient = false,
    TimeSpan? RetryAfter = null)
{
    public static AgentRegistrationResponse Success(Models.AgentCredentials credentials) =>
        new(true, credentials.AgentId, credentials.AgentToken, credentials.HeartbeatIntervalSeconds, Credentials: credentials);

    public static AgentRegistrationResponse Failure(string failureReason, bool transient = false, TimeSpan? retryAfter = null) =>
        new(false, FailureReason: failureReason, Transient: transient, RetryAfter: retryAfter);

    public override string ToString() => nameof(AgentRegistrationResponse);
}
