using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using YamlDotNet.Core;
using YamlDotNet.Core.Events;

namespace Deifinu.Worker.Dispatch;

internal sealed class DirectImportBeginParams
{
    public Guid ImportId { get; set; }
    public int ProcessId { get; set; }
    public string ProjectPath { get; set; } = "";
    public string Device { get; set; } = "";
    public string ExpectedSoftwareName { get; set; } = "";
    public string WorkFolder { get; set; } = "";
    public DirectImportTarget[] Items { get; set; } = [];
}

internal sealed class DirectImportItemParams : DirectImportTarget
{
    public Guid ImportId { get; set; }
    public string SourceFolder { get; set; } = "";
    public string WorkFolder { get; set; } = "";
    public WorkFolderFile[] Files { get; set; } = [];
    public Guid Receipt { get; set; }
}

internal sealed class DirectImportPreflightParams
{
    public Guid ImportId { get; set; }
    public DirectImportItemParams[] Items { get; set; } = [];
}

internal sealed class DirectImportEndParams
{
    public Guid ImportId { get; set; }
}

internal class DirectImportTarget
{
    public string Kind { get; set; } = "";
    public string Name { get; set; } = "";
    public string[] Group { get; set; } = [];
    public bool Replace { get; set; }

    public string MainFile => Name + (Kind == "screen" ? ".screen.hmi.yml" : ".hmi.yml");

    public int ImportOrder => Kind switch
    {
        "tagTable" => 0,
        "script" => 1,
        "screen" => 2,
        _ => throw DirectImportRequest.Invalid("Specify a screen, global script or internal tag table."),
    };

    public void Validate()
    {
        if (!DirectImportRequest.ValidSegment(Name) || Group is null || Group.Any(name => !DirectImportRequest.ValidSegment(name)))
        {
            throw DirectImportRequest.Invalid("Specify an exact name and group for the direct import item.");
        }

        if (Group.Length > 1 || (Group.Length != 0 && (Kind == "script" || Replace)))
        {
            throw DirectImportRequest.Invalid(
                "Direct import supports root items and new screens or tag tables in an existing first-level group. Use VCI for this item."
            );
        }
    }

    public bool Matches(DirectImportTarget requested) =>
        Kind == requested.Kind
        && Name == requested.Name
        && Replace == requested.Replace
        && Group.SequenceEqual(requested.Group, StringComparer.Ordinal);

    public bool AllowsFile(string file) => Kind switch
    {
        "screen" => file == MainFile
            || file == Name + ".screen.FontLibrary.hmi.yml"
            || file == Name + ".screen.TextLibrary.hmi.yml"
            || file == Name + ".screen.VirtualEventModule.hmi.js"
            || file == Name + ".screen.VirtualTriggerModule.hmi.js",
        "script" => file == MainFile || file == Name + ".hmi.js",
        _ => file == MainFile,
    };
}

internal static class DirectImportRequest
{
    public static void ValidateTargets(DirectImportTarget[] items)
    {
        if (items is not { Length: > 0 })
        {
            throw Invalid("Direct import needs at least one approved item.");
        }

        var names = new HashSet<(string Kind, string Name)>();
        var lastOrder = -1;
        foreach (var item in items)
        {
            if (item is null)
            {
                throw Invalid("Direct import needs a target for every approved item.");
            }

            item.Validate();
            if (item.ImportOrder < lastOrder || !names.Add((item.Kind, item.Name.Normalize().ToUpperInvariant())))
            {
                throw Invalid("List each target once, in order: tag tables, global scripts, then screens.");
            }

            lastOrder = item.ImportOrder;
        }
    }

    public static string RequireRoot(string workFolder, string projectPath)
    {
        var root = OrdinaryDirectory(workFolder);
        var projectFolder = Path.GetDirectoryName(projectPath)!;
        if (Contains(root, projectFolder) || Contains(projectFolder, root))
        {
            throw Invalid("The direct import work folder must be separate from the TIA project folder.");
        }

        return root;
    }

    public static string RequireChild(string root, string path)
    {
        if (string.IsNullOrWhiteSpace(path)) throw Invalid("An import item folder is required.");
        var folder = OrdinaryDirectory(path);
        if (!folder.StartsWith(root.TrimEnd('\\', '/') + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
        {
            throw Invalid("Each direct import item folder must be inside the direct import work folder.");
        }

        return folder;
    }

    public static void RequireSeparate(string source, string readback)
    {
        if (Contains(source, readback) || Contains(readback, source))
        {
            throw Invalid("The direct import source and readback folders must be separate.");
        }
    }

    public static void CheckSource(DirectImportTarget target, string source)
    {
        var files = new DirectoryInfo(source).EnumerateFileSystemInfos().ToArray();
        if (files.Any(file => file is not FileInfo || IsReparsePoint(file) || !target.AllowsFile(file.Name))
            || files.All(file => file.Name != target.MainFile)
            || (target.Kind == "script" && files.Length != 2))
        {
            throw Invalid($"Only the files that belong to '{target.Name}' may be present in its native import folder.");
        }

        var path = Path.Combine(source, target.MainFile);
        if (target.Kind == "tagTable")
        {
            CheckNativeRows(path);
            return;
        }

        var content = File.ReadLines(path)
            .Where(line => !string.IsNullOrWhiteSpace(line) && !line.TrimStart().StartsWith("#", StringComparison.Ordinal))
            .ToArray();
        var roots = content.Where(line => !char.IsWhiteSpace(line[0])).ToArray();
        var root = target.Kind == "screen" ? "Screens:" : "ScriptModules:";
        var children = content.Where(line => line.Length > 2 && line.StartsWith("  ", StringComparison.Ordinal)
            && !char.IsWhiteSpace(line[2])).ToArray();
        if (!roots.SequenceEqual(new[] { root }) || children.Length != 1 || !MatchesName(children[0].Trim(), target.Name))
        {
            throw Invalid($"The import source must declare exactly '{target.Name}'.");
        }
    }

    // A native payload is a single, shallow mapping. Only a field inside a row can bind a tag.
    // Consume this exact grammar without resolving aliases or constructing a recursive YAML tree.
    private static void CheckNativeRows(string path)
    {
        const string message = "Direct tag import requires native SimpleTags YAML containing internal tags only.";
        try
        {
            using var reader = new StreamReader(path, new UTF8Encoding(false, true));
            var parser = new Parser(reader);
            parser.Consume<StreamStart>();
            parser.Consume<DocumentStart>();
            parser.Consume<MappingStart>();
            if (parser.Consume<Scalar>().Value != "SimpleTags") throw Invalid(message);
            parser.Consume<MappingStart>();
            var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            while (parser.TryConsume<Scalar>(out var tag))
            {
                if (string.IsNullOrWhiteSpace(tag.Value) || !names.Add(tag.Value.Normalize())) throw Invalid(message);
                parser.Consume<MappingStart>();
                var fields = new Dictionary<string, string>(StringComparer.Ordinal);
                while (parser.TryConsume<Scalar>(out var field))
                {
                    var value = parser.Consume<Scalar>().Value;
                    if (string.IsNullOrWhiteSpace(field.Value) || fields.ContainsKey(field.Value)
                        || (field.Value is "Connection" or "Address" or "SymbolicAddress" or "PlcTag" && value.Length != 0))
                        throw Invalid(message);
                    fields.Add(field.Value, value);
                }
                parser.Consume<MappingEnd>();
                if (!fields.TryGetValue("ObjectType", out var type) || type != "HmiSimpleTag"
                    || (fields.ContainsKey("StartValue") && fields.ContainsKey("InitialValue")))
                    throw Invalid(message);
            }
            if (names.Count == 0) throw Invalid(message);
            parser.Consume<MappingEnd>();
            parser.Consume<MappingEnd>();
            parser.Consume<DocumentEnd>();
            parser.Consume<StreamEnd>();
        }
        catch (Exception exception) when (exception is YamlException or DecoderFallbackException)
        {
            throw Invalid(message);
        }
    }

    private static bool MatchesName(string yaml, string name) =>
        yaml == name + ":"
        || yaml == "'" + name.Replace("'", "''") + "':"
        || yaml == JsonSerializer.Serialize(name) + ":";

    public static bool ValidSegment(string? value) =>
        !string.IsNullOrWhiteSpace(value)
        && value == value!.Trim()
        && !value.EndsWith(".", StringComparison.Ordinal)
        && value.IndexOfAny(Path.GetInvalidFileNameChars()) < 0;

    public static bool IsReparsePoint(FileSystemInfo path) =>
        (path.Attributes & FileAttributes.ReparsePoint) != 0;

    private static string OrdinaryDirectory(string path)
    {
        var directory = new DirectoryInfo(path);
        if (directory.FullName.TrimEnd('\\', '/') != path.TrimEnd('\\', '/') || !directory.Exists)
        {
            throw Invalid("Provide an absolute path to an existing direct import folder.");
        }

        for (var ancestor = directory; ancestor is not null; ancestor = ancestor.Parent)
        {
            if (IsReparsePoint(ancestor))
            {
                throw Invalid("Direct import paths may not pass through junctions or symbolic links.");
            }
        }

        return directory.FullName.TrimEnd('\\', '/');
    }

    private static bool Contains(string root, string path) =>
        string.Equals(root, path, StringComparison.OrdinalIgnoreCase)
        || path.StartsWith(root.TrimEnd('\\', '/') + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);

    public static WorkerRequestException Invalid(string message) => new(ErrorCodes.InvalidRequest, message);
}
