using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using Guardian.Agent.Models;

namespace Guardian.Agent.Communication;

public sealed class AgentHeartbeatClient(HttpClient httpClient, TimeProvider clock) : IAgentHeartbeatClient
{
    private const string HeartbeatPath = "api/agent/heartbeat";

    public Task<AgentHeartbeatResult> OpenStreamAsync(AgentCredentials credentials, CancellationToken cancellationToken) =>
        PostAsync(credentials, $"{HeartbeatPath}/stream", JsonContent.Create(new { }), true, cancellationToken);

    public Task<AgentHeartbeatResult> SendAsync(
        AgentCredentials credentials,
        AgentHeartbeatRequest heartbeat,
        CancellationToken cancellationToken) =>
        PostAsync(credentials, HeartbeatPath, JsonContent.Create(heartbeat), false, cancellationToken);

    private async Task<AgentHeartbeatResult> PostAsync(
        AgentCredentials credentials,
        string path,
        HttpContent content,
        bool openingStream,
        CancellationToken cancellationToken)
    {
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, path)
            {
                Content = content,
            };
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", credentials.AgentToken);

            using var response = await httpClient.SendAsync(request, cancellationToken);
            var retry = response.Headers.RetryAfter;
            var retryAfter = retry?.Delta ?? (retry?.Date - clock.GetUtcNow());

            if (response.StatusCode == HttpStatusCode.Forbidden)
                return AgentHeartbeatResult.Failed(AgentHeartbeatFailure.AuthorizationDenied);
            if (response.StatusCode == HttpStatusCode.TooManyRequests)
                return AgentHeartbeatResult.Failed(AgentHeartbeatFailure.RateLimited, retryAfter);
            if (response.StatusCode == HttpStatusCode.RequestTimeout)
                return AgentHeartbeatResult.Failed(AgentHeartbeatFailure.RequestTimedOut, retryAfter);
            if ((int)response.StatusCode >= 500)
                return AgentHeartbeatResult.Failed(AgentHeartbeatFailure.BackendUnavailable, retryAfter);
            if (response.StatusCode == HttpStatusCode.Unauthorized)
            {
                return AgentHeartbeatResult.Failed(AgentHeartbeatFailure.AuthenticationRejected);
            }

            if (!response.IsSuccessStatusCode)
                return AgentHeartbeatResult.Failed(AgentHeartbeatFailure.UnexpectedResponse);

            var envelope = await response.Content.ReadFromJsonAsync<HeartbeatEnvelope>(cancellationToken);
            if (openingStream && envelope?.Data?.StreamId is Guid streamId && streamId != Guid.Empty)
                return AgentHeartbeatResult.Success(streamId);
            if (!openingStream && envelope?.Data?.StreamCurrent is bool streamCurrent)
                return AgentHeartbeatResult.Success(streamCurrent: streamCurrent);
            return AgentHeartbeatResult.Failed(AgentHeartbeatFailure.UnexpectedResponse);
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            return AgentHeartbeatResult.Failed(AgentHeartbeatFailure.RequestTimedOut);
        }
        catch (HttpRequestException)
        {
            return AgentHeartbeatResult.Failed(AgentHeartbeatFailure.BackendUnavailable);
        }
        catch (JsonException)
        {
            return AgentHeartbeatResult.Failed(AgentHeartbeatFailure.UnexpectedResponse);
        }
    }

    private sealed record HeartbeatEnvelope(HeartbeatData? Data);
    private sealed record HeartbeatData(Guid? StreamId, bool? StreamCurrent);
}
