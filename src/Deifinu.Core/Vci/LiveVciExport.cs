using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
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
);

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
);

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
        CancellationToken cancellationToken = default
    )
    {
        var workspace = Path.GetFullPath(workspacePath);
        if (Directory.Exists(workspace) && Directory.EnumerateFileSystemEntries(workspace).Any())
        {
            throw new IOException($"The live export folder '{workspace}' is not empty.");
        }

        Directory.CreateDirectory(workspace);
        var parts = Directory.CreateTempSubdirectory("deifinu-live-parts-");
        try
        {
            var excluded = options.Excluded.ToHashSet(StringComparer.Ordinal);
            var requested = new HashSet<string>(options.Screens, StringComparer.Ordinal);
            var all = options.Screens.Count == 0;
            var first = await CallAsync(
                    client,
                    options,
                    [.. options.Screens],
                    all,
                    first: true,
                    parts,
                    workspace,
                    options.ScreenCount,
                    progress,
                    cancellationToken
                )
                .ConfigureAwait(false);
            var available = first
                .AvailableScreens.Select(screen => screen.Name)
                .ToHashSet(StringComparer.Ordinal);
            var warnings = new List<string>(first.Warnings);
            var exported = all
                ? available.ToList()
                : options
                    .Screens.Where(available.Contains)
                    .Distinct(StringComparer.Ordinal)
                    .ToList();
            var isModified = first.IsModified;

            while (!all)
            {
                var missing = VciScreenDependencyResolver
                    .MissingTargets(VciWorkspaceReader.Read(workspace).Screens)
                    .Where(name =>
                        available.Contains(name) && !excluded.Contains(name) && requested.Add(name)
                    )
                    .Order(StringComparer.Ordinal)
                    .ToList();
                if (missing.Count == 0)
                {
                    break;
                }

                var next = await CallAsync(
                        client,
                        options,
                        missing,
                        all: false,
                        first: false,
                        parts,
                        workspace,
                        missing.Count,
                        progress,
                        cancellationToken
                    )
                    .ConfigureAwait(false);
                exported.AddRange(missing);
                isModified |= next.IsModified;
                warnings.AddRange(next.Warnings.Except(warnings));
            }

            return new LiveVciExportResult(
                workspace,
                first.DevicePath,
                first.DeviceName,
                first.SoftwareName,
                exported,
                first.NotFound,
                warnings,
                isModified
            );
        }
        finally
        {
            parts.Delete(recursive: true);
        }
    }

    private static async Task<HmiExportResult> CallAsync(
        WorkerClient client,
        LiveVciExportOptions options,
        List<string> screens,
        bool all,
        bool first,
        DirectoryInfo parts,
        string workspace,
        int screenCount,
        IProgress<WorkerProgress>? progress,
        CancellationToken cancellationToken
    )
    {
        var folder = parts.CreateSubdirectory(Guid.NewGuid().ToString("N"));
        var result = await client
            .CallAsync<HmiExportResult>(
                WorkerMethods.HmiExport,
                new HmiExportParams
                {
                    ProcessId = options.ProcessId,
                    ProjectPath = options.ProjectPath,
                    Device = options.Device,
                    Screens = screens,
                    AllScreens = all,
                    Tags = first,
                    Scripts = first,
                    WorkFolder = folder.FullName,
                },
                BaseTimeout + PerScreen * Math.Max(screenCount, 1),
                progress,
                cancellationToken
            )
            .ConfigureAwait(false);
        var problems = result.Manifest.Check(folder.FullName);
        if (problems.Count > 0)
        {
            throw new IOException(
                "The worker's export does not match its manifest: " + string.Join(" ", problems)
            );
        }

        foreach (var file in result.Manifest.Files)
        {
            var target = Path.GetFullPath(Path.Combine(workspace, file.Path));
            if (
                !target.StartsWith(
                    workspace + Path.DirectorySeparatorChar,
                    StringComparison.OrdinalIgnoreCase
                )
            )
            {
                throw new IOException($"The worker's file '{file.Path}' leaves the export folder.");
            }

            Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            File.Move(Path.Combine(folder.FullName, file.Path), target);
        }

        return result;
    }
}
