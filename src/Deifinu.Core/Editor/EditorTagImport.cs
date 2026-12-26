using System.Globalization;
using System.Text;
using Deifinu.Core.Vci;
using Deifinu.Core.Vci.ImportPlanning;
using YamlDotNet.RepresentationModel;

namespace Deifinu.Core.Editor;

/// <summary>Builds and verifies VCI merge payloads using the tag rows that actually changed.</summary>
internal static class EditorTagImport
{
    public const string Kind = "tags";
    private const string Suffix = ".hmi.yml";
    private const string LegacySuffix = ".tagtable.hmi.yml";
    private const string SimpleTags = "SimpleTags";
    private static readonly string[] Bindings = ["Connection", "Address", "SymbolicAddress", "PlcTag"];
    private static readonly string[] Groups = [SimpleTags, "StructureTags", "ArrayTags"];

    public static EditorImportAssetSet Plan(
        EditorProject project,
        VciWorkspace workspace,
        VciWorkspace? baseline,
        VciWorkspace target,
        string device,
        IReadOnlySet<string>? replacements
    )
    {
        var originals = project.Baseline.ToDictionary(entry => entry.Path, StringComparer.Ordinal);
        var retained = project.SourceFiles.ToHashSet(StringComparer.Ordinal);
        var current = Sources(workspace, device, includeUnassigned: true)
            .Where(file => retained.Contains(EditorProject.SourcePrefix + file.Path))
            .ToDictionary(file => file.Path, StringComparer.Ordinal);
        var before = baseline is null
            ? new Dictionary<string, VciSource>(StringComparer.Ordinal)
            : Sources(baseline, device, includeUnassigned: true).ToDictionary(file => file.Path, StringComparer.Ordinal);
        foreach (var original in before.Values.Where(file => IsSelected(file.Path)))
            if (!current.ContainsKey(original.Path))
                throw new InvalidDataException($"Delete or rename the captured tag table '{original.Path}' in TIA.");

        var fresh = Sources(target, device).ToArray();
        var targetByName = fresh.ToLookup(file => Key(FileName(file.Path)), StringComparer.OrdinalIgnoreCase);
        var selected = current.Values.Where(file => IsSelected(file.Path)).ToArray();
        var editedByName = selected.ToLookup(file => Key(FileName(file.Path)), StringComparer.OrdinalIgnoreCase);
        var targets = new Dictionary<string, EditorImportAssetPackage>(StringComparer.Ordinal);
        var edited = new Dictionary<string, EditorImportAssetPackage>(StringComparer.Ordinal);
        var rows = new List<VciImportAssetPlan>();

        foreach (var file in selected.OrderBy(file => file.Path, StringComparer.Ordinal))
        {
            var original = before.GetValueOrDefault(file.Path);
            var recorded = originals.GetValueOrDefault(EditorProject.SourcePrefix + file.Path);
            if (recorded is not null && (original is null || !string.Equals(
                    recorded.Hash, Digest(original), StringComparison.OrdinalIgnoreCase)))
                throw new InvalidDataException($"The captured baseline for '{file.Path}' is missing or changed.");
            if (original is not null && Digest(original) == Digest(file))
                continue;

            var table = ReadTable(file);
            var captured = original is null ? null : ReadTable(original);
            var changed = table.Rows.Values.Where(row =>
                !SameRow(row, captured?.Rows.GetValueOrDefault(Key(row.Name)))
            ).ToArray();
            var changedNames = changed.Select(row => Key(row.Name)).ToHashSet(StringComparer.OrdinalIgnoreCase);
            var removed = captured?.Rows.Values.Any(row => !table.Rows.ContainsKey(Key(row.Name))) == true;
            if (changed.Length == 0 && !removed)
                continue;
            var sourcePath = device != "." && EditorImportAssets.UnderDevice(Kind, file.Path, ".")
                ? $"{device}/{file.Path}" : file.Path;
            var candidates = targetByName[Key(table.Name)].ToArray();
            var freshSource = candidates.Length == 1 ? candidates[0] : null;
            var path = freshSource?.Path == sourcePath ? sourcePath : CanonicalPath(sourcePath);
            var payload = MakePayload(file, table.Name, path, changed.Where(IsInternal).ToArray());
            if (!edited.TryAdd(path, payload))
                throw new InvalidDataException($"The plan contains two tag tables for '{path}'.");
            var replace = replacements?.Contains(path) ?? false;
            var freshTable = freshSource?.Document is null ? null : ReadTable(freshSource);
            var freshStamp = freshSource is not null && freshTable is not null
                ? Package(freshSource, freshTable.Name).Stamp
                : null;
            if (freshSource is not null && freshStamp is not null)
                targets.TryAdd(freshStamp.SourcePath, new(freshStamp, [freshSource]));
            var beforeStamp = original is null ? null : Package(original, captured!.Name).Stamp;
            var descriptions = changed.Select(row => captured?.Rows.ContainsKey(Key(row.Name)) == true
                ? $"Update {row.Name}" : $"Create {row.Name}").ToArray();
            rows.Add(Compare());

            VciImportAssetPlan Compare()
            {
                if (editedByName[Key(table.Name)].Count() > 1)
                    return Stop("candidate_tag_table_name_collision", "More than one local tag table uses this name on the selected device.");
                if (removed || changed.Any(row => !ValidChange(row, captured?.Rows.GetValueOrDefault(Key(row.Name)))))
                    return Stop("unsupported_tag_change",
                        "A VCI merge can only create or update internal tags. Tag renames, deletions and clearing existing values must be done in TIA.");
                var relevantIssues = target.Diagnostics.Where(issue =>
                    candidates.Any(candidate => candidate.Path.Equals(issue.Path, StringComparison.OrdinalIgnoreCase))
                    || issue.Path.Equals(path, StringComparison.OrdinalIgnoreCase));
                if (relevantIssues.Any() || candidates.Length > 1)
                    return Stop("target_tag_table_ambiguous", "The fresh export contains ambiguous or invalid tag table paths.");
                if (freshStamp is not null && !EditorImportAssets.SameIdentity(payload.Stamp, freshStamp))
                    return Stop("target_tag_table_collision", "TIA has this tag table at a different path or spelling.");
                if (captured is null && freshStamp is not null)
                    return Stop("target_tag_table_missing_baseline", "TIA already has this table. Capture it before editing.");
                if (captured is not null && freshStamp is null)
                    return Stop("target_tag_table_missing", "The captured table is missing from the fresh TIA export.");
                if (freshTable is not null && changed.Any(row =>
                    !SameRow(freshTable.Rows.GetValueOrDefault(Key(row.Name)), captured?.Rows.GetValueOrDefault(Key(row.Name)))))
                    return Stop("target_tag_changed", "At least one edited row changed in TIA since the baseline was captured.");
                if (selected.Any(other => other.Path != file.Path && HasAnyName(other, changedNames)))
                    return Stop("candidate_tag_name_collision", "Another local table already uses at least one of these tag names.");
                if (fresh.Any(source => source.Path != path && HasAnyName(source, changedNames)))
                    return Stop("target_tag_name_collision", "Another TIA table already uses at least one of these tag names.");
                if (freshStamp is null)
                    return replace ? Stop("target_tag_table_missing", "There is no captured table to update.") : Row(VciImportScreenAction.Create);
                return replace
                    ? Row(VciImportScreenAction.Replace)
                    : Stop(EditorImportAssets.ReplaceRequired, "Confirm merging these rows into the existing tag table.");
            }

            VciImportAssetPlan Stop(string code, string message) =>
                Row(VciImportScreenAction.Blocked, [new(code, message, path)]);

            VciImportAssetPlan Row(VciImportScreenAction action, IReadOnlyList<VciImportDiagnostic>? diagnostics = null) =>
                new(payload.Stamp, beforeStamp, freshStamp, replace, action, diagnostics ?? [], descriptions);
        }
        return new(rows, edited, targets);

        bool IsSelected(string path) => EditorImportAssets.UnderDevice(Kind, path, device)
            || (!originals.ContainsKey(EditorProject.SourcePrefix + path)
                && EditorImportAssets.UnderDevice(Kind, path, "."));
    }

    public static bool ValidStamp(VciImportAssetStamp stamp, string device) =>
        stamp.Kind == Kind
        && !string.IsNullOrWhiteSpace(stamp.Name)
        && stamp.SourcePath is { } path
        && EditorImportAssets.UnderDevice(Kind, path, device)
        && path.EndsWith(Suffix, StringComparison.Ordinal)
        && FileName(path) == stamp.Name
        && stamp.Files is [{ Sha256: { Length: 64 } hash } file]
        && hash.All(Uri.IsHexDigit)
        && file.Path == path;

    public static bool SameCapturedIdentity(VciImportAssetStamp edited, VciImportAssetStamp captured) =>
        edited.Kind == captured.Kind && edited.Name == captured.Name
        && CanonicalPath(edited.SourcePath) == CanonicalPath(captured.SourcePath);

    public static YamlMappingNode RequireApprovedRows(VciSource source, string name)
    {
        var table = ReadTable(source);
        if (source.Document?.Children.Count != 1
            || VciSourceReader.Mapping(VciSourceReader.Mapping(source.Document, "TagTables"), name)
                is not { Children.Count: 2 } definition
            || VciSourceReader.Mapping(definition, SimpleTags) is not { Children.Count: > 0 } rows
            || table.Name != name || table.Rows.Values.Any(row => !ValidChange(row, null)))
            throw new InvalidDataException("The approved file does not describe the selected internal tag changes.");
        return rows;
    }

    public static IReadOnlyList<EditorImportVerificationDiagnostic> CompareFresh(
        VciImportAssetPlan plan,
        VciSource approved,
        VciSource? backup,
        VciWorkspace fresh,
        string device
    )
    {
        var stamp = plan.Edited;
        var expected = ReadTable(approved);
        RequireApprovedRows(approved, stamp.Name);
        var diagnostics = new List<EditorImportVerificationDiagnostic>();
        var matches = Sources(fresh, device).Where(file =>
            Key(FileName(file.Path)).Equals(Key(stamp.Name), StringComparison.OrdinalIgnoreCase)
        ).ToArray();
        if (matches.Length != 1)
        {
            diagnostics.Add(matches.Length == 0
                ? Issue("fresh_tag_table_missing", $"The fresh export is missing tag table '{stamp.Name}'.")
                : Issue("fresh_tag_table_ambiguous", $"The fresh export has several tag tables named '{stamp.Name}'."));
            return diagnostics;
        }
        if (matches[0].Path != stamp.SourcePath)
            return [Issue("fresh_tag_table_path_changed", $"The fresh export has this table at '{matches[0].Path}'.")];
        foreach (var issue in fresh.Diagnostics.Where(issue => issue.Path.Equals(stamp.SourcePath, StringComparison.OrdinalIgnoreCase)))
            diagnostics.Add(Issue("fresh_" + issue.Code.Replace('-', '_'), issue.Message));
        if (diagnostics.Count != 0)
            return diagnostics;

        Table actual;
        try { actual = ReadTable(matches[0]); }
        catch (InvalidDataException exception)
        {
            return [Issue("fresh_tag_table_invalid", exception.Message)];
        }
        foreach (var row in expected.Rows.Values)
        {
            var read = actual.Rows.GetValueOrDefault(Key(row.Name));
            if (read is null)
            {
                diagnostics.Add(Issue("fresh_tag_missing", $"The fresh tag table is missing '{row.Name}'.", row.Name));
                continue;
            }
            if (row.Name != read.Name || !ValidChange(read, null))
                diagnostics.Add(Issue("fresh_tag_identity_changed", $"The fresh tag '{read.Name}' has a different identity.", row.Name));
            foreach (var (key, value) in row.Fields.Children)
            {
                var property = ((YamlScalarNode)key).Value!;
                var actualValue = ActualProperty(read.Fields, property);
                if (!SameProperty(property, value, actualValue, read.Fields))
                    diagnostics.Add(Issue("fresh_tag_property_changed",
                        $"The fresh tag '{row.Name}' has a different {property} value.", row.Name, property));
            }
            foreach (var key in read.Fields.Children.Keys.OfType<YamlScalarNode>())
                if (key.Value is { } property && !Bindings.Contains(property)
                    && ActualProperty(row.Fields, property) is null)
                    diagnostics.Add(Issue("fresh_tag_property_changed",
                        $"The fresh tag '{row.Name}' has an unexpected {property} value.", row.Name, property));
        }
        var knownNames = expected.Rows.Keys.ToHashSet(StringComparer.OrdinalIgnoreCase);
        if (backup is not null)
        {
            var previous = ReadTable(backup);
            knownNames.UnionWith(previous.Rows.Keys);
            foreach (var row in previous.Rows.Values.Where(row => !expected.Rows.ContainsKey(Key(row.Name))))
                if (!SameRow(row, actual.Rows.GetValueOrDefault(Key(row.Name))))
                    diagnostics.Add(Issue("fresh_omitted_tag_changed",
                        $"The fresh tag '{row.Name}' differs from its value before the import.", row.Name));
        }
        foreach (var row in actual.Rows.Values.Where(row => !knownNames.Contains(Key(row.Name))))
            diagnostics.Add(Issue("fresh_unexpected_tag",
                $"The fresh table contains an unexpected tag '{row.Name}'.", row.Name));
        return diagnostics;

        EditorImportVerificationDiagnostic Issue(string code, string message, string? tag = null, string? property = null) =>
            new(code, message, SourcePath: stamp.SourcePath, Item: tag, Property: property);
    }

    private static IEnumerable<VciSource> Sources(VciWorkspace workspace, string device, bool includeUnassigned = false) =>
        workspace.Sources.Where(file => file.Path.EndsWith(Suffix, StringComparison.Ordinal)
            && (EditorImportAssets.UnderDevice(Kind, file.Path, device)
                || (includeUnassigned && EditorImportAssets.UnderDevice(Kind, file.Path, ".")))
            && (VciSourceReader.Mapping(file.Document, "TagTables") is not null
                || Groups.Any(group => VciSourceReader.Property(file.Document, group) is not null)
                || file.Document is null));

    private static Table ReadTable(VciSource file)
    {
        var name = FileName(file.Path);
        var root = file.Document;
        if (VciSourceReader.Property(root, "TagTables") is { } wrapped)
        {
            if (root!.Children.Count != 1 || wrapped is not YamlMappingNode { Children.Count: 1 } tables
                || VciSourceReader.Mapping(tables, name) is not { } exact
                || VciSourceReader.Property(exact, "ObjectType") is not YamlScalarNode { Value: "TagTable" or "HmiTagTable" })
                throw new InvalidDataException($"'{file.Path}' does not contain one tag table whose name matches the file.");
            root = exact;
        }
        if (root is null || Bindings.Any(key => VciSourceReader.Property(root, key) is not null))
            throw new InvalidDataException($"Could not read the SIMATIC SD tag table '{file.Path}'.");

        var rows = new Dictionary<string, Tag>(StringComparer.OrdinalIgnoreCase);
        foreach (var group in Groups)
        {
            if (VciSourceReader.Property(root, group) is not { } node)
                continue;
            if (node is not YamlMappingNode members)
                throw new InvalidDataException($"'{file.Path}' has an invalid {group} mapping.");
            foreach (var (key, value) in members.Children)
                if (key is not YamlScalarNode { Value.Length: > 0 } id || value is not YamlMappingNode fields
                    || !rows.TryAdd(Key(id.Value), new(id.Value, group, fields)))
                    throw new InvalidDataException($"'{file.Path}' contains an invalid or ambiguous HMI tag name.");
        }
        return new(name, rows);
    }

    private static EditorImportAssetPackage MakePayload(VciSource original, string name, string path, IReadOnlyList<Tag> changed)
    {
        var rows = new YamlMappingNode();
        foreach (var row in changed)
            rows.Add(new YamlScalarNode(row.Name), row.Fields);
        var table = new YamlMappingNode { { "ObjectType", "TagTable" }, { SimpleTags, rows } };
        var document = new YamlMappingNode { { "TagTables", new YamlMappingNode { { name, table } } } };
        using var buffer = new StringWriter(CultureInfo.InvariantCulture) { NewLine = "\n" };
        buffer.WriteLine("#Version: 2.0");
        if (original.DirectExport)
            buffer.WriteLine("#DirectExport");
        new YamlStream(new YamlDocument(document)).Save(buffer, assignAnchors: false);
        var yaml = buffer.ToString();
        if (yaml.EndsWith("...\n", StringComparison.Ordinal))
            yaml = yaml[..^4];
        return Package(new(path, Encoding.UTF8.GetBytes(yaml), "2.0", original.DirectExport, document), name);
    }

    private static EditorImportAssetPackage Package(VciSource source, string name) =>
        new(new(Kind, name, source.Path, [new(source.Path, Digest(source))]), [source]);

    private static string Digest(VciSource source) => VciImportFileHashes.Digest(source.Content.Span);
    private static string CanonicalPath(string path) => path.EndsWith(LegacySuffix, StringComparison.Ordinal)
        ? path[..^LegacySuffix.Length] + Suffix : path;
    private static string FileName(string path) => CanonicalPath(path).Split('/')[^1][..^Suffix.Length];
    private static string Key(string value) => EditorImportAssets.CollisionKey(value);

    private static bool SameRow(Tag? left, Tag? right)
    {
        if (left is null || right is null) return left == right;
        if (left.Name != right.Name || left.Group != right.Group) return false;
        if (Equals(left.Fields, right.Fields)) return true;
        if (!IsInternal(left) || !IsInternal(right)) return false;
        return SameFields(left.Fields, right.Fields) && SameFields(right.Fields, left.Fields);

        static bool SameFields(YamlMappingNode a, YamlMappingNode b) => a.Children.All(pair =>
            (pair.Key is YamlScalarNode { Value: { } key } && Bindings.Contains(key))
            || (b.Children.TryGetValue(pair.Key, out var value) && Equals(value, pair.Value)));
    }

    private static bool IsInternal(Tag row) => row.Group == SimpleTags
        && VciSourceReader.Property(row.Fields, "ObjectType") is YamlScalarNode { Value: "HmiSimpleTag" }
        && Bindings.All(key =>
            VciSourceReader.Property(row.Fields, key) is null or YamlScalarNode { Value: "" });

    private static bool ValidChange(Tag row, Tag? captured)
    {
        if (!IsInternal(row)
            || string.IsNullOrWhiteSpace(row.Name)
            || row.Fields.Children.Any(pair => pair.Key is not YamlScalarNode key || string.IsNullOrWhiteSpace(key.Value)
                || pair.Value is not YamlScalarNode)
            || (VciSourceReader.Property(row.Fields, "StartValue") is not null
                && VciSourceReader.Property(row.Fields, "InitialValue") is not null))
            return false;
        if (captured is null)
            return true;
        return IsInternal(captured) && captured.Name == row.Name
            && captured.Fields.Children.All(pair =>
                pair.Key is YamlScalarNode { Value: { } key }
                && (pair.Value is YamlScalarNode { Value.Length: 0 }
                    || (ActualProperty(row.Fields, key) is YamlScalarNode { Value.Length: > 0 })
                    || (row.Fields.Children.TryGetValue(pair.Key, out var current) && Equals(pair.Value, current))));
    }

    private static bool HasAnyName(VciSource source, HashSet<string> names)
    {
        var table = VciSourceReader.Mapping(source.Document, "TagTables");
        var groups = table?.Children.Values.OfType<YamlMappingNode>()
            ?? Enumerable.Repeat(source.Document, 1).OfType<YamlMappingNode>();
        return groups.Any(container => Groups
            .SelectMany(group => VciSourceReader.Mapping(container, group)?.Children.Keys.OfType<YamlScalarNode>() ?? [])
            .Any(key => key.Value is { } name && names.Contains(Key(name))));
    }

    private static YamlNode? ActualProperty(YamlMappingNode fields, string property) =>
        VciSourceReader.Property(fields, property) ?? (property switch
        {
            "InitialValue" => VciSourceReader.Property(fields, "StartValue"),
            "StartValue" => VciSourceReader.Property(fields, "InitialValue"),
            _ => null,
        });

    private static bool SameProperty(string property, YamlNode expected, YamlNode? read, YamlMappingNode fields) =>
        Equals(expected, read)
        || (Bindings.Contains(property) && expected is YamlScalarNode { Value: "" } && read is null)
        || (property is "InitialValue" or "StartValue"
            && VciSourceReader.Property(fields, "DataType") is YamlScalarNode { Value: "Bool" }
            && expected is YamlScalarNode expectedValue && read is YamlScalarNode readValue
            && bool.TryParse(expectedValue.Value, out var expectedBool)
            && bool.TryParse(readValue.Value, out var readBool) && expectedBool == readBool);

    private sealed record Table(string Name, Dictionary<string, Tag> Rows);
    private sealed record Tag(string Name, string Group, YamlMappingNode Fields);
}
