using System.Globalization;
using System.Text;
using Deifinu.Contracts.Worker;
using Deifinu.Core.Vci;
using Deifinu.Core.Vci.ImportPlanning;
using YamlDotNet.RepresentationModel;

namespace Deifinu.Core.Editor;

internal sealed record EditorDirectImportItem(
    string Kind,
    string Name,
    string[] Group,
    bool Replace,
    string SourcePath,
    IReadOnlyList<VciImportFileVersion> Files
);

/// <summary>Maps the approved VCI packages to the direct routes measured with Unified PC Runtime.</summary>
internal static class EditorDirectImport
{
    public static IReadOnlyList<EditorDirectImportItem> Items(VciImportPlan plan) =>
        (plan.Assets ?? [])
            .OrderBy(asset => asset.Edited.Kind == EditorTagImport.Kind ? 0 : 1)
            .Select(asset => asset.Edited.Kind switch
            {
                EditorTagImport.Kind => Make(
                    "tagTable", "HMI tags", asset.Edited.Name, asset.Edited.SourcePath,
                    asset.Target is not null, asset.Edited.Files
                ),
                EditorImportAssets.Script => Make(
                    "script", "Scripts", asset.Edited.Name, asset.Edited.SourcePath,
                    asset.Target is not null, asset.Edited.Files
                ),
                _ => throw new InvalidDataException("This item has no proven direct import route."),
            })
            .Concat(plan.Screens.Select(screen => Make(
                "screen", "Screens", screen.Edited.Name, screen.Edited.SourcePath,
                screen.Target is not null, screen.Edited.PackageFiles()
            )))
            .ToArray();

    public static void ValidateRoutes(IReadOnlyList<EditorDirectImportItem> items)
    {
        foreach (var item in items)
        {
            if (item.Group.Length > 1 || (item.Group.Length > 0 && (item.Replace || item.Kind == "script")))
            {
                throw new InvalidDataException(
                    $"'{item.SourcePath}' has no proven direct import route. Use the VCI handoff for this plan."
                );
            }
        }
    }

    public static WorkFolderFile[] StageInput(string handoff, EditorDirectImportItem item, string folder)
    {
        var files = new List<WorkFolderFile>();
        foreach (var file in item.Files.Where(file => file.Sha256 is not null))
        {
            var input = EditorProjectPaths.Resolve(handoff, $"approved/{file.Path}");
            var bytes = EditorImportComparison.ReadFile(input, required: true)!;
            if (!string.Equals(file.Sha256, VciImportFileHashes.Digest(bytes), StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException($"The approved file '{file.Path}' changed before import.");
            var output = EditorProjectPaths.Resolve(folder, Path.GetFileName(file.Path));
            if (item.Kind == "tagTable")
                bytes = NativeTagPayload(item, bytes);
            using var stream = File.Open(output, FileMode.CreateNew, FileAccess.Write, FileShare.None);
            stream.Write(bytes);
            files.Add(new()
            {
                Path = Path.GetFileName(output),
                Bytes = bytes.Length,
                Sha256 = VciImportFileHashes.Digest(bytes),
            });
        }
        return files.OrderBy(file => file.Path, StringComparer.Ordinal).ToArray();
    }

    public static void StageReadback(
        EditorDirectImportItem item,
        string folder,
        string export,
        IReadOnlyList<WorkFolderFile> files
    )
    {
        var itemFolder = item.SourcePath[..item.SourcePath.LastIndexOf('/')];
        var names = item.Files.Select(file => Path.GetFileName(file.Path)).ToHashSet(StringComparer.Ordinal);
        if (Directory.Exists(export) || files.Count == 0
            || files.Any(file => file is null || !names.Contains(file.Path))
            || files.Select(file => file.Path).Distinct(StringComparer.OrdinalIgnoreCase).Count() != files.Count
            || Directory.EnumerateFileSystemEntries(folder).Count() != files.Count)
            throw new InvalidDataException($"TIA returned an unexpected package for '{item.Name}'.");
        Directory.CreateDirectory(export);
        foreach (var file in files)
        {
            var input = EditorProjectPaths.Resolve(folder, file.Path);
            var bytes = EditorImportComparison.ReadFile(input, required: true)!;
            if (bytes.Length != file.Bytes || VciImportFileHashes.Digest(bytes) != file.Sha256)
                throw new InvalidDataException($"The fresh export of '{file.Path}' changed before verification.");
            var output = EditorProjectPaths.Resolve(export, $"{itemFolder}/{file.Path}");
            Directory.CreateDirectory(Path.GetDirectoryName(output)!);
            using var stream = File.Open(output, FileMode.CreateNew, FileAccess.Write, FileShare.None);
            stream.Write(bytes);
        }
    }

    private static EditorDirectImportItem Make(
        string kind,
        string category,
        string name,
        string path,
        bool replace,
        IReadOnlyList<VciImportFileVersion> files
    )
    {
        // The category follows the device and software pair. A group may share either name.
        var segments = path.Split('/');
        if (segments.Length < 4 || segments[2] != category)
            throw new InvalidDataException($"'{path}' is not an exact PC Runtime {kind} path.");
        return new(kind, name, segments[3..^1], replace, path, files);
    }

    private static byte[] NativeTagPayload(EditorDirectImportItem item, byte[] bytes)
    {
        var issues = new List<VciDiagnostic>();
        var source = new VciSourceReader().Read(bytes, item.SourcePath, issues);
        if (issues.Count > 0)
            throw new InvalidDataException($"The approved tag rows for '{item.Name}' are missing or invalid.");
        var rows = EditorTagImport.RequireApprovedRows(source, item.Name);

        using var buffer = new StringWriter(CultureInfo.InvariantCulture) { NewLine = "\n" };
        buffer.WriteLine("#Version: 2.0");
        buffer.WriteLine("#DirectExport");
        buffer.WriteLine();
        new YamlStream(new YamlDocument(new YamlMappingNode { { "SimpleTags", rows } }))
            .Save(buffer, assignAnchors: false);
        var yaml = buffer.ToString();
        // YamlDotNet can use the platform line ending for its document terminator.
        var terminatorLength = yaml.EndsWith("\n...\r\n", StringComparison.Ordinal) ? 5
            : yaml.EndsWith("\n...\n", StringComparison.Ordinal) ? 4 : 0;
        return Encoding.UTF8.GetBytes(yaml[..(yaml.Length - terminatorLength)]);
    }
}
