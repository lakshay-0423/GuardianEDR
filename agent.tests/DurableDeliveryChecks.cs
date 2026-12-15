using System.Net;
using System.Security.Cryptography;
using System.Text.Json;
using Guardian.Agent.Communication;
using Guardian.Agent.Configuration;
using Guardian.Agent.Services;

internal static class DurableDeliveryChecks
{
    public static Task SpoolAsync()
    {
        using var storage = new TestDirectory();
        var options = new TelemetryDeliveryOptions { MaximumEvents = 2, BatchSize = 1, RetentionHours = 1 };
        var binding = SHA256.HashData("synthetic endpoint and backend"u8);
        var original = Sample();
        var second = Sample();
        using (var spool = new DurableTelemetrySpool(storage.Path, binding, options))
        {
            Require(spool.TryAppend(original) && spool.TryAppend(second) && !spool.TryAppend(Sample()), "Count capacity failed.");
            Require(!spool.TryAppend(original), "A duplicate local identity was accepted.");
            Require(File.ReadAllBytes(Path.Combine(storage.Path, $"{original.Id:N}.evt")).AsSpan()
                .IndexOf("synthetic confidential marker"u8) < 0, "Protected spool exposed plaintext.");
            try
            {
                using var competing = new DurableTelemetrySpool(storage.Path, binding, options);
                throw new InvalidOperationException("Concurrent spool opener obtained a lease.");
            }
            catch (IOException) { }
        }
        File.WriteAllBytes(Path.Combine(storage.Path, "pending.tmp"), [1, 2, 3]);
        using (var restarted = new DurableTelemetrySpool(storage.Path, binding, options))
        {
            Require(!File.Exists(Path.Combine(storage.Path, "pending.tmp")), "Uncommitted crash file survived recovery.");
            var batch = restarted.ReadBatch(DateTimeOffset.UtcNow, _ => throw new InvalidOperationException());
            var first = batch.Single();
            Require((first.Id == original.Id && first.Body.SequenceEqual(original.Body)) ||
                (first.Id == second.Id && first.Body.SequenceEqual(second.Body)), "Reopen did not preserve identity and bytes.");
            restarted.Remove(original.Id);
        }
        File.WriteAllBytes(Path.Combine(storage.Path, $"{second.Id:N}.evt"), [4, 5, 6]);
        using (var restarted = new DurableTelemetrySpool(storage.Path, binding, options))
        {
            var causes = new List<string>();
            Require(restarted.ReadBatch(DateTimeOffset.UtcNow, causes.Add).Count == 0 &&
                causes.SequenceEqual(new[] { "Corrupt" }) && restarted.Depth.Quarantined == 1, "Corruption was not quarantined.");
            Require(restarted.TryAppend(Sample()) && !restarted.TryAppend(Sample()), "Quarantine bypassed count bounds.");
        }
        try
        {
            using var foreign = new DurableTelemetrySpool(storage.Path, SHA256.HashData("different endpoint"u8), options);
            throw new InvalidOperationException("Mismatched binding opened the spool.");
        }
        catch (CryptographicException) { }
        using (var restarted = new DurableTelemetrySpool(storage.Path, binding, options))
        {
            var causes = new List<string>();
            Require(restarted.ReadBatch(DateTimeOffset.UtcNow.AddHours(2), causes.Add).Count == 0 &&
                causes.SequenceEqual(new[] { "Expired" }) && restarted.Depth.Quarantined == 1, "Retention or persistent quarantine accounting failed.");
        }
        using var limitedStorage = new TestDirectory();
        using (var limited = new DurableTelemetrySpool(limitedStorage.Path, binding,
            new TelemetryDeliveryOptions { MaximumProtectedBytes = 262144, BatchBytes = 262157 }))
        {
            var large = Sample(145000);
            Require(limited.TryAppend(large) && !limited.TryAppend(Sample(145000)), "Protected byte capacity failed.");
            limited.Remove(large.Id);
            var first = Sample(145000);
            var otherStorage = Path.Combine(limitedStorage.Path, "batch");
            using var batch = new DurableTelemetrySpool(otherStorage, binding, new TelemetryDeliveryOptions { BatchBytes = 262157 });
            Require(batch.TryAppend(first) && batch.TryAppend(Sample(145000)) &&
                batch.ReadBatch(DateTimeOffset.UtcNow, _ => {}).Count == 1, "Serialized batch byte limit failed.");
            using var boundary = new DurableTelemetrySpool(Path.Combine(limitedStorage.Path, "boundary"), binding,
                new TelemetryDeliveryOptions { BatchBytes = 262157 });
            var maximum = Sample(DurableTelemetrySpool.EventBytes - Sample().Body.Length);
            Require(maximum.Body.Length == DurableTelemetrySpool.EventBytes && boundary.TryAppend(maximum) &&
                boundary.ReadBatch(DateTimeOffset.UtcNow, _ => {}).Single().Id == maximum.Id,
                "An event at the allowed byte limit cannot fit in the minimum configured batch.");
            Directory.CreateDirectory(Path.Combine(limitedStorage.Path, "pending.tmp"));
            try
            {
                limited.TryAppend(Sample());
                throw new InvalidOperationException("A failed storage write was reported as accepted.");
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
            Require(limited.Depth.Count == 0, "Failed write changed the committed queue.");
        }
        return Task.CompletedTask;
    }

    public static async Task AcknowledgmentsAsync()
    {
        var items = new[] { Sample(), Sample() };
        IReadOnlyList<TelemetryBatchClient.Ack>? Parse(params object[] results) =>
            TelemetryBatchClient.ParseAcknowledgments(JsonSerializer.SerializeToElement(new { success = true, data = new { results } }), items);
        var accepted = new { index = 0, eventId = items[0].Id, status = "accepted" };
        var partial = Parse(accepted);
        Require(partial is { Count: 1 } && partial[0].EventId == items[0].Id, "A missing result removed valid partial information.");
        Require(Parse(accepted, accepted) is null, "Duplicate acknowledgment was accepted.");
        Require(Parse(new { index = 0, eventId = items[1].Id, status = "accepted" }) is null, "Unexpected ID was accepted.");
        Require(Parse(new { index = 1, eventId = items[1].Id, status = "rejected", reason = "untrusted" }) is null,
            "Unknown permanent rejection was accepted.");
        Require(Parse(new { index = 1, eventId = items[1].Id, status = "rejected", reason = "INVALID_EVENT" }) is { Count: 1 },
            "Known permanent rejection was not represented.");
        Require(TelemetryDeliveryWorker.RetryDelay(3, 60, 0, null) == TimeSpan.FromSeconds(4) &&
            TelemetryDeliveryWorker.RetryDelay(3, 60, 1, null) == TimeSpan.FromSeconds(8) &&
            TelemetryDeliveryWorker.RetryDelay(999, 60, 1, TimeSpan.FromHours(5)) == TimeSpan.FromSeconds(60) &&
            TelemetryDeliveryWorker.RetryDelay(1, 60, 0, TimeSpan.FromSeconds(25)) == TimeSpan.FromSeconds(25),
            "Backoff, jitter, or Retry-After bounds are incorrect.");
        var attempts = 0;
        var credentials = FixtureCredentials.Create();
        using var http = new HttpClient(new FixtureExchangeHandler(async (request, cancellationToken) =>
        {
            Require(request.Headers.Authorization?.Parameter == credentials.AgentToken &&
                request.RequestUri?.AbsolutePath == "/api/agent/events/batch", "The batch used an unexpected endpoint or credential.");
            using var body = JsonDocument.Parse(await request.Content!.ReadAsByteArrayAsync(cancellationToken));
            Require(body.RootElement.GetProperty("events").EnumerateArray().Select(item => item.GetProperty("eventId").GetGuid())
                .SequenceEqual(items.Select(item => item.Id)), "A retry changed the producer IDs or item count.");
            return ++attempts switch
            {
                1 => new HttpResponseMessage(HttpStatusCode.ServiceUnavailable),
                2 => new HttpResponseMessage(HttpStatusCode.TooManyRequests)
                    { Headers = { RetryAfter = new(TimeSpan.FromSeconds(7)) } },
                3 => new HttpResponseMessage(HttpStatusCode.Unauthorized),
                _ => new HttpResponseMessage(HttpStatusCode.OK)
                    { Content = new StringContent(JsonSerializer.Serialize(new { success = true, data = new { results = new[] { accepted } } })) },
            };
        })) { BaseAddress = new Uri("https://fixture.example.test") };
        var client = new TelemetryBatchClient(http, TimeProvider.System);
        Require((await client.SendAsync(credentials, items, default)).Acknowledgments is null, "5xx was acknowledged.");
        Require((await client.SendAsync(credentials, items, default)).RetryAfter == TimeSpan.FromSeconds(7), "Retry-After was ignored.");
        Require((await client.SendAsync(credentials, items, default)).AuthenticationRejected, "401 was not classified for R5 renewal.");
        Require((await client.SendAsync(credentials, items, default)).Acknowledgments is { Count: 1 }, "HTTP partial result was lost.");
    }

    private static DurableTelemetrySpool.Item Sample(int length = 0)
    {
        var eventId = Guid.NewGuid();
        return new(eventId, JsonSerializer.SerializeToUtf8Bytes(new { eventId, payload = "synthetic confidential marker" + new string('a', length) }));
    }

    private static void Require(bool condition, string error)
    {
        if (!condition) throw new InvalidOperationException(error);
    }
}
