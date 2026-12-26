using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Guardian.Agent.Models;
using Guardian.Agent.Services;

internal sealed class ResponseJournalChecks : IDisposable
{
    readonly ECDsa device = ECDsa.Create(ECCurve.NamedCurves.nistP256);
    readonly ECDsa signer = ECDsa.Create(ECCurve.NamedCurves.nistP256);
    readonly string path = Path.Combine(Path.GetTempPath(),Guid.NewGuid().ToString("N"));
    readonly AgentCredentials c = new(Guid.NewGuid().ToString(),Guid.NewGuid().ToString(),30,
        DateTimeOffset.UtcNow,Guid.NewGuid(),Guid.NewGuid(),DateTimeOffset.UtcNow.AddMinutes(5),
        null,DateTimeOffset.UtcNow.AddHours(1),1);
    ResponsePin Pin => new("test",signer.ExportSubjectPublicKeyInfoPem(),1,
        DateTimeOffset.UtcNow.ToUnixTimeSeconds()+600,c.EndpointId,c.CredentialSessionId,true,false);
    ResponseJournal Journal => new(path,c,device);
    readonly Guid id = Guid.NewGuid();
    static string Encode(byte[] bytes) => Convert.ToBase64String(bytes).TrimEnd('=').Replace('+','-').Replace('/','_');
    string Wire(Action<JsonObject>? change = null)
    {
        var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        var body = JsonSerializer.SerializeToNode(new {
            aud="guardian.health.v1", sub=c.EndpointId, sid=c.CredentialSessionId,
            device=Convert.ToHexString(SHA256.HashData(device.ExportSubjectPublicKeyInfo())).ToLowerInvariant(),
            jti=id, request=Guid.NewGuid(), approval=Guid.NewGuid(), fingerprint=new string('a',64),
            action="DIAGNOSTICS",schemaVersion=1,parameters=new { profile="HEALTH" },iat=now,exp=now+60
        })!.AsObject();
        change?.Invoke(body);
        var input = Encode(JsonSerializer.SerializeToUtf8Bytes(new { alg="ES256",typ="JWT",kid="test" }))+
            "."+Encode(JsonSerializer.SerializeToUtf8Bytes(body));
        return input+"."+Encode(signer.SignData(Encoding.ASCII.GetBytes(input),HashAlgorithmName.SHA256));
    }
    static void Require(bool ok) { if (!ok) throw new Exception("Journal invariant failed"); }
    static void Reject(Action action)
    {
        try { action(); }
        catch (Exception ex) when (ex is InvalidDataException or CryptographicException or FileNotFoundException) { return; }
        throw new Exception("Unsafe command accepted");
    }
    public static Task Validation()
    {
        using var f = new ResponseJournalChecks();
        var wire = f.Wire();
        var pin = f.Pin;
        var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        foreach (var bad in new Action<JsonObject>[] {
            b=>b["action"]="UNKNOWN", b=>b["schemaVersion"]=2, b=>b["parameters"]!["profile"]="OTHER",
            b=>b["sub"]=Guid.NewGuid(), b=>b["sid"]=Guid.NewGuid(), b=>b["device"]="other",
            b=>b["aud"]="other", b=>b["extra"]=true, b=>b["exp"]=now-1,
            b=>b["iat"]=now+30, b=>b["exp"]=now+600, b=>b["approval"]=Guid.Empty
        }) Reject(()=>f.Journal.Process(f.Wire(bad),()=>pin));
        foreach (var bad in new[] { pin with { HealthEnabled=false }, pin with { Revoked=true },
            pin with { SessionId=Guid.NewGuid() },pin with { Kid="other" },pin with { Until=1 } })
            Reject(()=>f.Journal.Process(wire,()=>bad));
        var start = wire.LastIndexOf('.')+1;
        Reject(()=>f.Journal.Process(wire[..start]+(wire[start]=='A'?'B':'A')+wire[(start+1)..],()=>pin));
        Require(f.Journal.Process(wire,()=>pin).Result=="INERT_HEALTH");
        return Task.CompletedTask;
    }
    public static Task Replay()
    {
        using var f = new ResponseJournalChecks();
        var wire = f.Wire();
        var pin = f.Pin;
        var attempts = 0;
        void Count(string point) { if (point=="dispatch") attempts++; }
        var first = f.Journal.Process(wire,()=>pin,Count);
        Require(f.Journal.Process(wire,()=>pin,Count)==first && attempts==1);
        try { f.Journal.Process(f.Wire(),()=>pin,Count); throw new Exception("Conflict accepted"); }
        catch (ResponseConflictException) { }
        Require(f.Journal.Process(wire,()=>pin,Count).Conflict != null && attempts==1);
        var replacement = f.c with { CredentialSessionId=Guid.NewGuid() };
        Reject(()=>new ResponseJournal(f.path,replacement,f.device).Check());
        Reject(()=>new ResponseJournal(f.path,f.c with { EndpointId=Guid.NewGuid() },f.device).Check());
        using var other = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        Reject(()=>new ResponseJournal(f.path,f.c,other).Check());
        var bytes = File.ReadAllBytes(f.path);
        Require(!Encoding.UTF8.GetString(bytes).Contains("INERT_HEALTH"));
        bytes[bytes.Length/2] ^= 1;
        foreach (var bad in new[] { bytes, bytes[..10], Array.Empty<byte>(), new byte[200000] })
        {
            File.WriteAllBytes(f.path,bad);
            Reject(()=>f.Journal.Process(wire,()=>pin,Count));
        }
        File.Delete(f.path);
        Reject(()=>f.Journal.Process(wire,()=>pin,Count));
        Require(attempts==1);
        return Task.CompletedTask;
    }

    public static Task Capacity()
    {
        using var f = new ResponseJournalChecks();
        var pin = f.Pin;
        var first = f.Wire();
        var original = f.Journal.Process(first,()=>pin);
        for (var i=1; i<ResponseJournal.Capacity; i++)
            f.Journal.Process(f.Wire(b=>b["jti"]=Guid.NewGuid()),()=>pin);
        Reject(()=>f.Journal.Process(f.Wire(b=>b["jti"]=Guid.NewGuid()),()=>pin));
        Require(f.Journal.Process(first,()=>pin)==original);
        return Task.CompletedTask;
    }

    sealed record CrashInput(string Path,AgentCredentials Credentials,string Device,ResponsePin Pin,string Wire,string Point);
    internal static int Child()
    {
        var data = JsonSerializer.Deserialize<CrashInput>(Console.ReadLine()!)!;
        using var device = ECDsa.Create();
        device.ImportFromPem(data.Device);
        new ResponseJournal(data.Path,data.Credentials,device).Process(data.Wire,()=>data.Pin,point=>{
            if (point=="dispatch") File.AppendAllText(data.Path+".count","1");
            if (point==data.Point) Environment.Exit(71);
        });
        if (data.Point=="before-ack") Environment.Exit(71);
        return 2;
    }
    public static async Task Crashes()
    {
        foreach (var point in new[] { "validated","before-persist","persisted","dispatch","result","before-ack" })
        {
            using var f = new ResponseJournalChecks();
            var input = new CrashInput(f.path,f.c,f.device.ExportPkcs8PrivateKeyPem(),f.Pin,f.Wire(),point);
            var info = new ProcessStartInfo("dotnet") { RedirectStandardInput=true,UseShellExecute=false,CreateNoWindow=true };
            info.ArgumentList.Add(typeof(ResponseJournalChecks).Assembly.Location);
            info.ArgumentList.Add("--journal-crash");
            using var child = Process.Start(info)!;
            await child.StandardInput.WriteLineAsync(JsonSerializer.Serialize(input));
            child.StandardInput.Close();
            await child.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(15));
            Require(child.ExitCode==71);
            var row = f.Journal.Process(input.Wire,()=>input.Pin,p=>{
                if (p=="dispatch") File.AppendAllText(f.path+".count","1");
            });
            Require(row.State==(point=="dispatch"?"UNKNOWN":"COMPLETED"));
            Require(File.ReadAllText(f.path+".count")=="1");
        }
    }
    public void Dispose()
    {
        device.Dispose();
        signer.Dispose();
        foreach (var suffix in new[] { "",".count",".pending",".guard" }) File.Delete(path+suffix);
    }
}
