using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Vci;
using Deifinu.Core.Vci.ImportPlanning;
using static Deifinu.Cli.CliExit;
using EditorFile = Deifinu.Cli.ScreenFileCommands.EditorFile;

namespace Deifinu.Cli;

public sealed record TiaVerifyOptions(
    string Expected,
    string? TargetExport = null,
    string? Actual = null
)
{
    internal static TiaVerifyOptions? Parse(string[] args)
    {
        if (
            args is not [var expected, var option, var value]
            || !IsValue(expected)
            || !IsValue(value)
        )
            return null;

        return option switch
        {
            "--target-export" => new(expected, TargetExport: value),
            "--actual"
                when expected.EndsWith(
                    VciImportScreenStamp.ScreenSuffix,
                    StringComparison.OrdinalIgnoreCase
                )
                    && value.EndsWith(
                        VciImportScreenStamp.ScreenSuffix,
                        StringComparison.OrdinalIgnoreCase
                    ) => new(expected, Actual: value),
            _ => null,
        };
    }

    private static bool IsValue(string value) =>
        !string.IsNullOrWhiteSpace(value) && !value.StartsWith('-');
}

internal sealed class TiaVerifyCommands(TextWriter output)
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

    public int Run(TiaVerifyOptions? options)
    {
        if (options is null || (options.TargetExport is null) == (options.Actual is null))
            return Report(
                UsageError,
                [
                    new(
                        "invalid_arguments",
                        "Use tia verify <approved-folder> --target-export <folder> or tia verify <expected.screen.hmi.yml> --actual <fresh.screen.hmi.yml>."
                    ),
                ]
            );

        try
        {
            if (options.Actual is not null)
            {
                var expected = EditorProjectPaths.FullPath(options.Expected);
                var actual = EditorProjectPaths.FullPath(options.Actual);
                var expectedFiles = ReadPackage(expected, required: true)!;
                var actualFiles = ReadPackage(actual, required: false);
                var sourcePath = Path.GetFileName(expected);
                var result = Compare(sourcePath, expectedFiles, actualFiles);
                return Report(
                    result.Diagnostics.Count == 0 ? Success : Failure,
                    result.Diagnostics,
                    screens: [result.Summary]
                );
            }

            return VerifyHandoff(options.Expected, options.TargetExport!);
        }
        catch (Exception exception) when (EditorProjectPaths.IsFileError(exception))
        {
            return Report(Failure, [new("tia_verify_failed", exception.Message)]);
        }
    }

    private int VerifyHandoff(string path, string exportPath)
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

        var plan = ReadPlan(EditorProjectPaths.Resolve(handoff, "plan.json"));
        var approved = EditorProjectPaths.Resolve(handoff, "approved");
        var fresh = VciWorkspaceReader.Read(actualRoot);
        var inDevice = fresh
            .Screens.Where(package => package.DevicePath == plan.DevicePath)
            .ToArray();
        var byPath = inDevice.ToLookup(package => package.Screen.Path, StringComparer.Ordinal);
        var byName = inDevice.ToLookup(
            package =>
                CollisionKey(
                    VciSourceReader.ScreenRoot(package.Screen)?.Name
                        ?? package.Screen.Path.Split('/')[^1][
                            ..^VciImportScreenStamp.ScreenSuffix.Length
                        ]
                ),
            StringComparer.OrdinalIgnoreCase
        );
        var diagnostics = new List<VerifyDiagnostic>();
        var screens = new List<ScreenSummary>();

        foreach (var row in plan.Screens)
        {
            var expected = row.Edited;
            var files = ReadApproved(approved, expected);
            var before = diagnostics.Count;
            var versions = expected.PackageFiles();
            foreach (
                var issue in fresh.Diagnostics.Where(issue =>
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

            var matches = byPath[expected.SourcePath].ToArray();
            var named = byName[CollisionKey(expected.Name)].ToArray();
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
            }
            else if (matches.Length == 0 && named.Length == 1)
            {
                diagnostics.Add(
                    new(
                        "fresh_screen_path_changed",
                        $"The fresh export has this screen at '{named[0].Screen.Path}'.",
                        expected.Name,
                        expected.SourcePath
                    )
                );
            }
            else
            {
                var actual =
                    matches.Length == 1
                        ? ReadFresh(matches[0], versions, diagnostics, expected.Name)
                        : null;
                var result = Compare(expected.SourcePath, files, actual, expected.Name);
                diagnostics.AddRange(result.Diagnostics);
            }

            screens.Add(new(expected.Name, expected.SourcePath, diagnostics.Count == before));
        }

        return Report(
            diagnostics.Count == 0 ? Success : Failure,
            diagnostics,
            screens,
            plan.PlanId
        );
    }

    private static VciImportPlan ReadPlan(string path)
    {
        using var stream = File.OpenRead(path);
        if (stream.Length is 0 or > MaximumPlanBytes)
            throw new InvalidDataException("The approved import plan is empty or too large.");
        var plan = JsonSerializer.Deserialize<VciImportPlan>(stream, PlanJson);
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

    private static VerifyFiles ReadApproved(string approved, VciImportScreenStamp expected)
    {
        var versions = expected.PackageFiles();
        var files = versions
            .Select(version =>
            {
                var file = EditorFile.ReadIfPresent(
                    EditorProjectPaths.Resolve(approved, version.Path)
                );
                var digest = file is null ? null : VciImportFileHashes.Digest(file.Bytes);
                if (!string.Equals(digest, version.Sha256, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidDataException(
                        $"The approved package changed or is incomplete at '{version.Path}'."
                    );
                return file?.Text;
            })
            .ToArray();
        if (
            files is not [var source, var text, var font, var events, var triggers]
            || source is null
        )
            throw new InvalidDataException("The approved package is missing its screen source.");
        return new(source, text, font, events, triggers, SourceStem(expected.SourcePath));
    }

    private static VerifyFiles? ReadPackage(string path, bool required)
    {
        var file = required ? EditorFile.Read(path) : EditorFile.ReadIfPresent(path);
        if (file is null)
            return null;

        var stem = path[..^VciImportScreenStamp.ScreenSuffix.Length];
        return new(
            file.Text,
            ReadCompanion(VciImportScreenStamp.TextSuffix),
            ReadCompanion(VciImportScreenStamp.FontSuffix),
            ReadCompanion(VciImportScreenStamp.EventSuffix),
            ReadCompanion(VciImportScreenStamp.TriggerSuffix),
            SourceStem(path)
        );

        string? ReadCompanion(string suffix) =>
            EditorFile.ReadIfPresent(EditorProjectPaths.FullPath(stem + suffix))?.Text;
    }

    private static VerifyFiles ReadFresh(
        VciScreenPackage package,
        IReadOnlyList<VciImportFileVersion> versions,
        List<VerifyDiagnostic> diagnostics,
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

    private static string? Decode(VciSource? file)
    {
        if (file is null)
            return null;
        var bytes = file.Content.Span;
        return Utf8.GetString(
            bytes.StartsWith(Encoding.UTF8.Preamble)
                ? bytes[Encoding.UTF8.Preamble.Length..]
                : bytes
        );
    }

    private static string SourceStem(string path) =>
        Path.GetFileName(path[..^VciImportScreenStamp.ScreenSuffix.Length]);

    private static ScreenComparison Compare(
        string path,
        VerifyFiles expected,
        VerifyFiles? actual,
        string? screen = null
    )
    {
        // The primary reader permits 64 MiB per workspace. Keep a single V8 request bounded too.
        if (expected.Bytes + (actual?.Bytes ?? 0L) > 64L * 1024 * 1024)
            throw new InvalidDataException(
                "The screen comparison exceeds the 64 MiB verification input limit."
            );

        try
        {
            var result = JsonSerializer.Deserialize<BridgeResult>(
                EditorScriptHost.VerifyScreen(ProtocolJson.Serialize(new { expected, actual })),
                PlanJson
            );
            if (
                result?.Differences is null
                || result.Equal != (result.Differences.Length == 0)
                || result.Differences.Any(difference =>
                    difference is null
                    || string.IsNullOrWhiteSpace(difference.Code)
                    || string.IsNullOrWhiteSpace(difference.Message)
                )
            )
                throw new InvalidDataException("The screen comparison returned an invalid result.");

            var name = screen ?? result.Screen;
            var diagnostics = result
                .Differences.Select(difference =>
                    difference with
                    {
                        Screen = name,
                        SourcePath = path,
                    }
                )
                .ToArray();
            return new(new(name, path, result.Equal), diagnostics);
        }
        catch (Exception exception)
            when (exception is InvalidOperationException or JsonException or InvalidDataException)
        {
            return new(
                new(screen, path, false),
                [new("screen_compare_failed", exception.Message, screen, path)]
            );
        }
    }

    private int Report(
        int exitCode,
        IReadOnlyList<VerifyDiagnostic> diagnostics,
        IReadOnlyList<ScreenSummary>? screens = null,
        string? planId = null
    )
    {
        output.WriteLine(
            ProtocolJson.Serialize(
                new
                {
                    contract = "1.0",
                    command = "tia verify",
                    ok = exitCode == Success,
                    changed = Array.Empty<string>(),
                    hash = planId,
                    diagnostics,
                    data = screens is null ? null : new { screens },
                }
            )
        );
        return exitCode;
    }

    private sealed record VerifyFiles(
        string Source,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? TextLibrary,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? FontLibrary,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? EventModule,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
            string? TriggerModule,
        string SourceStem
    )
    {
        [JsonIgnore]
        public long Bytes =>
            (long)Utf8.GetByteCount(Source)
            + ByteCount(TextLibrary)
            + ByteCount(FontLibrary)
            + ByteCount(EventModule)
            + ByteCount(TriggerModule);

        private static int ByteCount(string? value) => value is null ? 0 : Utf8.GetByteCount(value);
    }

    private sealed record BridgeResult(
        bool Equal,
        VerifyDiagnostic[] Differences,
        string? Screen = null
    );

    private sealed record ScreenComparison(
        ScreenSummary Summary,
        IReadOnlyList<VerifyDiagnostic> Diagnostics
    );

    private sealed record ScreenSummary(string? Name, string SourcePath, bool Equal);

    private sealed record VerifyDiagnostic(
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
}
