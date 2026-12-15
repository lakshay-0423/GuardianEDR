using Guardian.Agent.Models;

namespace Guardian.Agent.Services;

internal sealed class CompositeProcessTelemetrySink(
    StructuredProcessTelemetryLogger telemetryLogger,
    ITelemetrySubmission submission) : IProcessTelemetrySink
{
    private readonly StructuredProcessTelemetryLogger _telemetryLogger = telemetryLogger;

    public void Handle(ProcessTelemetryEvent processEvent)
    {
        _telemetryLogger.Handle(processEvent);
        submission.TrySubmit(TelemetryMapping.FromProcess(processEvent));
    }
}
