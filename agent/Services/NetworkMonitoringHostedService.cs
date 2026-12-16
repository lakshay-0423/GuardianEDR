using System.ComponentModel;
using System.Diagnostics;
using System.Net.NetworkInformation;
using Guardian.Agent.Configuration;
using Guardian.Agent.Models;
using Microsoft.Extensions.Options;

namespace Guardian.Agent.Services;

internal interface INetworkTelemetrySink
{
    void Publish(TelemetryEnvelope<NetworkEventPayload> observation);
}

internal sealed class NetworkTelemetrySubmissionSink(ILogger<NetworkTelemetrySubmissionSink> logger,
    ITelemetrySubmission submission) : INetworkTelemetrySink
{
    public void Publish(TelemetryEnvelope<NetworkEventPayload> observation)
    {
        logger.LogDebug("Network observation {EventId} {Kind} {State}", observation.EventId,
            observation.Payload.ObservationKind, observation.Payload.State);
        // Delivery itself opens sockets. Only omit TCP observations owned by this agent process.
        if (observation.Payload.Protocol == "TCP" && observation.Payload.ProcessId == Environment.ProcessId) return;
        submission.TrySubmit(observation);
    }
}

internal sealed class NetworkCollector(INetworkObservationProvider provider, INetworkTelemetrySink sink, TimeProvider clock)
{
    private Dictionary<NetworkEndpointKey, TcpState?>? previous;

    public void Poll(CancellationToken cancellation)
    {
        var started = clock.GetUtcNow();
        var snapshot = provider.Read(cancellation);
        var observedAt = clock.GetUtcNow();
        var current = new Dictionary<NetworkEndpointKey, TcpState?>();
        var names = new Dictionary<int, string?>();
        foreach (var row in snapshot)
        {
            cancellation.ThrowIfCancellationRequested();
            if (!current.TryAdd(row.Key, row.State) || previous is null ||
                (previous.TryGetValue(row.Key, out var state) && state == row.State))
                continue;

            var key = row.Key;
            var kind = key.Protocol == NetworkProtocol.UDP ? "UDP_ENDPOINT" :
                row.State == TcpState.Listen ? "TCP_LISTENER" : "TCP_CONNECTION";
            string? name = null;
            if (key.ProcessId is int pid && !names.TryGetValue(pid, out name) && names.Count < 128)
            {
                name = ReadName(pid, started);
                names.Add(pid, name);
            }
            sink.Publish(TelemetryMapping.FromNetwork(observedAt, new(key.LocalAddress.ToString(), key.LocalPort,
                key.RemoteAddress?.ToString(), key.RemotePort, key.Protocol.ToString(), null, key.ProcessId,
                kind, row.State?.ToString(), name,
                key.LocalAddress.AddressFamily == System.Net.Sockets.AddressFamily.InterNetwork ? "IPv4" : "IPv6")));
        }
        previous = current;
    }

    private static string? ReadName(int pid, DateTimeOffset started)
    {
        try
        {
            using var process = Process.GetProcessById(pid);
            if (process.StartTime.ToUniversalTime() > started.UtcDateTime || process.HasExited) return null;
            var name = process.ProcessName;
            return name.Length is > 0 and <= 255 ? name : null;
        }
        catch (Exception error) when (error is Win32Exception or ArgumentException or InvalidOperationException or NotSupportedException)
        {
            return null;
        }
    }
}

internal sealed class NetworkMonitoringHostedService(IOptions<NetworkMonitoringOptions> options,
    NetworkCollector collector, ILogger<NetworkMonitoringHostedService> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (!options.Value.Enabled) return;
        await Task.Yield();
        var failed = false;
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                collector.Poll(stoppingToken);
                if (failed) logger.LogInformation("Windows network snapshots recovered.");
                failed = false;
            }
            catch (Exception error) when (error is Win32Exception or IOException or InvalidDataException)
            {
                if (!failed) logger.LogWarning("Windows network snapshot unavailable ({FailureType}).", error.GetType().Name);
                failed = true;
            }
            await Task.Delay(TimeSpan.FromSeconds(options.Value.IntervalSeconds), stoppingToken);
        }
    }
}
