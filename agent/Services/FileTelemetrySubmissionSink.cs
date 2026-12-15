using Guardian.Agent.Models;

namespace Guardian.Agent.Services;

internal sealed class FileTelemetrySubmissionSink(StructuredFileTelemetryLogger logger, ITelemetrySubmission submission) : IFileTelemetrySink
{
    public void Handle(FileTelemetryEvent observation)
    {
        logger.Handle(observation);
        // The shared submission service reports rejected admissions and subsequent storage failures.
        submission.TrySubmit(TelemetryMapping.FromFile(observation));
    }
}
