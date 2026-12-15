using System.Net;
using System.Net.Http.Headers;
using System.Text.Json;
using Guardian.Agent.Models;
using Guardian.Agent.Services;

namespace Guardian.Agent.Communication;

internal sealed class TelemetryBatchClient(HttpClient client, TimeProvider clock)
{
    internal sealed record Ack(int Index, Guid EventId, string Status, string? Reason);
    internal sealed record Result(IReadOnlyList<Ack>? Acknowledgments = null, bool AuthenticationRejected = false,
        bool AuthorizationDenied = false, TimeSpan? RetryAfter = null);

    public async Task<Result> SendAsync(AgentCredentials credentials, IReadOnlyList<DurableTelemetrySpool.Item> items,
        CancellationToken cancellation)
    {
        using var stream = new MemoryStream();
        using (var writer = new Utf8JsonWriter(stream))
        {
            writer.WriteStartObject();
            writer.WriteStartArray("events");
            foreach (var item in items) writer.WriteRawValue(item.Body);
            writer.WriteEndArray();
            writer.WriteEndObject();
        }
        using var request = new HttpRequestMessage(HttpMethod.Post, "api/agent/events/batch")
        {
            Content = new ByteArrayContent(stream.ToArray()),
        };
        request.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", credentials.AgentToken);
        try
        {
            using var response = await client.SendAsync(request, cancellation);
            if (response.StatusCode == HttpStatusCode.Unauthorized) return new(AuthenticationRejected: true);
            if (response.StatusCode == HttpStatusCode.Forbidden) return new(AuthorizationDenied: true);
            var retry = response.Headers.RetryAfter;
            if (!response.IsSuccessStatusCode)
                return new(RetryAfter: retry?.Delta ?? (retry?.Date - clock.GetUtcNow()));
            using var body = JsonDocument.Parse(await response.Content.ReadAsByteArrayAsync(cancellation));
            return new(ParseAcknowledgments(body.RootElement, items));
        }
        catch (OperationCanceledException) when (!cancellation.IsCancellationRequested) { return new(); }
        catch (HttpRequestException) { return new(); }
        catch (JsonException) { return new(); }
    }

    internal static IReadOnlyList<Ack>? ParseAcknowledgments(JsonElement body, IReadOnlyList<DurableTelemetrySpool.Item> items)
    {
        if (body.ValueKind != JsonValueKind.Object || !body.TryGetProperty("success", out var success) ||
            success.ValueKind != JsonValueKind.True || !body.TryGetProperty("data", out var data) ||
            data.ValueKind != JsonValueKind.Object || !data.TryGetProperty("results", out var results) ||
            results.ValueKind != JsonValueKind.Array || results.GetArrayLength() > items.Count)
            return null;
        var seen = new HashSet<int>();
        var parsed = new List<Ack>();
        foreach (var entry in results.EnumerateArray())
        {
            if (entry.ValueKind != JsonValueKind.Object || !entry.TryGetProperty("index", out var idx) ||
                idx.ValueKind != JsonValueKind.Number || !idx.TryGetInt32(out var index) || index < 0 ||
                index >= items.Count || !seen.Add(index) || !entry.TryGetProperty("eventId", out var uuid) ||
                uuid.ValueKind != JsonValueKind.String || !uuid.TryGetGuid(out var id) || id != items[index].Id ||
                !entry.TryGetProperty("status", out var state) || state.ValueKind != JsonValueKind.String)
                return null;
            var status = state.GetString();
            var reason = entry.TryGetProperty("reason", out var value) && value.ValueKind == JsonValueKind.String
                ? value.GetString() : null;
            if (status is not ("accepted" or "duplicate" or "rejected" or "retry") ||
                (status == "rejected" && reason is not ("INVALID_EVENT" or "EVENT_TOO_LARGE" or "IDENTITY_CONFLICT")))
                return null;
            parsed.Add(new Ack(index, id, status, reason));
        }
        return parsed;
    }
}
