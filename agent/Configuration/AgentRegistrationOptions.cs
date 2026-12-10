using System.ComponentModel.DataAnnotations;
using System.Text.RegularExpressions;

namespace Guardian.Agent.Configuration;

public sealed class AgentRegistrationOptions
{
    public const string SectionName = "Registration";
    public const string EnrollmentTokenVariable = "GUARDIAN_AGENT_Enrollment__Token";
    public const string RecoveryTokenVariable = "GUARDIAN_AGENT_Recovery__Token";
    public const string RecoveryEndpointVariable = "GUARDIAN_AGENT_Recovery__EndpointId";

    [Required]
    [Url]
    public string BackendBaseUrl { get; init; } = string.Empty;

    [Range(1, 120)]
    public int TimeoutSeconds { get; init; } = 15;

    [Range(5, 300)]
    public int MaxRenewalRetrySeconds { get; init; } = 60;

    public bool AllowLoopbackHttp { get; init; }

    public string? EnrollmentToken { get; set; }
    public string? RecoveryToken { get; set; }
    public string? RecoveryEndpoint { get; set; }

    public void LoadEnrollmentToken()
    {
        EnrollmentToken = Environment.GetEnvironmentVariable(EnrollmentTokenVariable);
        RecoveryToken = Environment.GetEnvironmentVariable(RecoveryTokenVariable);
        RecoveryEndpoint = Environment.GetEnvironmentVariable(RecoveryEndpointVariable);
    }

    public bool AcceptsBackendUrl(bool isDevelopment) =>
        Uri.TryCreate(BackendBaseUrl, UriKind.Absolute, out var uri)
        && string.IsNullOrEmpty(uri.UserInfo)
        && string.IsNullOrEmpty(uri.Query)
        && string.IsNullOrEmpty(uri.Fragment)
        && (uri.Scheme == Uri.UriSchemeHttps
            || (uri.Scheme == Uri.UriSchemeHttp && uri.IsLoopback && isDevelopment && AllowLoopbackHttp));

    public static bool IsValidEnrollmentToken(string? token) =>
        token is { Length: 43 } && Regex.IsMatch(token, @"\A[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]\z");
}
