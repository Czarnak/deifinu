using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Core.Hosting;
using Deifinu.Core.Worker;

namespace Deifinu.Core.Vci;

/// <param name="ProcessId">The TIA Portal process.</param>
/// <param name="ProjectPath">The project open in it.</param>
/// <param name="Device">A Unified device name, or its HMI software name.</param>
/// <param name="Screens">Screen names to export with the screens they show; empty means every screen.</param>
/// <param name="Excluded">Screen names never fetched as a dependency.</param>
/// <param name="ScreenCount">The device's screen count from <c>session.attach</c>, to size the time limit.</param>
public sealed record LiveVciExportOptions(
    int ProcessId,
    string ProjectPath,
    string Device,
    IReadOnlyList<string> Screens,
    IReadOnlyList<string> Excluded,
    int ScreenCount
)
{
    /// <summary>The exact device/software pair from the attachment, when available.</summary>
    public LiveHmiDevice? ExpectedDevice { get; init; }

    /// <summary>The desktop worker attachment that must remain current for every export batch.</summary>
    public Guid? WorkerAttachmentId { get; init; }

    /// <summary>Short, empty worker folder within the direct import's exclusive workspace.</summary>
    internal DirectoryInfo? DirectCaptureFolder { get; init; }
}

/// <param name="WorkspacePath">A VCI workspace folder holding the export, readable by the folder route.</param>
/// <param name="DevicePath">The device's folder inside the workspace.</param>
/// <param name="ExportedScreens">Names of the screens in the workspace.</param>
public sealed record LiveVciExportResult(
    string WorkspacePath,
    string DevicePath,
    string DeviceName,
    string SoftwareName,
    IReadOnlyList<string> ExportedScreens,
    IReadOnlyList<string> NotFound,
    IReadOnlyList<string> Warnings,
    bool IsModified
)
{
    public IReadOnlyList<LiveScreen> AvailableScreens { get; init; } = [];
    public IReadOnlyList<string> ConfirmedRoots { get; init; } = [];
    public IReadOnlyList<string> MissingRoots => NotFound;
    public IReadOnlyList<string> MissingDependencies { get; init; } = [];
    public bool Published { get; init; }

    public string? RejectionMessage
    {
        get
        {
            if (Published)
            {
                return null;
            }
            if (MissingRoots.Count == 0)
            {
                return $"{DeviceName} exported no confirmed screens.";
            }

            var names = string.Join(", ", MissingRoots);
            return MissingRoots.Any(name => AvailableScreens.Any(screen => screen.Name == name))
                ? $"{DeviceName} did not produce confirmed VCI files for: {names}."
                : $"{DeviceName} has no screen named: {names}.";
        }
    }
}

/// <summary>
/// Builds a VCI workspace from a running TIA Portal: exports the chosen screens, then each screen they show
/// that is still missing, until none is; tag tables and scripts come with the first call. The worker writes
/// each call into its own empty work folder; the files are then moved into the workspace.
/// </summary>
public static class LiveVciExport
{
    // Each Openness export takes about 3 s (live-Openness L2); allow ample room per screen.
    private static readonly TimeSpan BaseTimeout = TimeSpan.FromMinutes(5);
    private static readonly TimeSpan PerScreen = TimeSpan.FromSeconds(30);

    /// <param name="workspacePath">A folder that does not exist yet, or is empty.</param>
    /// <param name="progress">Progress lines from the worker, one per exported screen or table.</param>
    /// <exception cref="IOException">The workspace folder is not empty, or the worker's files do not match its manifest.</exception>
    /// <exception cref="WorkerRemoteException">The worker refused or failed the export.</exception>
    public static async Task<LiveVciExportResult> ExportAsync(
        WorkerClient client,
        LiveVciExportOptions options,
        string workspacePath,
        IProgress<WorkerProgress>? progress = null,
        CancellationToken cancellationToken = default,
        TemporaryWorkspaceStore? workspaces = null
    )
    {
        var workspace = ResolveWorkspaceOutsideProject(workspacePath, options.ProjectPath);
        var parent = Path.GetDirectoryName(workspace)!;
        var existingDirectory = Directory.Exists(workspace);
        if (existingDirectory)
        {
            RequireEmptyFolder(workspace);
        }
        else if (File.Exists(workspace))
        {
            throw new IOException($"The live export path '{workspace}' is already a file.");
        }

        cancellationToken.ThrowIfCancellationRequested();
        var stage = Directory.CreateDirectory(
            Path.Combine(parent, $".deifinu-live-{Guid.NewGuid():N}")
        );
        try
        {
            var result = await ExportBatchesAsync(
                    client,
                    options,
                    workspace,
                    stage.FullName,
                    progress,
                    cancellationToken,
                    workspaces ?? TemporaryWorkspaceStore.Default
                )
                .ConfigureAwait(false);
            cancellationToken.ThrowIfCancellationRequested();
            if (
                (result.ConfirmedRoots.Count == 0
                    && !(options.DirectCaptureFolder is not null && result.AvailableScreens.Count == 0))
                || (options.Screens.Count > 0 && result.MissingRoots.Count > 0)
            )
            {
                return result;
            }

            Publish(stage.FullName, workspace, existingDirectory, cancellationToken);
            return result with { Published = true };
        }
        finally
        {
            if (Directory.Exists(stage.FullName))
            {
                stage.Delete(recursive: true);
            }
        }
    }

    private static string ResolveWorkspaceOutsideProject(string workspacePath, string projectPath)
    {
        var workspace = Path.TrimEndingDirectorySeparator(Path.GetFullPath(workspacePath));
        var parent = Path.GetDirectoryName(workspace)
            ?? throw new IOException("Choose a folder below the drive root for the live export.");
        var project = Path.GetFullPath(projectPath);
        var projectDirectory = Path.GetDirectoryName(project)
            ?? throw new IOException("The attached project has no parent directory.");
        var canonicalProject = VciSessionDocument.ResolveDirectoryLinks(projectDirectory);
        var canonicalOutput = Path.Combine(
            VciSessionDocument.ResolveDirectoryLinks(parent),
            Path.GetFileName(workspace)
        );
        if (
            VciSessionDocument.IsInside(projectDirectory, workspace)
            || VciSessionDocument.IsInside(canonicalProject, canonicalOutput)
        )
        {
            throw new IOException("Choose a live export folder outside the attached project.");
        }

        return canonicalOutput;
    }

    private static async Task<LiveVciExportResult> ExportBatchesAsync(
        WorkerClient client,
        LiveVciExportOptions options,
        string workspace,
        string stage,
        IProgress<WorkerProgress>? progress,
        CancellationToken cancellationToken,
        TemporaryWorkspaceStore workspaces
    )
    {
        using (var lease = options.DirectCaptureFolder is null ? workspaces.Open() : null)
        {
            var parts = options.DirectCaptureFolder ?? lease!.Payload;
            var all = options.Screens.Count == 0;
            var first = await CallAsync(
                    client,
                    options,
                    [.. options.Screens],
                    all,
                    initial: null,
                    parts,
                    stage,
                    options.ScreenCount,
                    progress,
                    cancellationToken
                )
                .ConfigureAwait(false);
            var rootNames = all
                ? first.Result.AvailableScreens.Select(screen => screen.Name)
                : options.Screens;
            var confirmedRoots = rootNames
                .Where(first.Confirmed.Contains)
                .Distinct(StringComparer.Ordinal)
                .ToArray();
            var missingRoots = rootNames.Except(confirmedRoots, StringComparer.Ordinal).ToArray();
            var exported = confirmedRoots.ToList();
            var packages = first.Screens.ToList();
            var warnings = new List<string>(first.Result.Warnings);
            var isModified = first.Result.IsModified;
            IReadOnlyList<string> missingDependencies = [];

            if (options.DirectCaptureFolder is null
                && confirmedRoots.Length > 0 && (all || missingRoots.Length == 0))
            {
                var available = first
                    .Result.AvailableScreens.Select(screen => screen.Name)
                    .ToLookup(name => name, StringComparer.OrdinalIgnoreCase);
                var excluded = options.Excluded.ToHashSet(StringComparer.Ordinal);
                var attempted = rootNames.ToHashSet(StringComparer.Ordinal);
                while (true)
                {
                    cancellationToken.ThrowIfCancellationRequested();
                    var missing = VciScreenDependencyResolver
                        .MissingTargets(packages)
                        .Order(StringComparer.Ordinal)
                        .Select(name =>
                            (Reference: name, CatalogName: ResolveDependency(name, available[name]))
                        )
                        .Where(target =>
                            !excluded.Contains(target.Reference)
                            && (
                                target.CatalogName is null || !excluded.Contains(target.CatalogName)
                            )
                        )
                        .ToArray();
                    var pending = missing
                        .Select(target => target.CatalogName)
                        .OfType<string>()
                        .Where(attempted.Add)
                        .ToList();
                    if (pending.Count == 0)
                    {
                        missingDependencies = missing
                            .Select(target => target.Reference)
                            .Except(missingRoots, StringComparer.OrdinalIgnoreCase)
                            .ToArray();
                        break;
                    }

                    var next = await CallAsync(
                            client,
                            options,
                            pending,
                            all: false,
                            first,
                            parts,
                            stage,
                            pending.Count,
                            progress,
                            cancellationToken
                        )
                        .ConfigureAwait(false);
                    exported.AddRange(pending.Where(next.Confirmed.Contains));
                    packages.AddRange(next.Screens);
                    isModified |= next.Result.IsModified;
                    warnings.AddRange(next.Result.Warnings.Except(warnings));
                }
            }

            if (missingRoots.Length > 0)
            {
                warnings.Add(
                    $"Selected screen exports could not be confirmed: {string.Join(", ", missingRoots)}."
                );
            }
            if (missingDependencies.Count > 0)
            {
                warnings.Add(
                    $"Referenced screens could not be exported: {string.Join(", ", missingDependencies)}."
                );
            }

            return new LiveVciExportResult(
                workspace,
                first.DevicePath,
                first.Result.DeviceName,
                first.Result.SoftwareName,
                exported,
                missingRoots,
                warnings,
                isModified
            )
            {
                AvailableScreens = first.Result.AvailableScreens,
                ConfirmedRoots = confirmedRoots,
                MissingDependencies = missingDependencies,
            };
        }
    }

    private static string? ResolveDependency(
        string reference,
        IEnumerable<string> caseInsensitiveMatches
    )
    {
        var matches = caseInsensitiveMatches.ToArray();
        if (matches.Length == 1)
        {
            return matches[0];
        }

        var exact = matches.Where(name => name == reference).Take(2).ToArray();
        return exact.Length == 1 ? exact[0] : null;
    }

    private static async Task<ExportBatch> CallAsync(
        WorkerClient client,
        LiveVciExportOptions options,
        List<string> screens,
        bool all,
        ExportBatch? initial,
        DirectoryInfo parts,
        string stage,
        int screenCount,
        IProgress<WorkerProgress>? progress,
        CancellationToken cancellationToken
    )
    {
        var folder = options.DirectCaptureFolder ?? parts.CreateSubdirectory(Guid.NewGuid().ToString("N"));
        var result = await LiveTia.CallLiveProjectAsync<HmiExportResult>(
                client,
                options.WorkerAttachmentId,
                WorkerMethods.HmiExport,
                new HmiExportParams
                {
                    ProcessId = options.ProcessId,
                    ProjectPath = options.ProjectPath,
                    Device = options.Device,
                    Screens = screens,
                    AllScreens = all,
                    Tags = initial is null,
                    IncludeEmptyTagTables = options.DirectCaptureFolder is not null,
                    Scripts = initial is null,
                    WorkFolder = folder.FullName,
                },
                BaseTimeout + PerScreen * Math.Max(screenCount, 1),
                progress,
                cancellationToken
            )
            .ConfigureAwait(false);
        var devicePath = ValidateDevice(options, result, initial);
        var problems = result.Manifest.Check(folder.FullName);
        if (problems.Count > 0)
        {
            throw new IOException(
                "The worker's export does not match its manifest: " + string.Join(" ", problems)
            );
        }

        var names = (all ? result.AvailableScreens.Select(screen => screen.Name) : screens)
            .Except(result.NotFound, StringComparer.Ordinal)
            .ToHashSet(StringComparer.Ordinal);
        return StageBatch(result, folder.FullName, stage, devicePath, names, cancellationToken);
    }

    private static string ValidateDevice(
        LiveVciExportOptions options,
        HmiExportResult result,
        ExportBatch? initial
    )
    {
        var path = result.DevicePath.Replace('\\', '/');
        var components = path.Split('/');
        if (
            string.IsNullOrWhiteSpace(result.DeviceName)
            || string.IsNullOrWhiteSpace(result.SoftwareName)
            || (options.Device != result.DeviceName && options.Device != result.SoftwareName)
            || (
                options.ExpectedDevice is { } expected
                && (
                    expected.DeviceName != result.DeviceName
                    || expected.SoftwareName != result.SoftwareName
                )
            )
            || (
                initial is not null
                && (
                    initial.Result.DeviceName != result.DeviceName
                    || initial.Result.SoftwareName != result.SoftwareName
                    || initial.DevicePath != path
                )
            )
            || components.Length is < 1 or > 2
            || components[0] != result.DeviceName
            || (components.Length == 2 && components[1] != result.SoftwareName)
            || components.Any(component =>
                component is "." or ".."
                || component.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0
            )
        )
        {
            throw new IOException(
                "The worker's export device does not match the selected device and software."
            );
        }

        return path;
    }

    private static ExportBatch StageBatch(
        HmiExportResult result,
        string folder,
        string stage,
        string devicePath,
        IReadOnlySet<string> expectedNames,
        CancellationToken cancellationToken
    )
    {
        cancellationToken.ThrowIfCancellationRequested();
        var devicePrefix = devicePath + "/";
        var screensPrefix = devicePrefix + "Screens/";
        var files = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var file in result.Manifest.Files)
        {
            var path = file.Path.Replace('\\', '/');
            if (
                !path.StartsWith(devicePrefix, StringComparison.OrdinalIgnoreCase)
                || path.Split('/').Any(segment => segment is "" or "." or "..")
                || !files.Add(path)
            )
            {
                throw new IOException(
                    $"The worker's file '{file.Path}' is outside the export device or listed twice."
                );
            }
        }

        var packages = VciWorkspaceReader.Read(folder).Screens;
        var byPath = packages.ToDictionary(
            package => package.Screen.Path,
            StringComparer.OrdinalIgnoreCase
        );
        var accepted = new List<VciScreenPackage>();
        var confirmed = new HashSet<string>(StringComparer.Ordinal);
        var screenFiles = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (
            var group in result.ExportedScreens.GroupBy(
                screen => screen.Name,
                StringComparer.Ordinal
            )
        )
        {
            var reported = group.Take(2).ToArray();
            if (!expectedNames.Contains(group.Key) || reported.Length != 1)
            {
                continue;
            }

            var path = reported[0].Path.Replace('\\', '/');
            if (
                !path.StartsWith(screensPrefix, StringComparison.OrdinalIgnoreCase)
                || !files.Contains(path)
                || !byPath.TryGetValue(path, out var package)
                || VciSourceReader.ScreenRoot(package.Screen)?.Name != group.Key
            )
            {
                continue;
            }

            accepted.Add(package);
            confirmed.Add(group.Key);
            screenFiles.Add(package.Screen.Path);
            foreach (
                var companion in new[]
                {
                    package.TextLibrary,
                    package.FontLibrary,
                    package.EventModule,
                    package.TriggerModule,
                }
            )
            {
                if (companion is not null)
                {
                    screenFiles.Add(companion.Path);
                }
            }
        }

        foreach (var path in files)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (
                path.StartsWith(screensPrefix, StringComparison.OrdinalIgnoreCase)
                && !screenFiles.Contains(path)
            )
            {
                continue;
            }
            var target = Path.Combine(stage, path);
            Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            File.Move(Path.Combine(folder, path), target);
        }

        return new ExportBatch(result, devicePath, confirmed, accepted);
    }

    private static void RequireEmptyFolder(string workspace)
    {
        if (
            (File.GetAttributes(workspace) & FileAttributes.ReparsePoint) != 0
            || Directory.EnumerateFileSystemEntries(workspace).Any()
        )
        {
            throw new IOException(
                $"The live export folder '{workspace}' must be an ordinary, empty folder."
            );
        }
    }

    private static void Publish(
        string stage,
        string workspace,
        bool existingDirectory,
        CancellationToken cancellationToken
    )
    {
        var removedEmptyFolder = false;
        if (existingDirectory && Directory.Exists(workspace))
        {
            RequireEmptyFolder(workspace);
            cancellationToken.ThrowIfCancellationRequested();
            Directory.Delete(workspace, recursive: false);
            removedEmptyFolder = true;
        }
        else
        {
            cancellationToken.ThrowIfCancellationRequested();
        }

        try
        {
            Directory.Move(stage, workspace);
        }
        catch
        {
            if (removedEmptyFolder && !Directory.Exists(workspace) && !File.Exists(workspace))
            {
                Directory.CreateDirectory(workspace);
            }
            throw;
        }
    }

    private sealed record ExportBatch(
        HmiExportResult Result,
        string DevicePath,
        IReadOnlySet<string> Confirmed,
        IReadOnlyList<VciScreenPackage> Screens
    );
}
