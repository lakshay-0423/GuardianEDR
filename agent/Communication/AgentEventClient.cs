using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using Guardian.Agent.Models;

namespace Guardian.Agent.Communication;

public sealed class AgentEventClient(HttpClient httpClient) : IAgentEventClient
{
    private const string EventIngestionPath = "api/agent/events";

    public async Task<AgentEventTransmissionResult> SendAsync(
        AgentCredentials credentials,
        ProcessTelemetryEvent processEvent,
        CancellationToken cancellationToken)
    {
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, EventIngestionPath)
            {
                Content = JsonContent.Create(TelemetryMapping.FromProcess(processEvent)),
            };
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", credentials.AgentToken);

            using var response = await httpClient.SendAsync(request, cancellationToken);

            if (response.StatusCode == HttpStatusCode.Forbidden)
                return AgentEventTransmissionResult.Failed(AgentEventTransmissionFailure.AuthorizationDenied);
            if (response.StatusCode == HttpStatusCode.TooManyRequests)
                return AgentEventTransmissionResult.Failed(AgentEventTransmissionFailure.RateLimited);
            if ((int)response.StatusCode >= 500)
                return AgentEventTransmissionResult.Failed(AgentEventTransmissionFailure.BackendUnavailable);
            if (response.StatusCode == HttpStatusCode.Unauthorized)
            {
                return AgentEventTransmissionResult.Failed(AgentEventTransmissionFailure.AuthenticationRejected);
            }

            if (response.StatusCode is HttpStatusCode.BadRequest or HttpStatusCode.Conflict)
            {
                return AgentEventTransmissionResult.Failed(AgentEventTransmissionFailure.InvalidPayload);
            }

            return response.IsSuccessStatusCode
                ? AgentEventTransmissionResult.Success()
                : AgentEventTransmissionResult.Failed(AgentEventTransmissionFailure.UnexpectedResponse);
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            return AgentEventTransmissionResult.Failed(AgentEventTransmissionFailure.RequestTimedOut);
        }
        catch (HttpRequestException)
        {
            return AgentEventTransmissionResult.Failed(AgentEventTransmissionFailure.BackendUnavailable);
        }
    }

}
