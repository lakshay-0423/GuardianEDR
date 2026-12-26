using System.Security.Cryptography;
using System.Text.Json;
using Guardian.Agent.Communication;
using Guardian.Agent.Models;
using Guardian.Agent.Services;

internal sealed class ResponseFixture(AgentCredentials initial) : IAgentCredentialStore
{
    private bool rotated;
    public Task<AgentCredentialLoadResult> LoadAsync(CancellationToken ct) =>
        Task.FromResult(AgentCredentialLoadResult.Available(initial));
    public Task StoreAsync(AgentCredentials credentials, CancellationToken ct)
    {
        rotated = credentials.AgentToken != initial.AgentToken;
        return Task.CompletedTask;
    }
    internal static async Task<int> Run()
    {
        using var input = JsonDocument.Parse((await Console.In.ReadLineAsync())!);
        var data = input.RootElement;
        var uri = new Uri(data.GetProperty("base").GetString()!);
        if (!uri.IsLoopback || uri.Host != "127.0.0.1") return 2;
        var c = data.GetProperty("credentials").Deserialize<AgentCredentials>(new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
        using var device = ECDsa.Create();
        device.ImportFromPem(data.GetProperty("device").GetString());
        var pin = data.GetProperty("pin").Deserialize<ResponsePin>()!;
        var compact = data.GetProperty("compact").GetString()!;
        ResponseDelivery.Verify(compact,c,device,pin);
        void Reject(string wire, ResponsePin trust)
        {
            try { ResponseDelivery.Verify(wire,c,device,trust); }
            catch (Exception ex) when (ex is CryptographicException or InvalidDataException) { return; }
            throw new Exception("Unsafe envelope accepted");
        }
        Reject(compact,pin with { Kid="unknown" });
        Reject(compact,pin with { Revoked=true });
        Reject(compact,pin with { Until=1 });
        using var wrong = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        Reject(compact,pin with { Pem=wrong.ExportSubjectPublicKeyInfoPem() });
        var index = compact.IndexOf('.')+2;
        Reject(compact[..index]+(compact[index]=='A'?'B':'A')+compact[(index+1)..],pin);
        using var http = new HttpClient(new HttpClientHandler { AllowAutoRedirect=false })
            { BaseAddress=uri,Timeout=TimeSpan.FromSeconds(5),MaxResponseContentBufferSize=4096 };
        var store = new ResponseFixture(c with { AccessExpiresAt=DateTimeOffset.UtcNow.AddSeconds(-1) });
        using var manager = new AgentCredentialManager(store,new AgentRegistrationClient(http),TimeProvider.System);
        var receipt = Path.Combine(Path.GetTempPath(),Guid.NewGuid().ToString("N"));
        try
        {
            var ack = await new ResponseDelivery(http,manager).PollAsync(device,()=>pin,receipt,CancellationToken.None);
            return ack && store.rotated && File.Exists(receipt) ? 0 : 3;
        }
        finally { File.Delete(receipt); File.Delete(receipt+".pending"); File.Delete(receipt+".guard"); }
    }
}
