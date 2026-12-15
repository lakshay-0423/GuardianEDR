using Guardian.Agent.Models;

namespace Guardian.Agent.Services;

public sealed class StructuredFileTelemetryLogger(
    ILogger<StructuredFileTelemetryLogger> logger) : IFileTelemetrySink
{
    private readonly ILogger<StructuredFileTelemetryLogger> _logger = logger;

    public void Handle(FileTelemetryEvent fileEvent)
    {
        _logger.LogDebug(
            "File telemetry collected. EventType: {EventType}; HasSize: {HasSize}",
            fileEvent.EventType,
            fileEvent.FileSizeBytes.HasValue);
    }
}
