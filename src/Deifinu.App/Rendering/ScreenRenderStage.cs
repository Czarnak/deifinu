using System.IO;
using System.Text.Json;

namespace Deifinu.App.Rendering;

/// <summary>Fixed input and output names inside the isolated workspace handed over by the CLI.</summary>
internal sealed class ScreenRenderStage
{
    private const int MaximumRequestBytes = 16 * 1024;
    private const int MaximumEntries = 8192;
    internal const int MaximumFileBytes = 32 * 1024 * 1024;
    private const long MaximumBundleBytes = 128L * 1024 * 1024;
    private const FileAttributes Special = FileAttributes.ReparsePoint | FileAttributes.Device;
    internal static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    private ScreenRenderStage(string root) => Root = root;

    internal string Root { get; }
    internal string Profile => Path.Combine(Root, "browser-profile");
    internal string Bundle => Path.Combine(Root, "bundle");

    internal static ScreenRenderStage Open(string path)
    {
        if (!Path.IsPathFullyQualified(path))
        {
            throw new IOException("The renderer requires an absolute workspace path.");
        }

        var root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(path));
        RequirePlainDirectoryPath(root);
        if (Path.GetDirectoryName(root) is null)
        {
            throw new IOException("The renderer requires a workspace below the drive root.");
        }

        return new(root);
    }

    internal RenderRequest ReadRequest()
    {
        using var requestFile = OpenFile(Root, "request.json", MaximumRequestBytes);
        var request = JsonSerializer.Deserialize<RenderRequest>(requestFile, Json);
        return !string.IsNullOrWhiteSpace(request?.Screen)
            ? request
            : throw new InvalidDataException("The renderer requires a screen selector.");
    }

    internal string[] ListBundleFiles()
    {
        RequirePlainDirectoryPath(Bundle);
        var paths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var folders = new Stack<DirectoryInfo>();
        folders.Push(new(Bundle));
        long length = 0;
        var directoryCount = 1;
        while (folders.TryPop(out var folder))
        {
            foreach (var entry in folder.EnumerateFileSystemInfos())
            {
                if ((entry.Attributes & Special) != 0)
                {
                    throw new InvalidDataException("The render bundle contains a linked path.");
                }

                if (entry is DirectoryInfo directory)
                {
                    if (++directoryCount > MaximumEntries)
                    {
                        throw new InvalidDataException(
                            "The render bundle contains too many directories."
                        );
                    }
                    folders.Push(directory);
                    continue;
                }

                if (paths.Count >= MaximumEntries)
                {
                    throw new InvalidDataException("The render bundle contains too many files.");
                }

                if (
                    entry is not FileInfo file
                    || file.Length > MaximumFileBytes
                    || (length += file.Length) > MaximumBundleBytes
                )
                {
                    throw new InvalidDataException(
                        "The render bundle exceeds the bundle file or total size limit."
                    );
                }

                var name = Path.GetRelativePath(Bundle, file.FullName).Replace('\\', '/');
                if (!IsRelativePath(name) || !paths.Add(name))
                {
                    throw new InvalidDataException(
                        "The render bundle contains an invalid or duplicate path."
                    );
                }
            }
        }

        if (!paths.Contains("bundle.json"))
        {
            throw new InvalidDataException("The staged render bundle is missing bundle.json.");
        }
        return paths.Order(StringComparer.Ordinal).ToArray();
    }

    internal void RequireFreshOutputs()
    {
        foreach (var name in new[] { "screen.png", "layout.json", "error.json", "browser-profile" })
        {
            if (Path.Exists(Path.Combine(Root, name)))
            {
                throw new IOException(
                    "The render workspace already contains an output or browser profile."
                );
            }
        }
    }

    internal void WriteResult(byte[] png, JsonElement report)
    {
        using (var picture = CreateOutput("screen.png"))
        {
            picture.Write(png);
        }

        using var layout = CreateOutput("layout.json");
        JsonSerializer.Serialize(layout, report, Json);
    }

    internal void WriteError(string code, string message)
    {
        using var error = CreateOutput("error.json");
        JsonSerializer.Serialize(error, new { code, message }, Json);
    }

    private FileStream CreateOutput(string name)
    {
        RequirePlainDirectoryPath(Root);
        return new(Path.Combine(Root, name), FileMode.CreateNew, FileAccess.Write, FileShare.None);
    }

    internal static FileStream OpenFile(
        string folder,
        string name,
        int maximumBytes = MaximumFileBytes
    )
    {
        if (!IsRelativePath(name))
        {
            throw new IOException("Invalid render resource path.");
        }

        var path = Path.Combine(folder, name.Replace('/', Path.DirectorySeparatorChar));
        RequirePlainDirectoryPath(Path.GetDirectoryName(path)!);
        if ((File.GetAttributes(path) & (Special | FileAttributes.Directory)) != 0)
        {
            throw new IOException("A render resource must be a regular file.");
        }

        var file = File.OpenRead(path);
        if (file.Length <= maximumBytes)
            return file;
        file.Dispose();
        throw new IOException("A render resource exceeds the size limit.");
    }

    private static bool IsRelativePath(string path) =>
        path.Length > 0
        && !path.Contains('\\')
        && path.Split('/')
            .All(segment =>
                segment.Length > 0
                && segment[^1] is not (' ' or '.')
                && segment.IndexOfAny(Path.GetInvalidFileNameChars()) < 0
            );

    private static void RequirePlainDirectoryPath(string path)
    {
        for (
            string? ancestor = path;
            ancestor is not null;
            ancestor = Path.GetDirectoryName(ancestor)
        )
        {
            var attributes = File.GetAttributes(ancestor);
            if ((attributes & (Special | FileAttributes.Directory)) != FileAttributes.Directory)
            {
                throw new IOException(
                    "The render workspace contains a linked or non-directory path."
                );
            }
        }
    }

    internal sealed record RenderRequest(string Screen, string? Language);
}
