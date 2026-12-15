using System.Security.Cryptography;
using System.Text.Json;
using Guardian.Agent.Configuration;

namespace Guardian.Agent.Services;

internal sealed class DurableTelemetrySpool : IDisposable
{
    internal const int EventBytes = 262144;
    private const int ProtectedRecordLimit = EventBytes + 4096;
    private readonly string _directory;
    private readonly byte[] _binding;
    private readonly FileStream _lease;
    private readonly TelemetryDeliveryOptions _options;
    private readonly object _gate = new();
    private readonly Dictionary<Guid, Entry> _entries = [];
    private long _bytes;
    private sealed record Entry(string Path, long Size, DateTimeOffset EnqueuedAt);
    internal sealed record Item(Guid Id, byte[] Body);

    public DurableTelemetrySpool(string directory, byte[] binding, TelemetryDeliveryOptions options)
    {
        _directory = directory;
        _binding = binding;
        _options = options;
        Directory.CreateDirectory(directory);
        _lease = new FileStream(Path.Combine(directory, "spool.lock"), FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
        try
        {
            var marker = Path.Combine(directory, "binding.v1");
            var pending = Path.Combine(directory, "pending.tmp");
            var records = Directory.EnumerateFiles(directory, "*.evt").Take(20001).ToArray();
            var quarantined = Directory.EnumerateFiles(directory, "*.bad").Take(20001).ToArray();
            if (!File.Exists(marker))
            {
                if (records.Length != 0 || quarantined.Length != 0 || Directory.EnumerateFiles(directory, "binding.*").Any())
                    throw new InvalidDataException("Telemetry spool identity or version is unavailable.");
                // An interrupted first write has no committed binding or record to recover.
                if (File.Exists(pending)) File.Delete(pending);
                WriteAtomic(marker, Protect(binding));
            }
            if (new FileInfo(marker).Length > 4096 ||
                !CryptographicOperations.FixedTimeEquals(Unprotect(File.ReadAllBytes(marker)), binding))
                throw new InvalidDataException("Telemetry spool belongs to another endpoint or backend.");
            if (records.Length + quarantined.Length > 20000)
                throw new InvalidDataException("Telemetry spool exceeds the supported record count.");
            foreach (var path in records)
            {
                if (!Guid.TryParseExact(Path.GetFileNameWithoutExtension(path), "N", out var id))
                    throw new InvalidDataException("Unrecognized telemetry spool record name.");
                var info = new FileInfo(path);
                _entries.Add(id, new Entry(path, info.Length, info.LastWriteTimeUtc));
                _bytes += info.Length;
            }
            _quarantined = quarantined.Length;
            _bytes += quarantined.Sum(path => new FileInfo(path).Length);
            if (File.Exists(pending)) File.Delete(pending);
        }
        catch { _lease.Dispose(); throw; }
    }

    public (int Count, long Bytes, int Quarantined) Depth { get { lock (_gate) return (_entries.Count, _bytes, _quarantined); } }

    public bool TryAppend(Item item)
    {
        lock (_gate)
        {
            if (item.Body.Length > EventBytes || _entries.ContainsKey(item.Id) || _entries.Count + _quarantined >= _options.MaximumEvents
                || File.Exists(Path.Combine(_directory, $"{item.Id:N}.bad")))
                return false;
            var body = Protect(item.Body);
            if (body.Length > ProtectedRecordLimit || body.Length > _options.MaximumProtectedBytes - _bytes)
                return false;
            var path = Path.Combine(_directory, $"{item.Id:N}.evt");
            WriteAtomic(path, body);
            _entries.Add(item.Id, new Entry(path, body.Length, DateTimeOffset.UtcNow));
            _bytes += body.Length;
            return true;
        }
    }

    public IReadOnlyList<Item> ReadBatch(DateTimeOffset now, Action<string> rejected)
    {
        lock (_gate)
        {
            var items = new List<Item>();
            var bytes = 13; // {"events":[]} plus commas accounted below.
            foreach (var (id, entry) in _entries.OrderBy(pair => pair.Value.EnqueuedAt).ThenBy(pair => pair.Key).Take(256).ToArray())
            {
                if (items.Count >= _options.BatchSize) break;
                if (now - entry.EnqueuedAt >= TimeSpan.FromHours(_options.RetentionHours))
                {
                    Remove(id);
                    rejected("Expired");
                    continue;
                }
                byte[] body;
                try
                {
                    if (new FileInfo(entry.Path).Length > ProtectedRecordLimit) throw new InvalidDataException();
                    body = Unprotect(File.ReadAllBytes(entry.Path));
                    using var envelope = JsonDocument.Parse(body);
                    if (body.Length > EventBytes || !envelope.RootElement.TryGetProperty("eventId", out var value) ||
                        !value.TryGetGuid(out var storedId) || storedId != id)
                        throw new InvalidDataException();
                }
                catch (Exception error) when (error is CryptographicException or JsonException or InvalidDataException or InvalidOperationException or FormatException)
                {
                    // Keep protected evidence for operator recovery while removing it from active delivery.
                    // The quarantined files still count against disk and count quotas.
                    File.Move(entry.Path, Path.ChangeExtension(entry.Path, ".bad"));
                    _entries.Remove(id);
                    _quarantined++;
                    rejected("Corrupt");
                    continue;
                }
                var size = body.Length + (items.Count == 0 ? 0 : 1);
                if (bytes + size > _options.BatchBytes) break;
                items.Add(new Item(id, body));
                bytes += size;
            }
            return items;
        }
    }

    private int _quarantined;

    public void Remove(Guid id)
    {
        lock (_gate)
        {
            if (!_entries.TryGetValue(id, out var entry)) return;
            File.Delete(entry.Path);
            _entries.Remove(id);
            _bytes -= entry.Size;
        }
    }

    private byte[] Protect(byte[] value) => ProtectedData.Protect(value, _binding, DataProtectionScope.CurrentUser);
    private byte[] Unprotect(byte[] value) => ProtectedData.Unprotect(value, _binding, DataProtectionScope.CurrentUser);

    private void WriteAtomic(string destination, byte[] body)
    {
        var pending = Path.Combine(_directory, "pending.tmp");
        try
        {
            using (var file = new FileStream(pending, FileMode.CreateNew, FileAccess.Write, FileShare.None, 4096, FileOptions.WriteThrough))
            {
                file.Write(body);
                file.Flush(flushToDisk: true);
            }
            File.Move(pending, destination);
        }
        finally { if (File.Exists(pending)) File.Delete(pending); }
    }

    public void Dispose() => _lease.Dispose();
}
