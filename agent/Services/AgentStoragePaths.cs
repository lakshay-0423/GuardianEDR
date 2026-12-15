namespace Guardian.Agent.Services;

internal static class AgentStoragePaths
{
    public static string Credentials(IConfiguration configuration) =>
        configuration["Registration:CredentialDirectory"] is { Length: > 0 } directory
            ? Path.GetFullPath(directory)
            : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "GuardianEDR");
}
