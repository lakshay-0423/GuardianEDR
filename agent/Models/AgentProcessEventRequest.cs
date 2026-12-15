namespace Guardian.Agent.Models;

public sealed record ProcessEventPayload(
    int ProcessId,
    string? ProcessName,
    string? ExecutablePath,
    int? ParentProcessId,
    string? ParentProcessName,
    string? CommandLine,
    string? Username);
