using System.Security.Cryptography;
using Guardian.Agent.Communication;
using Guardian.Agent.Models;
using Guardian.Agent.Configuration;
using Microsoft.Extensions.Options;

namespace Guardian.Agent.Services;

public sealed class AgentCredentialManager(IAgentCredentialStore store, IAgentCredentialClient client, TimeProvider clock,
    IOptions<AgentRegistrationOptions>? options = null) : IDisposable
{
    private readonly SemaphoreSlim _gate = new(1);
    private AgentCredentials? _credentials;
    private string? _rejectedToken;
    private DateTimeOffset _retryAt;
    private int _failures;
    private bool _terminal;
    private bool _refreshAfterRejection;

    public async Task RejectAsync(string accessToken, CancellationToken cancellationToken)
    {
        await _gate.WaitAsync(cancellationToken);
        try
        {
            if (_credentials?.AgentToken != accessToken) return;
            if (_refreshAfterRejection)
            {
                _terminal = true;
                throw RecoveryRequired();
            }
            _rejectedToken = accessToken;
        }
        finally { _gate.Release(); }
    }

    public async Task<AgentCredentials?> GetAsync(CancellationToken cancellationToken)
    {
        await _gate.WaitAsync(cancellationToken);
        try
        {
            if (_terminal) throw RecoveryRequired();
            var credentials = _credentials ??= (await store.LoadAsync(cancellationToken)).Credentials;
            var now = clock.GetUtcNow();
            if (credentials is null || !credentials.IsComplete() || credentials.RenewableExpiresAt <= now)
            {
                _terminal = true;
                throw RecoveryRequired();
            }

            var usable = credentials.AccessExpiresAt > now && _rejectedToken != credentials.AgentToken;
            if (usable && (credentials.AccessExpiresAt - now > TimeSpan.FromSeconds(15) ||
                credentials.RenewableExpiresAt - credentials.AccessExpiresAt < TimeSpan.FromSeconds(1))) return credentials;
            if (now < _retryAt) return usable ? credentials : null;

            var result = await client.RefreshAsync(credentials, cancellationToken);
            if (!result.Succeeded && result.Transient)
            {
                var cap = options?.Value.MaxRenewalRetrySeconds ?? 60;
                var backoff = TimeSpan.FromSeconds(Math.Min(cap, Math.Pow(2, Math.Min(9, _failures))) *
                    (0.5 + Random.Shared.NextDouble() * 0.5));
                _failures = Math.Min(9, _failures + 1);
                var serverDelay = result.RetryAfter.GetValueOrDefault();
                _retryAt = clock.GetUtcNow() + (serverDelay > backoff ? TimeSpan.FromSeconds(Math.Min(300, serverDelay.TotalSeconds)) : backoff);
                return usable && credentials.AccessExpiresAt > clock.GetUtcNow()
                    && _rejectedToken != credentials.AgentToken ? credentials : null;
            }

            var replacement = result.Credentials;
            if (!result.Succeeded || replacement is null || !replacement.IsComplete() ||
                replacement.EndpointId != credentials.EndpointId || replacement.AgentId != credentials.AgentId ||
                replacement.CredentialSessionId != credentials.CredentialSessionId)
            {
                _terminal = true;
                throw RecoveryRequired();
            }

            _terminal = true;
            await PersistAsync(store, replacement, cancellationToken);
            _terminal = false;
            _credentials = replacement;
            _refreshAfterRejection = _rejectedToken == credentials.AgentToken;
            _rejectedToken = null;
            _failures = 0;
            _retryAt = default;
            return replacement;
        }
        finally { _gate.Release(); }
    }

    public async Task AcceptAsync(string accessToken, CancellationToken cancellationToken)
    {
        await _gate.WaitAsync(cancellationToken);
        try { if (_credentials?.AgentToken == accessToken) _refreshAfterRejection = false; }
        finally { _gate.Release(); }
    }

    public static async Task PersistAsync(IAgentCredentialStore store, AgentCredentials credentials, CancellationToken cancellationToken)
    {
        try { await store.StoreAsync(credentials, cancellationToken); }
        catch (Exception error) when (error is CryptographicException or IOException or UnauthorizedAccessException)
        {
            throw new InvalidOperationException("Agent credentials could not be stored. Owner-authorized recovery is required.");
        }
    }

    private static InvalidOperationException RecoveryRequired() =>
        new("Agent credentials cannot be renewed. Owner-authorized recovery is required.");

    public void Dispose() => _gate.Dispose();
}
