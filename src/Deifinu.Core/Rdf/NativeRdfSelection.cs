using Deifinu.Core.Vci;
using Deifinu.Rdf;

namespace Deifinu.Core.Rdf;

internal sealed record NativeRdfExpectedIdentity(
    string? ProjectPath = null,
    string? ProjectName = null,
    string? StationName = null,
    string? SoftwareName = null,
    bool IsLive = false
);

internal enum NativeRdfIdentity
{
    Unpaired,
    Verified,
    UserConfirmed,
}

internal enum NativeRdfFreshness
{
    Unverified,
    Current,
    Stale,
}

internal sealed record NativeRdfSelection(
    string SavedDirectory,
    RdfDeviceIdentity Device,
    NativeRdfIdentity Identity,
    NativeRdfFreshness Freshness,
    IReadOnlyList<RdfDiagnostic> Diagnostics,
    NativeRdfInputFingerprint Snapshot,
    NativeRdfInputFingerprint? Discovery
)
{
    private const int MaximumDevices = 128;
    private static readonly StringComparer PathComparer = OperatingSystem.IsWindows()
        ? StringComparer.OrdinalIgnoreCase
        : StringComparer.Ordinal;

    public string IdentityLabel =>
        Identity switch
        {
            NativeRdfIdentity.Verified => "verified",
            NativeRdfIdentity.UserConfirmed => "user-confirmed",
            _ => "unpaired",
        };

    public string FreshnessLabel =>
        Freshness switch
        {
            NativeRdfFreshness.Current => "current",
            NativeRdfFreshness.Stale => "stale",
            _ => "unverified",
        };

    public static async Task<NativeRdfSelection?> LocateAsync(
        CompiledRdfAdapter adapter,
        string? inputPath,
        IEnumerable<string> workspaceScreenNames,
        NativeRdfExpectedIdentity? expectedIdentity,
        bool confirmUnverified,
        DateTimeOffset? exportedAt,
        CancellationToken cancellationToken,
        RdfReadBudget? budget = null
    )
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (inputPath is null)
        {
            return null;
        }
        var path = Path.TrimEndingDirectorySeparator(Path.GetFullPath(inputPath));
        var names = workspaceScreenNames.ToHashSet(StringComparer.Ordinal);
        var project = ExpectedProject(expectedIdentity);
        if (PathComparer.Equals(Path.GetFileName(path), "Saved"))
        {
            return await SelectSavedAsync(
                    adapter,
                    path,
                    names,
                    expectedIdentity,
                    project,
                    confirmUnverified,
                    exportedAt,
                    discovery: null,
                    cancellationToken,
                    budget
                )
                .ConfigureAwait(false);
        }
        if (expectedIdentity?.IsLive == true)
        {
            throw new InvalidDataException(
                "Choose the Saved folder for the selected live HMI device."
            );
        }
        var inputProject = IsProjectFile(path) ? RebaseProjectPath(path) : null;
        var projectFolder = inputProject is null
            ? VciSessionDocument.ResolveDirectoryLinks(path)
            : Path.GetDirectoryName(inputProject)!;
        if (
            project is not null
            && (
                !PathComparer.Equals(projectFolder, Path.GetDirectoryName(project))
                || (inputProject is not null && !PathComparer.Equals(inputProject, project))
            )
        )
        {
            throw new InvalidDataException("The selected compile belongs to a different project.");
        }

        var discovery = await NativeRdfInputFingerprint
            .CaptureAsync(
                () => DiscoveryInputs(projectFolder, inputProject ?? project),
                cancellationToken
            )
            .ConfigureAwait(false);
        var discoveryBudget = PinnedBudget(discovery, cancellationToken);
        var candidates = CandidateFolders(projectFolder);
        var verified = new List<string>();
        var unverified = 0;
        foreach (var candidate in candidates)
        {
            var manifest = await RdfIdentification
                .ReadManifestAsync(candidate, discoveryBudget)
                .ConfigureAwait(false);
            var evidence = CompareIdentity(
                manifest?.ProjectName,
                manifest?.SoftwareName,
                null,
                expectedIdentity,
                project
            );
            if (evidence == Match.Verified)
            {
                verified.Add(candidate);
            }
            else if (evidence == Match.Unverified)
            {
                unverified++;
            }
        }
        cancellationToken.ThrowIfCancellationRequested();
        if (verified.Count != 1 || unverified != 0)
        {
            throw new InvalidDataException(
                verified.Count + unverified > 1
                    ? "The compiled HMI device is ambiguous. Choose its Saved folder directly."
                : unverified > 0
                    ? "Compiled HMI identity is unverified. Choose its Saved folder directly."
                : "No Saved HMI device matches the expected project and software."
            );
        }
        return await SelectSavedAsync(
                adapter,
                verified[0],
                names,
                expectedIdentity,
                project,
                confirmUnverified: false,
                exportedAt,
                discovery,
                cancellationToken,
                budget
            )
            .ConfigureAwait(false);
    }

    public static Task<NativeRdfSelection> ProbeAsync(
        CompiledRdfAdapter adapter,
        string savedDirectory,
        CancellationToken cancellationToken,
        RdfReadBudget? budget = null
    ) =>
        SelectSavedAsync(
            adapter,
            Path.TrimEndingDirectorySeparator(Path.GetFullPath(savedDirectory)),
            screenNames: null,
            expected: null,
            project: null,
            confirmUnverified: false,
            exportedAt: null,
            discovery: null,
            cancellationToken,
            budget
        );

    public async Task VerifyUnchangedAsync(CancellationToken cancellationToken)
    {
        await Snapshot.VerifyUnchangedAsync(cancellationToken).ConfigureAwait(false);
        if (Discovery is not null)
        {
            await Discovery.VerifyUnchangedAsync(cancellationToken).ConfigureAwait(false);
        }
    }

    internal static Task<NativeRdfInputFingerprint> PinInputAsync(
        string inputPath,
        CancellationToken cancellationToken
    )
    {
        var path = Path.TrimEndingDirectorySeparator(Path.GetFullPath(inputPath));
        if (PathComparer.Equals(Path.GetFileName(path), "Saved"))
        {
            var saved = SavedPath(path);
            return NativeRdfInputFingerprint.CaptureAsync(
                () => SavedInputs(path, saved, FindProjectFile(SavedProjectFolder(saved))),
                cancellationToken
            );
        }

        var project = IsProjectFile(path) ? RebaseProjectPath(path) : null;
        var folder = VciSessionDocument.ResolveDirectoryLinks(
            project is null ? path : Path.GetDirectoryName(path)!
        );
        return NativeRdfInputFingerprint.CaptureAsync(ProjectInputs, cancellationToken);

        IEnumerable<string> ProjectInputs()
        {
            var requestedFolder = project is null ? path : Path.GetDirectoryName(path)!;
            if (!PathComparer.Equals(folder, VciSessionDocument.ResolveDirectoryLinks(requestedFolder)))
                throw new InvalidDataException("The selected compiled project changed while reading.");

            var candidates = CandidateFolders(folder);
            if (candidates.Length == 0)
                throw new DirectoryNotFoundException("The selected project has no Saved HMI devices.");
            if (project is not null)
                yield return project;
            foreach (var candidate in candidates)
            {
                foreach (var input in SavedInputs(candidate, candidate, project: null))
                    yield return input;
            }
        }
    }

    private static async Task<NativeRdfSelection> SelectSavedAsync(
        CompiledRdfAdapter adapter,
        string requested,
        HashSet<string>? screenNames,
        NativeRdfExpectedIdentity? expected,
        string? project,
        bool confirmUnverified,
        DateTimeOffset? exportedAt,
        NativeRdfInputFingerprint? discovery,
        CancellationToken cancellationToken,
        RdfReadBudget? budget
    )
    {
        var saved = SavedPath(requested);
        var projectFolder = SavedProjectFolder(saved);
        if (
            project is not null
            && !PathComparer.Equals(projectFolder, Path.GetDirectoryName(project))
        )
        {
            throw new InvalidDataException(
                "The selected Saved compile belongs to a different project."
            );
        }
        var projectFile = project ?? FindProjectFile(projectFolder);
        var snapshot = await NativeRdfInputFingerprint
            .CaptureAsync(() => SavedInputs(requested, saved, projectFile), cancellationToken)
            .ConfigureAwait(false);
        if (expected?.IsLive == true && projectFolder is not null)
        {
            discovery = await NativeRdfInputFingerprint
                .CaptureAsync(() => DiscoveryInputs(projectFolder, projectFile), cancellationToken)
                .ConfigureAwait(false);
        }
        var pinned = PinnedBudget(snapshot, cancellationToken, budget);
        var read = await adapter
            .ReadAsync(new(saved, RdfFeature.Device) { Budget = pinned }, cancellationToken)
            .ConfigureAwait(false);
        var device = read.Snapshot?.Device;
        if (
            device is null
            || read.Diagnostics.Any(item => item.Severity == RdfDiagnosticSeverity.Error)
        )
        {
            throw new InvalidDataException(
                read.Diagnostics.FirstOrDefault(item =>
                    item.Severity == RdfDiagnosticSeverity.Error
                )?.Message
                    ?? "The Saved compile identification catalog is unreadable."
            );
        }

        var diagnostics = read.Diagnostics.ToList();
        var identity = NativeRdfIdentity.Unpaired;
        if (screenNames is not null)
        {
            var match = CompareIdentity(
                device.ProjectName,
                device.SoftwareName,
                device.StationName,
                expected,
                project
            );
            if (match == Match.Contradiction)
            {
                throw new InvalidDataException(
                    "The selected Saved compile does not match the expected project or HMI software."
                );
            }
            if (device.Screens is null || !screenNames.Overlaps(device.Screens.Values))
            {
                throw new InvalidDataException(
                    "The VCI workspace and selected Saved folder have no matching screen names."
                );
            }
            if (expected?.IsLive == true)
            {
                if (
                    match != Match.Verified
                    || string.IsNullOrEmpty(expected.StationName)
                    || projectFolder is null
                )
                {
                    throw new InvalidDataException(
                        "The Saved compile could not be corroborated for the selected live station and HMI software."
                    );
                }
                await VerifyUniqueLiveSoftwareAsync(
                        saved,
                        projectFolder,
                        expected,
                        discovery!,
                        cancellationToken
                    )
                    .ConfigureAwait(false);
            }
            if (match != Match.Verified && !confirmUnverified)
            {
                throw new InvalidDataException(
                    "The selected VCI workspace and Saved folder share screen names, but their project and device identity cannot be verified. Confirm this exact pair separately to include compiled graphics."
                );
            }
            identity =
                match == Match.Verified
                    ? NativeRdfIdentity.Verified
                    : NativeRdfIdentity.UserConfirmed;
            if (identity == NativeRdfIdentity.UserConfirmed)
            {
                diagnostics.Add(
                    new(
                        RdfDiagnosticSeverity.Warning,
                        "compiled-identity-user-confirmed",
                        "The selected Saved compile shares screen names with the VCI workspace. Its identity was user-confirmed."
                    )
                );
            }
        }

        var freshness =
            expected?.IsLive == true || exportedAt is null || device.CompiledAt is null
                ? NativeRdfFreshness.Unverified
            : device.CompiledAt < exportedAt ? NativeRdfFreshness.Stale
            : NativeRdfFreshness.Current;
        if (freshness == NativeRdfFreshness.Stale)
        {
            diagnostics.Add(
                new(
                    RdfDiagnosticSeverity.Warning,
                    "stale-compiled",
                    "The Saved compile is older than the VCI screen export."
                )
            );
        }
        var unsaved = await HasUnsavedContextAsync(saved, cancellationToken).ConfigureAwait(false);
        if (unsaved)
        {
            diagnostics.Add(
                new(
                    RdfDiagnosticSeverity.Warning,
                    "unsaved-compile",
                    "The selected device may have an unsaved Context compile. Only Saved was used."
                )
            );
        }

        var selection = new NativeRdfSelection(
            saved,
            device with
            {
                HasUnsavedCompile = unsaved,
            },
            identity,
            freshness,
            diagnostics.AsReadOnly(),
            snapshot,
            discovery
        );
        await selection.VerifyUnchangedAsync(cancellationToken).ConfigureAwait(false);
        return selection;
    }

    private static string? ExpectedProject(NativeRdfExpectedIdentity? expected)
    {
        if (expected?.ProjectPath is not { } path)
        {
            return null;
        }
        var project = RebaseProjectPath(Path.GetFullPath(path));
        return IsProjectFile(project)
            ? project
            : throw new InvalidDataException(
                "The expected engineering project file could not be located."
            );
    }

    private static Match CompareIdentity(
        string? projectName,
        string? software,
        string? station,
        NativeRdfExpectedIdentity? expected,
        string? projectPath
    )
    {
        var expectedProjectName = expected?.ProjectName
            ?? (projectPath is not null ? Path.GetFileNameWithoutExtension(projectPath) : null);
        if (
            Conflict(projectName, expectedProjectName)
            || Conflict(software, expected?.SoftwareName)
            || Conflict(station, expected?.StationName)
        )
        {
            return Match.Contradiction;
        }
        return
            projectPath is not null
            && projectName is not null
            && software is not null
            && expected?.SoftwareName is not null
            ? Match.Verified
            : Match.Unverified;
    }

    private static bool Conflict(string? actual, string? expected) =>
        actual is not null
        && expected is not null
        && !string.Equals(actual, expected, StringComparison.Ordinal);

    private static async Task VerifyUniqueLiveSoftwareAsync(
        string selected,
        string projectFolder,
        NativeRdfExpectedIdentity expected,
        NativeRdfInputFingerprint discovery,
        CancellationToken cancellationToken
    )
    {
        var budget = PinnedBudget(discovery, cancellationToken);
        foreach (
            var other in CandidateFolders(projectFolder)
                .Where(path => !PathComparer.Equals(path, selected))
        )
        {
            var manifest = await RdfIdentification
                .ReadManifestAsync(other, budget)
                .ConfigureAwait(false);
            if (manifest?.SoftwareName is null || manifest.SoftwareName == expected.SoftwareName)
            {
                throw new InvalidDataException(
                    "The selected live HMI software could also belong to another Saved device."
                );
            }
        }
    }

    private static RdfReadBudget PinnedBudget(
        NativeRdfInputFingerprint fingerprint,
        CancellationToken cancellationToken,
        RdfReadBudget? budget = null
    )
    {
        var pinned = budget ?? new RdfReadBudget(cancellationToken);
        pinned.VerifyRead = fingerprint.VerifyRead;
        pinned.VerifyMissing = fingerprint.VerifyMissing;
        return pinned;
    }

    private static IEnumerable<string> DiscoveryInputs(string projectFolder, string? projectFile)
    {
        if (projectFile is not null)
        {
            yield return projectFile;
        }
        foreach (var path in CandidateFolders(projectFolder))
        {
            yield return Path.Combine(path, RdfIdentification.CatalogPath);
            var manifest = Path.Combine(path, RdfIdentification.DownloadTaskPath);
            if (File.Exists(manifest))
            {
                yield return manifest;
            }
        }
    }

    private static string[] CandidateFolders(string projectFolder)
    {
        var devices = Path.Combine(projectFolder, "IM", "HMI", "I");
        if (!Directory.Exists(devices))
        {
            throw new DirectoryNotFoundException(
                "Choose a TIA project or its IM/HMI/I/<device>/Saved folder."
            );
        }
        var candidates = Directory
            .EnumerateDirectories(devices)
            .Where(directory => IsDeviceNumber(Path.GetFileName(directory)))
            .Select(directory => Path.Combine(directory, "Saved"))
            .Where(saved => File.Exists(Path.Combine(saved, RdfIdentification.CatalogPath)))
            .Take(MaximumDevices + 1)
            .ToArray();
        if (candidates.Length > MaximumDevices)
        {
            throw new InvalidDataException("The project has too many Saved HMI devices.");
        }
        return candidates;
    }

    private static IEnumerable<string> SavedInputs(string requested, string saved, string? project)
    {
        if (!PathComparer.Equals(saved, SavedPath(requested)))
        {
            throw new InvalidDataException("The selected Saved folder changed while reading.");
        }
        yield return Path.Combine(saved, RdfIdentification.CatalogPath);
        if (project is not null)
        {
            yield return project;
        }
        foreach (
            var relative in new[]
            {
                RdfIdentification.DownloadTaskPath,
                RdfIdentification.MainPath,
                RdfIdentification.CompileTimestampPath,
                RdfListLibrary.TextPath,
                RdfListLibrary.GraphicPath,
            }
        )
        {
            var input = Path.Combine(saved, relative);
            if (File.Exists(input))
            {
                yield return input;
            }
        }
        foreach (
            var (directory, pattern) in new[]
            {
                ("screens", "screen_*.rdf"),
                ("faceplates", "faceplate_*.rdf"),
                ("graphics", "imageLibrary_*.rdf"),
                ("general", RdfTextResources.SearchPattern),
            }
        )
        {
            var folder = Path.Combine(saved, directory);
            if (!Directory.Exists(folder))
            {
                continue;
            }
            foreach (var input in Directory.EnumerateFiles(folder, pattern))
            {
                yield return input;
            }
        }
    }

    private static string SavedPath(string requested)
    {
        var saved = Directory.GetParent(requested);
        if (
            !PathComparer.Equals(Path.GetFileName(requested), "Saved")
            || saved is null
            || !IsDeviceNumber(saved.Name)
            || !PathComparer.Equals(saved.Parent?.Name, "I")
        )
        {
            throw new DirectoryNotFoundException(
                "Choose a compiled HMI device's I/<device>/Saved folder."
            );
        }
        var canonical = VciSessionDocument.ResolveDirectoryLinks(requested);
        if (!PathComparer.Equals(canonical, requested))
        {
            throw new InvalidDataException(
                "The selected Saved folder must use its direct project path."
            );
        }
        if (!File.Exists(Path.Combine(canonical, RdfIdentification.CatalogPath)))
        {
            throw new DirectoryNotFoundException(
                "The selected Saved folder has no HMI identification catalog."
            );
        }
        return canonical;
    }

    private static string? SavedProjectFolder(string saved)
    {
        var hmi = Directory.GetParent(saved)?.Parent?.Parent;
        return
            hmi?.Parent is { Parent: { } project } im
            && PathComparer.Equals(hmi.Name, "HMI")
            && PathComparer.Equals(im.Name, "IM")
            ? project.FullName
            : null;
    }

    private static string? FindProjectFile(string? projectFolder) =>
        projectFolder is not null
        && Directory.EnumerateFiles(projectFolder, "*.ap*").Where(IsProjectFile).Take(2).ToArray()
            is [var project]
            ? project
            : null;

    private static string RebaseProjectPath(string path) =>
        Path.Combine(
            VciSessionDocument.ResolveDirectoryLinks(Path.GetDirectoryName(path)!),
            Path.GetFileName(path)
        );

    internal static bool IsProjectFile(string path)
    {
        var extension = Path.GetExtension(path);
        return extension.Length > 3
            && extension.StartsWith(".ap", StringComparison.OrdinalIgnoreCase)
            && char.IsAsciiDigit(extension[3])
            && File.Exists(path);
    }

    private static bool IsDeviceNumber(string name) =>
        name.Length is > 0 and <= 10 && name.All(char.IsAsciiDigit);

    private static async Task<bool> HasUnsavedContextAsync(
        string saved,
        CancellationToken cancellationToken
    )
    {
        var parent = Path.GetDirectoryName(saved)!;
        var context = Path.Combine(parent, "Context");
        if (
            !Directory.Exists(context)
            || (File.GetAttributes(context) & FileAttributes.ReparsePoint) != 0
        )
        {
            return false;
        }
        long remaining = RdfReadBudget.MaxCumulativeBytes;
        var count = 0;
        foreach (
            var path in Directory.EnumerateFiles(
                context,
                "*",
                new EnumerationOptions
                {
                    RecurseSubdirectories = true,
                    MaxRecursionDepth = RdfReadBudget.MaxDepth,
                    AttributesToSkip = FileAttributes.ReparsePoint,
                    IgnoreInaccessible = false,
                }
            )
        )
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (++count > RdfReadBudget.MaxTableEntries)
            {
                return true;
            }
            var relative = Path.GetRelativePath(context, path);
            if (PathComparer.Equals(relative, Path.Combine("config", "config.levelDelta")))
            {
                continue;
            }
            var counterpart = Path.Combine(saved, relative);
            var length = new FileInfo(path).Length;
            if (!File.Exists(counterpart) || new FileInfo(counterpart).Length != length)
            {
                return true;
            }
            if (
                (File.GetAttributes(counterpart) & FileAttributes.ReparsePoint) != 0
                || !PathComparer.Equals(
                    Path.GetDirectoryName(counterpart),
                    VciSessionDocument.ResolveDirectoryLinks(Path.GetDirectoryName(counterpart)!)
                )
            )
            {
                return true;
            }
            if (length > remaining / 2)
            {
                return true;
            }
            remaining -= 2 * length;
            using var contextStream = File.OpenRead(path);
            using var savedStream = File.OpenRead(counterpart);
            var contextDigest = await NativeRdfInputFingerprint
                .DigestAsync(contextStream, length, cancellationToken)
                .ConfigureAwait(false);
            var savedDigest = await NativeRdfInputFingerprint
                .DigestAsync(savedStream, length, cancellationToken)
                .ConfigureAwait(false);
            if (!contextDigest.AsSpan().SequenceEqual(savedDigest))
            {
                return true;
            }
        }
        return false;
    }

    private enum Match
    {
        Unverified,
        Verified,
        Contradiction,
    }
}
