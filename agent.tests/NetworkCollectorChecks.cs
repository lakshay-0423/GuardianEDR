using System.Buffers.Binary;
using System.Diagnostics;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using Guardian.Agent.Configuration;
using Guardian.Agent.Models;
using Guardian.Agent.Services;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;

internal static class NetworkCollectorChecks
{
    public static Task UnitAsync()
    {
        var rows = new List<NetworkObservation>();
        var table = new byte[60];
        table[0] = 1;
        IPAddress.Parse("fe80::1").GetAddressBytes().CopyTo(table, 4);
        BinaryPrimitives.WriteUInt32BigEndian(table.AsSpan(20), 12);
        BinaryPrimitives.WriteUInt16BigEndian(table.AsSpan(24), 443);
        IPAddress.Parse("::ffff:127.0.0.1").GetAddressBytes().CopyTo(table, 28);
        BinaryPrimitives.WriteUInt16BigEndian(table.AsSpan(48), 65000);
        table[52] = (byte)TcpState.Established;
        table[56] = 42;
        WindowsNetworkProvider.Parse(table, NetworkProtocol.TCP, true, 1, rows);
        var row = rows.Single();
        Require(row.Key.LocalAddress.Equals(IPAddress.Parse("fe80::1%12")) && row.Key.LocalPort == 443 &&
            row.Key.RemoteAddress!.IsIPv4MappedToIPv6 && row.Key.RemotePort == 65000 && row.Key.ProcessId == 42,
            "Scoped IPv6, mapped address, PID or port conversion failed.");
        try
        {
            WindowsNetworkProvider.Parse(table, NetworkProtocol.TCP, true, 0, []);
            throw new Exception("Oversized snapshot was accepted.");
        }
        catch (InvalidDataException) { }
        try
        {
            WindowsNetworkProvider.Parse(table.AsSpan(0, 59), NetworkProtocol.TCP, true, 1, []);
            throw new Exception("Truncated snapshot was accepted.");
        }
        catch (InvalidDataException) { }

        var provider = new TestProvider();
        var sink = new Capture();
        var collector = new NetworkCollector(provider, sink, TimeProvider.System);
        Require(!new NetworkMonitoringOptions().Enabled, "Monitoring must default off.");
        collector.Poll(default);
        provider.Rows = [row, row];
        collector.Poll(default);
        provider.Failed = true;
        try { collector.Poll(default); }
        catch (IOException) { }
        provider.Failed = false;
        collector.Poll(default);
        Require(sink.Events.Count == 1, "Repeated observations or a failed snapshot emitted a duplicate.");
        provider.Rows = [row with { State = TcpState.CloseWait }];
        collector.Poll(default);
        provider.Rows = [];
        collector.Poll(default);
        provider.Rows = [row];
        collector.Poll(default);
        Require(sink.Events.Count == 3 && sink.Events.Select(item => item.EventId).Distinct().Count() == 3,
            "Transition, removal and reappearance did not preserve observation identities.");
        Require(sink.Events[0] is { SchemaVersion: 1, Category: TelemetryCategory.NETWORK,
            EventType: TelemetryEventType.NETWORK_CONNECTION_OBSERVED, Source: "windows.network",
            Payload: { Direction: null, ObservationKind: "TCP_CONNECTION", AddressFamily: "IPv6" } } &&
            sink.Events[0].OccurredAt.Kind == DateTimeKind.Utc, "Invalid normalized envelope.");
        var submitted = new Submission();
        var production = new NetworkTelemetrySubmissionSink(NullLogger<NetworkTelemetrySubmissionSink>.Instance, submitted);
        var eventToSubmit = sink.Events[0];
        production.Publish(eventToSubmit with { Payload = eventToSubmit.Payload with { ProcessId = Environment.ProcessId } });
        production.Publish(eventToSubmit);
        Require(submitted.EventIds.SequenceEqual([eventToSubmit.EventId]),
            "Agent TCP exclusion suppressed another process or changed the accepted producer identity.");
        using var stopped = new CancellationTokenSource();
        stopped.Cancel();
        try
        {
            collector.Poll(stopped.Token);
            throw new Exception("Cancellation was ignored.");
        }
        catch (OperationCanceledException) { }
        return Task.CompletedTask;
    }

    public static async Task RuntimeAsync()
    {
        using var process = Process.GetCurrentProcess();
        var cpu = process.TotalProcessorTime;
        var handles = process.HandleCount;
        var threads = process.Threads.Count;
        var workingSet = process.WorkingSet64;
        var privateBytes = process.PrivateMemorySize64;
        var elapsed = Stopwatch.StartNew();
        await RunFamilyAsync(IPAddress.Loopback);
        Require(Socket.OSSupportsIPv6, "The Windows fixture requires IPv6 to verify both address families.");
        await RunFamilyAsync(IPAddress.IPv6Loopback);
        var read = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var options = new NetworkMonitoringOptions { Enabled = true };
        var provider = new FilterProvider(new WindowsNetworkProvider(options), _ => false, () => read.TrySetResult());
        using var service = new NetworkMonitoringHostedService(Options.Create(options),
            new NetworkCollector(provider, new Capture(), TimeProvider.System),
            NullLogger<NetworkMonitoringHostedService>.Instance);
        using var shutdown = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        await service.StartAsync(shutdown.Token);
        await read.Task.WaitAsync(shutdown.Token);
        await service.StopAsync(shutdown.Token);
        Require(service.ExecuteTask!.IsCompleted && !shutdown.IsCancellationRequested, "Collector did not stop promptly.");
        process.Refresh();
        Console.WriteLine($"Fixture window {elapsed.ElapsedMilliseconds} ms, CPU delta {(process.TotalProcessorTime - cpu).TotalMilliseconds:F0} ms, " +
            $"working set KiB {workingSet / 1024}->{process.WorkingSet64 / 1024}, private KiB {privateBytes / 1024}->{process.PrivateMemorySize64 / 1024}, " +
            $"handles {handles}->{process.HandleCount}, threads {threads}->{process.Threads.Count}.");
    }

    private static async Task RunFamilyAsync(IPAddress address)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var token = timeout.Token;
        using var listener = new TcpListener(address, 0);
        listener.Start();
        var serverPort = ((IPEndPoint)listener.LocalEndpoint).Port;
        using var udp = new UdpClient(new IPEndPoint(address, 0));
        var udpPort = ((IPEndPoint)udp.Client.LocalEndPoint!).Port;
        int? clientPort = null;
        var includeFixture = false;
        var provider = new WindowsNetworkProvider(new NetworkMonitoringOptions());
        var fixture = new FilterProvider(provider, row => includeFixture && row.Key.ProcessId == Environment.ProcessId &&
            row.Key.LocalAddress.Equals(address) && (row.Key.Protocol == NetworkProtocol.UDP
                ? row.Key.LocalPort == udpPort : row.Key.LocalPort == serverPort || row.Key.LocalPort == clientPort) &&
            (row.Key.RemoteAddress is null || row.Key.RemoteAddress.Equals(address)));
        var sink = new Capture();
        var collector = new NetworkCollector(fixture, sink, TimeProvider.System);
        collector.Poll(token);
        includeFixture = true;
        collector.Poll(token);
        Require(sink.Events.Any(item => item.Payload is { ObservationKind: "TCP_LISTENER", State: "Listen",
            RemoteAddress: null, RemotePort: null } && item.Payload.LocalPort == serverPort), "Expected TCP listener was absent.");
        Require(sink.Events.Any(item => item.Payload is { ObservationKind: "UDP_ENDPOINT", State: null,
            RemoteAddress: null, RemotePort: null } && item.Payload.LocalPort == udpPort), "Expected bound UDP endpoint was absent.");
        sink.Events.Clear();
        var (client, server) = await ConnectAsync(listener, address, serverPort, token);
        using (client)
        using (server)
        {
            clientPort = ((IPEndPoint)client.Client.LocalEndPoint!).Port;
            var delay = Stopwatch.StartNew();
            collector.Poll(token);
            Console.WriteLine($"{address.AddressFamily}: first manual post-connect poll published in {delay.Elapsed.TotalMilliseconds:F1} ms.");
            Require(sink.Events.Count == 2, "Expected both established TCP loopback sides.");
            foreach (var (local, remote) in new[] { (serverPort, clientPort.Value), (clientPort.Value, serverPort) })
                Require(sink.Events.Any(item => item.Payload.LocalPort == local && item.Payload.RemotePort == remote &&
                    item.Payload.LocalAddress == address.ToString() && item.Payload.RemoteAddress == address.ToString() &&
                    item.Payload.State == "Established" && item.Payload.ProcessId == Environment.ProcessId &&
                    item.Payload.Direction is null), "Established TCP metadata differs from its loopback fixture.");
            var delivery = new Submission();
            var production = new NetworkTelemetrySubmissionSink(NullLogger<NetworkTelemetrySubmissionSink>.Instance, delivery);
            foreach (var observed in sink.Events) production.Publish(observed);
            Require(delivery.EventIds.Count == 0, "A native TCP observation owned by the collecting process reached delivery.");
            collector.Poll(token);
            Require(sink.Events.Count == 2, "An unchanged native snapshot emitted duplicate events.");
        }
        while (fixture.Read(token).Any(row => row.State == TcpState.Established))
            await Task.Delay(50, token);
        collector.Poll(token);
        udp.Dispose();
        Require(!fixture.Read(token).Any(row => row.Key.Protocol == NetworkProtocol.UDP), "UDP endpoint remained after disposal.");
        var missed = 0;
        for (var trial = 0; trial < 3; trial++)
        {
            var (shortClient, shortServer) = await ConnectAsync(listener, address, serverPort, token);
            clientPort = ((IPEndPoint)shortClient.Client.LocalEndPoint!).Port;
            shortClient.Dispose();
            shortServer.Dispose();
            if (!fixture.Read(token).Any(row => row.Key.RemotePort == clientPort || row.Key.LocalPort == clientPort)) missed++;
        }
        Console.WriteLine($"{address.AddressFamily}: TCP listener and both established sides verified, closure state/disappearance verified, " +
            $"bound UDP and cleanup verified, short-lived tuples absent at post-close sampling {missed}/3.");
    }

    private static async Task<(TcpClient Client, TcpClient Server)> ConnectAsync(TcpListener listener, IPAddress address,
        int port, CancellationToken cancellation)
    {
        var client = new TcpClient(address.AddressFamily);
        try
        {
            client.LingerState = new LingerOption(true, 0);
            await client.ConnectAsync(address, port, cancellation);
            return (client, await listener.AcceptTcpClientAsync(cancellation));
        }
        catch
        {
            client.Dispose();
            throw;
        }
    }

    private static void Require(bool condition, string description)
    {
        if (!condition) throw new Exception(description);
    }

    private sealed class Capture : INetworkTelemetrySink
    {
        public List<TelemetryEnvelope<NetworkEventPayload>> Events { get; } = [];
        public void Publish(TelemetryEnvelope<NetworkEventPayload> observation) => Events.Add(observation);
    }

    private sealed class Submission : ITelemetrySubmission
    {
        public List<Guid> EventIds { get; } = [];
        public bool TrySubmit<T>(TelemetryEnvelope<T> envelope)
        {
            EventIds.Add(envelope.EventId);
            return true;
        }
    }

    private sealed class TestProvider : INetworkObservationProvider
    {
        public IReadOnlyList<NetworkObservation> Rows { get; set; } = [];
        public bool Failed { get; set; }
        public IReadOnlyList<NetworkObservation> Read(CancellationToken cancellation) =>
            Failed ? throw new IOException() : Rows;
    }

    private sealed class FilterProvider(INetworkObservationProvider provider, Func<NetworkObservation, bool> filter,
        Action? onRead = null)
        : INetworkObservationProvider
    {
        public IReadOnlyList<NetworkObservation> Read(CancellationToken cancellation)
        {
            var result = provider.Read(cancellation).Where(filter).ToArray();
            onRead?.Invoke();
            return result;
        }
    }
}
