using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;
using Guardian.Agent.Communication;
using Guardian.Agent.Models;

internal static class TelemetryChecks
{
    public static async Task RunAsync()
    {
        var fixture = JsonNode.Parse(await File.ReadAllTextAsync(Path.Combine(AppContext.BaseDirectory, "telemetry-v1.json")))!;
        var timestamp = new DateTimeOffset(2025, 1, 2, 8, 34, 5, 123, TimeSpan.FromHours(5.5)).AddTicks(4567);
        var observation = new ProcessTelemetryEvent(ProcessEventType.Started, 42, "fixture.exe", null, 12,
            null, "fixture.exe --synthetic", null, timestamp) { Source = ProcessTelemetrySource.Snapshot };
        var next = new ProcessTelemetryEvent(ProcessEventType.Started, 42, "fixture.exe", null, 12,
            null, "fixture.exe --synthetic", null, timestamp);
        Require(observation.ProducerEventId != Guid.Empty && observation.ProducerEventId != next.ProducerEventId,
            "Independent observations must have independent identities.");
        observation = observation with { ProducerEventId = fixture["process"]!["eventId"]!.GetValue<Guid>() };
        var credentials = FixtureCredentials.Create();
        var refreshed = credentials with { AgentToken = "synthetic.renewed.telemetry" };
        var tokens = new[] { credentials.AgentToken, refreshed.AgentToken, refreshed.AgentToken };
        var calls = 0;
        using var http = new HttpClient(new FixtureExchangeHandler(async (request, cancellationToken) =>
        {
            var phase = calls++;
            Require(request.Headers.Authorization?.Parameter == tokens[phase], "The send did not use the supplied credential.");
            var body = JsonNode.Parse(await request.Content!.ReadAsStringAsync(cancellationToken));
            Require(JsonNode.DeepEquals(body, fixture["process"]), "The process wire JSON differs from the shared fixture.");
            return new HttpResponseMessage(phase switch
            {
                0 => HttpStatusCode.ServiceUnavailable,
                1 => HttpStatusCode.OK,
                _ => HttpStatusCode.Conflict,
            });
        })) { BaseAddress = new Uri("https://fixture.example.test") };
        var client = new AgentEventClient(http);
        Require((await client.SendAsync(credentials, observation, default)).Failure == AgentEventTransmissionFailure.BackendUnavailable,
            "An unavailable backend should permit retry.");
        Require((await client.SendAsync(refreshed, observation, default)).Succeeded, "A duplicate acknowledgment should succeed.");
        Require((await client.SendAsync(refreshed, observation, default)).Failure == AgentEventTransmissionFailure.InvalidPayload,
            "A conflicting identity should stop retrying that event.");
        var file = new FileTelemetryEvent(FileEventType.Renamed, "C:/fixture/new.txt", "new.txt", ".txt",
            timestamp, 20, "C:/fixture/old.txt");
        var serialized = JsonSerializer.SerializeToNode(TelemetryMapping.FromFile(file), new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
        Require(serialized["eventId"]!.GetValue<Guid>() == file.ProducerEventId, "File mapping lost the original ID.");
        serialized["eventId"] = fixture["file"]!["eventId"]!.DeepClone();
        Require(JsonNode.DeepEquals(serialized, fixture["file"]), "The file wire JSON differs from the shared fixture.");
        var network = TelemetryMapping.FromNetwork(timestamp,
            new("fe80::1%12", 5353, null, null, "UDP", null, 42, "UDP_ENDPOINT", null, null, "IPv6"));
        serialized = JsonSerializer.SerializeToNode(network, new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
        Require(serialized["eventId"]!.GetValue<Guid>() == network.EventId && network.EventId != Guid.Empty,
            "Network serialization lost the producer ID.");
        serialized["eventId"] = fixture["network"]!["eventId"]!.DeepClone();
        Require(JsonNode.DeepEquals(serialized, fixture["network"]), "The network wire JSON differs from the shared fixture.");
    }

    private static void Require(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException(message);
    }
}
