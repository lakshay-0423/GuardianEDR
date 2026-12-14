using System.Runtime.InteropServices;
using Guardian.Agent.Models;

namespace Guardian.Agent.Services;

public sealed class SystemHeartbeatMetricsCollector : IHeartbeatMetricsCollector
{
    private readonly ILogger<SystemHeartbeatMetricsCollector> _logger;
    private readonly Func<SystemCpuSample?> _readCpu;
    private readonly Func<double?> _readMemory;
    private SystemCpuSample? _previousCpuSample;

    public SystemHeartbeatMetricsCollector(ILogger<SystemHeartbeatMetricsCollector> logger)
        : this(logger, ReadCpuSample, ReadMemoryLoad) { }

    internal SystemHeartbeatMetricsCollector(ILogger<SystemHeartbeatMetricsCollector> logger,
        Func<SystemCpuSample?> readCpu, Func<double?> readMemory)
    {
        _logger = logger;
        _readCpu = readCpu;
        _readMemory = readMemory;
    }

    public HeartbeatMetrics Collect() => new(
        CpuUsage: GetCpuUsage(),
        MemoryUsage: GetMemoryUsage());

    private double? GetCpuUsage()
    {
        try
        {
            var previous = _previousCpuSample;
            var current = _readCpu();
            _previousCpuSample = current;
            if (previous is not { } previousSample || current is not { } currentSample)
                return null;

            var kernel = currentSample.KernelTime - previousSample.KernelTime;
            var user = currentSample.UserTime - previousSample.UserTime;
            var idle = currentSample.IdleTime - previousSample.IdleTime;
            var total = (double)kernel + user;
            if (kernel < 0 || user < 0 || idle < 0 || idle > kernel || total <= 0)
                return null;

            return HeartbeatMetrics.ValidPercentage(100d * (total - idle) / total);
        }
        catch (Exception exception) when (exception is DllNotFoundException or EntryPointNotFoundException)
        {
            _logger.LogDebug("Windows system CPU usage is unavailable.");
            _previousCpuSample = null;
            return null;
        }
    }

    private double? GetMemoryUsage()
    {
        try
        {
            return HeartbeatMetrics.ValidPercentage(_readMemory());
        }
        catch (Exception exception) when (exception is DllNotFoundException or EntryPointNotFoundException)
        {
            _logger.LogDebug("Windows system memory usage is unavailable.");
            return null;
        }
    }

    private static SystemCpuSample? ReadCpuSample() =>
        GetSystemTimes(out var idle, out var kernel, out var user)
            ? new SystemCpuSample(idle.ToLong(), kernel.ToLong(), user.ToLong())
            : null;

    private static double? ReadMemoryLoad()
    {
        var status = new MemoryStatusEx { Length = (uint)Marshal.SizeOf<MemoryStatusEx>() };
        return GlobalMemoryStatusEx(ref status) ? status.MemoryLoad : null;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetSystemTimes(
        out FileTime idleTime,
        out FileTime kernelTime,
        out FileTime userTime);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GlobalMemoryStatusEx(ref MemoryStatusEx memoryStatus);

    [StructLayout(LayoutKind.Sequential)]
    private readonly struct FileTime(uint lowDateTime, uint highDateTime)
    {
        private readonly uint _lowDateTime = lowDateTime;
        private readonly uint _highDateTime = highDateTime;

        public long ToLong() => ((long)_highDateTime << 32) | _lowDateTime;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Auto)]
    private struct MemoryStatusEx
    {
        public uint Length;
        public uint MemoryLoad;
        public ulong TotalPhysical;
        public ulong AvailablePhysical;
        public ulong TotalPageFile;
        public ulong AvailablePageFile;
        public ulong TotalVirtual;
        public ulong AvailableVirtual;
        public ulong AvailableExtendedVirtual;
    }

    internal readonly record struct SystemCpuSample(long IdleTime, long KernelTime, long UserTime);
}
