namespace Guardian.Agent.Services;

internal sealed class FileTelemetryExclusions(string directory)
{
    private readonly string _root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(directory));
    private readonly string _resolvedRoot = ResolveExistingAncestors(Path.GetFullPath(directory));

    public bool Contains(string path)
    {
        try
        {
            var fullPath = Path.GetFullPath(path);
            return Within(_root, fullPath) || Within(_resolvedRoot, ResolveExistingAncestors(fullPath));
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException)
        {
            // An inaccessible alias cannot be classified safely.
            return true;
        }
    }

    private static bool Within(string root, string path) =>
        string.Equals(root, Path.TrimEndingDirectorySeparator(path), StringComparison.OrdinalIgnoreCase) ||
        path.StartsWith(Path.EndsInDirectorySeparator(root) ? root : root + Path.DirectorySeparatorChar,
            StringComparison.OrdinalIgnoreCase);

    private static string ResolveExistingAncestors(string fullPath)
    {
        var root = Path.GetPathRoot(fullPath)!;
        var resolved = root;
        foreach (var piece in fullPath[root.Length..].Split(Path.DirectorySeparatorChar, StringSplitOptions.RemoveEmptyEntries))
        {
            resolved = Path.Combine(resolved, piece);
            FileAttributes attributes;
            try { attributes = File.GetAttributes(resolved); }
            catch (Exception error) when (error is FileNotFoundException or DirectoryNotFoundException) { continue; }
            if ((attributes & FileAttributes.ReparsePoint) == 0) continue;
            var target = (attributes & FileAttributes.Directory) != 0
                ? Directory.ResolveLinkTarget(resolved, returnFinalTarget: true)
                : File.ResolveLinkTarget(resolved, returnFinalTarget: true);
            resolved = target?.FullName ?? throw new IOException("Unresolved file monitoring alias.");
        }
        return Path.TrimEndingDirectorySeparator(resolved);
    }
}
