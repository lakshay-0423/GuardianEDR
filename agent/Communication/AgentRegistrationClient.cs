using System.Net.Http.Json;
using Guardian.Agent.Models;

namespace Guardian.Agent.Communication;

public sealed class AgentRegistrationClient(HttpClient httpClient) : IAgentRegistrationClient, IAgentCredentialClient
{
    private const string RegistrationPath = "api/agent/register";

    public Task<AgentRegistrationResponse> RegisterAsync(
        AgentRegistrationRequest registrationRequest,
        string enrollmentToken,
        CancellationToken cancellationToken) =>
        ProvisionAsync(RegistrationPath, registrationRequest, enrollmentToken, cancellationToken);

    public Task<AgentRegistrationResponse> RefreshAsync(AgentCredentials credentials, CancellationToken cancellationToken) =>
        ExchangeAsync("api/agent/credentials/refresh", new
        {
            credentials.EndpointId, credentials.AgentId, credentials.RenewableCredential,
        }, null, cancellationToken);

    public Task<AgentRegistrationResponse> RecoverAsync(Guid endpointId, Guid deviceUuid, string recoveryCredential,
        CancellationToken cancellationToken) =>
        ProvisionAsync("api/agent/credentials/recover", new { endpointId, deviceUuid, recoveryCredential }, null, cancellationToken);

    private async Task<AgentRegistrationResponse> ProvisionAsync(string path, object body, string? enrollmentToken,
        CancellationToken cancellationToken)
    {
        for (var attempt = 0; ; attempt++)
        {
            var result = await ExchangeAsync(path, body, enrollmentToken, cancellationToken);
            if (!result.Transient || attempt == 2) return result;
            var retryAfter = result.RetryAfter.GetValueOrDefault().TotalSeconds;
            var delay = Math.Max(Math.Min(60, retryAfter), Math.Pow(2, attempt) * (0.5 + Random.Shared.NextDouble() * 0.5));
            await Task.Delay(TimeSpan.FromSeconds(delay), cancellationToken);
        }
    }

    private async Task<AgentRegistrationResponse> ExchangeAsync(string path, object body, string? enrollmentToken,
        CancellationToken cancellationToken)
    {
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, path)
            {
                Content = JsonContent.Create(body)
            };
            if (enrollmentToken is not null) request.Headers.Add("X-Enrollment-Token", enrollmentToken);
            using var response = await httpClient.SendAsync(request, cancellationToken);

            if (!response.IsSuccessStatusCode)
            {
                var status = (int)response.StatusCode;
                var retry = response.Headers.RetryAfter;
                return AgentRegistrationResponse.Failure($"Credential endpoint returned HTTP {status}.",
                    status is 408 or 429 || status >= 500, retry?.Delta ?? (retry?.Date - DateTimeOffset.UtcNow));
            }

            var payload = await response.Content.ReadFromJsonAsync<RegistrationApiResponse>(
                cancellationToken: cancellationToken);

            var registrationData = payload?.Data;

            if (payload?.Success != true || registrationData is null || !registrationData.IsComplete()
                || registrationData.AccessExpiresAt <= DateTimeOffset.UtcNow)
            {
                return AgentRegistrationResponse.Failure("Registration endpoint returned an invalid response.");
            }

            return AgentRegistrationResponse.Success(registrationData with { RegisteredAtUtc = DateTimeOffset.UtcNow });
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            return AgentRegistrationResponse.Failure("Credential request timed out.", true);
        }
        catch (HttpRequestException)
        {
            return AgentRegistrationResponse.Failure("Guardian backend is unavailable.", true);
        }
        catch (NotSupportedException)
        {
            return AgentRegistrationResponse.Failure("Registration endpoint returned an unsupported response.");
        }
        catch (System.Text.Json.JsonException)
        {
            return AgentRegistrationResponse.Failure("Registration endpoint returned malformed JSON.");
        }
    }

    private sealed class RegistrationApiResponse
    {
        public bool Success { get; init; }

        public AgentCredentials? Data { get; init; }
    }
}
