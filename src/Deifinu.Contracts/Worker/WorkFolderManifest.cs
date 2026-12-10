using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Security.Cryptography;

namespace Deifinu.Contracts.Worker;

/// <summary>
/// The short answer for a large result: the worker writes files into a work folder the host chose and
/// returns this list instead of the content, so nothing big travels over stdio.
/// </summary>
public sealed class WorkFolderManifest
{
    /// <summary>Every file in the work folder, ordered by path.</summary>
    public List<WorkFolderFile> Files { get; set; } = new();

    /// <summary>Lists every file below <paramref name="folder"/>, with its size and SHA-256.</summary>
    public static WorkFolderManifest Describe(string folder)
    {
        var root = Path.GetFullPath(folder);
        var manifest = new WorkFolderManifest();
        foreach (
            var path in Directory
                .EnumerateFiles(root, "*", SearchOption.AllDirectories)
                .Select(path => (Full: path, Relative: Relative(root, path)))
                .OrderBy(path => path.Relative, StringComparer.Ordinal)
        )
        {
            manifest.Files.Add(
                new WorkFolderFile
                {
                    Path = path.Relative,
                    Bytes = new FileInfo(path.Full).Length,
                    Sha256 = Sha256(path.Full),
                }
            );
        }

        return manifest;
    }

    /// <summary>
    /// Checks that every listed file lies inside <paramref name="folder"/> and still has the listed size and
    /// hash, and that the folder holds no unlisted file. Returns the problems found; empty means the manifest holds.
    /// </summary>
    public IReadOnlyList<string> Check(string folder)
    {
        var root = Path.GetFullPath(folder);
        var problems = new List<string>();
        var listed = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var file in Files)
        {
            if (!TryResolve(root, file.Path, out var full))
            {
                problems.Add($"{file.Path}: the path leaves the work folder.");
                continue;
            }

            listed.Add(Relative(root, full));
            if (!File.Exists(full))
            {
                problems.Add($"{file.Path}: the file is missing.");
            }
            else if (new FileInfo(full).Length != file.Bytes)
            {
                problems.Add($"{file.Path}: the size differs from the manifest.");
            }
            else if (!string.Equals(Sha256(full), file.Sha256, StringComparison.OrdinalIgnoreCase))
            {
                problems.Add($"{file.Path}: the content differs from the manifest.");
            }
        }

        if (Directory.Exists(root))
        {
            problems.AddRange(
                Directory
                    .EnumerateFiles(root, "*", SearchOption.AllDirectories)
                    .Select(path => Relative(root, path))
                    .Where(path => !listed.Contains(path))
                    .OrderBy(path => path, StringComparer.Ordinal)
                    .Select(path => $"{path}: the file is not in the manifest.")
            );
        }
        else
        {
            problems.Add("The work folder is missing.");
        }

        return problems;
    }

    private static bool TryResolve(string root, string relative, out string full)
    {
        full = string.Empty;
        if (string.IsNullOrWhiteSpace(relative) || Path.IsPathRooted(relative))
        {
            return false;
        }

        var candidate = Path.GetFullPath(Path.Combine(root, relative));
        var prefix = root.TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
        if (!candidate.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }

        full = candidate;
        return true;
    }

    private static string Relative(string root, string path) =>
        path.Substring(root.TrimEnd(Path.DirectorySeparatorChar).Length + 1).Replace('\\', '/');

    private static string Sha256(string path)
    {
        using var stream = File.OpenRead(path);
        using var sha = SHA256.Create();
        return string.Concat(sha.ComputeHash(stream).Select(b => b.ToString("x2")));
    }
}

public sealed class WorkFolderFile
{
    /// <summary>Relative to the work folder, with forward slashes.</summary>
    public string Path { get; set; } = string.Empty;

    public long Bytes { get; set; }

    public string Sha256 { get; set; } = string.Empty;
}
