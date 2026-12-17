using System.IO;
using System.Text.Json;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Core.Hosting;
using Deifinu.Core.Vci;
using Deifinu.Core.Worker;

namespace Deifinu.App.Bridge;

/// <summary>
/// "Read from TIA": attaches to a running TIA Portal through the worker, lists a device's screens, and exports
/// the chosen ones into a host-owned VCI workspace that opens like a picked folder; it can also compile a device.
/// The UI never passes a path: the project comes from the attach, the workspace folder from the host.
/// </summary>
internal sealed class TiaLiveBridge(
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
    private ReadOperation? _reading;
    private bool _compiling;
    private bool _disposed;

    public RpcResponse ListPortals(RpcRequest request) =>
        Respond(request, () => Wait(_client.ListPortalsAsync()));

    public RpcResponse Attach(RpcRequest request) => Respond(request, () =>
        {
            var processId = RequireProcessId(RequireParams(request.Params));
            var projectPath = Wait(LiveTia.OpenProjectAsync(_client, processId));
            var attached = Wait(LiveTia.AttachAsync(_client, processId, projectPath));
            lock (_gate)
            {
                ObjectDisposedException.ThrowIf(_disposed, this);
                var attachment = Guid.NewGuid();
                vci.ChangeLiveAttachment(attachment);
                _attached = attached;
                _attachment = attachment;
            }
            return attached;
        });

    public RpcResponse ListScreens(RpcRequest request) => Respond(request, () =>
        {
            var device = RequireString(RequireParams(request.Params), "device");
            var (attached, _) = Attached();
            var screens = Wait(
                LiveTia.ListScreensAsync(
                    _client,
                    attached.ProcessId,
                    attached.ProjectPath,
                    device,
                    workspaces: _workspaces
                )
            );
            return new { Screens = screens };
        });

    public RpcResponse Read(RpcRequest request) => Respond(request, () =>
        {
            var parameters = RequireParams(request.Params);
            var device = RequireString(parameters, "device");
            var all = RequireBoolean(parameters, "allScreens");
            var screens = all ? [] : RequireNames(parameters, "screens");
            if (!all && screens.Length == 0)
            {
                throw Invalid("Choose at least one screen, or the whole device.");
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
                    export.AvailableScreens.Select(screen => screen.Name).ToArray()
                );
                var workspace = PublishWorkspace(
                    document,
                    new(attachment, attached.ProjectPath, export.DeviceName, export.SoftwareName),
                    owned,
                    reading.Token
                );
                owned = null;
                var chosen = export.ConfirmedRoots.ToHashSet(StringComparer.Ordinal);
                return new
                {
                    Workspace = workspace,
                    CompiledFolder = (string?)null,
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
        });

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
    public RpcResponse Compile(RpcRequest request) => Respond(request, () =>
        {
            var parameters = RequireParams(request.Params);
            var device = RequireString(parameters, "device");
            var save = RequireBoolean(parameters, "save");
            var (attached, _) = Attached();
            lock (_gate)
            {
                ObjectDisposedException.ThrowIf(_disposed, this);
                RequireIdle();
                _compiling = true;
            }
            try
            {
                return Wait(
                    LiveTia.CompileAsync(
                        _client,
                        attached.ProcessId,
                        attached.ProjectPath,
                        device,
                        save,
                        new PostedProgress(request.Id, post)
                    )
                );
            }
            finally
            {
                lock (_gate)
                {
                    _compiling = false;
                }
            }
        });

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
            return (_attached ?? throw Invalid("Attach to a TIA Portal first."), _attachment);
        }
    }

    private CancellationTokenSource StartReading(string requestId)
    {
        lock (_gate)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            RequireIdle();
            var cancellation = new CancellationTokenSource();
            _reading = new(requestId, cancellation);
            return cancellation;
        }
    }

    /// <summary>One TIA Portal operation at a time. Call under the gate.</summary>
    private void RequireIdle()
    {
        if (_reading is not null)
        {
            throw Invalid("A read from TIA Portal is already running.");
        }
        if (_compiling)
        {
            throw Invalid("A compile is running in TIA Portal; wait until it ends.");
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
                    "The attached TIA project changed during the read."
                );
            }
            workspace = vci.OpenHostWorkspace(document, target, owned);
            _reading = null;
        }
        return workspace;
    }

    private sealed record ReadOperation(string RequestId, CancellationTokenSource Cancellation);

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

    private static RpcResponse Respond(RpcRequest request, Func<object> action)
    {
        try
        {
            return RpcResponse.Success(request.Id, action());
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
                "Reading from TIA Portal was cancelled."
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
                "The export from TIA Portal could not be written: " + exception.Message
            );
        }
    }

    private static JsonElement RequireParams(JsonElement? value) =>
        value ?? throw Invalid("The TIA Portal request needs parameters.");

    private static int RequireProcessId(JsonElement parameters) =>
        parameters.TryGetProperty("processId", out var element)
        && element.ValueKind == JsonValueKind.Number
        && element.TryGetInt32(out var processId)
        && processId > 0
            ? processId
            : throw Invalid("The request needs a TIA Portal processId.");

    private static string RequireString(JsonElement parameters, string key) =>
        parameters.TryGetProperty(key, out var element)
        && element.ValueKind == JsonValueKind.String
        && element.GetString() is { Length: > 0 } value
            ? value
            : throw Invalid($"The request needs a string {key}.");

    private static bool RequireBoolean(JsonElement parameters, string key) =>
        parameters.TryGetProperty(key, out var element)
            ? element.ValueKind switch
            {
                JsonValueKind.True => true,
                JsonValueKind.False => false,
                _ => throw Invalid($"The {key} option needs a Boolean value."),
            }
            : throw Invalid($"The request needs {key}.");

    private static string[] RequireNames(JsonElement parameters, string key)
    {
        if (
            !parameters.TryGetProperty(key, out var values)
            || values.ValueKind != JsonValueKind.Array
        )
        {
            throw Invalid($"The request needs a list of {key}.");
        }
        return values
            .EnumerateArray()
            .Select(value =>
                value.ValueKind == JsonValueKind.String && value.GetString() is { Length: > 0 } name
                    ? name
                    : throw Invalid($"The {key} must be non-empty names.")
            )
            .ToArray();
    }

    private static ProtocolException Invalid(string message) =>
        new(ErrorCodes.InvalidRequest, message);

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
