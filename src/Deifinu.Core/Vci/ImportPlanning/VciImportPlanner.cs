using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Deifinu.Core.Vci.ImportPlanning;

public static class VciImportPlanner
{
    private const int Version = 1;
    private const string InvalidScreenCharacters = "|/\\.,;:\"'<>~#$*?";
    private static readonly StringComparer CollisionComparer = StringComparer.OrdinalIgnoreCase;

    /// <summary>Compares packages against a complete, fresh snapshot of the selected device.</summary>
    public static VciImportPlan Plan(
        string projectIdentity,
        IReadOnlyList<VciImportCandidate> candidates,
        VciImportTarget target,
        IReadOnlyCollection<string>? replacePaths = null
    )
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(projectIdentity);
        ArgumentException.ThrowIfNullOrWhiteSpace(target.Identity);
        if (target.DevicePath != "." && !SafePath(target.DevicePath))
            throw new ArgumentException(
                "The selected target device has an invalid VCI path.",
                nameof(target)
            );

        var source = candidates
            .Select(candidate => new VciImportCandidate(
                NormalizeHashes(candidate.Edited),
                candidate.Baseline is { } baseline ? NormalizeHashes(baseline) : null
            ))
            .OrderBy(candidate => candidate.Edited.SourcePath, StringComparer.Ordinal)
            .ToArray();
        var targets = target
            .Screens.Select(NormalizeHashes)
            .OrderBy(screen => screen.SourcePath, StringComparer.Ordinal)
            .ToArray();
        var selections = (replacePaths ?? []).Order(StringComparer.Ordinal).ToArray();
        var choices = selections.ToHashSet(StringComparer.Ordinal);
        var diagnostics = new List<VciImportDiagnostic>();
        if (source.Length == 0)
            diagnostics.Add(
                new(
                    "no_screens_to_import",
                    "Select at least one changed screen from the editable project."
                )
            );

        var sourcePaths = source
            .Select(candidate => candidate.Edited.SourcePath)
            .ToHashSet(StringComparer.Ordinal);
        foreach (var selection in selections.GroupBy(path => path, StringComparer.Ordinal))
        {
            if (selection.Count() != 1 || !sourcePaths.Contains(selection.Key))
                diagnostics.Add(
                    new(
                        "invalid_replace_selection",
                        "The replacement selection must name a selected screen path exactly once.",
                        selection.Key
                    )
                );
        }

        var targetNames = targets.ToLookup(screen => CollisionKey(screen.Name), CollisionComparer);
        var duplicateTargetPaths = targets
            .Select(screen => CollisionKey(screen.SourcePath))
            .GroupBy(path => path, CollisionComparer)
            .Where(group => group.Count() > 1)
            .Select(group => group.Key)
            .ToHashSet(CollisionComparer);
        foreach (var screen in targets)
        {
            if (
                !ValidStamp(screen, target.DevicePath)
                || duplicateTargetPaths.Contains(CollisionKey(screen.SourcePath))
            )
                diagnostics.Add(
                    new(
                        "invalid_target_snapshot",
                        "The fresh export contains an invalid or duplicate screen package for the selected device.",
                        screen.SourcePath
                    )
                );
        }

        var counts = source.ToLookup(
            candidate => CollisionKey(candidate.Edited.Name),
            CollisionComparer
        );
        var rows = source
            .Select(candidate =>
                Compare(
                    candidate,
                    target.DevicePath,
                    targetNames[CollisionKey(candidate.Edited.Name)].ToArray(),
                    choices.Contains(candidate.Edited.SourcePath),
                    counts[CollisionKey(candidate.Edited.Name)].Count() > 1
                )
            )
            .ToArray();

        var material = new
        {
            Version,
            ProjectIdentity = projectIdentity,
            TargetIdentity = target.Identity,
            target.DevicePath,
            TargetScreens = targets,
            Candidates = source,
            ReplacePaths = selections,
        };
        var planId = Convert.ToHexStringLower(
            SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(material))
        );
        return new VciImportPlan(
            Version,
            planId,
            projectIdentity,
            target.Identity,
            target.DevicePath,
            rows,
            diagnostics.ToArray()
        );
    }

    private static VciImportScreenPlan Compare(
        VciImportCandidate candidate,
        string device,
        IReadOnlyList<VciImportScreenStamp> matches,
        bool replace,
        bool duplicate
    )
    {
        var edited = candidate.Edited;
        var baseline = candidate.Baseline;
        var current = matches.Count == 1 ? matches[0] : null;

        if (!ValidStamp(edited, device))
            return Stop(
                "invalid_candidate_package",
                "The edited screen name and package path must match exactly on the selected device."
            );
        if (duplicate)
            return Stop(
                "candidate_name_ambiguous",
                "The plan contains more than one candidate with this screen name."
            );
        if (
            baseline is not null
            && (
                !ValidStamp(baseline, device)
                || baseline.Name != edited.Name
                || baseline.SourcePath != edited.SourcePath
            )
        )
            return Stop(
                "screen_identity_changed",
                "The captured screen name and path must be preserved."
            );
        if (matches.Count > 1)
            return Stop(
                "target_name_ambiguous",
                "The target device has this screen name in more than one path."
            );
        if (
            current is not null
            && (current.SourcePath != edited.SourcePath || current.Name != edited.Name)
        )
            return Stop(
                "target_screen_collision",
                "The target device already uses this screen name at another path or spelling."
            );
        if (edited.HasNestedGroups)
            return Stop(
                "screen_nested_groups",
                "TIA drops nested groups and their contained objects during import."
            );

        if (
            edited.HasKnownUnexportedContent
            || baseline?.HasKnownUnexportedContent == true
            || current?.HasKnownUnexportedContent == true
        )
            return Stop(
                "screen_content_not_exported",
                "TIA's VCI export omits content known to be present in this screen."
            );

        if (current is null)
        {
            if (baseline is not null || replace)
                return Stop(
                    "target_screen_missing",
                    "The expected screen is missing from the fresh target export."
                );

            return Row(VciImportScreenAction.Create);
        }

        if (baseline is null)
            return Stop(
                "target_missing_baseline",
                "The new screen collides with an existing screen. Capture that screen before editing it."
            );
        if (!ValidStamp(current, device))
            return Stop(
                "invalid_target_snapshot",
                "The target screen package is incomplete or invalid."
            );
        if (baseline.Files != current.Files)
        {
            var changed = baseline
                .PackageFiles()
                .Zip(current.PackageFiles())
                .Where(pair => pair.First.Sha256 != pair.Second.Sha256)
                .Select(pair => pair.Second.Path)
                .ToArray();
            return Stop(
                "target_screen_changed",
                "The screen or one of its companion files changed since the baseline was captured.",
                changed
            );
        }
        if (edited.Files == baseline.Files)
            return Stop("screen_unchanged", "This screen has no changes to import.");
        if (!replace)
            return Stop(
                "screen_replace_required",
                "Choose Replace for this existing screen to proceed."
            );

        return Row(VciImportScreenAction.Replace);

        VciImportScreenPlan Stop(
            string code,
            string message,
            IReadOnlyList<string>? changed = null
        ) => Row(VciImportScreenAction.Blocked, [new(code, message, edited.SourcePath)], changed);

        VciImportScreenPlan Row(
            VciImportScreenAction action,
            IReadOnlyList<VciImportDiagnostic>? issues = null,
            IReadOnlyList<string>? changed = null
        ) => new(edited, baseline, current, replace, action, issues ?? [], changed ?? []);
    }

    private static VciImportScreenStamp NormalizeHashes(VciImportScreenStamp screen) =>
        screen with
        {
            Files = screen.Files with
            {
                Screen = screen.Files.Screen.ToLowerInvariant(),
                TextLibrary = screen.Files.TextLibrary?.ToLowerInvariant(),
                FontLibrary = screen.Files.FontLibrary?.ToLowerInvariant(),
                EventModule = screen.Files.EventModule?.ToLowerInvariant(),
                TriggerModule = screen.Files.TriggerModule?.ToLowerInvariant(),
            },
        };

    internal static bool ValidStamp(VciImportScreenStamp screen, string device)
    {
        var prefix = device == "." ? "Screens/" : device + "/Screens/";
        return !string.IsNullOrWhiteSpace(screen.Name)
            && !screen.Name.EndsWith(' ')
            && screen.Name.All(character =>
                !char.IsControl(character) && !InvalidScreenCharacters.Contains(character)
            )
            && screen.SourcePath is not null
            && SafePath(screen.SourcePath)
            && screen.SourcePath.StartsWith(prefix, StringComparison.Ordinal)
            && screen.SourcePath[(screen.SourcePath.LastIndexOf('/') + 1)..]
                == screen.Name + VciImportScreenStamp.ScreenSuffix
            && screen.Files?.Screen is { } hash && IsHash(hash)
            && screen.PackageFiles().All(file => file.Sha256 is null || IsHash(file.Sha256));
    }

    private static bool IsHash(string value) => value.Length == 64 && value.All(Uri.IsHexDigit);

    internal static bool SafePath(string path) => path.Split('/').All(SafeSegment);

    private static bool SafeSegment(string segment)
    {
        if (
            segment.Length == 0
            || segment.EndsWith('.')
            || char.IsWhiteSpace(segment[^1])
            || segment.Any(char.IsControl)
            || !WellFormedUnicode(segment)
            || segment.IndexOfAny(['\\', ':', '*', '?', '"', '<', '>', '|']) >= 0
        )
            return false;

        var dot = segment.IndexOf('.');
        var stem = (dot < 0 ? segment : segment[..dot]).TrimEnd();
        return !ReservedWindowsStem(stem);
    }

    private static bool ReservedWindowsStem(string stem)
    {
        var upper = stem.ToUpperInvariant();
        return upper is "CON" or "PRN" or "AUX" or "NUL"
            || (
                upper.Length == 4
                && (
                    upper.StartsWith("COM", StringComparison.Ordinal)
                    || upper.StartsWith("LPT", StringComparison.Ordinal)
                )
                && "123456789¹²³".Contains(upper[3])
            );
    }

    private static string CollisionKey(string value) =>
        WellFormedUnicode(value) ? value.Normalize(NormalizationForm.FormC) : value;

    private static bool WellFormedUnicode(string value)
    {
        for (var index = 0; index < value.Length; index++)
        {
            if (!char.IsSurrogate(value[index]))
                continue;
            if (!char.IsSurrogatePair(value, index))
                return false;
            index++;
        }

        return true;
    }
}
