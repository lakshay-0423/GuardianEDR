namespace Guardian.Agent.Configuration;

internal sealed class SecurityMonitoringOptions
{
    public const string SectionName = "SecurityMonitoring";
    public bool Enabled { get; init; }
    public string? FixtureProcessName { get; init; }
}
