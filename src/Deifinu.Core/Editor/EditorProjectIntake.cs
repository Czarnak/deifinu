using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Vci;
using YamlDotNet.RepresentationModel;

namespace Deifinu.Core.Editor;

internal sealed record EditorProjectIntakeScreen(string SourcePath, string Name, string Version, long Size);

/// <summary>One private working copy. A client can read only its versioned screen sources.</summary>
internal sealed class EditorProjectIntake : IDisposable
{
    private static readonly UTF8Encoding StrictUtf8 = new(false, true);
    private readonly Lock _gate = new();
    private readonly DirectoryInfo _stage;
    private readonly EditorProject _project;
    private readonly EditorProjectSnapshot _snapshot;
    private readonly string _destination;
    private readonly string? _input;
    private readonly IReadOnlySet<string>? _workspacePaths;
    private readonly Dictionary<string, EditorProjectIntakeScreen> _screens;
    private bool _closed;

    internal EditorProjectIntake(
        DirectoryInfo stage,
        EditorProject project,
        string destination,
        string? input,
        IReadOnlySet<string>? workspacePaths
    )
    {
        _stage = stage;
        _project = project;
        _destination = destination;
        _input = input;
        _workspacePaths = workspacePaths;
        _snapshot = EditorProjectSnapshot.Capture(project);
        var files = _snapshot.Files.ToDictionary(file => file.Path, StringComparer.Ordinal);
        foreach (var original in project.Baseline)
        {
            if (
                !files[original.Path].Version.Equals(original.Hash, StringComparison.OrdinalIgnoreCase)
                || files[".editor/baseline/" + original.Path].Version != files[original.Path].Version
            )
                throw Changed();
        }

        _screens = new(StringComparer.Ordinal);
        foreach (var screen in project.Screens)
        {
            var path = EditorProject.SourcePrefix + screen.SourcePath;
            var file = files[path];
            if (file.Size > EditorProjectSnapshot.MaximumFileSize)
                throw EditorProjectSnapshot.FileTooLarge(path);
            _screens.Add(path, new(path, screen.View.Name, file.Version, file.Size));
        }
        Screens = Array.AsReadOnly(_screens.Values.ToArray());
    }

    public IReadOnlyList<EditorProjectIntakeScreen> Screens { get; }

    public byte[] Read(string sourcePath, string version)
    {
        lock (_gate)
        {
            ObjectDisposedException.ThrowIf(_closed, this);
            if (!_screens.ContainsKey(sourcePath))
                throw new EditorProjectException(
                    "editor_file_unavailable",
                    "That screen does not belong to the pending project."
                );
            return _snapshot.Read(sourcePath, version);
        }
    }

    public EditorProject Publish(IReadOnlyDictionary<string, byte[]> replacements)
    {
        lock (_gate)
        {
            ObjectDisposedException.ThrowIf(_closed, this);
            _closed = true;
            try
            {
                CheckStage(_snapshot, wroteChanges: false);
                var pending = Plan(replacements);
                if (pending.Count > 0)
                    CheckProjectionBudget(pending);
                var final = pending.Count == 0 ? _snapshot : _snapshot.SaveIntake(pending);
                var published = EditorProject.Open(_project.Root).AtRoot(_destination);
                CheckInput();
                CheckStage(final, wroteChanges: pending.Count > 0);
                // Publication is the last operation that can fail. The directory
                // rename will refuse even a destination created during planning.
                Directory.Move(_project.Root, EditorProjectPaths.FullPath(_destination));
                return published;
            }
            finally
            {
                Cleanup();
            }
        }
    }

    private void CheckProjectionBudget(Dictionary<string, byte[]?> pending)
    {
        var sizes = _snapshot.Files.ToDictionary(entry => entry.Path, entry => entry.Size, StringComparer.Ordinal);
        var budget = new VciSessionDocument.ViewerBudget();
        foreach (var screen in _project.Screens)
        {
            var path = screen.ViewPath;
            budget.AddProjection(path, pending.GetValueOrDefault(path)?.LongLength ?? sizes[path]);
        }
        foreach (var entry in _project.Contents["faceplates"]!.AsArray())
            if (EditorProject.String(entry?["path"]) is { } path)
                budget.AddProjection(path, sizes[path]);
        foreach (var key in new[] { "inventory", "graphics", "lists" })
            if (EditorProject.String(_project.Contents[key]) is { } path)
                budget.AddProjection(path, sizes[path]);
    }

    private Dictionary<string, byte[]?> Plan(IReadOnlyDictionary<string, byte[]> replacements)
    {
        var pending = new Dictionary<string, byte[]?>(StringComparer.Ordinal);
        foreach (var (path, bytes) in replacements)
        {
            if (!_screens.TryGetValue(path, out var entry) || bytes is null)
                throw new InvalidDataException("A replacement must name a staged screen source.");
            if (bytes.Length > EditorProjectSnapshot.MaximumFileSize)
                throw EditorProjectSnapshot.FileTooLarge(path);
            var original = _snapshot.Read(path, entry.Version);
            if (original.AsSpan().SequenceEqual(bytes))
                continue;
            if (original.AsSpan().StartsWith(Encoding.UTF8.Preamble) != bytes.AsSpan().StartsWith(Encoding.UTF8.Preamble))
                throw new InvalidDataException($"The encoding of '{path}' changed during intake.");
            // StreamReader can autodetect UTF-16. The creation handoff only allows UTF-8.
            try
            {
                StrictUtf8.GetCharCount(bytes);
                StrictUtf8.GetCharCount(original);
            }
            catch (DecoderFallbackException)
            {
                throw new InvalidDataException($"The screen '{path}' must contain valid UTF-8.");
            }
            pending.Add(path, bytes.ToArray());
        }
        if (pending.Count == 0)
            return pending;

        var workspace = _project.ReadWorkspace(pending)
            ?? throw new InvalidDataException("The staged project has no screen sources.");
        var packages = workspace.Screens.ToDictionary(screen => screen.Screen.Path, StringComparer.Ordinal);
        var links = CapturedLinks();
        var reader = new VciSourceReader();
        foreach (var screen in _project.Screens)
        {
            var path = EditorProject.SourcePrefix + screen.SourcePath;
            if (!pending.ContainsKey(path))
                continue;
            if (!packages.TryGetValue(screen.SourcePath, out var candidate))
                throw new InvalidDataException($"Cannot project the staged screen '{screen.SourcePath}'.");

            var original = reader.Read(_snapshot.Read(path, _screens[path].Version), screen.SourcePath, []);
            ValidateTranslation(original, candidate.Screen);
            var projected = VciScreenProjector.Project(candidate);
            if (projected.Name != screen.View.Name || projected.SourcePath != screen.SourcePath)
                throw new InvalidDataException($"The identity of '{path}' changed during intake.");
            CollectLinks(screen.View.Root, links);
            var view = projected with
            {
                Root = ApplyLinks(projected.Root, links),
                Diagnostics = projected.Diagnostics.Concat(screen.View.Diagnostics).Distinct(StringComparer.Ordinal).ToArray(),
            };
            var bytes = Encoding.UTF8.GetBytes(ProtocolJson.Serialize(view));
            if (bytes.Length > 16 * 1024 * 1024)
                throw new IOException("The adjusted screen exceeds the 16 MiB viewer projection limit.");
            pending.Add(screen.ViewPath, bytes);
        }
        return pending;
    }

    private sealed record Restoration(int Start, int End, string Original);

    // Restore only the changed coordinate tokens, then compare the entire
    // document. YAML equivalence alone would lose comments, spelling and order.
    private static void ValidateTranslation(VciSource original, VciSource after)
    {
        if (
            VciSourceReader.ScreenRoot(original) is not { } beforeRoot
            || VciSourceReader.ScreenRoot(after) is not { } afterRoot
            || beforeRoot.Name != afterRoot.Name
            || original.DirectExport != after.DirectExport
        )
            throw new InvalidDataException($"The adjusted screen '{after.Path}' is invalid.");

        var oldText = SourceText(original);
        var text = SourceText(after);
        var edits = new List<Restoration>();
        var layers = VciSourceReader.Mapping(beforeRoot.Screen, "Layers");
        var updated = VciSourceReader.Mapping(afterRoot.Screen, "Layers");
        if (layers is not null && updated is not null)
        {
            foreach (var (key, layer) in layers.Children)
            {
                if (!updated.Children.TryGetValue(key, out var other))
                    continue;
                var items = VciSourceReader.Mapping(layer as YamlMappingNode, "Items");
                var next = VciSourceReader.Mapping(other as YamlMappingNode, "Items");
                if (items is null || next is null)
                    continue;
                foreach (var (item, value) in items.Children)
                {
                    if (
                        value is not YamlMappingNode source
                        || !next.Children.TryGetValue(item, out var replacement)
                        || replacement is not YamlMappingNode target
                    )
                        continue;
                    var centered = UsesCenter(source);
                    RecordPosition(centered ? "CenterX" : "Left", source, target, oldText, text, edits);
                    RecordPosition(centered ? "CenterY" : "Top", source, target, oldText, text, edits);
                }
            }
        }
        var restored = new StringBuilder(text.Length);
        var cursor = 0;
        foreach (var edit in edits.OrderBy(edit => edit.Start))
        {
            if (edit.Start < cursor)
                throw new InvalidDataException("Position changes overlap.");
            restored.Append(text, cursor, edit.Start - cursor).Append(edit.Original);
            cursor = edit.End;
        }
        restored.Append(text, cursor, text.Length - cursor);
        // Appending a missing block field at EOF also terminates the prior line.
        if (!oldText.EndsWith('\n') && edits.Exists(edit => edit.End == text.Length && edit.Original.Length == 0))
            oldText += oldText.Contains("\r\n", StringComparison.Ordinal) ? "\r\n" : "\n";
        if (restored.ToString() != oldText || edits.Count == 0)
            throw new InvalidDataException($"Only object positions may change during intake of '{after.Path}'.");
    }

    private static string SourceText(VciSource source)
    {
        var span = source.Content.Span;
        return StrictUtf8.GetString(span.StartsWith(Encoding.UTF8.Preamble) ? span[Encoding.UTF8.Preamble.Length..] : span);
    }

    private static bool UsesCenter(YamlMappingNode item)
    {
        var type = (VciSourceReader.Property(item, "ObjectType") as YamlScalarNode)?.Value;
        return type is "HmiCircularArc" or "HmiEllipticalArc" or "HmiCircleSegment" or "HmiEllipseSegment"
            || (type is "HmiCircle" or "HmiEllipse" && item.Children.Keys.Any(key =>
                key is YamlScalarNode { Value: "CenterX" or "CenterY" or "Radius" or "RadiusX" or "RadiusY" }));
    }

    private static void RecordPosition(
        string field,
        YamlMappingNode source,
        YamlMappingNode target,
        string oldText,
        string text,
        List<Restoration> edits
    )
    {
        var old = VciSourceReader.Property(source, field);
        if (VciSourceReader.Property(target, field) is not YamlScalarNode value
            || !int.TryParse(value.Value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var number))
            return;

        var start = checked((int)value.Start.Index);
        var end = checked((int)value.End.Index);
        var literal = number.ToString(CultureInfo.InvariantCulture);
        var token = text[start..end];
        if (token != literal && token != $"'{literal}'" && token != $"\"{literal}\"")
            return;
        if (old is YamlScalarNode previous)
        {
            if (!double.TryParse(previous.Value, NumberStyles.Float, CultureInfo.InvariantCulture, out var prior)
                || !double.IsFinite(prior) || prior == number)
                return;
            edits.Add(new(start, end, oldText[(int)previous.Start.Index..(int)previous.End.Index]));
            return;
        }
        if (old is not null || number == 0)
            return;

        // The TS editor prepends fields in a flow map and appends complete
        // lines in a block map. Do not mask comments or neighboring tokens.
        var prefix = field + ": ";
        start -= prefix.Length;
        if (start < 0 || !text.AsSpan(start).StartsWith(prefix, StringComparison.Ordinal))
            return;
        if (text.AsSpan(end).StartsWith(", ", StringComparison.Ordinal))
            edits.Add(new(start, end + 2, ""));
        else
        {
            var line = text.LastIndexOf('\n', start) + 1;
            var newline = text.AsSpan(end).StartsWith("\r\n", StringComparison.Ordinal) ? "\r\n" : "\n";
            if (text.AsSpan(line, start - line).Trim(' ').IsEmpty
                && text.AsSpan(end).StartsWith(newline, StringComparison.Ordinal))
                edits.Add(new(line, end + newline.Length, ""));
        }
    }

    private Dictionary<string, VciFaceplateLink> CapturedLinks() =>
        _project.Contents["faceplates"]!.AsArray()
            .OfType<JsonObject>()
            .Select(item => (
                Type: EditorProject.String(item["containedType"]),
                Path: EditorProject.String(item["path"]),
                Hash: EditorProject.String(item["contentHash"])
            ))
            .Where(item => item.Type is not null && item.Path is not null && item.Hash is not null)
            .GroupBy(item => item.Type!, StringComparer.Ordinal)
            .Where(group => group.Count() == 1)
            .ToDictionary(
                group => group.Key,
                group => new VciFaceplateLink("resolved", group.Single().Path, group.Single().Hash),
                StringComparer.Ordinal
            );

    private static void CollectLinks(VciScreenNode node, Dictionary<string, VciFaceplateLink> links)
    {
        if (node.FaceplateType is { } type && node.Faceplate is { } link)
            links.TryAdd(type, link);
        foreach (var child in node.Children)
            CollectLinks(child, links);
    }

    private static VciScreenNode ApplyLinks(VciScreenNode node, Dictionary<string, VciFaceplateLink> links) =>
        node with
        {
            Faceplate = node.FaceplateType is { } type ? links.GetValueOrDefault(type) : null,
            Children = node.Children.Select(child => ApplyLinks(child, links)).ToArray(),
        };

    // The regular snapshot intentionally ignores unrelated files and editor
    // internals. No such entry may be smuggled into a new project by moving
    // the entire directory, especially history or a pending recovery journal.
    private void CheckStage(EditorProjectSnapshot version, bool wroteChanges)
    {
        var expected = version.Files.Select(file => file.Path).ToHashSet(StringComparer.Ordinal);
        if (wroteChanges)
            expected.Add(".editor/write.lock");
        var root = EditorProjectPaths.FullPath(_project.Root);
        var options = new EnumerationOptions
        {
            RecurseSubdirectories = true,
            AttributesToSkip = 0,
            IgnoreInaccessible = false,
        };
        foreach (var path in Directory.EnumerateFileSystemEntries(root, "*", options))
        {
            var attributes = File.GetAttributes(path);
            if (attributes.HasFlag(FileAttributes.ReparsePoint))
                throw Changed();
            if (attributes.HasFlag(FileAttributes.Directory))
                continue;
            if (!expected.Remove(Path.GetRelativePath(root, path).Replace('\\', '/')))
                throw Changed();
        }
        if (expected.Count != 0)
            throw Changed();
        version.CheckSnapshot("creating the project");
    }

    internal static IEnumerable<string> WorkspacePaths(string root) =>
        Directory.EnumerateFiles(root, "*", new EnumerationOptions
        {
            RecurseSubdirectories = true,
            AttributesToSkip = FileAttributes.ReparsePoint,
            IgnoreInaccessible = false,
        })
        .Select(path => Path.GetRelativePath(root, path).Replace('\\', '/'))
        .Where(VciWorkspaceReader.IsWorkspaceSource);

    private void CheckInput()
    {
        if (_input is null)
            return;
        var bundle = _workspacePaths is null;
        if (File.Exists(EditorProjectPaths.Resolve(_input, EditorProject.ManifestFile)) != bundle
            || (bundle && Path.Exists(EditorProjectPaths.Resolve(_input, ".editor"))))
            throw Changed();

        var retained = new HashSet<string>(StringComparer.Ordinal);
        foreach (var file in _snapshot.Files)
        {
            if (file.Path.StartsWith(".editor/", StringComparison.Ordinal))
                continue;
            if (!bundle && !file.Path.StartsWith(EditorProject.SourcePrefix, StringComparison.Ordinal))
                continue;
            var path = bundle ? file.Path : file.Path[EditorProject.SourcePrefix.Length..];
            retained.Add(path);
            var source = EditorProjectPaths.Resolve(_input, path);
            if (!File.Exists(source) || !EditorProject.HashFile(source).Equals(file.Version, StringComparison.OrdinalIgnoreCase))
                throw Changed();
        }
        var unchanged = _workspacePaths is null
            ? retained.SetEquals(EditorProject.EnumerateBundleEntries(_project.AtRoot(_input)))
            : _workspacePaths.SetEquals(WorkspacePaths(_input));
        if (!unchanged)
            throw Changed();
    }

    private static EditorProjectException Changed() =>
        new("project_changed", "The project changed during intake. Start creation again.");

    public void Dispose()
    {
        lock (_gate)
        {
            if (_closed) return;
            _closed = true;
            Cleanup();
        }
    }

    private void Cleanup()
    {
        try
        {
            _ = EditorProjectPaths.FullPath(_stage.FullName);
            _stage.Delete(recursive: true);
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }
}
