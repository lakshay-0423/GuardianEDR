using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Guardian.Agent.Models;

namespace Guardian.Agent.Services;

internal sealed record ResponsePin(string Kid, string Pem, long From, long Until,
    [property: System.Text.Json.Serialization.JsonRequired] bool Revoked);

internal sealed class ResponseDelivery(HttpClient http, AgentCredentialManager manager)
{
    static string Hash(byte[] bytes) => Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
    static string Encode(byte[] bytes) => Convert.ToBase64String(bytes).TrimEnd('=').Replace('+','-').Replace('/','_');
    static string Json(object value) => Encode(JsonSerializer.SerializeToUtf8Bytes(value));
    static byte[] Decode(string value)
    {
        var bytes = Convert.FromBase64String(value.Replace('-','+').Replace('_','/').PadRight((value.Length+3)/4*4,'='));
        if (Encode(bytes) != value) throw new InvalidDataException();
        return bytes;
    }

    internal static void Verify(string compact, AgentCredentials c, ECDsa device, ResponsePin pin)
    {
        var parts = compact.Split('.');
        var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        if (compact.Length > 3072 || parts.Length != 3 || pin.Revoked || now < pin.From || now >= pin.Until ||
            parts[0] != Json(new { alg = "ES256", typ = "JWT", kid = pin.Kid })) throw new InvalidDataException();
        using var key = ECDsa.Create();
        key.ImportFromPem(pin.Pem);
        if (key.ExportParameters(false).Curve.Oid.Value != "1.2.840.10045.3.1.7" ||
            !key.VerifyData(Encoding.ASCII.GetBytes(parts[0]+"."+parts[1]), Decode(parts[2]), HashAlgorithmName.SHA256,
                DSASignatureFormat.IeeeP1363FixedFieldConcatenation)) throw new CryptographicException();
        using var doc = JsonDocument.Parse(Decode(parts[1]));
        var body = doc.RootElement;
        var iat = body.GetProperty("iat").GetInt64();
        var exp = body.GetProperty("exp").GetInt64();
        var fingerprint = body.GetProperty("fingerprint").GetString();
        if (iat < pin.From || iat > now || iat < now-61 || exp <= now || exp > iat+61 || exp > pin.Until ||
            fingerprint?.Length != 64 || !fingerprint.All(char.IsAsciiHexDigit)) throw new InvalidDataException();
        // Reconstruct the entire supported wire profile, rejecting extra or duplicate keys.
        var expected = Json(new {
            aud = "guardian.health.v1", sub = c.EndpointId, sid = c.CredentialSessionId,
            device = Hash(device.ExportSubjectPublicKeyInfo()), jti = body.GetProperty("jti").GetGuid(),
            request = body.GetProperty("request").GetGuid(), approval = body.GetProperty("approval").GetGuid(),
            fingerprint, action = "DIAGNOSTICS", schemaVersion = 1, parameters = new { profile = "HEALTH" }, iat, exp
        });
        if (parts[1] != expected) throw new InvalidDataException();
    }

    internal async Task<bool> PollAsync(ECDsa device, ResponsePin pin, string receipt, CancellationToken ct)
    {
        var c = await manager.GetAsync(ct) ?? throw new IOException();
        async Task<JsonElement> Send(string ack)
        {
            var input = Json(new { alg = "ES256", typ = "JWT" }) + "." + Json(new {
                aud = "guardian.response.v1", sid = c.CredentialSessionId, ack,
                token = Hash(Encoding.UTF8.GetBytes(c.AgentToken)), ms = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
            });
            var proof = input + "." + Encode(device.SignData(Encoding.ASCII.GetBytes(input), HashAlgorithmName.SHA256,
                DSASignatureFormat.IeeeP1363FixedFieldConcatenation));
            using var request = new HttpRequestMessage(HttpMethod.Post,"api/agent/response");
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", c.AgentToken);
            request.Content = JsonContent.Create(new { proof, ack });
            using var response = await http.SendAsync(request,ct);
            if (response.StatusCode == System.Net.HttpStatusCode.Unauthorized)
                await manager.RejectAsync(c.AgentToken,ct);
            response.EnsureSuccessStatusCode();
            await manager.AcceptAsync(c.AgentToken,ct);
            return await response.Content.ReadFromJsonAsync<JsonElement>(ct);
        }
        var compact = (await Send("")).GetProperty("command").GetString();
        if (compact is null) return false;
        Verify(compact,c,device,pin);
        var bytes = Encoding.ASCII.GetBytes(compact);
        var protectedBytes = ProtectedData.Protect(bytes,null,DataProtectionScope.CurrentUser);
        using (var file = new FileStream(receipt+".pending",FileMode.Create,FileAccess.Write,FileShare.None))
        {
            file.Write(protectedBytes);
            file.Flush(true);
        }
        File.Move(receipt+".pending",receipt,true);
        return (await Send(Hash(bytes))).GetProperty("acknowledged").GetBoolean();
    }
}

internal sealed class ResponseWorker(ResponseDelivery delivery, IConfiguration config, ILogger<ResponseWorker> logger)
    : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stop)
    {
        var delay = 10;
        while (!stop.IsCancellationRequested)
        {
            try
            {
                using var key = CngKey.Open(config["Response:DeviceKey"]!);
                using var device = new ECDsaCng(key);
                var path = config["Response:PinFile"]!;
                if (new FileInfo(path).Length > 4096) throw new InvalidDataException();
                var pin = JsonSerializer.Deserialize<ResponsePin>(await File.ReadAllTextAsync(path,stop));
                var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
                if (pin is null || pin.Revoked || pin.From <= 0 || now < pin.From || now >= pin.Until ||
                    string.IsNullOrWhiteSpace(pin.Kid) || string.IsNullOrWhiteSpace(pin.Pem) ||
                    device.KeySize != 256) throw new InvalidDataException();
                await delivery.PollAsync(device,pin,config["Response:ReceiptFile"] ?? throw new InvalidDataException(),stop);
                delay = 10;
            }
            catch (Exception) when (!stop.IsCancellationRequested)
            {
                logger.LogWarning("Response poll unavailable. No execution requested.");
                delay = Math.Min(120,delay*2);
            }
            await Task.Delay(TimeSpan.FromSeconds(delay+Random.Shared.NextDouble()*4),stop);
        }
    }
}
