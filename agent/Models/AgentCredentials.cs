using System.Text.Json.Serialization;
using Guardian.Agent.Configuration;

namespace Guardian.Agent.Models;

public sealed record AgentCredentials(
    string AgentId,
    string AgentToken,
    [property: JsonPropertyName("heartbeatInterval")] int HeartbeatIntervalSeconds,
    DateTimeOffset RegisteredAtUtc,
    Guid EndpointId = default,
    Guid CredentialSessionId = default,
    DateTimeOffset AccessExpiresAt = default,
    string? RenewableCredential = null,
    DateTimeOffset RenewableExpiresAt = default,
    int StorageVersion = 0)
{
    public bool IsComplete() =>
        StorageVersion == 1 && Guid.TryParse(AgentId, out var agentId) && agentId != Guid.Empty
        && EndpointId != Guid.Empty && CredentialSessionId != Guid.Empty
        && !string.IsNullOrWhiteSpace(AgentToken) && HeartbeatIntervalSeconds is >= 30 and <= 86400
        && AgentRegistrationOptions.IsValidEnrollmentToken(RenewableCredential)
        && AccessExpiresAt != default && RenewableExpiresAt >= AccessExpiresAt;

    public override string ToString() => nameof(AgentCredentials);
}
