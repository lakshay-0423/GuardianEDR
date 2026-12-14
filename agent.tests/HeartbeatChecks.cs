using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using System.Threading.Channels;
using Guardian.Agent.Communication;
using Guardian.Agent.Configuration;
using Guardian.Agent.Models;
using Guardian.Agent.Services;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using static Guardian.Agent.Services.SystemHeartbeatMetricsCollector;

internal static class HeartbeatChecks
{
    private static readonly TimeSpan TestLimit = TimeSpan.FromSeconds(10);

    public static async Task HttpAsync()
    {
        var credentials = FixtureCredentials.Create();
        var stream = Guid.NewGuid();
        var clock = new ManualClock();
        var sample = new AgentHeartbeatRequest(null, 20, clock.GetUtcNow(), stream, 1);
        var paths = new List<string>();
        using var http = CreateHttp(async (request, token) =>
        {
            var path = request.RequestUri!.AbsolutePath;
            paths.Add(path);
            Require(request.Headers.Authorization is { Scheme: "Bearer" } authorization && authorization.Parameter == credentials.AgentToken,
                "Heartbeat did not use the current bearer token.");
            var body = await request.Content!.ReadAsStringAsync(token);
            using var payload = JsonDocument.Parse(body);
            var root = payload.RootElement;
            if (path.EndsWith("/stream"))
            {
                Require(!root.EnumerateObject().Any(), "Stream request carried endpoint-controlled fields.");
                return Json(HttpStatusCode.Created, new { data = new { streamId = stream } });
            }

            Require(paths.Count == 2 && root.EnumerateObject().Count() == 5 && root.GetProperty("streamId").GetGuid() == stream
                && root.GetProperty("sequence").GetInt32() == 1 && root.GetProperty("cpuUsage").ValueKind == JsonValueKind.Null
                && root.GetProperty("memoryUsage").GetInt32() == 20 && root.GetProperty("timestamp").GetDateTimeOffset() == sample.Timestamp,
                "Heartbeat request did not preserve the metrics contract.");
            var response = new HttpResponseMessage(HttpStatusCode.TooManyRequests);
            response.Headers.RetryAfter = new RetryConditionHeaderValue(clock.GetUtcNow().AddSeconds(7));
            return response;
        });
        var client = new AgentHeartbeatClient(http, clock);
        Require((await client.OpenStreamAsync(credentials, default)).StreamId == stream, "Stream ID was not parsed.");
        var limited = await client.SendAsync(credentials, sample, default);
        Require(limited.Failure == AgentHeartbeatFailure.RateLimited && limited.RetryAfter == TimeSpan.FromSeconds(7),
            "Retry-After date was not parsed.");

        using var timeout = CreateHttp(async (_, token) =>
        {
            await Task.Delay(Timeout.InfiniteTimeSpan, token);
            throw new InvalidOperationException("Expected request cancellation.");
        });
        timeout.Timeout = TimeSpan.FromMilliseconds(50);
        var timed = new AgentHeartbeatClient(timeout, clock);
        Require((await timed.SendAsync(credentials, sample, default).WaitAsync(TestLimit)).Failure == AgentHeartbeatFailure.RequestTimedOut,
            "HTTP timeout was not classified.");
        using var cancellation = new CancellationTokenSource();
        cancellation.Cancel();
        try
        {
            await timed.SendAsync(credentials, sample, cancellation.Token);
            throw new InvalidOperationException("Caller cancellation was swallowed.");
        }
        catch (OperationCanceledException) { }
    }

    public static Task MetricsAsync()
    {
        var cpu = new Queue<SystemCpuSample?>([
            new(10, 20, 10), new(30, 50, 30), null, new(40, 60, 40), new(50, 80, 60),
        ]);
        var memory = new Queue<double?>([0, 70, null, 101, double.NaN]);
        var collector = new SystemHeartbeatMetricsCollector(NullLogger<SystemHeartbeatMetricsCollector>.Instance,
            cpu.Dequeue, memory.Dequeue);
        Require(collector.Collect() == new HeartbeatMetrics(null, 0), "Initial CPU sample was treated as measured.");
        Require(collector.Collect() == new HeartbeatMetrics(60, 70), "CPU counter deltas were incorrect.");
        Require(collector.Collect() == new HeartbeatMetrics(null, null), "Native failures fabricated measurements.");
        Require(collector.Collect() == new HeartbeatMetrics(null, null), "Recovery sample or metric bounds were wrong.");
        Require(collector.Collect() == new HeartbeatMetrics(75, null), "CPU sampling did not resume.");
        Require(HeartbeatMetrics.ValidPercentage(double.PositiveInfinity) is null, "An infinite metric was accepted.");
        return Task.CompletedTask;
    }

    public static async Task RecoveryAsync()
    {
        var clock = new ManualClock();
        var initial = FixtureCredentials.Create() with { AccessExpiresAt = clock.GetUtcNow().AddMinutes(10) };
        var rotated = initial with { AgentToken = "synthetic.rotated.heartbeat", AccessExpiresAt = clock.GetUtcNow().AddMinutes(20) };
        var renewal = new RenewalFixture(
            AgentRegistrationResponse.Failure("synthetic outage", true, TimeSpan.FromSeconds(2)),
            AgentRegistrationResponse.Success(rotated));
        var store = new MemoryStore(initial);
        using var manager = new AgentCredentialManager(store, renewal, clock);
        var stream = Guid.NewGuid();
        var requests = new List<AgentHeartbeatRequest>();
        var tokens = new List<string?>();
        var inFlight = 0;
        var maxInFlight = 0;
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var stopped = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var http = CreateHttp(async (request, token) =>
        {
            if (request.RequestUri!.AbsolutePath.EndsWith("/stream"))
                return Json(HttpStatusCode.Created, new { data = new { streamId = stream } });
            inFlight++;
            maxInFlight = Math.Max(inFlight, maxInFlight);
            try
            {
                requests.Add((await request.Content!.ReadFromJsonAsync<AgentHeartbeatRequest>(token))!);
                tokens.Add(request.Headers.Authorization?.Parameter);
                switch (requests.Count)
                {
                    case 1:
                        var unavailable = new HttpResponseMessage(HttpStatusCode.ServiceUnavailable);
                        unavailable.Headers.RetryAfter = new RetryConditionHeaderValue(TimeSpan.FromSeconds(7));
                        return unavailable;
                    case 2:
                        return new HttpResponseMessage(HttpStatusCode.Unauthorized);
                    case 3:
                        return Json(HttpStatusCode.OK, new { data = new { streamCurrent = true } });
                    default:
                        entered.TrySetResult();
                        try { await Task.Delay(Timeout.InfiniteTimeSpan, token); }
                        finally { stopped.TrySetResult(); }
                        throw new InvalidOperationException("Expected shutdown cancellation.");
                }
            }
            finally { inFlight--; }
        });
        using var worker = BuildWorker(manager, http, clock);
        await worker.StartAsync(default);
        Require(await clock.StepAsync() == TimeSpan.FromSeconds(7), "Heartbeat did not honor Retry-After during outage.");
        await clock.StepAsync();
        await clock.StepAsync();
        var interval = await clock.StepAsync();
        Require(interval == TimeSpan.FromSeconds(initial.HeartbeatIntervalSeconds), "Normal interval did not resume.");
        await entered.Task.WaitAsync(TestLimit);
        Require(requests.Select(r => r.Sequence).SequenceEqual([1, 2, 3, 4])
            && requests.All(r => r.StreamId == stream)
            && requests.Select(r => r.MemoryUsage).SequenceEqual(new double?[] { 1, 2, 3, 4 })
            && requests[0].Timestamp < requests[2].Timestamp
            && requests.All(r => r.CpuUsage is null), "Worker replayed stale metrics or reset ordering on renewal.");
        Require(tokens.SequenceEqual([initial.AgentToken, initial.AgentToken, rotated.AgentToken, rotated.AgentToken])
            && store.Current == rotated && renewal.Refreshes == 2, "Worker did not use shared credential renewal.");
        using var shutdown = new CancellationTokenSource(TestLimit);
        await worker.StopAsync(shutdown.Token);
        await stopped.Task.WaitAsync(TestLimit);
        Require(maxInFlight == 1 && inFlight == 0, "Heartbeat requests overlapped or outlived shutdown.");
        Require(HeartbeatHostedService.RetryDelay(99, TimeSpan.FromHours(1)) == TimeSpan.FromSeconds(300)
            && HeartbeatHostedService.RetryDelay(6, null) >= TimeSpan.FromSeconds(32), "Retry delay is not bounded exponential backoff.");
    }

    public static async Task RevocationAsync()
    {
        var clock = new ManualClock();
        var renewal = new RenewalFixture(AgentRegistrationResponse.Failure("synthetic revocation"));
        using var manager = new AgentCredentialManager(new MemoryStore(FixtureCredentials.Create()), renewal, clock);
        var called = 0;
        using var http = CreateHttp((_, _) =>
        {
            called++;
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.Unauthorized));
        });
        using var worker = BuildWorker(manager, http, clock);
        await worker.StartAsync(default);
        await clock.StepAsync();
        try
        {
            await worker.ExecuteTask!.WaitAsync(TestLimit);
            throw new InvalidOperationException("Expected owner-authorized recovery requirement.");
        }
        catch (InvalidOperationException error) when (error.Message.Contains("Owner-authorized recovery is required"))
        {
            Require(called == 1 && renewal.Refreshes == 1, "Revocation did not stop the worker after the rejected renewal.");
        }
    }

    private static HeartbeatHostedService BuildWorker(AgentCredentialManager manager, HttpClient http, TimeProvider clock) =>
        new(NullLogger<HeartbeatHostedService>.Instance, manager, new AgentHeartbeatClient(http, clock),
            new SyntheticMetrics(), Options.Create(new HeartbeatOptions()), clock);

    private static HttpClient CreateHttp(Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> send) =>
        new(new FixtureExchangeHandler(send)) { BaseAddress = new Uri("https://fixture.example.test") };

    private static HttpResponseMessage Json(HttpStatusCode status, object body) => new(status) { Content = JsonContent.Create(body) };

    private static void Require(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException(message);
    }

    private sealed class SyntheticMetrics : IHeartbeatMetricsCollector
    {
        private int _sample;
        public HeartbeatMetrics Collect() => new(double.NaN, ++_sample);
    }

    private sealed class MemoryStore(AgentCredentials credential) : IAgentCredentialStore
    {
        public AgentCredentials Current { get; private set; } = credential;

        public Task<AgentCredentialLoadResult> LoadAsync(CancellationToken cancellationToken) =>
            Task.FromResult(AgentCredentialLoadResult.Available(Current));

        public Task StoreAsync(AgentCredentials replacement, CancellationToken cancellationToken)
        {
            Current = replacement;
            return Task.CompletedTask;
        }
    }

    private sealed class RenewalFixture(params AgentRegistrationResponse[] responses) : IAgentCredentialClient
    {
        public int Refreshes { get; private set; }

        public Task<AgentRegistrationResponse> RefreshAsync(AgentCredentials credentials, CancellationToken cancellationToken) =>
            Task.FromResult(responses[Refreshes++]);

        public Task<AgentRegistrationResponse> RecoverAsync(Guid endpointId, Guid deviceUuid, string recoveryCredential,
            CancellationToken cancellationToken) => throw new InvalidOperationException("Heartbeat attempted unrestricted recovery.");
    }

    private sealed class ManualClock : TimeProvider
    {
        private readonly Channel<ManualTimer> _timers = Channel.CreateUnbounded<ManualTimer>();
        private DateTimeOffset _now = DateTimeOffset.UtcNow;

        public override DateTimeOffset GetUtcNow() => _now;

        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            var timer = new ManualTimer(callback, state, dueTime);
            _timers.Writer.TryWrite(timer);
            return timer;
        }

        public async Task<TimeSpan> StepAsync()
        {
            using var timeout = new CancellationTokenSource(TestLimit);
            var timer = await _timers.Reader.ReadAsync(timeout.Token);
            _now += timer.Delay;
            timer.Tick();
            return timer.Delay;
        }

        private sealed class ManualTimer(TimerCallback callback, object? state, TimeSpan delay) : ITimer
        {
            public TimeSpan Delay { get; } = delay;
            public void Tick() => callback(state);
            public bool Change(TimeSpan dueTime, TimeSpan period) => throw new NotSupportedException();
            public void Dispose() { }
            public ValueTask DisposeAsync() => ValueTask.CompletedTask;
        }
    }
}
