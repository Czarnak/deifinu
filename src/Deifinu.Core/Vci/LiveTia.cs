using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Core.Hosting;
using Deifinu.Core.Worker;

namespace Deifinu.Core.Vci;

/// <summary>The live steps the CLI and the app share: project, attach, screen list, compile.</summary>
public static class LiveTia
{
    /// <summary>Long enough for the user to answer TIA Portal's Openness access dialog.</summary>
    public static readonly TimeSpan AttachTimeout = TimeSpan.FromMinutes(5);

    /// <summary>The project open in the TIA Portal with this process ID.</summary>
    /// <exception cref="WorkerRemoteException">No such TIA Portal, or it has no project open.</exception>
    public static async Task<string> OpenProjectAsync(
        WorkerClient client,
        int processId,
        CancellationToken cancellationToken = default
    )
    {
        var portal = (
            await client.ListPortalsAsync(cancellationToken).ConfigureAwait(false)
        ).Portals.FirstOrDefault(candidate => candidate.ProcessId == processId);
        return portal switch
        {
            null => throw new WorkerRemoteException(
                ErrorCodes.TargetNotFound,
                $"No running TIA Portal has process ID {processId}. Run 'deifinu-cli worker list-portals'."
            ),
            { ProjectPath: null } => throw new WorkerRemoteException(
                ErrorCodes.TargetNotFound,
                $"TIA Portal {processId} has no project open. Open the project in TIA Portal first."
            ),
            _ => portal.ProjectPath,
        };
    }

    /// <summary>Attaches to the project and lists its WinCC Unified devices.</summary>
    /// <exception cref="WorkerException">The worker refused or failed the attach.</exception>
    public static Task<SessionAttachResult> AttachAsync(
        WorkerClient client,
        int processId,
        string projectPath,
        CancellationToken cancellationToken = default
    ) =>
        client.CallAsync<SessionAttachResult>(
            WorkerMethods.SessionAttach,
            new SessionAttachParams { ProcessId = processId, ProjectPath = projectPath },
            AttachTimeout,
            cancellationToken: cancellationToken
        );

    /// <summary>The device's screens with their groups, read without exporting any.</summary>
    /// <exception cref="WorkerException">The worker refused or failed the request.</exception>
    public static async Task<IReadOnlyList<LiveScreen>> ListScreensAsync(
        WorkerClient client,
        int processId,
        string projectPath,
        string device,
        CancellationToken cancellationToken = default,
        TemporaryWorkspaceStore? workspaces = null,
        Guid? workerAttachmentId = null
    )
    {
        using (var lease = (workspaces ?? TemporaryWorkspaceStore.Default).Open())
        {
            var result = await CallLiveProjectAsync<HmiExportResult>(
                    client,
                    workerAttachmentId,
                    WorkerMethods.HmiExport,
                    new HmiExportParams
                    {
                        ProcessId = processId,
                        ProjectPath = projectPath,
                        Device = device,
                        WorkFolder = lease.Payload.FullName,
                    },
                    AttachTimeout,
                    cancellationToken: cancellationToken
                )
                .ConfigureAwait(false);
            return result.AvailableScreens;
        }
    }

    /// <summary>A whole Unified device can take many minutes to compile; saving adds to it.</summary>
    public static readonly TimeSpan CompileTimeout = TimeSpan.FromMinutes(30);

    /// <summary>
    /// Compiles the device, and with <paramref name="save"/> saves the project after a compile without errors. The
    /// worker refuses a save on a project with unsaved changes (<c>project_modified</c>). A running compile cannot
    /// be stopped, so this takes no cancellation.
    /// </summary>
    /// <exception cref="WorkerException">The worker refused or failed the compile.</exception>
    public static Task<HmiCompileResult> CompileAsync(
        WorkerClient client,
        int processId,
        string projectPath,
        string device,
        bool save,
        IProgress<WorkerProgress>? progress = null,
        Guid? workerAttachmentId = null
    ) =>
        CallLiveProjectAsync<HmiCompileResult>(
            client,
            workerAttachmentId,
            WorkerMethods.HmiCompile,
            new HmiCompileParams
            {
                ProcessId = processId,
                ProjectPath = projectPath,
                Device = device,
                AllowProjectChanges = true,
                Save = save,
            },
            CompileTimeout,
            progress
        );

    internal static Task<T> CallLiveProjectAsync<T>(
        WorkerClient client,
        Guid? workerAttachmentId,
        string method,
        object parameters,
        TimeSpan timeout,
        IProgress<WorkerProgress>? progress = null,
        CancellationToken cancellationToken = default
    )
        where T : class => workerAttachmentId is { } attachment
            ? client.CallAttachedAsync<T>(attachment, method, parameters, timeout, progress, cancellationToken)
            : client.CallAsync<T>(method, parameters, timeout, progress, cancellationToken);
}
