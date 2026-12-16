using System.Text.Json.Serialization;

namespace Guardian.Agent.Models;

[JsonConverter(typeof(JsonStringEnumConverter<TelemetryCategory>))]
public enum TelemetryCategory { PROCESS, FILE, NETWORK, WINDOWS_SECURITY }

[JsonConverter(typeof(JsonStringEnumConverter<TelemetryEventType>))]
public enum TelemetryEventType
{
    PROCESS_STARTED,
    PROCESS_TERMINATED,
    FILE_CREATED,
    FILE_MODIFIED,
    FILE_DELETED,
    FILE_RENAMED,
    NETWORK_CONNECTION_OBSERVED,
    SECURITY_EVENT_OBSERVED,
}

public sealed record TelemetryEnvelope<TPayload>(
    Guid EventId, int SchemaVersion, TelemetryCategory Category,
    TelemetryEventType EventType, string Source, DateTime OccurredAt, TPayload Payload);

public sealed record FileEventPayload(string Path, string FileName, string Extension, long? FileSizeBytes, string? PreviousPath);

public sealed record WindowsSecurityEventPayload(string Channel, string Provider, int EventId, string? RecordId,
    byte EventVersion, int ProcessId, string ProcessName, int? ParentProcessId, string? ParentProcessName)
{
    public DateTime ObservedAt { get; init; }
}

public sealed record NetworkEventPayload(string LocalAddress, int LocalPort, string? RemoteAddress, int? RemotePort,
    string Protocol, string? Direction, int? ProcessId, string ObservationKind, string? State, string? ProcessName,
    string AddressFamily);

internal static class TelemetryMapping
{
    public static TelemetryEnvelope<WindowsSecurityEventPayload> FromWindowsSecurity(DateTimeOffset occurred,
        DateTimeOffset observed, WindowsSecurityEventPayload payload) =>
        new(Guid.NewGuid(), 1, TelemetryCategory.WINDOWS_SECURITY, TelemetryEventType.SECURITY_EVENT_OBSERVED,
            "windows.eventlog.security", WireTime(occurred), payload with { ObservedAt = WireTime(observed) });
    public static TelemetryEnvelope<NetworkEventPayload> FromNetwork(DateTimeOffset timestamp, NetworkEventPayload payload) =>
        new(Guid.NewGuid(), 1, TelemetryCategory.NETWORK, TelemetryEventType.NETWORK_CONNECTION_OBSERVED,
            "windows.network", WireTime(timestamp), payload);

    public static TelemetryEnvelope<ProcessEventPayload> FromProcess(ProcessTelemetryEvent item) =>
        new(item.ProducerEventId, 1, TelemetryCategory.PROCESS, item.EventType switch
        {
            ProcessEventType.Started => TelemetryEventType.PROCESS_STARTED,
            ProcessEventType.Terminated => TelemetryEventType.PROCESS_TERMINATED,
            _ => throw new ArgumentOutOfRangeException(nameof(item)),
        }, item.Source switch
        {
            ProcessTelemetrySource.Wmi => "windows.wmi",
            ProcessTelemetrySource.Snapshot => "windows.process_snapshot",
            _ => throw new ArgumentOutOfRangeException(nameof(item)),
        }, WireTime(item.Timestamp), new(item.ProcessId, item.ProcessName, item.ExecutablePath, item.ParentProcessId,
            item.ParentProcessName, item.CommandLine, item.Username));

    public static TelemetryEnvelope<FileEventPayload> FromFile(FileTelemetryEvent item) =>
        new(item.ProducerEventId, 1, TelemetryCategory.FILE, item.EventType switch
        {
            FileEventType.Created => TelemetryEventType.FILE_CREATED,
            FileEventType.Modified => TelemetryEventType.FILE_MODIFIED,
            FileEventType.Deleted => TelemetryEventType.FILE_DELETED,
            FileEventType.Renamed => TelemetryEventType.FILE_RENAMED,
            _ => throw new ArgumentOutOfRangeException(nameof(item)),
        }, "windows.filesystemwatcher", WireTime(item.Timestamp),
            new(item.FullPath, item.FileName, item.Extension, item.FileSizeBytes, item.PreviousPath));

    private static DateTime WireTime(DateTimeOffset timestamp) =>
        new(timestamp.UtcTicks - timestamp.UtcTicks % TimeSpan.TicksPerMillisecond, DateTimeKind.Utc);
}
