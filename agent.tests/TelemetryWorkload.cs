using System.Diagnostics;
using System.Text.Json;
using Guardian.Agent.Communication;
using Guardian.Agent.Configuration;
using Guardian.Agent.Models;
using Guardian.Agent.Services;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;

internal static class TelemetryWorkload
{
    private sealed record Settings(string Backend, string Storage, AgentCredentials? Credentials);
    private sealed record Command(string Op, int Count, int Rate);
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    internal static async Task RunAsync()
    {
        var settings = JsonSerializer.Deserialize<Settings>(await Console.In.ReadLineAsync() ?? "", Json)
            ?? throw new InvalidOperationException("Fixture configuration missing.");
        if (!Uri.TryCreate(settings.Backend, UriKind.Absolute, out var backend) || !backend.IsLoopback
            || backend.Scheme != "http" || backend.UserInfo.Length != 0 || settings.Storage.Length == 0)
            throw new InvalidOperationException("Only a loopback HTTP fixture and explicit storage are supported.");
        var configuration = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["Registration:CredentialDirectory"] = settings.Storage,
        }).Build();
        var store = new WindowsAgentCredentialStore(settings.Storage);
        if (settings.Credentials is { } credentials)
            await store.StoreAsync(credentials, CancellationToken.None);
        using var http = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false })
        { BaseAddress = new Uri(backend.AbsoluteUri.TrimEnd('/') + "/"), Timeout = TimeSpan.FromSeconds(3) };
        var clock = TimeProvider.System;
        using var manager = new AgentCredentialManager(store, new AgentRegistrationClient(http), clock);
        using var worker = new TelemetryDeliveryWorker(NullLogger<TelemetryDeliveryWorker>.Instance, store, manager,
            new TelemetryBatchClient(http, clock), clock, Options.Create(new TelemetryDeliveryOptions()),
            Options.Create(new AgentRegistrationOptions { BackendBaseUrl = settings.Backend }), configuration);
        var capacity = new int[2];
        if (settings.Credentials is not null)
        {
            using var pressure = new TelemetryDeliveryWorker(NullLogger<TelemetryDeliveryWorker>.Instance, store, manager,
                new TelemetryBatchClient(http, clock), clock, Options.Create(new TelemetryDeliveryOptions { MemoryCapacity = 8 }),
                Options.Create(new AgentRegistrationOptions { BackendBaseUrl = settings.Backend }), configuration);
            for (var i = 0; i < 32; i++) capacity[Submit(pressure, i) ? 0 : 1]++;
            if (capacity[0] != 8 || capacity[1] != 24 || pressure.ReadCounters().Queue != 8)
                throw new InvalidOperationException("The production queue exceeded its configured capacity.");
        }
        await worker.StartAsync(CancellationToken.None);
        Write(new { ready = true, capacity });
        try
        {
            while (await Console.In.ReadLineAsync() is { } line)
            {
                var command = JsonSerializer.Deserialize<Command>(line, Json) ?? throw new InvalidOperationException("Invalid command.");
                if (command.Op == "snapshot")
                {
                    using var process = Process.GetCurrentProcess();
                    var counters = worker.ReadCounters();
                    Write(new { counters.Queue, counters.Durable, counters.Dropped, counters.StorageFailures, counters.Accepted,
                        counters.Duplicates, counters.Rejected, counters.Attempts, cpuMs = process.TotalProcessorTime.TotalMilliseconds,
                        workingSet = process.WorkingSet64, privateBytes = process.PrivateMemorySize64,
                        threads = process.Threads.Count, handles = process.HandleCount, managed = GC.GetTotalMemory(false) });
                    continue;
                }
                if (command.Op != "produce" || command.Count is < 1 or > 12000 || command.Rate is < 0 or > 100
                    || command.Rate == 0 && command.Count > 500)
                    throw new InvalidOperationException("Workload outside supported limits.");
                var elapsed = Stopwatch.StartNew();
                var accepted = new int[4];
                var rejected = new int[4];
                var peakQueue = 0;
                for (var i = 0; i < command.Count; i++)
                {
                    if (command.Rate > 0)
                    {
                        var remaining = TimeSpan.FromSeconds((double)i / command.Rate) - elapsed.Elapsed;
                        if (remaining > TimeSpan.Zero) await Task.Delay(remaining);
                    }
                    (Submit(worker, i) ? accepted : rejected)[i % 4]++;
                    peakQueue = Math.Max(peakQueue, worker.ReadCounters().Queue);
                }
                Write(new { accepted, rejected, peakQueue, durationMs = elapsed.Elapsed.TotalMilliseconds });
            }
        }
        finally
        {
            using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(8));
            await worker.StopAsync(stop.Token);
        }
    }

    private static bool Submit(TelemetryDeliveryWorker worker, int index)
    {
        var now = DateTimeOffset.UtcNow;
        return (index % 4) switch
        {
            0 => worker.TrySubmit(TelemetryMapping.FromProcess(new(ProcessEventType.Started, 42, "fixture.exe", null, null, null, null, null, now))),
            1 => worker.TrySubmit(TelemetryMapping.FromFile(new(FileEventType.Created, @"C:\fixture\load.txt", "load.txt", ".txt", now, 0, null))),
            2 => worker.TrySubmit(TelemetryMapping.FromNetwork(now, new("127.0.0.1", 5353, null, null, "UDP", null, null, "UDP_ENDPOINT", null, null, "IPv4"))),
            _ => worker.TrySubmit(TelemetryMapping.FromWindowsSecurity(now, now, new("Security", "Microsoft-Windows-Security-Auditing",
                4688, "1", 2, 42, "fixture.exe", null, null))),
        };
    }

    private static void Write<T>(T value) => Console.WriteLine(JsonSerializer.Serialize(value, Json));
}
