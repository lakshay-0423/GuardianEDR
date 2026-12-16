using System.Diagnostics;
using System.Diagnostics.Eventing.Reader;
using System.Security.Principal;
using System.Text.Json;
using System.Text.Json.Nodes;
using Guardian.Agent.Models;
using Guardian.Agent.Services;
using Guardian.Agent.Configuration;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;

internal static class SecurityCollectorChecks
{
    private const string Xml = """
        <Event xmlns="http://schemas.microsoft.com/win/2004/08/events/event"><EventData>
          <Data Name="NewProcessId">0x2a</Data>
          <Data Name="NewProcessName">C:\test\fixture.exe</Data>
          <Data Name="ProcessId">0xc</Data>
          <Data Name="ParentProcessName">C:\test\fixture-parent.exe</Data>
          <Data Name="CommandLine">synthetic marker intentionally excluded</Data>
        </EventData></Event>
        """;

    public static async Task UnitAsync()
    {
        static WindowsSecurityEventPayload? Parse(string xml, byte version = 2, int eventId = 4688, long? recordId = 123) =>
            SecurityEventParser.Parse("Security", "Microsoft-Windows-Security-Auditing", eventId, version, recordId, xml);
        var valid = Parse(Xml) ?? throw new InvalidOperationException("Synthetic version 2 was rejected.");
        Require(valid.ProcessId == 42 && valid.ParentProcessId == 12 && valid.ParentProcessName == "fixture-parent.exe",
            "Named field or hexadecimal PID mapping failed.");
        foreach (var version in new byte[] { 0, 1 })
            Require(Parse(Xml, version) is { ParentProcessName: null, ProcessId: 42 }, "Historical version handling failed.");
        Require(Parse(Xml, recordId: null) is { RecordId: null }, "Missing record ID should remain null.");
        Require(Parse(Xml.Replace("0xc</Data>", "missing</Data>")) is { ParentProcessId: null }, "Optional PID must remain null.");
        Require(Parse(Xml, 3) is null && Parse(Xml, eventId: 4624) is null && Parse(Xml.Replace("0x2a", "0xFFFFFFFF")) is null,
            "Unsupported event identity or invalid required PID was accepted.");
        Require(Parse(Xml.Replace("fixture.exe", new string('x', 256))) is null &&
            Parse(new string(' ', 65537)) is null && Parse("<Event>") is null &&
            Parse("<!DOCTYPE Event [<!ENTITY e SYSTEM 'file:///fixture'>]>" + Xml) is null,
            "Malformed or unbounded input was accepted.");
        Require(WindowsSecuritySubscription.Classify(new UnauthorizedAccessException()) == "AccessDenied"
            && WindowsSecuritySubscription.Classify(new EventLogNotFoundException()) == "ChannelUnavailable", "Incorrect failure category.");
        Require(SecurityEventParser.Query.Contains("EventID=4688") && SecurityEventParser.Query.Contains(SecurityEventParser.Provider),
            "Query must be restricted to the supported event and provider.");
        var timestamp = new DateTimeOffset(2025, 1, 2, 8, 34, 5, 123, TimeSpan.FromHours(5.5)).AddTicks(4567);
        var envelope = TelemetryMapping.FromWindowsSecurity(timestamp, timestamp.AddSeconds(1), valid);
        var json = JsonSerializer.SerializeToNode(envelope, new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
        Require(json["eventId"]!.GetValue<Guid>() == envelope.EventId && envelope.EventId != Guid.Empty &&
            envelope.EventId != TelemetryMapping.FromWindowsSecurity(timestamp, timestamp.AddSeconds(1), valid).EventId,
            "Producer identities failed.");
        var shared = JsonNode.Parse(await File.ReadAllTextAsync(Path.Combine(AppContext.BaseDirectory, "telemetry-v1.json")))!["security"]!;
        json["eventId"] = shared["eventId"]!.DeepClone();
        Require(JsonNode.DeepEquals(json, shared), "The Security wire JSON differs from the shared fixture.");
        var submission = new Submission();
        var sink = new WindowsSecuritySubmissionSink(submission,
            Options.Create(new SecurityMonitoringOptions { FixtureProcessName = "fixture.exe" }),
            NullLogger<WindowsSecuritySubmissionSink>.Instance);
        sink.Publish(envelope with { Payload = valid with { ProcessName = "unrelated.exe" } });
        sink.Publish(envelope);
        Require(submission.EventIds.SequenceEqual([envelope.EventId]), "Shared submission lost identity or admitted an unrelated fixture.");
        using var stopped = new CancellationTokenSource();
        stopped.Cancel();
        try
        {
            await new WindowsSecuritySubscription(new Capture("fixture.exe"), NullLogger<WindowsSecuritySubscription>.Instance,
                TimeProvider.System).RunAsync(() => throw new InvalidOperationException("Started after cancellation."), stopped.Token);
            throw new InvalidOperationException("Cancellation was ignored.");
        }
        catch (OperationCanceledException) { }
    }

    public static async Task RuntimeAsync()
    {
        using var identity = WindowsIdentity.GetCurrent();
        var administrator = new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator);
        Console.WriteLine($"Windows {Environment.OSVersion.Version}, .NET {Environment.Version}, administrator token {administrator}.");
        await ReportAuditPolicyAsync();
        try
        {
            var query = WindowsSecuritySubscription.CreateQuery();
            query.ReverseDirection = true;
            using var reader = new EventLogReader(query, null);
            using var record = reader.ReadEvent(TimeSpan.FromSeconds(3));
            Console.WriteLine(record is null ? "Security query readable. No historical matching record." :
                $"Security query readable. Historical metadata only: {record.ProviderName}, event {record.Id}, version {record.Version}.");
        }
        catch (Exception error) when (error is UnauthorizedAccessException or EventLogException)
        {
            throw new InvalidOperationException($"Security query unavailable ({WindowsSecuritySubscription.Classify(error)}).");
        }

        var image = "guardian-security-fixture-" + Guid.NewGuid().ToString("N") + ".exe";
        var fixturePath = Path.Combine(Path.GetTempPath(), image);
        File.Copy(Path.Combine(Environment.SystemDirectory, "cmd.exe"), fixturePath);
        try
        {
            using var process = Process.GetCurrentProcess();
            var cpu = process.TotalProcessorTime;
            var timer = Stopwatch.StartNew();
            using var shutdown = new CancellationTokenSource(TimeSpan.FromSeconds(20));
            using var logs = LoggerFactory.Create(builder => builder.AddSimpleConsole().SetMinimumLevel(LogLevel.Debug));
            var sink = new Capture(image);
            var subscription = new WindowsSecuritySubscription(sink, logs.CreateLogger<WindowsSecuritySubscription>(), TimeProvider.System);
            var listening = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var run = subscription.RunAsync(() => listening.SetResult(), shutdown.Token);
            try
            {
                await Task.WhenAny(run, listening.Task);
                if (run.IsCompleted) await run;
                Console.WriteLine("Live Security subscription active for event 4688.");
                using var fixture = Process.Start(new ProcessStartInfo(fixturePath, "/d /c exit 0")
                    { UseShellExecute = false, CreateNoWindow = true })!;
                await fixture.WaitForExitAsync(shutdown.Token);
                Require(fixture.ExitCode == 0, "Fixture process did not exit normally.");
                TelemetryEnvelope<WindowsSecurityEventPayload> observed;
                try { observed = await sink.Expected.Task.WaitAsync(shutdown.Token); }
                catch (OperationCanceledException)
                {
                    ReportFixtureRecord(image);
                    throw new InvalidOperationException("No controlled live 4688 reached the sink.");
                }
                Require(observed.Category == TelemetryCategory.WINDOWS_SECURITY && observed.Source == "windows.eventlog.security"
                    && observed.SchemaVersion == 1 && observed.EventId != Guid.Empty
                    && observed.EventType == TelemetryEventType.SECURITY_EVENT_OBSERVED
                    && observed.Payload.EventId == 4688 && observed.Payload.ProcessId == fixture.Id
                    && observed.Payload.RecordId is not null && observed.OccurredAt.Kind == DateTimeKind.Utc
                    && observed.Payload.ObservedAt >= observed.OccurredAt, "Live normalized metadata did not match the controlled fixture.");
                process.Refresh();
                Console.WriteLine($"Live events {sink.Matches}, fixture PID {fixture.Id}, event ID 4688, version {observed.Payload.EventVersion}, " +
                    $"record ID {observed.Payload.RecordId}, UTC occurrence validated, normalized local sink receipt confirmed. " +
                    $"Delay {(observed.Payload.ObservedAt - observed.OccurredAt).TotalMilliseconds:F0} ms, fixture {timer.ElapsedMilliseconds} ms, " +
                    $"CPU {(process.TotalProcessorTime - cpu).TotalMilliseconds:F0} ms, working set {process.WorkingSet64 / 1024} KiB, " +
                    $"private {process.PrivateMemorySize64 / 1024} KiB, handles {process.HandleCount}, threads {process.Threads.Count}.");
            }
            finally
            {
                await shutdown.CancelAsync();
                try { await run; }
                catch (OperationCanceledException) when (shutdown.IsCancellationRequested) { }
                Console.WriteLine("Live subscription stopped.");
            }
        }
        finally { File.Delete(fixturePath); }
    }

    private static async Task ReportAuditPolicyAsync()
    {
        using var query = Process.Start(new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "auditpol.exe"))
        {
            ArgumentList = { "/get", "/subcategory:{0CCE922B-69AE-11D9-BED3-505054503030}" },
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true,
        })!;
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var output = query.StandardOutput.ReadToEndAsync(timeout.Token);
        await query.WaitForExitAsync(timeout.Token);
        var policy = await output;
        Console.WriteLine(query.ExitCode != 0 ? $"Read-only Audit Process Creation query unavailable (exit {query.ExitCode})."
            : policy.Contains("No Auditing", StringComparison.OrdinalIgnoreCase) ? "Audit Process Creation policy reports No Auditing."
            : policy.Contains("Success", StringComparison.OrdinalIgnoreCase) ? "Audit Process Creation policy reports Success enabled."
            : "Audit Process Creation policy read successfully, Success status unrecognized.");
    }

    private static void ReportFixtureRecord(string image)
    {
        var query = WindowsSecuritySubscription.CreateQuery();
        query.ReverseDirection = true;
        using var reader = new EventLogReader(query);
        for (var index = 0; index < 32; index++)
        {
            using var record = reader.ReadEvent(TimeSpan.FromSeconds(1));
            if (record is null) break;
            var xml = record.ToXml();
            if (!xml.Contains(image, StringComparison.OrdinalIgnoreCase)) continue;
            var parsed = SecurityEventParser.Parse(record.LogName, record.ProviderName, record.Id, record.Version, record.RecordId, xml);
            Console.WriteLine($"Controlled fixture found in recent historical records. Parser accepted: {parsed is not null}, " +
                $"channel matched: {record.LogName == SecurityEventParser.Channel}, version: {record.Version}.");
            return;
        }
        Console.WriteLine("Controlled fixture absent from the 32 most recent matching historical records.");
    }

    private static void Require(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException(message);
    }

    private sealed class Capture(string image) : IWindowsSecuritySink
    {
        internal TaskCompletionSource<TelemetryEnvelope<WindowsSecurityEventPayload>> Expected { get; } =
            new(TaskCreationOptions.RunContinuationsAsynchronously);
        internal int Matches;
        public void Publish(TelemetryEnvelope<WindowsSecurityEventPayload> observation)
        {
            if (!string.Equals(image, observation.Payload.ProcessName, StringComparison.OrdinalIgnoreCase)) return;
            Interlocked.Increment(ref Matches);
            Expected.TrySetResult(observation);
        }
    }

    private sealed class Submission : ITelemetrySubmission
    {
        internal List<Guid> EventIds { get; } = [];

        public bool TrySubmit<T>(TelemetryEnvelope<T> envelope)
        {
            EventIds.Add(envelope.EventId);
            return true;
        }
    }
}
