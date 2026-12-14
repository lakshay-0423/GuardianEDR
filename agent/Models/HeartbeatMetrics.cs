namespace Guardian.Agent.Models;

public sealed record HeartbeatMetrics(double? CpuUsage, double? MemoryUsage)
{
    internal static double? ValidPercentage(double? value) =>
        value is >= 0 and <= 100 ? value : null;
}
