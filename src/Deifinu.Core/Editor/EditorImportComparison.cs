using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Deifinu.Core.Vci;
using Deifinu.Core.Vci.ImportPlanning;

namespace Deifinu.Core.Editor;

internal sealed record EditorImportComparisonScreen(string Name, string SourcePath);

internal sealed record EditorImportComparisonAsset(string Name, string SourcePath, string Kind);

internal sealed record EditorImportComparisonPair(
    EditorImportVerificationFiles? Expected,
    EditorImportVerificationFiles? Actual,
    IReadOnlyList<EditorImportVerificationDiagnostic> Diagnostics
)
{
    public bool CanCompare => Expected is not null;
}

internal sealed record EditorImportVerificationFiles(
    string Source,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? TextLibrary,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? FontLibrary,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? EventModule,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? TriggerModule,
    string SourceStem
)
{
    private static readonly UTF8Encoding Utf8 = new(false, true);

    [JsonIgnore]
    public long Bytes =>
        (long)Utf8.GetByteCount(Source)
        + ByteCount(TextLibrary)
        + ByteCount(FontLibrary)
        + ByteCount(EventModule)
        + ByteCount(TriggerModule);

    private static int ByteCount(string? value) => value is null ? 0 : Utf8.GetByteCount(value);
}

internal sealed record EditorImportVerificationDiagnostic(
    string Code,
    string Message,
    string? Screen = null,
    string? SourcePath = null,
    string? Path = null,
    string? Item = null,
    string? Property = null,
    string? Language = null,
    JsonElement? Expected = null,
    JsonElement? Actual = null
)
{
    public string Severity => "error";
}

/// <summary>Validate the same comparator response on the desktop and in the CLI.</summary>
internal sealed record EditorImportVerificationResult(
    bool Equal,
    EditorImportVerificationDiagnostic[] Differences,
    string? Screen = null
)
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web)
    {
        RespectRequiredConstructorParameters = true,
        PropertyNameCaseInsensitive = false,
        AllowDuplicateProperties = false,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
    };

    public static EditorImportVerificationResult Parse(string response, string? approvedScreen)
    {
        var result = JsonSerializer.Deserialize<EditorImportVerificationResult>(response, Json);
        if (
            result?.Differences is null
            || result.Equal != (result.Differences.Length == 0)
            || (result.Equal && string.IsNullOrWhiteSpace(result.Screen))
            || (approvedScreen is not null && result.Screen is not null && result.Screen != approvedScreen)
            || result.Differences.Any(issue =>
                issue is null
                || string.IsNullOrWhiteSpace(issue.Code)
                || string.IsNullOrWhiteSpace(issue.Message)
            )
        )
            throw new InvalidDataException("The screen comparison returned an invalid result.");
        return result;
    }
}

/// <summary>Prepares exact SIMATIC SD packages for the existing semantic screen comparator.</summary>
internal sealed class EditorImportComparison
{
    private const int PlanVersion = 1;
    private const int MaximumPlanBytes = 16 * 1024 * 1024;
    private static readonly UTF8Encoding Utf8 = new(false, true);
    private static readonly JsonSerializerOptions PlanJson = new(JsonSerializerDefaults.Web)
    {
        RespectRequiredConstructorParameters = true,
        AllowDuplicateProperties = false,
        Converters =
        {
            new JsonStringEnumConverter(JsonNamingPolicy.CamelCase, allowIntegerValues: false),
        },
    };

    private readonly string _approved;
    private readonly Dictionary<string, VciImportScreenStamp> _stamps;
    private readonly Dictionary<string, VciImportAssetPlan> _assets;
    private readonly string _device;
    private readonly VciWorkspace _fresh;
    private readonly ILookup<string, VciScreenPackage> _byPath;
    private readonly ILookup<string, VciScreenPackage> _byName;

    private EditorImportComparison(string approved, VciImportPlan plan, VciWorkspace fresh)
    {
        _approved = approved;
        _fresh = fresh;
        _device = plan.DevicePath;
        PlanId = plan.PlanId;
        _assets = (plan.Assets ?? []).ToDictionary(row => row.Edited.SourcePath, StringComparer.Ordinal);
        Assets = _assets.Values.Select(row =>
            new EditorImportComparisonAsset(row.Edited.Name, row.Edited.SourcePath, row.Edited.Kind)
        ).ToArray();
        Screens = plan
            .Screens.Select(row => new EditorImportComparisonScreen(
                row.Edited.Name,
                row.Edited.SourcePath
            ))
            .ToArray();
        _stamps = plan.Screens.ToDictionary(
            row => row.Edited.SourcePath,
            row => row.Edited,
            StringComparer.Ordinal
        );
        Activity.Current?.AddEvent(new("deifinu.import.plan.index"));
        var inDevice = fresh
            .Screens.Where(package => package.DevicePath == plan.DevicePath)
            .ToArray();
        _byPath = inDevice.ToLookup(package => package.Screen.Path, StringComparer.Ordinal);
        _byName = inDevice.ToLookup(
            package =>
                CollisionKey(
                    VciSourceReader.ScreenRoot(package.Screen)?.Name
                        ?? package.Screen.Path.Split('/')[^1][
                            ..^VciImportScreenStamp.ScreenSuffix.Length
                        ]
                ),
            StringComparer.OrdinalIgnoreCase
        );
    }

    public string PlanId { get; }

    public IReadOnlyList<EditorImportComparisonScreen> Screens { get; }
    public IReadOnlyList<EditorImportComparisonAsset> Assets { get; }

    public static VciImportPlan ReadApprovedPlan(string handoff, EditorImportApprovalReceipt receipt)
    {
        var plan = ReadPlan(EditorProjectPaths.Resolve(handoff, "plan.json"), receipt.PlanDigest);
        if (plan.PlanId != receipt.PlanId)
            throw new InvalidDataException("The selected handoff is not the approved import plan.");
        return plan;
    }

    /// <summary>Validate the complete approved input and backup before allowing the first write.</summary>
    public static async Task ValidateDirectHandoffAsync(
        string handoff,
        EditorImportApprovalReceipt receipt,
        Func<string, EditorImportVerificationFiles, Task>? validateScreen = null,
        string? onlyPath = null
    )
    {
        var plan = ReadApprovedPlan(handoff, receipt);
        var approved = EditorProjectPaths.Resolve(handoff, "approved");
        var backup = EditorProjectPaths.Resolve(handoff, "backup");
        foreach (var asset in plan.Assets ?? [])
        {
            if (onlyPath is not null && onlyPath != asset.Edited.SourcePath) continue;
            var files = ReadAssetFiles(approved, asset.Edited);
            if (asset.Edited.Kind == EditorTagImport.Kind)
                EditorTagImport.RequireApprovedRows(files[0], asset.Edited.Name);
            else if (!EditorImportAssets.SameIdentity(
                EditorImportAssets.ReadScript(new(files[0], files[1])).Stamp, asset.Edited))
                throw new InvalidDataException("The script does not match the approved handoff.");
            if (asset.Target is not null) ReadAssetFiles(backup, asset.Target);
        }
        foreach (var screen in plan.Screens)
        {
            if (onlyPath is not null && onlyPath != screen.Edited.SourcePath) continue;
            var expected = ReadApproved(approved, screen.Edited);
            // A readback of the same size must be comparable.
            RequirePairSize(expected, expected);
            if (screen.Target is not null) ReadApproved(backup, screen.Target);
            if (validateScreen is not null)
                await validateScreen(screen.Edited.Name, expected).ConfigureAwait(false);
        }
        // The external comparator yields control. Check the original digest again before staging.
        if (validateScreen is not null)
            ReadPlanBytes(EditorProjectPaths.Resolve(handoff, "plan.json"), receipt.PlanDigest);
    }

    public static EditorImportComparison ReadHandoff(
        string path,
        string exportPath,
        string? approvedPlanDigest = null
    )
    {
        var handoff = EditorProjectPaths.FullPath(path);
        var actualRoot = EditorProjectPaths.FullPath(exportPath);
        if (
            handoff.Equals(actualRoot, StringComparison.OrdinalIgnoreCase)
            || EditorProjectPaths.IsInside(handoff, actualRoot)
            || EditorProjectPaths.IsInside(actualRoot, handoff)
        )
            throw new InvalidDataException(
                "Use a separate fresh export, outside the approved handoff folder."
            );

        var plan = ReadPlan(EditorProjectPaths.Resolve(handoff, "plan.json"), approvedPlanDigest);
        var approved = EditorProjectPaths.Resolve(handoff, "approved");
        var fresh = VciWorkspaceReader.Read(actualRoot);
        Activity.Current?.AddEvent(new("deifinu.import.fresh.read"));
        return new(approved, plan, fresh);
    }

    /// <summary>Reads one approved screen and its captured fresh comparison counterpart.</summary>
    public EditorImportComparisonPair ReadScreen(string sourcePath)
    {
        if (!_stamps.TryGetValue(sourcePath, out var expected))
            throw new InvalidDataException("Choose a screen from the approved plan.");

        var files = ReadApproved(_approved, expected);
        var versions = expected.PackageFiles();
        var diagnostics = new List<EditorImportVerificationDiagnostic>();
        foreach (
            var issue in _fresh.Diagnostics.Where(issue =>
                versions.Any(file =>
                    file.Path.Equals(issue.Path, StringComparison.OrdinalIgnoreCase)
                )
            )
        )
        {
            diagnostics.Add(
                new(
                    "fresh_" + issue.Code.Replace('-', '_'),
                    issue.Message,
                    expected.Name,
                    issue.Path
                )
            );
        }

        var matches = _byPath[expected.SourcePath].ToArray();
        var named = _byName[CollisionKey(expected.Name)].ToArray();
        if (matches.Length > 1 || named.Length > 1)
        {
            diagnostics.Add(
                new(
                    "fresh_screen_ambiguous",
                    "The fresh target device contains more than one screen with this identity.",
                    expected.Name,
                    expected.SourcePath
                )
            );
            return new(null, null, diagnostics);
        }

        if (matches.Length == 0 && named.Length == 1)
        {
            diagnostics.Add(
                new(
                    "fresh_screen_path_changed",
                    $"The fresh export has this screen at '{named[0].Screen.Path}'.",
                    expected.Name,
                    expected.SourcePath
                )
            );
            return new(null, null, diagnostics);
        }

        var actual =
            matches.Length == 1
                ? ReadFresh(matches[0], versions, diagnostics, expected.Name)
                : null;
        RequirePairSize(files, actual);
        return new(files, actual, diagnostics);
    }

    public static void RequirePairSize(
        EditorImportVerificationFiles expected,
        EditorImportVerificationFiles? actual
    )
    {
        if (expected.Bytes + (actual?.Bytes ?? 0L) > 64L * 1024 * 1024)
            throw new InvalidDataException(
                "The screen comparison exceeds the 64 MiB verification input limit."
            );
    }

    public bool IsAsset(string sourcePath) => _assets.ContainsKey(sourcePath);

    public IReadOnlyList<EditorImportVerificationDiagnostic> ReadAsset(string sourcePath)
    {
        if (!_assets.TryGetValue(sourcePath, out var plan))
            throw new InvalidDataException("Choose a script or tag table from the approved plan.");
        var stamp = plan.Edited;
        var approved = ReadAssetFiles(_approved, stamp);
        if (stamp.Kind == EditorTagImport.Kind)
        {
            var backup = plan.Target is null
                ? null
                : ReadAssetFiles(EditorProjectPaths.Resolve(Path.GetDirectoryName(_approved)!, "backup"), plan.Target)[0];
            return EditorTagImport.CompareFresh(plan, approved[0], backup, _fresh, _device);
        }

        var diagnostics = new List<EditorImportVerificationDiagnostic>();
        var requested = EditorImportAssets.ReadScript(new(approved[0], approved[1]));
        if (!EditorImportAssets.SameIdentity(requested.Stamp, stamp))
            throw new InvalidDataException($"The approved package does not match script '{stamp.Name}'.");

        foreach (var issue in _fresh.Diagnostics.Where(issue =>
            stamp.Files.Any(file => file.Path.Equals(issue.Path, StringComparison.OrdinalIgnoreCase))))
            diagnostics.Add(new("fresh_" + issue.Code.Replace('-', '_'), issue.Message, SourcePath: issue.Path));

        var expectedName = EditorImportAssets.CollisionKey(stamp.Name);
        var matching = _fresh.GlobalScripts.Where(package =>
            EditorImportAssets.UnderDevice(stamp.Kind, package.Metadata.Path, _device)
            && expectedName.Equals(
                EditorImportAssets.CollisionKey(Path.GetFileNameWithoutExtension(
                    Path.GetFileNameWithoutExtension(package.Metadata.Path))),
                StringComparison.OrdinalIgnoreCase
            )
        ).ToArray();
        if (matching.Length == 0)
            Add("fresh_script_missing", $"The fresh export is missing script '{stamp.Name}'.");
        else if (matching.Length > 1)
            Add("fresh_script_ambiguous", $"The fresh export has several scripts named '{stamp.Name}'.");
        else if (matching[0].Metadata.Path != stamp.SourcePath)
            Add("fresh_script_path_changed", $"The fresh export has this script at '{matching[0].Metadata.Path}'.");
        else
        {
            try
            {
                var actual = EditorImportAssets.ReadScript(matching[0]);
                if (!VciSourceReader.Mapping(approved[0].Document, "ScriptModules")!.Equals(
                        VciSourceReader.Mapping(actual.Sources[0].Document, "ScriptModules")))
                    Add("fresh_script_metadata_changed", $"The metadata for script '{stamp.Name}' differs.");
                if (EditorImportAssets.ScriptReadbackText(requested.Sources[1])
                    != EditorImportAssets.ScriptReadbackText(actual.Sources[1]))
                    Add("fresh_script_source_changed", $"The JavaScript for '{stamp.Name}' differs.", stamp.Files[1].Path);
            }
            catch (Exception exception) when (exception is InvalidDataException or DecoderFallbackException)
            {
                Add("fresh_script_invalid", exception.Message);
            }
        }
        return diagnostics;

        void Add(string code, string message, string? path = null) =>
            diagnostics.Add(new(code, message, SourcePath: path ?? sourcePath));
    }

    private static VciSource[] ReadAssetFiles(string root, VciImportAssetStamp stamp)
    {
        var sources = new VciSourceReader();
        var diagnostics = new List<VciDiagnostic>();
        var result = stamp.Files.Select(file =>
        {
            var source = sources.Read(EditorProjectPaths.Resolve(root, file.Path), file.Path, diagnostics);
            if (!string.Equals(
                    VciImportFileHashes.Digest(source.Content.Span), file.Sha256, StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException($"The handoff package changed or is incomplete at '{file.Path}'.");
            return source;
        }).ToArray();
        if (diagnostics.Count != 0)
            throw new InvalidDataException($"The handoff package for '{stamp.Name}' has SIMATIC SD diagnostics.");
        return result;
    }

    private static byte[] ReadPlanBytes(string path, string? approvedPlanDigest)
    {
        using var stream = File.OpenRead(path);
        if (stream.Length is 0 or > MaximumPlanBytes)
            throw new InvalidDataException("The approved import plan is empty or too large.");
        var bytes = new byte[stream.Length];
        stream.ReadExactly(bytes);
        if (
            stream.ReadByte() != -1
            || (
                approvedPlanDigest is not null
                && !string.Equals(
                    approvedPlanDigest,
                    VciImportFileHashes.Digest(bytes),
                    StringComparison.OrdinalIgnoreCase
                )
            )
        )
            throw new InvalidDataException("The selected approved import plan has changed.");
        Activity.Current?.AddEvent(new("deifinu.import.plan.read"));
        return bytes;
    }

    private static VciImportPlan ReadPlan(string path, string? approvedPlanDigest)
    {
        var json = ReadPlanBytes(path, approvedPlanDigest).AsSpan();
        if (json.StartsWith(Encoding.UTF8.Preamble))
            json = json[Encoding.UTF8.Preamble.Length..];
        var plan = JsonSerializer.Deserialize<VciImportPlan>(json, PlanJson);
        Activity.Current?.AddEvent(new("deifinu.import.plan.parse"));
        // A saved proposal can still await choices. Only a fully resolved handoff enters readback.
        if (
            plan is not { Version: PlanVersion, Diagnostics.Count: 0, Screens: not null }
            || !IsHash(plan.PlanId)
            || string.IsNullOrWhiteSpace(plan.ProjectIdentity)
            || string.IsNullOrWhiteSpace(plan.TargetIdentity)
            || string.IsNullOrWhiteSpace(plan.DevicePath)
            || (plan.DevicePath != "." && !VciImportPlanner.SafePath(plan.DevicePath))
        )
            throw new InvalidDataException(
                "The handoff does not contain a valid approved import plan."
            );

        var paths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var row in plan.Screens)
        {
            if (
                row is not { Edited: { HasNestedGroups: false }, Diagnostics.Count: 0, ChangedTargetFiles.Count: 0 }
                || !ValidStamp(row.Edited, plan.DevicePath)
                || !paths.Add(CollisionKey(row.Edited.SourcePath))
                || !names.Add(CollisionKey(row.Edited.Name))
            )
                throw new InvalidDataException(
                    "The approved plan contains an invalid or duplicate screen package."
                );

            var validAction = row.Action switch
            {
                VciImportScreenAction.Create => !row.ReplaceRequested
                    && row.Target is null
                    && row.Baseline is null,
                VciImportScreenAction.Replace => row.ReplaceRequested
                    && row.Target is not null
                    && row.Baseline is not null
                    && SameIdentity(row.Edited, row.Target)
                    && SameIdentity(row.Edited, row.Baseline)
                    && ValidStamp(row.Target, plan.DevicePath)
                    && ValidStamp(row.Baseline, plan.DevicePath)
                    && row.Target.Files == row.Baseline.Files
                    && row.Edited.Files != row.Baseline.Files,
                _ => false,
            };
            if (!validAction)
                throw new InvalidDataException(
                    "The plan is missing a valid approval decision for a screen."
                );
        }
        var assetNames = new HashSet<(string Kind, string Name)>();
        foreach (var row in plan.Assets ?? [])
        {
            if (
                row is not { Edited: not null, Diagnostics.Count: 0, Changes: not null }
                || row.Changes.Any(string.IsNullOrWhiteSpace)
                || !EditorImportAssets.ValidStamp(row.Edited, plan.DevicePath)
                || !paths.Add(CollisionKey(row.Edited.SourcePath))
                || !assetNames.Add((row.Edited.Kind, CollisionKey(row.Edited.Name).ToUpperInvariant()))
            )
                throw new InvalidDataException("The approved plan contains an invalid or duplicate asset.");
            var validAction = row.Action switch
            {
                VciImportScreenAction.Create => !row.ReplaceRequested
                    && row.Target is null && row.Baseline is null,
                VciImportScreenAction.Replace => row.ReplaceRequested
                    && row.Target is not null && row.Baseline is not null
                    && EditorImportAssets.ValidStamp(row.Target, plan.DevicePath)
                    && EditorImportAssets.ValidStamp(row.Baseline, plan.DevicePath)
                    && EditorImportAssets.SameIdentity(row.Edited, row.Target)
                    && (row.Edited.Kind == EditorTagImport.Kind
                        ? EditorTagImport.SameCapturedIdentity(row.Edited, row.Baseline)
                        : EditorImportAssets.SameIdentity(row.Edited, row.Baseline)
                            && !EditorImportAssets.SameFiles(row.Edited, row.Baseline)
                            && EditorImportAssets.SameFiles(row.Target, row.Baseline)),
                _ => false,
            };
            if (!validAction)
                throw new InvalidDataException("The plan is missing a valid approval decision for an asset.");
        }
        if (!plan.CanApprove)
            throw new InvalidDataException("The handoff must contain at least one approved screen or asset.");
        return plan;

        static bool SameIdentity(VciImportScreenStamp left, VciImportScreenStamp right) =>
            left.Name == right.Name && left.SourcePath == right.SourcePath;
    }

    private static bool ValidStamp(VciImportScreenStamp stamp, string device)
    {
        var prefix = device == "." ? "Screens/" : device + "/Screens/";
        return !stamp.HasKnownUnexportedContent
            && VciImportPlanner.ValidStamp(stamp, device)
            && !stamp.SourcePath[prefix.Length..].Split('/').SkipLast(1)
                .Contains("Screens", StringComparer.OrdinalIgnoreCase);
    }

    private static bool IsHash(string? value) =>
        value is { Length: 64 } && value.All(Uri.IsHexDigit);

    private static string CollisionKey(string name) => name.Normalize(NormalizationForm.FormC);

    private static EditorImportVerificationFiles ReadApproved(
        string approved,
        VciImportScreenStamp expected
    )
    {
        var versions = expected.PackageFiles();
        var files = versions
            .Select(version =>
            {
                var bytes = ReadFile(
                    EditorProjectPaths.Resolve(approved, version.Path),
                    required: false
                );
                var text = bytes is null ? null : Decode(bytes);
                var digest = bytes is null ? null : VciImportFileHashes.Digest(bytes);
                if (!string.Equals(digest, version.Sha256, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidDataException(
                        $"The approved package changed or is incomplete at '{version.Path}'."
                    );
                return text;
            })
            .ToArray();
        if (
            files is not [var source, var text, var font, var events, var triggers]
            || source is null
        )
            throw new InvalidDataException("The approved package is missing its screen source.");
        return new(source, text, font, events, triggers, SourceStem(expected.SourcePath));
    }

    public static EditorImportVerificationFiles? ReadPackage(string path, bool required)
    {
        var bytes = ReadFile(path, required);
        if (bytes is null)
            return null;

        var stem = path[..^VciImportScreenStamp.ScreenSuffix.Length];
        return new(
            Decode(bytes),
            ReadCompanion(VciImportScreenStamp.TextSuffix),
            ReadCompanion(VciImportScreenStamp.FontSuffix),
            ReadCompanion(VciImportScreenStamp.EventSuffix),
            ReadCompanion(VciImportScreenStamp.TriggerSuffix),
            SourceStem(path)
        );

        string? ReadCompanion(string suffix)
        {
            var companion = ReadFile(EditorProjectPaths.FullPath(stem + suffix), required: false);
            return companion is null ? null : Decode(companion);
        }
    }

    private static EditorImportVerificationFiles ReadFresh(
        VciScreenPackage package,
        IReadOnlyList<VciImportFileVersion> versions,
        List<EditorImportVerificationDiagnostic> diagnostics,
        string screen
    )
    {
        VciSource?[] sources =
        [
            package.Screen,
            package.TextLibrary,
            package.FontLibrary,
            package.EventModule,
            package.TriggerModule,
        ];
        foreach (var (version, source) in versions.Zip(sources))
        {
            if (source is not null && source.Path != version.Path)
                diagnostics.Add(
                    new(
                        "fresh_companion_path_changed",
                        $"The fresh companion path is '{source.Path}'.",
                        screen,
                        version.Path
                    )
                );
        }

        return new(
            Decode(package.Screen)!,
            Decode(package.TextLibrary),
            Decode(package.FontLibrary),
            Decode(package.EventModule),
            Decode(package.TriggerModule),
            SourceStem(package.Screen.Path)
        );
    }

    internal static byte[]? ReadFile(string path, bool required)
    {
        try
        {
            using var file = File.OpenRead(path);
            if (file.Length > EditorProjectSnapshot.MaximumFileSize)
                throw new IOException(
                    $"{Path.GetFileName(path)} exceeds the 32 MiB editor input limit."
                );

            var bytes = new byte[file.Length];
            file.ReadExactly(bytes);
            return bytes;
        }
        catch (FileNotFoundException) when (!required)
        {
            return null;
        }
    }

    private static string? Decode(VciSource? file) =>
        file is null ? null : Decode(file.Content.Span);

    private static string Decode(ReadOnlySpan<byte> bytes) =>
        Utf8.GetString(
            bytes.StartsWith(Encoding.UTF8.Preamble)
                ? bytes[Encoding.UTF8.Preamble.Length..]
                : bytes
        );

    private static string SourceStem(string path) =>
        Path.GetFileName(path[..^VciImportScreenStamp.ScreenSuffix.Length]);
}
