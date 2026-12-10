using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using Guardian.Agent.Models;

namespace Guardian.Agent.Communication;

public sealed class AgentHeartbeatClient(HttpClient httpClient) : IAgentHeartbeatClient
{
    private const string HeartbeatPath = "api/agent/heartbeat";

    public async Task<AgentHeartbeatResult> SendAsync(
        AgentCredentials credentials,
        HeartbeatMetrics metrics,
        CancellationToken cancellationToken)
    {
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, HeartbeatPath)
            {
                Content = JsonContent.Create(new AgentHeartbeatRequest(
                    metrics.CpuUsage,
                    metrics.MemoryUsage,
                    DateTimeOffset.UtcNow)),
            };
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", credentials.AgentToken);

            using var response = await httpClient.SendAsync(request, cancellationToken);

            if (response.StatusCode == HttpStatusCode.Forbidden)
                return AgentHeartbeatResult.Failed(AgentHeartbeatFailure.AuthorizationDenied);
            if (response.StatusCode == HttpStatusCode.TooManyRequests)
                return AgentHeartbeatResult.Failed(AgentHeartbeatFailure.RateLimited);
            if ((int)response.StatusCode >= 500)
                return AgentHeartbeatResult.Failed(AgentHeartbeatFailure.BackendUnavailable);
            if (response.StatusCode == HttpStatusCode.Unauthorized)
            {
                return AgentHeartbeatResult.Failed(AgentHeartbeatFailure.AuthenticationRejected);
            }

            return response.IsSuccessStatusCode
                ? AgentHeartbeatResult.Success()
                : AgentHeartbeatResult.Failed(AgentHeartbeatFailure.UnexpectedResponse);
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            return AgentHeartbeatResult.Failed(AgentHeartbeatFailure.RequestTimedOut);
        }
        catch (HttpRequestException)
        {
            return AgentHeartbeatResult.Failed(AgentHeartbeatFailure.BackendUnavailable);
        }
    }
}
