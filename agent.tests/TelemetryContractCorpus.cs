using System.Security.Cryptography;
using System.Text.Json;
using Guardian.Agent.Configuration;
using Guardian.Agent.Models;
using Guardian.Agent.Services;

internal static class TelemetryContractCorpus
{
    internal static void Emit()
    {
        using var storage = new TestDirectory();
        var time = new DateTimeOffset(2025, 11, 2, 1, 30, 0, 123, TimeSpan.FromHours(-4)).AddTicks(7654);
        var records = new List<DurableTelemetrySpool.Item>();
        void Add<T>(TelemetryEnvelope<T> envelope) =>
            records.Add(new(envelope.EventId, TelemetryDeliveryWorker.SerializeEnvelope(envelope)));

        foreach (var source in new[] { ProcessTelemetrySource.Wmi, ProcessTelemetrySource.Snapshot })
            foreach (var type in new[] { ProcessEventType.Started, ProcessEventType.Terminated })
                Add(TelemetryMapping.FromProcess(new(type, int.MaxValue, "café🙂.exe", null, null,
                    null, "\"synthetic\"", null, time) { Source = source }));

        foreach (var type in new[] { FileEventType.Created, FileEventType.Modified, FileEventType.Deleted, FileEventType.Renamed })
            Add(TelemetryMapping.FromFile(new(type, @"C:\fixture\café🙂.txt", "café🙂.txt", ".txt", time,
                type == FileEventType.Deleted ? null : type == FileEventType.Created ? 0 : 9007199254740991L,
                type == FileEventType.Renamed ? @"C:\fixture\old.txt" : null)));

        Add(TelemetryMapping.FromNetwork(time, new("0.0.0.0", 0, null, null, "TCP", null, null, "TCP_LISTENER", "Listen", null, "IPv4")));
        Add(TelemetryMapping.FromNetwork(time, new("::1", 443, "::1", 65535, "TCP", null, 42, "TCP_CONNECTION", "Established", "fixture", "IPv6")));
        Add(TelemetryMapping.FromNetwork(time, new("fe80::1%12", 5353, null, null, "UDP", null, null, "UDP_ENDPOINT", null, null, "IPv6")));
        foreach (byte version in new byte[] { 0, 1, 2 })
            Add(TelemetryMapping.FromWindowsSecurity(time, time.AddSeconds(1), new("Security", "Microsoft-Windows-Security-Auditing",
                4688, version == 0 ? null : long.MaxValue.ToString(System.Globalization.CultureInfo.InvariantCulture),
                version, 42, "café🙂.exe", null, version == 2 ? "creator.exe" : null)));

        var options = new TelemetryDeliveryOptions();
        var binding = SHA256.HashData("synthetic telemetry contract corpus"u8);
        using (var spool = new DurableTelemetrySpool(storage.Path, binding, options))
            foreach (var record in records)
                if (!spool.TryAppend(record)) throw new InvalidOperationException("Contract fixture was not durably accepted.");
        using var reopened = new DurableTelemetrySpool(storage.Path, binding, options);
        var recovered = reopened.ReadBatch(DateTimeOffset.UtcNow, _ => throw new InvalidOperationException("Contract fixture lost."));
        var original = records.ToDictionary(record => record.Id, record => record.Body);
        if (recovered.Count != records.Count || recovered.Any(record => !original[record.Id].SequenceEqual(record.Body)))
            throw new InvalidOperationException("Spool changed telemetry contract bytes.");
        Console.WriteLine(JsonSerializer.Serialize(recovered.Select(record => JsonSerializer.Deserialize<JsonElement>(record.Body))));
    }
}
