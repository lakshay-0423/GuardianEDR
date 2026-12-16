using System.Diagnostics.Eventing.Reader;
using Guardian.Agent.Configuration;
using Guardian.Agent.Models;
using Microsoft.Extensions.Options;

namespace Guardian.Agent.Services;

internal interface IWindowsSecuritySink
{
    void Publish(TelemetryEnvelope<WindowsSecurityEventPayload> observation);
}

internal sealed class WindowsSecuritySubmissionSink(ITelemetrySubmission submission, IOptions<SecurityMonitoringOptions> options,
    ILogger<WindowsSecuritySubmissionSink> logger) : IWindowsSecuritySink
{
    public void Publish(TelemetryEnvelope<WindowsSecurityEventPayload> observation)
    {
        var fixture = options.Value.FixtureProcessName;
        if (fixture is not null && !string.Equals(fixture, observation.Payload.ProcessName, StringComparison.OrdinalIgnoreCase))
            return;
        logger.LogDebug("Security observation {EventId} for Windows event {WindowsEventId} version {Version}",
            observation.EventId, observation.Payload.EventId, observation.Payload.EventVersion);
        submission.TrySubmit(observation);
    }
}

internal sealed class WindowsSecuritySubscription(IWindowsSecuritySink sink, ILogger<WindowsSecuritySubscription> logger,
    TimeProvider clock)
{
    internal static EventLogQuery CreateQuery() =>
        new(SecurityEventParser.Channel, PathType.LogName, SecurityEventParser.Query);

    internal static string Classify(Exception error) => error switch
    {
        UnauthorizedAccessException => "AccessDenied",
        EventLogNotFoundException => "ChannelUnavailable",
        EventLogException => "EventLogFailure",
        _ => "UnexpectedProviderFailure",
    };

    internal async Task RunAsync(Action started, CancellationToken cancellation)
    {
        cancellation.ThrowIfCancellationRequested();
        using var watcher = new EventLogWatcher(CreateQuery(), bookmark: null, readExistingEvents: false);
        var failure = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var gate = new object();
        var stopped = false;
        var rejected = 0L;
        var overload = 0L;

        void OnRecord(object? sender, EventRecordWrittenEventArgs args)
        {
            using var record = args.EventRecord;
            if (args.EventException is { } error)
            {
                failure.TrySetException(error);
                return;
            }
            if (record is null || cancellation.IsCancellationRequested) return;
            if (!Monitor.TryEnter(gate))
            {
                Interlocked.Increment(ref overload);
                return;
            }
            try
            {
                if (stopped || cancellation.IsCancellationRequested) return;
                var observed = clock.GetUtcNow();
                var payload = SecurityEventParser.Parse(record.LogName, record.ProviderName, record.Id,
                    record.Version, record.RecordId, record.ToXml());
                if (payload is not null && record.TimeCreated is DateTime occurred)
                    sink.Publish(TelemetryMapping.FromWindowsSecurity(occurred.ToUniversalTime(), observed, payload));
                else if (++rejected == 1)
                    logger.LogWarning("Rejected an unsupported or malformed Windows Security event.");
            }
            catch (Exception exception) when (exception is EventLogException or UnauthorizedAccessException)
            {
                if (++rejected == 1)
                    logger.LogWarning("Could not read a Windows Security event ({Failure}).", Classify(exception));
            }
            finally { Monitor.Exit(gate); }
        }

        watcher.EventRecordWritten += OnRecord;
        try
        {
            watcher.Enabled = true;
            started();
            await failure.Task.WaitAsync(cancellation);
        }
        finally
        {
            lock (gate) stopped = true;
            watcher.EventRecordWritten -= OnRecord;
            logger.LogDebug("Security subscription stopped. Rejected {Rejected}, busy drops {BusyDrops}.", rejected, overload);
        }
    }
}

internal sealed class WindowsSecurityHostedService(IOptions<SecurityMonitoringOptions> options,
    WindowsSecuritySubscription subscription, ILogger<WindowsSecurityHostedService> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (!options.Value.Enabled) return;
        await Task.Yield();
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                await subscription.RunAsync(() => logger.LogInformation(
                    "Windows Security subscription active for event 4688. Matching events depend on audit policy."), stoppingToken);
            }
            catch (Exception error) when (error is EventLogException or UnauthorizedAccessException)
            {
                logger.LogWarning("Windows Security subscription unavailable ({Failure}). Retrying in one minute.",
                    WindowsSecuritySubscription.Classify(error));
            }
            await Task.Delay(TimeSpan.FromMinutes(1), stoppingToken);
        }
    }
}
