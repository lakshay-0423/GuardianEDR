using System.Security.Cryptography;
using System.Text.Json;
using Guardian.Agent.Models;

namespace Guardian.Agent.Services;

internal sealed record HealthIntent(Guid Id, string Digest, long Expires);
internal sealed record HealthRecord(Guid Id, string Digest, Guid Attempt, string Validation,
    string State, string? Result, string ResultDelivery, string? Conflict = null);

// No executable input or external handler. A single lock spans validation through result commit.
internal sealed class ResponseJournal(string path, AgentCredentials credentials, ECDsa device)
{
    internal const int Capacity = 256;
    const int MaxBytes = 192 * 1024;
    readonly byte[] scope = JsonSerializer.SerializeToUtf8Bytes(new {
        version = 1, credentials.EndpointId, credentials.CredentialSessionId,
        device = Convert.ToHexString(SHA256.HashData(device.ExportSubjectPublicKeyInfo()))
    });

    FileStream Acquire()
    {
        try { return new FileStream(path+".guard",FileMode.Open,FileAccess.ReadWrite,FileShare.None); }
        catch (FileNotFoundException)
        {
            var guard = new FileStream(path+".guard",FileMode.CreateNew,FileAccess.ReadWrite,FileShare.None);
            try
            {
                guard.Flush(true);
                Save([],false);
                return guard;
            }
            catch { guard.Dispose(); throw; }
        }
    }

    static bool Digest(string? s) => s?.Length == 64 && s.All(char.IsAsciiHexDigit);

    List<HealthRecord> Read()
    {
        using var file = new FileStream(path,FileMode.Open,FileAccess.Read,FileShare.Read);
        if (file.Length is <= 0 or > MaxBytes) throw new InvalidDataException();
        var bytes = new byte[file.Length];
        file.ReadExactly(bytes);
        var clear = ProtectedData.Unprotect(bytes,scope,DataProtectionScope.CurrentUser);
        var rows = JsonSerializer.Deserialize<List<HealthRecord>>(clear) ?? throw new InvalidDataException();
        if (rows.Count > Capacity || !clear.AsSpan().SequenceEqual(JsonSerializer.SerializeToUtf8Bytes(rows)))
            throw new InvalidDataException();
        var ids = new HashSet<Guid>();
        foreach (var r in rows)
        {
            if (r is null || r.Id == Guid.Empty || !ids.Add(r.Id) || r.Attempt == Guid.Empty ||
                !Digest(r.Digest) || (r.Conflict != null && !Digest(r.Conflict)) ||
                r.Validation != "VALID" || r.ResultDelivery != "LOCAL_ONLY" ||
                (r.State,r.Result) is not (("VALIDATED" or "DISPATCHING",null) or
                    ("COMPLETED","INERT_HEALTH") or ("UNKNOWN","UNKNOWN")))
                throw new InvalidDataException();
        }
        return rows;
    }

    void Save(List<HealthRecord> rows, bool replace = true)
    {
        var bytes = ProtectedData.Protect(JsonSerializer.SerializeToUtf8Bytes(rows),scope,DataProtectionScope.CurrentUser);
        if (bytes.Length > MaxBytes) throw new InvalidDataException();
        using (var file = new FileStream(path+".pending",FileMode.Create,FileAccess.Write,FileShare.None))
        {
            file.Write(bytes);
            file.Flush(true);
        }
        File.Move(path+".pending",path,replace);
    }

    List<HealthRecord> Recover()
    {
        var rows = Read();
        var dirty = false;
        for (var i=0; i<rows.Count; i++)
        {
            if (rows[i].State != "DISPATCHING") continue;
            rows[i] = rows[i] with { State="UNKNOWN", Result="UNKNOWN" };
            dirty = true;
        }
        if (dirty) Save(rows);
        return rows;
    }

    internal void Check()
    {
        using var guard = Acquire();
        Recover();
    }

    internal HealthRecord Process(string compact, Func<ResponsePin> currentPin, Action<string>? checkpoint = null)
    {
        using var guard = Acquire();
        var rows = Recover();
        var intent = ResponseDelivery.Verify(compact,credentials,device,currentPin());
        checkpoint?.Invoke("validated");
        var i = rows.FindIndex(r => r.Id == intent.Id);
        if (i >= 0)
        {
            var prior = rows[i];
            if (prior.Digest != intent.Digest)
            {
                rows[i] = prior with { Conflict = prior.Conflict ?? intent.Digest };
                Save(rows);
                throw new ResponseConflictException();
            }
            if (prior.State != "VALIDATED") return prior;
        }
        else
        {
            if (rows.Count >= Capacity) throw new InvalidDataException();
            i = rows.Count;
            rows.Add(new(intent.Id,intent.Digest,Guid.NewGuid(),"VALID","VALIDATED",null,"LOCAL_ONLY"));
            checkpoint?.Invoke("before-persist");
            Save(rows);
        }
        checkpoint?.Invoke("persisted");
        rows[i] = rows[i] with { State="DISPATCHING" };
        Save(rows);
        ResponseDelivery.Verify(compact,credentials,device,currentPin());
        checkpoint?.Invoke("dispatch");
        // The only handler is a constant, local diagnostic fixture.
        rows[i] = rows[i] with { State="COMPLETED", Result="INERT_HEALTH" };
        Save(rows);
        checkpoint?.Invoke("result");
        return rows[i];
    }
}

internal sealed class ResponseConflictException : Exception;
