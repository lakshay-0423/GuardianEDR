using System.Collections.Concurrent;
using Guardian.Agent.Configuration;
using Guardian.Agent.Models;
using Guardian.Agent.Services;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

internal static class FileCollectorChecks
{
    public static async Task RunAsync()
    {
        using var directory = new TestDirectory();
        var root = directory.Path;
        Directory.CreateDirectory(root);
        var folder = Directory.CreateDirectory(Path.Combine(root, "nested")).FullName;
        var options = Options.Create(new FileMonitoringOptions
        {
            MonitorDesktop = false, MonitorDownloads = false, MonitorTemporaryDirectory = false,
            AdditionalPaths = [root, root], DuplicateWindowMilliseconds = 250,
        });
        var resolver = new WindowsFileMonitoringPathResolver();
        if (resolver.Resolve(options.Value).Count != 1) throw new InvalidOperationException("Duplicate roots were retained.");
        var log = new EventLogger<StructuredFileTelemetryLogger>();
        var sink = new StructuredFileTelemetryLogger(log);
        var watcherLog = new EventLogger<FileSystemWatcherMonitor>();
        using var monitor = new FileSystemWatcherMonitor(watcherLog, resolver, options);
        var events = new ConcurrentQueue<FileTelemetryEvent>();
        monitor.FileEventReceived += (_, item) => { sink.Handle(item); events.Enqueue(item); };
        monitor.Start();
        monitor.Start();
        monitor.ReportWatcherError(new InternalBufferOverflowException());
        if (!watcherLog.Entries.Any(entry => entry.Contains("IsBufferOverflow: True")))
            throw new InvalidOperationException("The simulated watcher overflow was not reported.");
        var source = Path.Combine(root, "fixture.txt");
        var target = Path.Combine(root, "renamed.txt");
        var started = DateTimeOffset.UtcNow;

        async Task<FileTelemetryEvent> WaitAsync(FileEventType type, string path, DateTimeOffset after)
        {
            for (var attempt = 0; attempt < 100; attempt++)
            {
                var item = events.FirstOrDefault(item => item.EventType == type && item.FullPath == path && item.Timestamp >= after);
                if (item is not null) return item;
                await Task.Delay(50);
            }
            throw new InvalidOperationException($"No runtime {type} notification.");
        }

        await File.WriteAllTextAsync(source, "fixture");
        var created = await WaitAsync(FileEventType.Created, source, started);
        await Task.Delay(300);
        var modifiedAt = DateTimeOffset.UtcNow;
        await File.AppendAllTextAsync(source, "update");
        var modified = await WaitAsync(FileEventType.Modified, source, modifiedAt);
        File.Move(source, target);
        var renamed = await WaitAsync(FileEventType.Renamed, target, modified.Timestamp);
        File.Delete(target);
        var deleted = await WaitAsync(FileEventType.Deleted, target, renamed.Timestamp);
        if (renamed.PreviousPath != source || deleted.FileSizeBytes is not null || created.Extension != ".txt")
            throw new InvalidOperationException("File metadata differs from the collector contract.");
        if (!log.Entries.Any(entry => entry.Contains("Renamed")) || log.Entries.Any(entry => entry.Contains(root)))
            throw new InvalidOperationException("The production structured logger did not record a path-free rename diagnostic.");
        await File.WriteAllTextAsync(Path.Combine(folder, "excluded.txt"), "fixture");
        await Task.Delay(300);
        if (events.Any(item => item.FullPath.StartsWith(folder, StringComparison.OrdinalIgnoreCase)))
            throw new InvalidOperationException("A non-recursive watcher emitted nested activity.");
        monitor.Stop();
        await File.WriteAllTextAsync(source, "after stop");
        await Task.Delay(300);
        var stopped = events.Count;
        monitor.Start();
        File.Delete(source);
        await WaitAsync(FileEventType.Deleted, source, deleted.Timestamp);
        if (events.Count <= stopped || events.Count(item => item.FullPath == source && item.EventType == FileEventType.Created) != 1)
            throw new InvalidOperationException("Unexpected callbacks across stop and restart.");
        var dedup = new FileEventDeduplicator(TimeSpan.FromMilliseconds(250));
        if (!dedup.ShouldPublish(modified) || dedup.ShouldPublish(modified)
            || !dedup.ShouldPublish(modified with { FullPath = target }) || !dedup.ShouldPublish(created))
            throw new InvalidOperationException("Deduplication merged distinct paths or types.");
        await Task.Delay(300);
        if (!dedup.ShouldPublish(modified)) throw new InvalidOperationException("Deduplication did not expire.");
        Console.WriteLine($"File collector: {events.Count} callbacks; first create {(created.Timestamp - started).TotalMilliseconds:F0} ms");
    }

    private sealed class EventLogger<T> : ILogger<T>
    {
        public ConcurrentQueue<string> Entries { get; } = new();
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;
        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception,
            Func<TState, Exception?, string> formatter) => Entries.Enqueue(formatter(state, exception));
    }
}
