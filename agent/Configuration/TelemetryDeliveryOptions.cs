using System.ComponentModel.DataAnnotations;

namespace Guardian.Agent.Configuration;

internal sealed class TelemetryDeliveryOptions
{
    [Range(1, 4096)] public int MemoryCapacity { get; init; } = 128;
    [Range(1, 20000)] public int MaximumEvents { get; init; } = 2048;
    [Range(262144, 536870912)] public long MaximumProtectedBytes { get; init; } = 32 * 1024 * 1024;
    [Range(1, 100)] public int BatchSize { get; init; } = 50;
    [Range(262157, 786432)] public int BatchBytes { get; init; } = 524288;
    [Range(1, 30)] public int FlushSeconds { get; init; } = 2;
    [Range(2, 300)] public int MaximumRetrySeconds { get; init; } = 60;
    [Range(1, 720)] public int RetentionHours { get; init; } = 72;
}
