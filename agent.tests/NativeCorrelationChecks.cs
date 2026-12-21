using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text.Json;
using Guardian.Agent.Configuration;
using Guardian.Agent.Models;
using Guardian.Agent.Services;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;

internal static class NativeCorrelationChecks
{
    public static async Task EmitAsync(string nodePath)
    {
        using var directory = new TestDirectory();
        Directory.CreateDirectory(directory.Path);
        var name = $"guardianlink{Guid.NewGuid():N}"[..23];
        var image = Path.Combine(directory.Path, name + ".exe");
        File.Copy(nodePath, image);
        var observed = new ConcurrentQueue<ProcessTelemetryEvent>();
        using var monitor = new WmiProcessMonitor(NullLogger<WmiProcessMonitor>.Instance,
            Options.Create(new ProcessMonitoringOptions { ProcessNameFilter = name, FallbackScanIntervalSeconds = 1 }));
        monitor.ProcessEventReceived += (_, item) => observed.Enqueue(item);
        monitor.Start();
        var info = new ProcessStartInfo(image)
        {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true, RedirectStandardOutput = true,
        };
        info.ArgumentList.Add("-e");
        info.ArgumentList.Add("""
            const {createServer, createConnection} = require('node:net');
            const {createSocket} = require('node:dgram');
            process.stdin.once('data', () => {
              const server = createServer();
              server.listen(0, '127.0.0.1', () => {
                const tcp = createConnection(server.address().port, '127.0.0.1', () => {
                  const udp = createSocket('udp4');
                  udp.bind(0, '127.0.0.1', () => console.log(JSON.stringify([tcp.localPort, udp.address().port])));
                });
              });
            });
            process.stdin.once('end', () => process.exit(0));
            """);
        using var child = Process.Start(info) ?? throw new InvalidOperationException("Could not start held fixture.");
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        var token = timeout.Token;
        try
        {
            ProcessTelemetryEvent? start;
            while ((start = observed.FirstOrDefault(item => item.ProcessId == child.Id && item.EventType == ProcessEventType.Started)) is null)
                await Task.Delay(25, token);
            var provider = new WindowsNetworkProvider(new NetworkMonitoringOptions { LoopbackFixtureProcessId = child.Id });
            var sink = new Capture();
            var collector = new NetworkCollector(provider, sink, TimeProvider.System);
            collector.Poll(token);
            await child.StandardInput.WriteLineAsync("open");
            var line = await child.StandardOutput.ReadLineAsync(token)
                ?? throw new InvalidOperationException("The held fixture did not report its loopback ports.");
            var ports = JsonSerializer.Deserialize<int[]>(line) ?? [];
            if (ports.Length != 2) throw new InvalidOperationException("Expected a TCP port and a UDP port.");
            TelemetryEnvelope<NetworkEventPayload>? tcp, udp;
            do
            {
                collector.Poll(token);
                tcp = sink.Events.FirstOrDefault(item => item.Payload is { ObservationKind: "TCP_CONNECTION", State: "Established" }
                    && item.Payload.LocalPort == ports[0]);
                udp = sink.Events.FirstOrDefault(item => item.Payload.ObservationKind == "UDP_ENDPOINT"
                    && item.Payload.LocalPort == ports[1]);
                if (tcp is null || udp is null) await Task.Delay(25, token);
            } while (tcp is null || udp is null);
            var records = new[]
            {
                TelemetryDeliveryWorker.SerializeEnvelope(TelemetryMapping.FromProcess(start)),
                TelemetryDeliveryWorker.SerializeEnvelope(tcp),
                TelemetryDeliveryWorker.SerializeEnvelope(udp),
            };
            Console.WriteLine(JsonSerializer.Serialize(records.Select(record => JsonSerializer.Deserialize<JsonElement>(record))));
        }
        finally
        {
            child.StandardInput.Close();
            if (!child.WaitForExit(2000))
            {
                child.Kill();
                await child.WaitForExitAsync();
            }
            monitor.Stop();
        }
    }

    private sealed class Capture : INetworkTelemetrySink
    {
        public List<TelemetryEnvelope<NetworkEventPayload>> Events { get; } = [];
        public void Publish(TelemetryEnvelope<NetworkEventPayload> observation) => Events.Add(observation);
    }
}
