using System.Text;
using Deifinu.Core.Vci;
using Deifinu.Core.Vci.ImportPlanning;
using YamlDotNet.RepresentationModel;

namespace Deifinu.Core.Editor;

internal sealed record EditorImportAssetPackage(
    VciImportAssetStamp Stamp,
    IReadOnlyList<VciSource> Sources
)
{
    public void Write(string root, string folder)
    {
        foreach (var (file, source) in Stamp.Files.Zip(Sources))
        {
            var output = EditorProjectPaths.Resolve(root, $"{folder}/{file.Path}");
            Directory.CreateDirectory(Path.GetDirectoryName(output)!);
            using var stream = new FileStream(output, FileMode.CreateNew, FileAccess.Write);
            stream.Write(source.Content.Span);
        }
    }

    public EditorImportAssetPackage AtDevice(string device) =>
        this with
        {
            Stamp = Stamp with
            {
                SourcePath = $"{device}/{Stamp.SourcePath}",
                Files = Stamp.Files.Select(file => file with { Path = $"{device}/{file.Path}" })
                    .ToArray(),
            },
        };
}

internal sealed record EditorImportAssetSet(
    IReadOnlyList<VciImportAssetPlan> Rows,
    IReadOnlyDictionary<string, EditorImportAssetPackage> Edited,
    IReadOnlyDictionary<string, EditorImportAssetPackage> Targets
)
{
    public static EditorImportAssetSet Empty { get; } =
        new([], new Dictionary<string, EditorImportAssetPackage>(), new Dictionary<string, EditorImportAssetPackage>());

    public bool Selects(string path) => Edited.ContainsKey(path);
}

internal static class EditorImportAssets
{
    internal const string Script = "script";
    private const string MetadataSuffix = ".hmi.yml";
    private const string ModuleSuffix = ".hmi.js";
    private const string Folder = "Scripts/";
    internal const string ReplaceRequired = "asset_replace_required";
    private static readonly UTF8Encoding Utf8 = new(false, true);

    public static bool NeedsApproval(VciImportDiagnostic diagnostic) =>
        diagnostic.Code == ReplaceRequired;

    public static EditorImportAssetSet Plan(
        EditorProject project,
        VciWorkspace workspace,
        VciWorkspace? baseline,
        VciWorkspace target,
        string device,
        IReadOnlySet<string>? replacements
    )
    {
        var scripts = PlanScripts(project, workspace, baseline, target, device, replacements);
        var tags = EditorTagImport.Plan(project, workspace, baseline, target, device, replacements);
        return new(
            tags.Rows.Concat(scripts.Rows).ToArray(),
            tags.Edited.Concat(scripts.Edited).ToDictionary(StringComparer.Ordinal),
            tags.Targets.Concat(scripts.Targets).ToDictionary(StringComparer.Ordinal)
        );
    }

    private static EditorImportAssetSet PlanScripts(
        EditorProject project,
        VciWorkspace workspace,
        VciWorkspace? baseline,
        VciWorkspace target,
        string device,
        IReadOnlySet<string>? replacements
    )
    {
        var originals = project.Baseline.ToDictionary(entry => entry.Path, StringComparer.Ordinal);
        var current = workspace.GlobalScripts.ToDictionary(script => script.Metadata.Path, StringComparer.Ordinal);
        VerifyRetainedSources(project, workspace, target, device, current);
        var before = (baseline?.GlobalScripts ?? []).ToDictionary(script => script.Metadata.Path, StringComparer.Ordinal);
        foreach (var original in before.Values.Where(script => UnderDevice(Script, script.Metadata.Path, device)))
        {
            if (!current.ContainsKey(original.Metadata.Path))
                throw new InvalidDataException($"Delete or rename the captured script '{original.Metadata.Path}' in TIA.");
        }

        var edited = new Dictionary<string, EditorImportAssetPackage>(StringComparer.Ordinal);
        var targets = new Dictionary<string, EditorImportAssetPackage>(StringComparer.Ordinal);
        var candidates = new List<(EditorImportAssetPackage Edited, EditorImportAssetPackage? Baseline)>();
        foreach (var script in current.Values.OrderBy(script => script.Metadata.Path, StringComparer.Ordinal))
        {
            var path = script.Metadata.Path;
            var isNew = !originals.ContainsKey(EditorProject.SourcePrefix + path);
            if (!UnderDevice(Script, path, device) && !(isNew && path.StartsWith(Folder, StringComparison.Ordinal)))
                continue;

            var package = ReadScript(script);
            var captured = before.TryGetValue(path, out var saved) ? ReadScript(saved) : null;
            if (!isNew && (captured is null || captured.Stamp.Files.Any(file =>
                    !string.Equals(
                        originals.GetValueOrDefault(EditorProject.SourcePrefix + file.Path)?.Hash,
                        file.Sha256,
                        StringComparison.OrdinalIgnoreCase
                    )
                )))
                throw new InvalidDataException($"The captured baseline for '{path}' is missing or changed.");
            if (captured is not null && SameFiles(package.Stamp, captured.Stamp))
                continue;
            if (device != "." && path.StartsWith(Folder, StringComparison.Ordinal))
                package = package.AtDevice(device);
            if (!edited.TryAdd(package.Stamp.SourcePath, package))
                throw new InvalidDataException($"The plan contains two packages for '{package.Stamp.SourcePath}'.");
            candidates.Add((package, captured));
        }

        var candidatesByName = candidates.ToLookup(
            candidate => CollisionKey(candidate.Edited.Stamp.Name), StringComparer.OrdinalIgnoreCase
        );
        var targetByName = target.GlobalScripts.Where(script => UnderDevice(Script, script.Metadata.Path, device))
            .Select(ReadScript)
            .ToLookup(script => CollisionKey(script.Stamp.Name), StringComparer.OrdinalIgnoreCase);
        var rows = new List<VciImportAssetPlan>();
        foreach (var (package, captured) in candidates)
        {
            var stamp = package.Stamp;
            var key = CollisionKey(stamp.Name);
            var matches = targetByName[key].ToArray();
            var targetPackage = matches.Length == 1 ? matches[0] : null;
            var existing = targetPackage?.Stamp;
            var replace = replacements?.Contains(stamp.SourcePath) ?? false;
            var changes = ScriptChanges(captured, package);
            if (targetPackage is not null)
                targets.TryAdd(targetPackage.Stamp.SourcePath, targetPackage);
            var row = Compare();
            rows.Add(row);

            VciImportAssetPlan Compare()
            {
                if (candidatesByName[key].Count() > 1 || matches.Length > 1)
                    return Stop("script_name_ambiguous", "More than one script uses this name on the selected device.");
                if (existing is not null && !SameIdentity(stamp, existing))
                    return Stop("target_script_collision", "The target already has this script name at a different path or spelling.");
                if (existing is null)
                    return captured is null && !replace
                        ? Row(VciImportScreenAction.Create)
                        : Stop("target_script_missing", "The captured script is missing from the fresh target export.");
                if (captured is null)
                    return Stop("target_script_missing_baseline", "The new script collides with an existing script. Capture it before editing.");
                if (!SameFiles(existing, captured.Stamp))
                    return Stop("target_script_changed", "The script changed in TIA since the baseline was captured.");
                return replace
                    ? Row(VciImportScreenAction.Replace)
                    : Stop(ReplaceRequired, "Choose Replace for this existing script to proceed.");
            }

            VciImportAssetPlan Stop(string code, string message) =>
                Row(VciImportScreenAction.Blocked, [new(code, message, stamp.SourcePath)]);

            VciImportAssetPlan Row(VciImportScreenAction action, IReadOnlyList<VciImportDiagnostic>? diagnostics = null) =>
                new(stamp, captured?.Stamp, existing, replace, action, diagnostics ?? [], changes);
        }
        return new(rows, edited, targets);
    }

    private static void VerifyRetainedSources(
        EditorProject project,
        VciWorkspace workspace,
        VciWorkspace target,
        string device,
        Dictionary<string, VciScriptPackage> scripts
    )
    {
        var files = project.SourceFiles
            .Where(file => file.StartsWith(EditorProject.SourcePrefix, StringComparison.Ordinal))
            .Select(file => file[EditorProject.SourcePrefix.Length..]);
        var all = files.Where(file =>
            (UnderDevice(Script, file, device) || file.StartsWith(Folder, StringComparison.Ordinal))
            && (file.EndsWith(MetadataSuffix, StringComparison.OrdinalIgnoreCase)
                || file.EndsWith(ModuleSuffix, StringComparison.OrdinalIgnoreCase))
        );
        var covered = scripts.Values.SelectMany(script => ScriptPaths(script.Metadata.Path)).ToHashSet(StringComparer.Ordinal);
        foreach (var path in all)
            if (!covered.Contains(path))
                throw new InvalidDataException($"Fix the SIMATIC SD global script package for '{path}'.");
        var issue = workspace.Diagnostics.FirstOrDefault(issue => covered.Contains(issue.Path))
            ?? target.Diagnostics.FirstOrDefault(issue => UnderDevice(Script, issue.Path, device));
        if (issue is not null)
            throw new InvalidDataException($"Fix the SIMATIC SD script diagnostic for '{issue.Path}': {issue.Message}");
    }

    public static EditorImportAssetPackage ReadScript(VciScriptPackage package)
    {
        var metadata = package.Metadata;
        var path = metadata.Path;
        if (
            !path.EndsWith(MetadataSuffix, StringComparison.Ordinal)
            || VciSourceReader.Mapping(metadata.Document, "ScriptModules")?.Children is not { Count: 1 } modules
            || modules.Single() is not (YamlScalarNode { Value: { } name }, YamlMappingNode module)
            || name.Length == 0
            || Path.GetFileName(path) != name + MetadataSuffix
            || VciSourceReader.Property(module, "ObjectType") is not YamlScalarNode { Value: "HmiScriptModule" }
            || VciSourceReader.Property(module, "ScriptFile") is not YamlScalarNode file
            || file.Value != name + ModuleSuffix
            || package.Module is not { } script
            || script.Path != ScriptPaths(path)[1]
        )
            throw new InvalidDataException($"'{path}' is not an exact SIMATIC SD global script package.");

        VciSource[] sources = [metadata, script];
        return new(
            new(Script, name, path, sources.Select(source =>
                new VciImportFileVersion(source.Path, VciImportFileHashes.Digest(source.Content.Span))
            ).ToArray()),
            sources
        );
    }

    public static bool UnderDevice(string kind, string path, string device)
    {
        var folder = kind == Script ? Folder : "HMI tags/";
        var prefix = device == "." ? folder : $"{device}/{folder}";
        return path.StartsWith(prefix, StringComparison.Ordinal);
    }

    public static bool ValidStamp(VciImportAssetStamp stamp, string device) =>
        stamp.Kind == EditorTagImport.Kind
            ? EditorTagImport.ValidStamp(stamp, device)
            : stamp.Kind == Script
        && !string.IsNullOrWhiteSpace(stamp.Name)
        && stamp.SourcePath is { } path
        && UnderDevice(stamp.Kind, path, device)
        && path.Split('/')[^1] == stamp.Name + MetadataSuffix
        && stamp.Files is { Count: 2 }
        && stamp.Files.All(file => file?.Sha256 is { Length: 64 } hash && hash.All(Uri.IsHexDigit))
        && ScriptPaths(path).SequenceEqual(stamp.Files.Select(file => file.Path));

    public static bool SameIdentity(VciImportAssetStamp left, VciImportAssetStamp right) =>
        left.Kind == right.Kind && left.Name == right.Name && left.SourcePath == right.SourcePath;

    public static bool SameFiles(VciImportAssetStamp left, VciImportAssetStamp right) =>
        left.Files.SequenceEqual(right.Files);

    public static string CollisionKey(string name) => name.Normalize(NormalizationForm.FormC);

    public static string ScriptText(VciSource script)
    {
        var bytes = script.Content.Span;
        return Utf8.GetString(bytes.StartsWith(Encoding.UTF8.Preamble) ? bytes[Encoding.UTF8.Preamble.Length..] : bytes)
            .Replace("\r\n", "\n", StringComparison.Ordinal).Replace('\r', '\n').TrimEnd('\n');
    }

    private static string[] ScriptPaths(string metadata) =>
        [metadata, metadata[..^MetadataSuffix.Length] + ModuleSuffix];

    private static IReadOnlyList<string> ScriptChanges(EditorImportAssetPackage? before, EditorImportAssetPackage after)
    {
        var changes = new List<string>();
        if (before is not null && before.Stamp.Files[0].Sha256 != after.Stamp.Files[0].Sha256)
            changes.Add("Script metadata changed.");
        var original = before is null ? [] : ScriptText(before.Sources[1]).Split('\n');
        var edited = ScriptText(after.Sources[1]).Split('\n');
        var first = original.Zip(edited).TakeWhile(pair => pair.First == pair.Second).Count();
        var last = original.Skip(first).Reverse().Zip(edited.Skip(first).Reverse())
            .TakeWhile(pair => pair.First == pair.Second).Count();
        AddLines("- ", original.Skip(first).Take(original.Length - first - last));
        AddLines("+ ", edited.Skip(first).Take(edited.Length - first - last));
        return changes;

        void AddLines(string prefix, IEnumerable<string> lines)
        {
            foreach (var line in lines.Take(9))
            {
                if (changes.Count(change => change.StartsWith(prefix, StringComparison.Ordinal)) == 8)
                {
                    changes.Add(prefix + "…");
                    break;
                }
                changes.Add(prefix + (line.Length <= 200 ? line : line[..200] + "…"));
            }
        }
    }
}
