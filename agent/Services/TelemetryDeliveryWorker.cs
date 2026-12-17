using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Threading.Channels;
using Guardian.Agent.Communication;
using Guardian.Agent.Configuration;
using Guardian.Agent.Models;
using Microsoft.Extensions.Options;

namespace Guardian.Agent.Services;

internal interface ITelemetrySubmission
{
    bool TrySubmit<T>(TelemetryEnvelope<T> envelope);
}

internal sealed class TelemetryDeliveryWorker : BackgroundService, ITelemetrySubmission
{
    private static readonly JsonSerializerOptions WireJson = new(JsonSerializerDefaults.Web);
    internal static byte[] SerializeEnvelope<T>(TelemetryEnvelope<T> envelope) =>
        JsonSerializer.SerializeToUtf8Bytes(envelope, WireJson);
    private readonly ILogger<TelemetryDeliveryWorker> _logger;
    private readonly IAgentCredentialStore _store;
    private readonly AgentCredentialManager _credentials;
    private readonly TelemetryBatchClient _client;
    private readonly TimeProvider _clock;
    private readonly string _directory;
    private readonly string _destination;
    private readonly TelemetryDeliveryOptions _options;
    private readonly Channel<DurableTelemetrySpool.Item> _queue;
    private readonly TaskCompletionSource _drained = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private long _submitted, _dropped, _durable, _storageFailures, _accepted, _duplicates, _rejected, _attempts;
    private long _temporaryFailures, _authenticationFailures;
    private DateTimeOffset? _lastDelivery;

    internal (int Queue, long Durable, long Dropped, long StorageFailures, long Accepted, long Duplicates, long Rejected, long Attempts)
        ReadCounters() => (_queue.Reader.Count, Interlocked.Read(ref _durable), Interlocked.Read(ref _dropped),
            Interlocked.Read(ref _storageFailures), Interlocked.Read(ref _accepted), Interlocked.Read(ref _duplicates),
            Interlocked.Read(ref _rejected), Interlocked.Read(ref _attempts));

    public TelemetryDeliveryWorker(ILogger<TelemetryDeliveryWorker> logger, IAgentCredentialStore store,
        AgentCredentialManager credentials, TelemetryBatchClient client, TimeProvider clock,
        IOptions<TelemetryDeliveryOptions> options, IOptions<AgentRegistrationOptions> registration,
        IConfiguration configuration)
    {
        _logger = logger;
        _store = store;
        _credentials = credentials;
        _client = client;
        _clock = clock;
        _options = options.Value;
        _destination = new Uri(registration.Value.BackendBaseUrl).AbsoluteUri.TrimEnd('/');
        _directory = Path.Combine(AgentStoragePaths.Credentials(configuration), "telemetry");
        _queue = Channel.CreateBounded<DurableTelemetrySpool.Item>(new BoundedChannelOptions(_options.MemoryCapacity)
        { SingleReader = true, FullMode = BoundedChannelFullMode.Wait });
    }

    public bool TrySubmit<T>(TelemetryEnvelope<T> envelope)
    {
        if (envelope.EventId != Guid.Empty && envelope.SchemaVersion > 0 &&
            envelope.OccurredAt.Kind == DateTimeKind.Utc && envelope.Source is { Length: > 0 and <= 64 } &&
            Enum.IsDefined(envelope.Category) && Enum.IsDefined(envelope.EventType))
        {
            var bytes = SerializeEnvelope(envelope);
            if (bytes.Length <= DurableTelemetrySpool.EventBytes && _queue.Writer.TryWrite(new(envelope.EventId, bytes)))
            {
                Interlocked.Increment(ref _submitted);
                return true;
            }
        }
        CountLoss(ref _dropped, "MemoryCapacityOrEnvelope");
        return false;
    }

    internal static byte[] Binding(AgentCredentials credentials, string destination) =>
        SHA256.HashData(Encoding.UTF8.GetBytes($"{credentials.EndpointId:D}\n{Guid.Parse(credentials.AgentId):D}\n{destination}"));

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        try
        {
            var stored = (await _store.LoadAsync(stoppingToken)).Credentials;
            if (stored?.IsComplete() != true) throw new InvalidOperationException("Telemetry needs a verified endpoint identity.");
            var binding = Binding(stored, _destination);
            using var spool = new DurableTelemetrySpool(_directory, binding, _options);
            _logger.LogInformation("Telemetry spool ready.");
            using var lifetime = CancellationTokenSource.CreateLinkedTokenSource(stoppingToken);
            var ingest = PersistAsync(spool, lifetime.Token);
            var deliver = DeliverAsync(spool, binding, lifetime.Token);
            if (await Task.WhenAny(ingest, deliver) == deliver) lifetime.Cancel();
            await Task.WhenAll(ingest, deliver);
        }
        finally
        {
            _queue.Writer.TryComplete();
            _drained.TrySetResult();
        }
    }

    private async Task PersistAsync(DurableTelemetrySpool spool, CancellationToken cancellation)
    {
        try
        {
            await foreach (var item in _queue.Reader.ReadAllAsync(cancellation))
            {
                try
                {
                    if (spool.TryAppend(item)) Interlocked.Increment(ref _durable);
                    else CountLoss(ref _dropped, "SpoolCapacityOrIdentity");
                }
                catch (Exception error) when (error is IOException or UnauthorizedAccessException or CryptographicException)
                {
                    CountLoss(ref _storageFailures, "DurableWriteFailed");
                }
            }
        }
        finally { _drained.TrySetResult(); }
    }

    private async Task DeliverAsync(DurableTelemetrySpool spool, byte[] binding, CancellationToken cancellation)
    {
        var failures = 0;
        var nextReport = _clock.GetUtcNow().AddMinutes(1);
        while (!cancellation.IsCancellationRequested)
        {
            var delay = TimeSpan.FromSeconds(_options.FlushSeconds);
            try
            {
                var batch = spool.ReadBatch(_clock.GetUtcNow(), reason => CountLoss(ref _rejected, reason));
                if (batch.Count > 0)
                {
                    var credentials = await _credentials.GetAsync(cancellation);
                    if (credentials is not null)
                    {
                        if (!CryptographicOperations.FixedTimeEquals(binding, Binding(credentials, _destination)))
                            throw new InvalidOperationException("Telemetry endpoint identity changed.");
                        _attempts++;
                        var result = await _client.SendAsync(credentials, batch, cancellation);
                        if (result.AuthorizationDenied)
                            throw new InvalidOperationException("Telemetry authorization was denied. Owner recovery may be required.");
                        if (result.AuthenticationRejected)
                        {
                            _authenticationFailures++;
                            await _credentials.RejectAsync(credentials.AgentToken, cancellation);
                        }
                        var completed = 0;
                        if (result.Acknowledgments is { } acknowledgments)
                        {
                            await _credentials.AcceptAsync(credentials.AgentToken, cancellation);
                            foreach (var ack in acknowledgments)
                            {
                                if (ack.Status == "retry") continue;
                                spool.Remove(ack.EventId);
                                completed++;
                                if (ack.Status == "accepted" || ack.Status == "duplicate")
                                {
                                    if (ack.Status == "accepted") _accepted++; else _duplicates++;
                                    _lastDelivery = _clock.GetUtcNow();
                                }
                                else CountLoss(ref _rejected, ack.Reason!);
                            }
                        }
                        failures = completed == batch.Count ? 0 : Math.Min(failures + 1, 9);
                        if (failures != 0)
                        {
                            if (!result.AuthenticationRejected) _temporaryFailures++;
                            delay = RetryDelay(failures, _options.MaximumRetrySeconds, Random.Shared.NextDouble(), result.RetryAfter);
                        }
                    }
                }
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException or CryptographicException)
            {
                CountLoss(ref _storageFailures, "SpoolReadOrRemovalFailed");
                failures = Math.Min(failures + 1, 9);
                delay = RetryDelay(failures, _options.MaximumRetrySeconds, Random.Shared.NextDouble(), null);
            }

            if (_clock.GetUtcNow() >= nextReport)
            {
                var (count, bytes, quarantined) = spool.Depth;
                _logger.LogInformation("Telemetry delivery. MemoryDepth: {MemoryDepth}; SpoolDepth: {SpoolDepth}; ProtectedBytes: {ProtectedBytes}; Quarantined: {Quarantined}; Submitted: {Submitted}; Durable: {Durable}; Dropped: {Dropped}; StorageFailures: {StorageFailures}; Accepted: {Accepted}; Duplicates: {Duplicates}; Rejected: {Rejected}; Attempts: {Attempts}; TemporaryFailures: {TemporaryFailures}; AuthenticationFailures: {AuthenticationFailures}; LastDelivery: {LastDelivery}; NextDelayMs: {NextDelayMs}",
                    _queue.Reader.Count, count, bytes, quarantined, Interlocked.Read(ref _submitted), Interlocked.Read(ref _durable),
                    Interlocked.Read(ref _dropped), Interlocked.Read(ref _storageFailures), _accepted, _duplicates, _rejected, _attempts,
                    _temporaryFailures, _authenticationFailures, _lastDelivery, delay.TotalMilliseconds);
                nextReport = _clock.GetUtcNow().AddMinutes(1);
            }
            await Task.Delay(delay, _clock, cancellation);
        }
    }

    internal static TimeSpan RetryDelay(int failures, int maximumSeconds, double jitter, TimeSpan? retryAfter)
    {
        var backoff = Math.Min(maximumSeconds, Math.Pow(2, Math.Clamp(failures, 0, 9))) * (0.5 + jitter * 0.5);
        return TimeSpan.FromSeconds(Math.Max(backoff, Math.Clamp(retryAfter?.TotalSeconds ?? 0, 0, maximumSeconds)));
    }

    private void CountLoss(ref long counter, string reason)
    {
        var count = Interlocked.Increment(ref counter);
        if (count == 1 || count % 100 == 0)
            _logger.LogWarning("Telemetry delivery loss or storage failure. Reason: {Reason}; Counter: {Counter}", reason, count);
    }

    public override async Task StopAsync(CancellationToken cancellationToken)
    {
        _queue.Writer.TryComplete();
        try { await _drained.Task.WaitAsync(cancellationToken); }
        finally { await base.StopAsync(cancellationToken); }
    }
}
