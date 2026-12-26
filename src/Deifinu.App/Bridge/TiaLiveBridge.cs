using System.IO;
using System.Text.Json;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Core.Hosting;
using Deifinu.Core.HostMessages;
using Deifinu.Core.Vci;
using Deifinu.Core.Worker;

namespace Deifinu.App.Bridge;

/// <summary>
/// "Read from TIA": attaches to a running TIA Portal through the worker, lists a device's screens, and exports
/// the chosen ones into a host-owned VCI workspace that opens like a picked folder; it can also compile a device.
/// The UI never passes a path: the project comes from the attach, the workspace folder from the host.
/// </summary>
internal sealed partial class TiaLiveBridge(
    IWorkerConnectionFactory workers,
    VciSessionBridge vci,
    Action<string>? post,
    Func<DirectoryInfo>? createLiveWorkspace = null,
    TemporaryWorkspaceStore? workspaces = null
) : IDisposable
{
    private readonly WorkerClient _client = new(workers);
    private readonly TemporaryWorkspaceStore _workspaces = workspaces
        ?? TemporaryWorkspaceStore.Default;
    private readonly object _gate = new();
    private SessionAttachResult? _attached;
    private Guid _attachment;
    private TiaAttachmentState _attachmentState;
    private int _revision;
    private Guid? _offlineWorkspaceId;
    private ReadOperation? _reading;
    private Operation _operation;
    private bool _disposed;

    public RpcResponse ListPortals(RpcRequest request) =>
        Respond(request, () => Wait(_client.ListPortalsAsync()), Operation.General);

    public RpcResponse Attach(RpcRequest request) =>
        Respond(
            request,
            () =>
            {
                var processId = RequireProcessId(RequireParams(request.Params));
                lock (_gate)
                {
                    if (_importRequiresReconciliation)
                        throw Invalid(UncertainImport);
                }
                var projectPath = Wait(LiveTia.OpenProjectAsync(_client, processId));
                var attached = Wait(LiveTia.AttachAsync(_client, processId, projectPath));
                if (!_client.IsAttachedTo(attached.WorkerAttachmentId))
                {
                    throw LostAttachment();
                }
                lock (_gate)
                {
                    ObjectDisposedException.ThrowIf(_disposed, this);
                    var attachment = Guid.NewGuid();
                    _offlineWorkspaceId = vci.ReleaseLiveAttachment() ?? _offlineWorkspaceId;
                    vci.ChangeLiveAttachment(attachment);
                    _attached = attached;
                    _attachment = attachment;
                    SetAttachmentState(TiaAttachmentState.Attached);
                }
                return new
                {
                    attached.ProcessId,
                    attached.ProjectPath,
                    attached.IsModified,
                    attached.Devices,
                    attached.Warnings,
                };
            },
            Operation.General
        );

    public RpcResponse ListScreens(RpcRequest request) =>
        Respond(
            request,
            () =>
            {
                var device = RequireString(RequireParams(request.Params), "device");
                var (attached, _) = Attached();
                var screens = Wait(
                    LiveTia.ListScreensAsync(
                        _client,
                        attached.ProcessId,
                        attached.ProjectPath,
                        device,
                        workspaces: _workspaces,
                        workerAttachmentId: attached.WorkerAttachmentId
                    )
                );
                return new { Screens = screens };
            },
            Operation.General
        );

    public RpcResponse Read(RpcRequest request) =>
        Respond(
            request,
            () =>
            {
                var parameters = RequireParams(request.Params);
                var device = RequireString(parameters, "device");
                var all = RequireBoolean(parameters, "allScreens");
                var screens = all ? [] : RequireNames(parameters, "screens");
                if (!all && screens.Length == 0)
                {
                    throw Invalid(DesktopText.Get("TiaChooseScreens"));
                }

                var (attached, attachment) = Attached();
                var known = attached.Devices.FirstOrDefault(candidate =>
                    candidate.DeviceName == device || candidate.SoftwareName == device
                );
                using var reading = StartReading(request.Id);
                LiveExportWorkspace? owned = null;
                try
                {
                    owned = OpenExportWorkspace();
                    reading.Token.ThrowIfCancellationRequested();
                    var export = Wait(
                        LiveVciExport.ExportAsync(
                            _client,
                            new LiveVciExportOptions(
                                attached.ProcessId,
                                attached.ProjectPath,
                                device,
                                screens,
                                [],
                                known?.ScreenCount ?? screens.Length
                            )
                            {
                                ExpectedDevice = known,
                                WorkerAttachmentId = attached.WorkerAttachmentId,
                            },
                            Path.Combine(owned.Payload.FullName, "workspace"),
                            new PostedProgress(request.Id, post),
                            reading.Token,
                            workspaces: _workspaces
                        )
                    );
                    if (export.RejectionMessage is { } rejection)
                    {
                        throw new WorkerRemoteException(ErrorCodes.TargetNotFound, rejection);
                    }

                    var document = VciSessionDocument.ReadLive(
                        export.WorkspacePath,
                        attached.ProjectPath,
                        export.AvailableScreens.Select(screen => screen.Name).ToArray(),
                        known?.TypeIdentifier,
                        export.DeviceName,
                        export.SoftwareName
                    );
                    var workspace = PublishWorkspace(
                        document,
                        new(
                            attachment,
                            attached.ProjectPath,
                            export.DeviceName,
                            export.SoftwareName
                        ),
                        owned,
                        reading.Token
                    );
                    owned = null;
                    var chosen = export.ConfirmedRoots.ToHashSet(StringComparer.Ordinal);
                    return new
                    {
                        Workspace = workspace,
                        Selected = document
                            .Screens.Where(screen => chosen.Contains(screen.Name))
                            .Select(screen => screen.Path),
                        export.DeviceName,
                        export.SoftwareName,
                        export.ExportedScreens,
                        export.ConfirmedRoots,
                        export.MissingRoots,
                        export.MissingDependencies,
                        Warnings = attached.Warnings.Union(export.Warnings),
                    };
                }
                finally
                {
                    owned?.Dispose();
                    StopReading(reading);
                }
            },
            Operation.Read
        );

    public RpcResponse CancelRead(RpcRequest request) => Respond(request, () =>
        {
            var requestId = RequireString(RequireParams(request.Params), "requestId");
            lock (_gate)
            {
                if (_reading is not { } reading || reading.RequestId != requestId)
                {
                    return new { Cancelled = false };
                }
                reading.Cancellation.Cancel();
                return new { Cancelled = true };
            }
        });

    /// <summary>
    /// Compiles a device of the attached project, and with <c>save</c> saves it after a compile without errors
    /// (the worker refuses that on a project with unsaved changes). A running compile cannot be cancelled, and no
    /// read runs beside it.
    /// </summary>
    public RpcResponse Compile(RpcRequest request) =>
        Respond(
            request,
            () =>
            {
                var parameters = RequireParams(request.Params);
                var device = RequireString(parameters, "device");
                var save = RequireBoolean(parameters, "save");
                var (attached, _) = Attached();
                return Wait(
                    LiveTia.CompileAsync(
                        _client,
                        attached.ProcessId,
                        attached.ProjectPath,
                        device,
                        save,
                        new PostedProgress(request.Id, post),
                        workerAttachmentId: attached.WorkerAttachmentId
                    )
                );
            },
            Operation.Compile
        );

    public RpcResponse Status(RpcRequest request) => Respond(request, () =>
        {
            RequireNoParams(request);
            return RefreshStatus();
        });

    public TiaAttachmentStatus RefreshStatus()
    {
        lock (_gate)
        {
            if (_operation == Operation.None && !_disposed)
            {
                ObserveLoss();
            }
            return AttachmentSnapshot();
        }
    }

    internal bool HasCurrentAttachment
    {
        get
        {
            lock (_gate)
            {
                return _attachmentState == TiaAttachmentState.Attached;
            }
        }
    }

    public RpcResponse Disconnect(RpcRequest request) =>
        Respond(
            request,
            () =>
            {
                RequireNoParams(request);
                SessionAttachResult? attached;
                lock (_gate)
                {
                    attached = _attached;
                    if (attached is null)
                    {
                        return AttachmentSnapshot();
                    }
                }

                var result = Wait(_client.DisconnectAsync(attached.WorkerAttachmentId));
                lock (_gate)
                {
                    if (result == WorkerDisconnectStatus.Disconnected)
                    {
                        EndAttachment(TiaAttachmentState.Disconnected);
                    }
                    else if (result == WorkerDisconnectStatus.Lost)
                    {
                        EndAttachment(TiaAttachmentState.Lost);
                    }
                    else
                    {
                        ObserveLoss();
                        throw Invalid(
                            DesktopText.Get(
                                result == WorkerDisconnectStatus.Busy
                                    ? "TiaOperationBusy"
                                    : "TiaDisconnectFailed"
                            )
                        );
                    }
                    return AttachmentSnapshot();
                }
            },
            Operation.General
        );

    internal async Task<HostRestartBlocker> PrepareRestartAsync(CancellationToken cancellationToken)
    {
        lock (_gate)
        {
            if (_operation != Operation.None)
            {
                return HostRestartBlocker.TiaOperation;
            }
            ObserveLoss();
            if (_attached is not null)
            {
                return HostRestartBlocker.TiaAttached;
            }
        }

        return await _client.TryStopIdleAsync(cancellationToken).ConfigureAwait(false)
            ? HostRestartBlocker.None
            : HostRestartBlocker.WorkerActive;
    }

    private object DuringOperation(Operation operation, Func<object> perform)
    {
        lock (_gate)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            RequireIdle();
            ObserveLoss();
            _operation = operation;
        }

        try
        {
            return perform();
        }
        catch (WorkerException exception)
        {
            lock (_gate)
            {
                ObserveLoss(exception.Code);
            }
            throw;
        }
        finally
        {
            lock (_gate)
            {
                _operation = Operation.None;
                if (!_disposed)
                {
                    ObserveLoss();
                }
            }
        }
    }

    // Called with the gate held.
    private void ObserveLoss(string? code = null)
    {
        if (
            _attached is { } attached
            && (
                code is ErrorCodes.SessionLost or ErrorCodes.NotAttached
                || !_client.IsAttachedTo(attached.WorkerAttachmentId)
            )
        )
        {
            EndAttachment(TiaAttachmentState.Lost);
        }
    }

    private void EndAttachment(TiaAttachmentState state)
    {
        _offlineWorkspaceId = vci.ReleaseLiveAttachment() ?? _offlineWorkspaceId;
        _attached = null;
        if (state == TiaAttachmentState.Disconnected)
            _importRequiresReconciliation = false;
        _attachment = Guid.Empty;
        SetAttachmentState(state);
    }

    private void SetAttachmentState(TiaAttachmentState state)
    {
        _attachmentState = state;
        _revision++;
        post?.Invoke(
            ProtocolJson.Serialize(
                new { Method = HostMethods.TiaAttachmentChanged, Params = AttachmentSnapshot() }
            )
        );
    }

    private TiaAttachmentStatus AttachmentSnapshot() =>
        new()
        {
            Attachment = _attachmentState,
            Revision = _revision,
            OfflineWorkspaceId = _offlineWorkspaceId,
        };

    private static void RequireNoParams(RpcRequest request)
    {
        if (
            request.Params is { } value
            && (value.ValueKind != JsonValueKind.Object || value.EnumerateObject().Any())
        )
        {
            throw Invalid(DesktopText.Get("TiaUnexpectedParameters"));
        }
    }

    public void Dispose()
    {
        lock (_gate)
        {
            if (_disposed)
            {
                return;
            }
            _disposed = true;
            _reading?.Cancellation.Cancel();
        }
        _client.Dispose();
    }

    private (SessionAttachResult Project, Guid Attachment) Attached()
    {
        lock (_gate)
        {
            if (_attachmentState == TiaAttachmentState.Lost)
            {
                throw LostAttachment();
            }
            if (_importRequiresReconciliation)
                throw Invalid(UncertainImport);
            return (_attached ?? throw Invalid(DesktopText.Get("TiaAttachFirst")), _attachment);
        }
    }

    private CancellationTokenSource StartReading(string requestId)
    {
        lock (_gate)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            var cancellation = new CancellationTokenSource();
            _reading = new(requestId, cancellation);
            return cancellation;
        }
    }

    /// <summary>One TIA Portal operation at a time. Call under the gate.</summary>
    private void RequireIdle()
    {
        if (_operation != Operation.None)
        {
            throw Invalid(
                DesktopText.Get(
                    _operation switch
                    {
                        Operation.Read => "TiaReadBusy",
                        Operation.Compile => "TiaCompileBusy",
                        _ => "TiaOperationBusy",
                    }
                )
            );
        }
    }

    private void StopReading(CancellationTokenSource reading)
    {
        lock (_gate)
        {
            if (ReferenceEquals(_reading?.Cancellation, reading))
            {
                _reading = null;
            }
        }
    }

    private object PublishWorkspace(
        VciSessionDocument document,
        LiveWorkspaceTarget target,
        LiveExportWorkspace owned,
        CancellationToken cancellationToken
    )
    {
        object workspace;
        lock (_gate)
        {
            cancellationToken.ThrowIfCancellationRequested();
            ObjectDisposedException.ThrowIf(_disposed, this);
            if (_attachment != target.Attachment)
            {
                throw new WorkerRemoteException(
                    ErrorCodes.SessionLost,
                    DesktopText.Get("TiaProjectChangedDuringRead")
                );
            }
            workspace = vci.OpenHostWorkspace(document, target, owned);
            _reading = null;
        }
        return workspace;
    }

    private sealed record ReadOperation(string RequestId, CancellationTokenSource Cancellation);

    private enum Operation
    {
        None,
        General,
        Read,
        Compile,
    }

    private LiveExportWorkspace OpenExportWorkspace()
    {
        if (createLiveWorkspace is not null)
        {
            return new(createLiveWorkspace(), null);
        }

        var lease = _workspaces.Open();
        return new(lease.Payload, lease);
    }

    private sealed record LiveExportWorkspace(DirectoryInfo Payload, TemporaryWorkspaceLease? Lease)
        : IDisposable
    {
        public void Dispose()
        {
            if (Lease is not null)
            {
                Lease.Dispose();
            }
            else
            {
                TryDelete(Payload);
            }
        }
    }

    private static void TryDelete(DirectoryInfo directory)
    {
        try
        {
            directory.Delete(recursive: true);
        }
        catch (IOException)
        {
            // A file of the old export may still be open; the temp folder is cleaned up later.
        }
        catch (UnauthorizedAccessException)
        {
            // Same: never fail a read over a cleanup.
        }
    }

    private static T Wait<T>(Task<T> task) => task.GetAwaiter().GetResult();

    private RpcResponse Respond(
        RpcRequest request,
        Func<object> action,
        Operation operation = Operation.None
    )
    {
        try
        {
            var result =
                operation == Operation.None ? action() : DuringOperation(operation, action);
            return RpcResponse.Success(request.Id, result);
        }
        catch (ProtocolException exception)
        {
            return RpcResponse.Failure(request.Id, exception.Code, exception.Message);
        }
        catch (WorkerException exception)
        {
            return RpcResponse.Failure(request.Id, exception.Code, exception.Message);
        }
        catch (OperationCanceledException)
        {
            return RpcResponse.Failure(
                request.Id,
                ErrorCodes.Cancelled,
                DesktopText.Get("TiaReadCancelled")
            );
        }
        catch (InvalidDataException exception)
        {
            return RpcResponse.Failure(request.Id, ErrorCodes.InternalError, exception.Message);
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
        {
            return RpcResponse.Failure(
                request.Id,
                ErrorCodes.InternalError,
                DesktopText.Format("TiaExportWriteFailed", exception.Message)
            );
        }
    }

    private static JsonElement RequireParams(JsonElement? value) =>
        value ?? throw Invalid(DesktopText.Get("TiaParametersRequired"));

    private static int RequireProcessId(JsonElement parameters) =>
        parameters.TryGetProperty("processId", out var element)
        && element.ValueKind == JsonValueKind.Number
        && element.TryGetInt32(out var processId)
        && processId > 0
            ? processId
            : throw Invalid(DesktopText.Get("TiaProcessIdRequired"));

    private static string RequireString(JsonElement parameters, string key) =>
        parameters.TryGetProperty(key, out var element)
        && element.ValueKind == JsonValueKind.String
        && element.GetString() is { Length: > 0 } value
            ? value
            : throw Invalid(DesktopText.Format("RequestNeedsString", key));

    private static bool RequireBoolean(JsonElement parameters, string key) =>
        parameters.TryGetProperty(key, out var element)
            ? element.ValueKind switch
            {
                JsonValueKind.True => true,
                JsonValueKind.False => false,
                _ => throw Invalid(DesktopText.Format("TiaOptionNeedsBoolean", key)),
            }
            : throw Invalid(DesktopText.Format("TiaRequestNeedsParameter", key));

    private static string[] RequireNames(JsonElement parameters, string key)
    {
        if (
            !parameters.TryGetProperty(key, out var values)
            || values.ValueKind != JsonValueKind.Array
        )
        {
            throw Invalid(DesktopText.Format("TiaRequestNeedsList", key));
        }
        return values
            .EnumerateArray()
            .Select(value =>
                value.ValueKind == JsonValueKind.String && value.GetString() is { Length: > 0 } name
                    ? name
                    : throw Invalid(DesktopText.Format("TiaNamesMustBeNonEmpty", key))
            )
            .ToArray();
    }

    private static ProtocolException Invalid(string message) =>
        new(ErrorCodes.InvalidRequest, message);

    private static WorkerRemoteException LostAttachment() =>
        new(ErrorCodes.SessionLost, DesktopText.Get("TiaAttachmentLost"));

    /// <summary>
    /// Posts each worker step to the UI as a progress message of the request, on the caller's thread, so the
    /// steps keep their order and all arrive before the response.
    /// </summary>
    private sealed class PostedProgress(string requestId, Action<string>? post)
        : IProgress<WorkerProgress>
    {
        public void Report(WorkerProgress value) =>
            post?.Invoke(ProtocolJson.SerializeProgressLine(requestId, value));
    }
}
