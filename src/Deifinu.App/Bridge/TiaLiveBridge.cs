using System.IO;
using System.Text.Json;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Core.Vci;
using Deifinu.Core.Worker;

namespace Deifinu.App.Bridge;

/// <summary>
/// "Read from TIA": attaches to a running TIA Portal through the worker, lists a device's screens, and exports
/// the chosen ones into a host-owned VCI workspace that opens like a picked folder. The UI never passes a path:
/// the project comes from the attach, the workspace folder from the host.
/// </summary>
internal sealed class TiaLiveBridge(
    IWorkerConnectionFactory workers,
    VciSessionBridge vci,
    Action<string>? post
) : IDisposable
{
    private readonly WorkerClient _client = new(workers);
    private readonly object _gate = new();
    private SessionAttachResult? _attached;
    private CancellationTokenSource? _reading;
    private DirectoryInfo? _liveRoot;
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
                _attached = attached;
            }
            return attached;
        });

    public RpcResponse ListScreens(RpcRequest request) => Respond(request, () =>
        {
            var device = RequireString(RequireParams(request.Params), "device");
            var attached = Attached();
            var screens = Wait(
                LiveTia.ListScreensAsync(_client, attached.ProcessId, attached.ProjectPath, device)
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

            var attached = Attached();
            var known = attached.Devices.FirstOrDefault(candidate =>
                candidate.DeviceName == device || candidate.SoftwareName == device
            );
            using var reading = StartReading();
            var root = Directory.CreateTempSubdirectory("deifinu-tia-");
            try
            {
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
                        ),
                        Path.Combine(root.FullName, "workspace"),
                        new PostedProgress(request.Id, post),
                        reading.Token
                    )
                );
                if (export.NotFound.Count > 0)
                {
                    throw new WorkerRemoteException(
                        ErrorCodes.TargetNotFound,
                        $"{export.DeviceName} has no screen named: {string.Join(", ", export.NotFound)}."
                    );
                }

                var document = VciSessionDocument.Read(export.WorkspacePath);
                var compiled = LiveTia.CompiledFolder(attached.ProjectPath);
                var workspace = vci.OpenHostWorkspace(document, compiled);
                KeepLiveRoot(root);
                root = null;
                var chosen = screens.ToHashSet(StringComparer.Ordinal);
                return new
                {
                    Workspace = workspace,
                    CompiledFolder = compiled,
                    Selected = document
                        .Screens.Where(screen => all || chosen.Contains(screen.Name))
                        .Select(screen => screen.Path),
                    export.DeviceName,
                    export.SoftwareName,
                    export.ExportedScreens,
                    Warnings = attached.Warnings.Union(export.Warnings),
                };
            }
            finally
            {
                if (root is not null)
                {
                    TryDelete(root);
                }
                StopReading(reading);
            }
        });

    public RpcResponse CancelRead(RpcRequest request) => Respond(request, () =>
        {
            if (request.Params is not null)
            {
                throw Invalid("This desktop request does not accept parameters.");
            }
            lock (_gate)
            {
                if (_reading is not { } reading)
                {
                    return new { Cancelled = false };
                }
                reading.Cancel();
                return new { Cancelled = true };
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
            _reading?.Cancel();
            if (_liveRoot is { } root)
            {
                TryDelete(root);
                _liveRoot = null;
            }
        }
        _client.Dispose();
    }

    private SessionAttachResult Attached()
    {
        lock (_gate)
        {
            return _attached ?? throw Invalid("Attach to a TIA Portal first.");
        }
    }

    private CancellationTokenSource StartReading()
    {
        lock (_gate)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            if (_reading is not null)
            {
                throw Invalid("A read from TIA Portal is already running.");
            }
            _reading = new CancellationTokenSource();
            return _reading;
        }
    }

    private void StopReading(CancellationTokenSource reading)
    {
        lock (_gate)
        {
            if (ReferenceEquals(_reading, reading))
            {
                _reading = null;
            }
        }
    }

    /// <summary>The new export is the open workspace now; the previous one is no longer needed.</summary>
    private void KeepLiveRoot(DirectoryInfo root)
    {
        lock (_gate)
        {
            if (_liveRoot is { } previous)
            {
                TryDelete(previous);
            }
            _liveRoot = root;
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
