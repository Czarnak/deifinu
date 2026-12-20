using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Deifinu.Core.Vci;
using Deifinu.Core.Vci.ImportPlanning;

namespace Deifinu.Core.Editor;

internal sealed record EditorImportComparisonScreen(string Name, string SourcePath);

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

/// <summary>Prepares exact SIMATIC SD packages for the existing semantic screen comparator.</summary>
internal sealed class EditorImportComparison
{
    private const int PlanVersion = 1;
    private const int MaximumPlanBytes = 16 * 1024 * 1024;
    private static readonly UTF8Encoding Utf8 = new(false, true);
    private static readonly JsonSerializerOptions PlanJson = new(JsonSerializerDefaults.Web)
    {
        RespectRequiredConstructorParameters = true,
        Converters =
        {
            new JsonStringEnumConverter(JsonNamingPolicy.CamelCase, allowIntegerValues: false),
        },
    };

    private readonly string _approved;
    private readonly Dictionary<string, VciImportScreenStamp> _stamps;
    private readonly VciWorkspace _fresh;
    private readonly ILookup<string, VciScreenPackage> _byPath;
    private readonly ILookup<string, VciScreenPackage> _byName;

    private EditorImportComparison(string approved, VciImportPlan plan, VciWorkspace fresh)
    {
        _approved = approved;
        _fresh = fresh;
        PlanId = plan.PlanId;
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

    private static VciImportPlan ReadPlan(string path, string? approvedPlanDigest)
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

        var json = bytes.AsSpan();
        if (json.StartsWith(Encoding.UTF8.Preamble))
            json = json[Encoding.UTF8.Preamble.Length..];
        var plan = JsonSerializer.Deserialize<VciImportPlan>(json, PlanJson);
        if (
            plan is not { Version: PlanVersion, Diagnostics.Count: 0, Screens.Count: > 0 }
            || !IsHash(plan.PlanId)
            || string.IsNullOrWhiteSpace(plan.DevicePath)
        )
            throw new InvalidDataException(
                "The handoff does not contain a valid approved import plan."
            );

        var prefix = plan.DevicePath == "." ? "Screens/" : plan.DevicePath + "/Screens/";
        var paths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var row in plan.Screens)
        {
            if (
                row is not { Edited: not null, Diagnostics.Count: 0 }
                || !ValidStamp(row.Edited, prefix)
                || !paths.Add(row.Edited.SourcePath)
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
                    && ValidStamp(row.Target, prefix)
                    && ValidStamp(row.Baseline, prefix)
                    && row.Target.Files == row.Baseline.Files,
                _ => false,
            };
            if (!validAction)
                throw new InvalidDataException(
                    "The plan is missing a valid approval decision for a screen."
                );
        }
        return plan;

        static bool SameIdentity(VciImportScreenStamp left, VciImportScreenStamp right) =>
            left.Name == right.Name && left.SourcePath == right.SourcePath;
    }

    private static bool ValidStamp(VciImportScreenStamp stamp, string prefix) =>
        !string.IsNullOrWhiteSpace(stamp.Name)
        && stamp.SourcePath is not null
        && stamp.SourcePath.StartsWith(prefix, StringComparison.Ordinal)
        && !stamp
            .SourcePath[prefix.Length..]
            .Split('/')
            .SkipLast(1)
            .Contains("Screens", StringComparer.OrdinalIgnoreCase)
        && stamp.SourcePath.Split('/')[^1] == stamp.Name + VciImportScreenStamp.ScreenSuffix
        && stamp.Files is not null
        && IsHash(stamp.Files.Screen)
        && stamp.PackageFiles().All(file => file.Sha256 is null || IsHash(file.Sha256));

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

    private static byte[]? ReadFile(string path, bool required)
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
