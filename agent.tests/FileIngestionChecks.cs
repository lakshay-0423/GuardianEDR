using System.Text.Json;
using Guardian.Agent.Models;
using Guardian.Agent.Services;
using Microsoft.Extensions.Logging.Abstractions;

internal static class FileIngestionChecks
{
    public static Task RunAsync()
    {
        using var directory = new TestDirectory();
        var state = Directory.CreateDirectory(Path.Combine(directory.Path, "agent-state")).FullName;
        var spool = Directory.CreateDirectory(Path.Combine(state, "telemetry")).FullName;
        var sibling = Directory.CreateDirectory(Path.Combine(directory.Path, "agent-state-fixture")).FullName;
        var exclusions = new FileTelemetryExclusions(state);
        Require(exclusions.Contains(state) && exclusions.Contains(Path.Combine(spool, "record.evt")) &&
            exclusions.Contains(Path.Combine(state, "agent-credentials.dat")), "Owned storage was not excluded.");
        Require(!exclusions.Contains(Path.Combine(sibling, "fixture.txt")), "A sibling prefix was incorrectly excluded.");
        Require(exclusions.Contains(Path.Combine(sibling, "..", "agent-state", "telemetry", "removed.evt")),
            "Canonicalization lost an internal path.");

        var submission = new CaptureSubmission();
        var sink = new FileTelemetrySubmissionSink(new StructuredFileTelemetryLogger(
            NullLogger<StructuredFileTelemetryLogger>.Instance), submission);
        foreach (var type in Enum.GetValues<FileEventType>())
        {
            var previous = type == FileEventType.Renamed ? Path.Combine(sibling, "old.txt") : null;
            var observation = new FileTelemetryEvent(type, Path.Combine(sibling, "fixture.txt"), "fixture.txt", ".txt",
                new DateTimeOffset(2025, 1, 2, 3, 4, 5, TimeSpan.FromHours(5.5)),
                type == FileEventType.Deleted ? null : 5, previous);
            sink.Handle(observation);
            var wire = submission.Records.Last();
            Require(wire.GetProperty("eventId").GetGuid() == observation.ProducerEventId &&
                wire.GetProperty("category").GetString() == "FILE" &&
                wire.GetProperty("source").GetString() == "windows.filesystemwatcher" &&
                wire.GetProperty("eventType").GetString() == $"FILE_{type.ToString().ToUpperInvariant()}" &&
                wire.GetProperty("occurredAt").GetString() == "2025-01-01T21:34:05Z", "File envelope metadata mismatch.");
            var payload = wire.GetProperty("payload");
            Require(payload.GetProperty("path").GetString() == observation.FullPath &&
                payload.GetProperty("previousPath").GetString() == previous &&
                (type != FileEventType.Deleted || payload.GetProperty("fileSizeBytes").ValueKind == JsonValueKind.Null),
                "File payload lost path or nullable metadata.");
        }
        Require(submission.Records.Select(item => item.GetProperty("eventId").GetGuid()).Distinct().Count() == 4,
            "Separate observations share a producer ID.");
        return Task.CompletedTask;
    }

    private static void Require(bool value, string message)
    {
        if (!value) throw new InvalidOperationException(message);
    }

    private sealed class CaptureSubmission : ITelemetrySubmission
    {
        public List<JsonElement> Records { get; } = [];
        public bool TrySubmit<T>(TelemetryEnvelope<T> envelope)
        {
            Records.Add(JsonSerializer.SerializeToElement(envelope, new JsonSerializerOptions(JsonSerializerDefaults.Web)));
            return true;
        }
    }
}
