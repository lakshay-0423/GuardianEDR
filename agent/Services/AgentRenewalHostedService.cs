namespace Guardian.Agent.Services;

public sealed class AgentRenewalHostedService(AgentCredentialManager credentials) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(5));
        while (await timer.WaitForNextTickAsync(stoppingToken))
            await credentials.GetAsync(stoppingToken);
    }
}
