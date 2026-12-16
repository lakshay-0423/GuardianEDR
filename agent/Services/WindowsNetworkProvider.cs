using System.Buffers.Binary;
using System.ComponentModel;
using System.Net;
using System.Net.NetworkInformation;
using System.Runtime.InteropServices;
using Guardian.Agent.Configuration;

namespace Guardian.Agent.Services;

internal enum NetworkProtocol { TCP, UDP }

internal sealed record NetworkEndpointKey(NetworkProtocol Protocol, IPAddress LocalAddress, int LocalPort,
    IPAddress? RemoteAddress, int? RemotePort, int? ProcessId);

internal sealed record NetworkObservation(NetworkEndpointKey Key, TcpState? State);

internal interface INetworkObservationProvider
{
    IReadOnlyList<NetworkObservation> Read(CancellationToken cancellation);
}

internal sealed class WindowsNetworkProvider(NetworkMonitoringOptions options) : INetworkObservationProvider
{
    private const uint InsufficientBuffer = 122;
    private const int MaxTableBytes = 2 * 1024 * 1024;
    private const int TcpOwnerPidAll = 5;
    private const int UdpOwnerPid = 1;
    private enum InternetFamily : uint { IPv4 = 2, IPv6 = 23 }

    public IReadOnlyList<NetworkObservation> Read(CancellationToken cancellation)
    {
        var rows = new List<NetworkObservation>();
        foreach (var (enabled, protocol) in new[] { (options.IncludeTcp, NetworkProtocol.TCP), (options.IncludeUdp, NetworkProtocol.UDP) })
        {
            if (!enabled) continue;
            if (options.IncludeIPv4) ReadTable(rows, protocol, InternetFamily.IPv4, cancellation);
            if (options.IncludeIPv6) ReadTable(rows, protocol, InternetFamily.IPv6, cancellation);
        }
        if (options.LoopbackFixtureProcessId is not int fixturePid) return rows;
        return rows.Where(row => row.Key.ProcessId == fixturePid && IPAddress.IsLoopback(row.Key.LocalAddress)
            && (row.Key.RemoteAddress is null || IPAddress.IsLoopback(row.Key.RemoteAddress))).ToArray();
    }

    private void ReadTable(List<NetworkObservation> rows, NetworkProtocol protocol, InternetFamily family, CancellationToken cancellation)
    {
        byte[]? buffer = null;
        uint size = 0;
        for (var attempt = 0; attempt < 4; attempt++)
        {
            cancellation.ThrowIfCancellationRequested();
            var error = protocol == NetworkProtocol.TCP
                ? GetExtendedTcpTable(buffer, ref size, false, family, TcpOwnerPidAll, 0)
                : GetExtendedUdpTable(buffer, ref size, false, family, UdpOwnerPid, 0);
            if (error == 0 && buffer is not null)
            {
                if (size > buffer.Length) throw new InvalidDataException("Network table exceeded its allocated buffer.");
                Parse(buffer.AsSpan(0, (int)size), protocol, family == InternetFamily.IPv6,
                    options.MaximumEntries - rows.Count, rows, cancellation);
                return;
            }
            if (error != InsufficientBuffer) throw new Win32Exception((int)error);
            if (size < 4 || size > MaxTableBytes) throw new InvalidDataException("Network table size exceeds its bound.");
            buffer = new byte[size];
        }
        throw new IOException("Windows network table changed during bounded retries.");
    }

    internal static void Parse(ReadOnlySpan<byte> table, NetworkProtocol protocol, bool ipv6, int remaining,
        List<NetworkObservation> rows, CancellationToken cancellation = default)
    {
        var tcp = protocol == NetworkProtocol.TCP;
        // OWNER_PID rows contain 32-bit fields and inline addresses. The table count is one DWORD.
        var rowSize = (tcp, ipv6) switch { (true, true) => 56, (true, false) => 24, (false, true) => 28, _ => 12 };
        if (table.Length < 4) throw new InvalidDataException("Network table header is incomplete.");
        var count = ReadWord(table);
        if (count > (table.Length - 4) / rowSize || count > remaining)
            throw new InvalidDataException("Network table row count exceeds buffer or snapshot limits.");
        for (var index = 0; index < count; index++)
        {
            cancellation.ThrowIfCancellationRequested();
            var row = table.Slice(4 + index * rowSize, rowSize);
            var state = tcp ? ReadState(ReadWord(row[(ipv6 ? 48 : 0)..])) : null;
            var local = ReadAddress(row[(tcp && !ipv6 ? 4 : 0)..], ipv6);
            var localPort = ReadPort(row[(ipv6 ? 20 : tcp ? 8 : 4)..]);
            var pid = ReadWord(row[^4..]);
            IPAddress? remote = null;
            int? remotePort = null;
            if (tcp && state != TcpState.Listen)
            {
                var address = ReadAddress(row[(ipv6 ? 24 : 12)..], ipv6);
                var port = ReadPort(row[(ipv6 ? 44 : 16)..]);
                if (!address.Equals(IPAddress.Any) && !address.Equals(IPAddress.IPv6Any) && port != 0)
                {
                    remote = address;
                    remotePort = port;
                }
            }
            rows.Add(new(new(protocol, local, localPort, remote, remotePort, pid is > 0 and <= int.MaxValue ? (int)pid : null), state));
        }
    }

    private static uint ReadWord(ReadOnlySpan<byte> bytes) => BinaryPrimitives.ReadUInt32LittleEndian(bytes);
    private static ushort ReadPort(ReadOnlySpan<byte> bytes) => BinaryPrimitives.ReadUInt16BigEndian(bytes);
    private static TcpState? ReadState(uint state) => state is >= 1 and <= 12 ? (TcpState)state : null;
    private static IPAddress ReadAddress(ReadOnlySpan<byte> bytes, bool ipv6) => ipv6
        ? new IPAddress(bytes[..16], BinaryPrimitives.ReadUInt32BigEndian(bytes[16..]))
        : new IPAddress(bytes[..4]);

    [DllImport("iphlpapi.dll", ExactSpelling = true)]
    private static extern uint GetExtendedTcpTable([Out] byte[]? buffer, ref uint size, [MarshalAs(UnmanagedType.Bool)] bool order,
        InternetFamily family, int tableClass, uint reserved);

    [DllImport("iphlpapi.dll", ExactSpelling = true)]
    private static extern uint GetExtendedUdpTable([Out] byte[]? buffer, ref uint size, [MarshalAs(UnmanagedType.Bool)] bool order,
        InternetFamily family, int tableClass, uint reserved);
}
