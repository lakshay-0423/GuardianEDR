using System.Collections.Concurrent;
using System.Diagnostics;
using System.Management;
using System.Text.Json;
using Guardian.Agent.Configuration;
using Guardian.Agent.Models;
using Guardian.Agent.Services;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;

internal static class ProcessCollectorChecks
{
    public static async Task QueueAsync()
    {
        var logger = new QueueLogger();
        var buffer = new ProcessEventBuffer(logger, Options.Create(new ProcessEventTransmissionOptions { QueueCapacity = 2 }));
        for (var id = 1; id <= 3; id++)
            buffer.Handle(new ProcessTelemetryEvent(ProcessEventType.Started, id, "fixture", null,
                null, null, null, null, DateTimeOffset.UtcNow));
        buffer.Complete();
        var observed = new List<int>();
        await foreach (var item in buffer.ReadAllAsync(default)) observed.Add(item.ProcessId);
        if (!observed.SequenceEqual(new[] { 1, 2 }) || logger.Drops != 1)
            throw new InvalidOperationException("The bounded queue did not report and drop the newest event.");

        var idle = new ProcessEventBuffer(logger, Options.Create(new ProcessEventTransmissionOptions { QueueCapacity = 2 }));
        using var cancellation = new CancellationTokenSource();
        await using var reader = idle.ReadAllAsync(cancellation.Token).GetAsyncEnumerator();
        var pending = reader.MoveNextAsync().AsTask();
        cancellation.Cancel();
        try
        {
            await pending.WaitAsync(TimeSpan.FromSeconds(2));
            throw new InvalidOperationException("The idle reader did not honor cancellation.");
        }
        catch (OperationCanceledException) { }
    }

    public static Task FallbackAsync() => RunAsync(forceFallback: true);
    public static Task WmiAsync() => RunAsync(forceFallback: false);

    public static Task TerminationCorrelationAsync()
    {
        using var monitor = new WmiProcessMonitor(NullLogger<WmiProcessMonitor>.Instance,
            Options.Create(new ProcessMonitoringOptions { ProcessNameFilter = "fixture" }));
        var timestamp = DateTimeOffset.UtcNow.AddSeconds(-1);
        var start = new ProcessTelemetryEvent(ProcessEventType.Started, 42, "Fixture.exe", null, 5,
            null, null, null, timestamp);
        var cache = new ConcurrentDictionary<int, ProcessTelemetryEvent>();
        cache[42] = start;
        if (monitor.ResolveTermination(cache, 42, "unrelated.exe", out var mismatch) is not null ||
            mismatch.Disposition != WmiProcessMonitor.StopDisposition.NameFilterMismatch ||
            mismatch.RawName != "unrelated.exe" || mismatch.NormalizedName != "unrelated" ||
            mismatch.Filter != "fixture" || mismatch.CachedName != start.ProcessName ||
            mismatch.CachedStart != timestamp || mismatch.Published || !cache.ContainsKey(42) ||
            monitor.ResolveTermination(cache, 99, null, out var missing) is not null ||
            missing.Disposition != WmiProcessMonitor.StopDisposition.NoMatchingCachedIdentity ||
            missing.CachedStart is not null)
            throw new InvalidOperationException("Unknown or unrelated process passed the fixture filter.");
        var stop = monitor.ResolveTermination(cache, 42, null, out var correlated);
        if (stop is null || stop.EventType != ProcessEventType.Terminated || stop.ParentProcessId != 5 ||
            stop.ProcessName != start.ProcessName || stop.Timestamp < timestamp || cache.ContainsKey(42) ||
            correlated.Disposition != WmiProcessMonitor.StopDisposition.PublishedWithCache || !correlated.Published)
            throw new InvalidOperationException("Stop with missing name did not preserve the filtered start metadata.");
        var named = monitor.ResolveTermination(cache, 43, "FIXTURE.EXE");
        if (named is null || named.EventType != ProcessEventType.Terminated || named.ParentProcessId is not null)
            throw new InvalidOperationException("Named stop without a cached start did not preserve unavailable metadata.");

        const string longName = "guardiansnapshot355b0990b1aa";
        using var longMonitor = new WmiProcessMonitor(NullLogger<WmiProcessMonitor>.Instance,
            Options.Create(new ProcessMonitoringOptions { ProcessNameFilter = longName }));
        cache[42] = start with { ProcessName = longName + ".exe" };
        const string truncatedName = "guardiansnapsh";
        if (longMonitor.ResolveTermination(cache, 43, truncatedName, out _, timestamp) is not null ||
            longMonitor.ResolveTermination(cache, 42, truncatedName, out _, timestamp.AddTicks(-1)) is not null ||
            longMonitor.ResolveTermination(cache, 42, truncatedName[..^1], out _, timestamp) is not null ||
            longMonitor.ResolveTermination(cache, 42, truncatedName, out _) is not null ||
            !cache.ContainsKey(42))
            throw new InvalidOperationException("An unmatched, stale, or unverified stop was correlated.");
        var truncatedStop = longMonitor.ResolveTermination(cache, 42, truncatedName, out var truncatedDiagnostic, timestamp);
        if (truncatedStop?.ProcessName != longName + ".exe" ||
            truncatedDiagnostic.Disposition != WmiProcessMonitor.StopDisposition.PublishedWithCache || cache.ContainsKey(42))
            throw new InvalidOperationException("The observed WMI stop representation did not correlate.");
        return Task.CompletedTask;
    }

    private static async Task RunAsync(bool forceFallback)
    {
        using var directory = new TestDirectory();
        Directory.CreateDirectory(directory.Path);
        var name = $"guardiansnapshot{Guid.NewGuid():N}"[..28];
        var fixture = Path.Combine(directory.Path, name + ".exe");
        File.Copy(Path.Combine(Environment.SystemDirectory, "cmd.exe"), fixture);
        var startTraces = new ConcurrentQueue<(int Pid, string? RawName)>();
        var stopTraces = new ConcurrentQueue<WmiProcessMonitor.StopTraceDiagnostic>();
        using var monitor = new WmiProcessMonitor(NullLogger<WmiProcessMonitor>.Instance,
            Options.Create(new ProcessMonitoringOptions { ProcessNameFilter = name, FallbackScanIntervalSeconds = 1 }))
        {
            BeforeWmiStart = forceFallback ? () => throw new ManagementException("Synthetic subscription failure") : null,
            ObserveFilteredStart = (pid, rawName) => startTraces.Enqueue((pid, rawName)),
            ObserveFilteredStop = stopTraces.Enqueue,
        };
        var events = new ConcurrentQueue<ProcessTelemetryEvent>();
        monitor.ProcessEventReceived += (_, item) => events.Enqueue(item);
        monitor.Start();
        var provider = forceFallback ? "Snapshot" : "WMI";
        Console.WriteLine($"{provider}: native start subscribed={monitor.NativeStartSubscribed}, native stop subscribed={monitor.NativeStopSubscribed}, snapshot fallback={monitor.IsFallbackActive}");
        if (monitor.IsFallbackActive != forceFallback)
            throw new InvalidOperationException("Expected WMI tracing was unavailable and fell back to snapshots.");
        if (!forceFallback && (!monitor.NativeStartSubscribed || !monitor.NativeStopSubscribed))
            throw new InvalidOperationException("Both native WMI trace subscriptions are required.");
        var info = new ProcessStartInfo(fixture)
        {
            UseShellExecute = false, RedirectStandardInput = true,
            RedirectStandardOutput = true, CreateNoWindow = true,
        };
        info.ArgumentList.Add("/d");
        info.ArgumentList.Add("/c");
        info.ArgumentList.Add("pause");
        using var child = Process.Start(info) ?? throw new InvalidOperationException("Fixture did not start.");
        var elapsed = Stopwatch.StartNew();
        var launched = DateTimeOffset.UtcNow.AddSeconds(-1);
        Console.WriteLine($"{provider}: fixture {name}.exe, PID {child.Id}");
        void PrintFixtureStops()
        {
            foreach (var trace in stopTraces.Where(trace => trace.ProcessId == child.Id))
                Console.WriteLine($"WMI stop evidence: {JsonSerializer.Serialize(new
                {
                    trace.RawName, trace.NormalizedName, trace.Filter, trace.NormalizedFilter,
                    trace.CachedName, trace.CachedStart, Reason = trace.Disposition.ToString(),
                    CacheRemoved = trace.Disposition == WmiProcessMonitor.StopDisposition.PublishedWithCache,
                    trace.Published,
                })}");
        }
        async Task<ProcessTelemetryEvent> WaitAsync(ProcessEventType type)
        {
            for (var attempt = 0; attempt < 120; attempt++)
            {
                var item = events.FirstOrDefault(item => item.ProcessId == child.Id && item.EventType == type);
                if (item is not null) return item;
                await Task.Delay(100);
            }
            PrintFixtureStops();
            var traces = stopTraces.Where(trace => trace.ProcessId == child.Id).ToArray();
            throw new InvalidOperationException($"{provider}: no {type} event for fixture {name}.exe (PID {child.Id}) after {elapsed.ElapsedMilliseconds} ms. Fixture stop callbacks={traces.Length}, unnamed={traces.Count(trace => string.IsNullOrWhiteSpace(trace.RawName))}, suppressed={traces.Count(trace => !trace.Published)}.");
        }
        try
        {
            var start = await WaitAsync(ProcessEventType.Started);
            if (start.ParentProcessId is { } parent && parent != Environment.ProcessId)
                throw new InvalidOperationException($"{provider}: parent PID mismatch.");
            Console.WriteLine($"{provider}: matching start captured at {elapsed.ElapsedMilliseconds} ms.");
            if (!forceFallback)
                foreach (var trace in startTraces.Where(trace => trace.Pid == child.Id))
                    Console.WriteLine($"WMI start evidence: {JsonSerializer.Serialize(new
                    {
                        trace.RawName, NormalizedName = WmiProcessMonitor.NormalizeImage(trace.RawName), Filter = name,
                    })}");
            await child.StandardInput.WriteLineAsync();
            await child.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5));
            Console.WriteLine($"{provider}: fixture exit confirmed (code {child.ExitCode}) at {elapsed.ElapsedMilliseconds} ms.");
            if (child.ExitCode != 0) throw new InvalidOperationException("Fixture exited unsuccessfully.");
            var end = await WaitAsync(ProcessEventType.Terminated);
            if (!forceFallback) PrintFixtureStops();
            foreach (var item in new[] { start, end })
                if (!string.Equals(Path.GetFileNameWithoutExtension(item.ProcessName), name, StringComparison.OrdinalIgnoreCase)
                    || item.Timestamp < launched || item.Timestamp > DateTimeOffset.UtcNow)
                    throw new InvalidOperationException($"{provider}: unexpected fixture name or observation time.");
            if (!forceFallback)
            {
                info.ArgumentList[2] = "exit 0";
                var shortRuns = new List<(int Id, DateTimeOffset Started)>();
                for (var index = 0; index < 3; index++)
                {
                    var started = DateTimeOffset.UtcNow;
                    using var brief = Process.Start(info) ?? throw new InvalidOperationException("Short fixture did not start.");
                    try
                    {
                        await brief.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5));
                        shortRuns.Add((brief.Id, started));
                    }
                    finally
                    {
                        if (!brief.HasExited) { brief.Kill(); await brief.WaitForExitAsync(); }
                    }
                }
                await Task.Delay(1000);
                foreach (var type in new[] { ProcessEventType.Started, ProcessEventType.Terminated })
                {
                    var counts = shortRuns.Select(run =>
                        events.Count(item => item.ProcessId == run.Id && item.Timestamp >= run.Started && item.EventType == type)).ToArray();
                    Console.WriteLine($"Short WMI {type}: {counts.Count(count => count > 0)}/3 captured, {counts.Sum(count => Math.Max(count - 1, 0))} duplicates");
                }
            }
            monitor.Stop();
            var stoppedCount = events.Count;
            await Task.Delay(1100);
            if (events.Count != stoppedCount || events.Count(item => item.ProcessId == child.Id && item.Timestamp <= end.Timestamp) != 2
                || end.Timestamp < start.Timestamp)
                throw new InvalidOperationException($"{provider}: unexpected fixture events or ordering.");
            Console.WriteLine($"{provider}: fixture start 1/1, termination 1/1; no callbacks observed after stop.");
            using var current = Process.GetCurrentProcess();
            Console.WriteLine($"{(forceFallback ? "Snapshot" : "WMI")} fixture: {events.Count} events; harness working set {current.WorkingSet64} bytes, private {current.PrivateMemorySize64} bytes, threads {current.Threads.Count}, handles {current.HandleCount}");
        }
        finally
        {
            if (!child.HasExited)
            {
                child.Kill();
                await child.WaitForExitAsync();
            }
        }
    }

    private sealed class QueueLogger : ILogger<ProcessEventBuffer>
    {
        public int Drops { get; private set; }
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;
        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception,
            Func<TState, Exception?, string> formatter)
        {
            if (logLevel == LogLevel.Warning && formatter(state, exception).Contains("DroppedEventCount: 1")) Drops++;
        }
    }
}
