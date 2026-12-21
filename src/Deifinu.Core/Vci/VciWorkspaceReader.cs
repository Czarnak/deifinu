using System.Xml;
using System.Xml.Linq;
using YamlDotNet.RepresentationModel;

namespace Deifinu.Core.Vci;

/// <summary>Reads SIMATIC SD workspace files in place without a TIA Portal connection.</summary>
public static class VciWorkspaceReader
{
    private const string YamlSuffix = ".hmi.yml";
    private const string JavaScriptSuffix = ".hmi.js";
    private const string ScreenSuffix = ".screen.hmi.yml";
    private const string LanguagePath = ".vci/workspace.vci.config";
    private const string ExportFormatsPath = ".vci/workspace.vci.exportFormats.config";
    private const int MaximumSourceFiles = 8192;

    private static readonly Companion[] ScreenCompanions =
    [
        new("TextLibrary", ".screen.TextLibrary.hmi.yml", "TextLibraries"),
        new("FontLibrary", ".screen.FontLibrary.hmi.yml", "FontDescLibraries"),
        new("VirtualEventModule", ".screen.VirtualEventModule.hmi.js"),
        new("VirtualTriggerModule", ".screen.VirtualTriggerModule.hmi.js"),
    ];

    public static VciWorkspace Read(string workspacePath) => Read(workspacePath, null);

    // Pending paths are validated and normalized by the editor before becoming workspace inputs.
    internal static VciWorkspace Read(
        string workspacePath,
        IReadOnlyDictionary<string, byte[]?>? pending
    )
    {
        var root = Path.GetFullPath(workspacePath);
        var diagnostics = new List<VciDiagnostic>();
        var sources = new Dictionary<string, VciSource>(StringComparer.OrdinalIgnoreCase);
        var sourceReader = new VciSourceReader();
        string? language = null;
        var options = new EnumerationOptions
        {
            RecurseSubdirectories = true,
            AttributesToSkip = FileAttributes.ReparsePoint,
            IgnoreInaccessible = false,
        };
        var filesOnDisk =
            pending is null || Directory.Exists(root)
                ? Directory.EnumerateFiles(root, "*", options)
                : [];
        var inputs = filesOnDisk.Select(file =>
            new SourceFile(
                Path.GetRelativePath(root, file).Replace(Path.DirectorySeparatorChar, '/'),
                file,
                null
            )
        );
        if (pending is not null)
        {
            inputs = inputs
                .Where(file => !pending.ContainsKey(file.Path))
                .Concat(
                    pending
                        .Where(entry => entry.Value is not null)
                        .Select(entry => new SourceFile(entry.Key, null, entry.Value))
                );
        }
        var files = inputs
            .Where(file => IsWorkspaceSource(file.Path))
            .Take(MaximumSourceFiles + 1)
            .OrderBy(file => file.Path, StringComparer.Ordinal)
            .ToArray();
        if (files.Length > MaximumSourceFiles)
        {
            throw new IOException(
                $"SIMATIC SD workspace exceeds the {MaximumSourceFiles} file limit."
            );
        }
        foreach (var (path, file, bytes) in files)
        {
            if (sources.ContainsKey(path))
            {
                diagnostics.Add(
                    new(
                        "duplicate-path",
                        path,
                        "A SIMATIC SD path differs from another path only by case."
                    )
                );
                continue;
            }
            var source = bytes is null
                ? sourceReader.Read(file!, path, diagnostics)
                : sourceReader.Read(bytes, path, diagnostics);
            sources.Add(path, source);
            if (path.Equals(LanguagePath, StringComparison.OrdinalIgnoreCase))
            {
                language = ReadLanguage(source, diagnostics);
            }
        }

        var screens = new List<VciScreenPackage>();
        var tags = new List<VciSource>();
        var scripts = new List<VciScriptPackage>();
        foreach (var source in sources.Values)
        {
            if (HasSuffix(source.Path, ScreenSuffix))
            {
                screens.Add(ReadScreen(source, sources, diagnostics));
            }
            else if (
                ScreenCompanions.FirstOrDefault(c => HasSuffix(source.Path, c.Suffix)) is
                { } companion
            )
            {
                var owner = source.Path[..^companion.Suffix.Length] + ScreenSuffix;
                if (!sources.ContainsKey(owner))
                {
                    diagnostics.Add(
                        new(
                            "orphan-companion",
                            source.Path,
                            "Screen package is missing its main YAML."
                        )
                    );
                }
            }
            else if (VciSourceReader.Mapping(source.Document, "TagTables") is not null)
            {
                tags.Add(source);
            }
            else if (VciSourceReader.Mapping(source.Document, "ScriptModules") is not null)
            {
                var module = sources.GetValueOrDefault(
                    source.Path[..^YamlSuffix.Length] + JavaScriptSuffix
                );
                if (module is null)
                {
                    diagnostics.Add(
                        new(
                            "missing-companion",
                            source.Path,
                            "Missing the global script JavaScript file."
                        )
                    );
                }
                scripts.Add(new(source, module));
            }
            else if (
                HasSuffix(source.Path, JavaScriptSuffix)
                && !sources.ContainsKey(source.Path[..^JavaScriptSuffix.Length] + YamlSuffix)
            )
            {
                diagnostics.Add(
                    new(
                        "orphan-companion",
                        source.Path,
                        "Global script package is missing its metadata YAML."
                    )
                );
            }
        }

        if (!sources.Keys.Any(IsSimaticSd))
        {
            diagnostics.Add(
                new("no-simatic-sd-files", ".", "No SIMATIC SD files were found in the folder.")
            );
        }

        var devices = screens
            .Select(screen => screen.DevicePath)
            .Concat(tags.Select(tag => DevicePath(tag.Path, "HMI tags")))
            .Concat(scripts.Select(script => DevicePath(script.Metadata.Path, "Scripts")))
            .OfType<string>()
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .Order(StringComparer.Ordinal)
            .ToArray();
        return new VciWorkspace(
            language,
            devices,
            screens.AsReadOnly(),
            tags.AsReadOnly(),
            scripts.AsReadOnly(),
            sources.Values.ToArray(),
            diagnostics.AsReadOnly()
        );
    }

    private static VciScreenPackage ReadScreen(
        VciSource source,
        Dictionary<string, VciSource> sources,
        List<VciDiagnostic> diagnostics
    )
    {
        var stem = source.Path[..^ScreenSuffix.Length];
        var files = ScreenCompanions
            .Select(c => sources.GetValueOrDefault(stem + c.Suffix))
            .ToArray();
        if (VciSourceReader.ScreenRoot(source) is { } root)
        {
            CheckCompanions(source.Path, root.Screen, files, diagnostics);
        }
        else if (source.Document is not null)
        {
            diagnostics.Add(
                new("invalid-document", source.Path, "Expected a single screen under Screens.")
            );
        }

        return new VciScreenPackage(
            DevicePath(source.Path, "Screens"),
            source,
            files[0],
            files[1],
            files[2],
            files[3]
        );
    }

    private static void CheckCompanions(
        string path,
        YamlMappingNode screen,
        VciSource?[] files,
        List<VciDiagnostic> diagnostics
    )
    {
        var values = ScalarValues(screen).ToHashSet(StringComparer.Ordinal);
        var scriptModules = VciSourceReader.Mapping(screen, "ScriptModules");
        for (var index = 0; index < ScreenCompanions.Length; index++)
        {
            var companion = ScreenCompanions[index];
            var file = files[index];
            var prefix = companion.Name + ".";
            var references = values
                .Where(value => value.StartsWith(prefix, StringComparison.Ordinal))
                .ToArray();
            var declared =
                references.Length > 0
                || VciSourceReader.Property(scriptModules, companion.Name) is not null;
            if (file is null && declared)
            {
                diagnostics.Add(
                    new("missing-companion", path, $"Missing the {companion.Name} companion.")
                );
            }
            if (companion.Root is { } root && file?.Document is { } document)
            {
                var library = VciSourceReader.Mapping(document, root);
                var entries = VciSourceReader.Mapping(
                    VciSourceReader.Mapping(library, companion.Name),
                    "Entries"
                );
                var missing = references.Count(reference =>
                    VciSourceReader.Property(entries, reference[prefix.Length..]) is null
                );
                if (missing > 0)
                {
                    diagnostics.Add(
                        new(
                            "missing-companion-entry",
                            path,
                            $"{missing} referenced entries are missing from {companion.Name}."
                        )
                    );
                }
            }
        }
    }

    private static IEnumerable<string> ScalarValues(YamlNode node)
    {
        switch (node)
        {
            case YamlScalarNode { Value: { } value }:
                yield return value;
                break;
            case YamlMappingNode mapping:
                foreach (var value in mapping.Children.Values.SelectMany(ScalarValues))
                {
                    yield return value;
                }
                break;
            case YamlSequenceNode sequence:
                foreach (var value in sequence.Children.SelectMany(ScalarValues))
                {
                    yield return value;
                }
                break;
        }
    }

    private static string? DevicePath(string path, string section)
    {
        var parts = path.Split('/');
        var index = Array.FindIndex(parts, 0, parts.Length - 1, part =>
            part.Equals(section, StringComparison.OrdinalIgnoreCase)
        );
        return index switch
        {
            < 0 => null,
            0 => ".",
            _ => string.Join('/', parts[..index]),
        };
    }

    private static string? ReadLanguage(VciSource source, List<VciDiagnostic> diagnostics)
    {
        try
        {
            using var stream = new MemoryStream(source.Content.ToArray(), writable: false);
            using var reader = XmlReader.Create(
                stream,
                new XmlReaderSettings
                {
                    DtdProcessing = DtdProcessing.Prohibit,
                    MaxCharactersInDocument = 4096,
                }
            );
            var language = XDocument.Load(reader).Root;
            if (
                language?.Name.LocalName == "WorkspaceLanguage"
                && language.Value.Trim() is { Length: > 0 } code
            )
            {
                return code;
            }
        }
        catch (XmlException)
        {
            // The workspace config can be fixed independently of the exported documents.
        }
        diagnostics.Add(
            new("invalid-workspace-config", source.Path, "Expected a WorkspaceLanguage value.")
        );
        return null;
    }

    private static bool IsSimaticSd(string path) =>
        HasSuffix(path, YamlSuffix) || HasSuffix(path, JavaScriptSuffix);

    internal static bool IsWorkspaceSource(string path) =>
        IsSimaticSd(path)
        || HasSuffix(path, ".libinfo")
        || HasSuffix(path, ".libint")
        || path.Equals(LanguagePath, StringComparison.OrdinalIgnoreCase)
        || path.Equals(ExportFormatsPath, StringComparison.OrdinalIgnoreCase);

    private static bool HasSuffix(string path, string suffix) =>
        path.EndsWith(suffix, StringComparison.OrdinalIgnoreCase);

    private readonly record struct SourceFile(string Path, string? FullPath, byte[]? Bytes);

    private sealed record Companion(string Name, string Suffix, string? Root = null);
}
