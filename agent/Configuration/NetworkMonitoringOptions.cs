using System.ComponentModel.DataAnnotations;

namespace Guardian.Agent.Configuration;

internal sealed class NetworkMonitoringOptions
{
    public const string SectionName = "NetworkMonitoring";
    public bool Enabled { get; init; }
    public bool IncludeTcp { get; init; } = true;
    public bool IncludeUdp { get; init; } = true;
    public bool IncludeIPv4 { get; init; } = true;
    public bool IncludeIPv6 { get; init; } = true;
    [Range(1, 60)] public int IntervalSeconds { get; init; } = 5;
    [Range(16, 20000)] public int MaximumEntries { get; init; } = 4096;
    [Range(1, int.MaxValue)] public int? LoopbackFixtureProcessId { get; init; }
}
