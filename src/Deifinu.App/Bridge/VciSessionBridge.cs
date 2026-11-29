using System.IO;
using System.Text.Json;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Faceplates;
using Deifinu.Core.Vci;

namespace Deifinu.App.Bridge;

/// <summary>Opens one native-picked workspace and serves generated viewer JSON to the app origin.</summary>
internal sealed class VciSessionBridge(Func<string?> pickFolder, VciDesktopOptions? options) : IDisposable
{
    private readonly object _gate = new();
    private readonly VciRegistrySelection _registry = new(options?.DefaultRegistryFile);
    private int _picking;
    private bool _disposed;
    private DirectoryInfo? _temporaryRoot;
    private Guid _workspaceId;
    private VciSessionDocument? _workspace;
    private Guid _sessionId;
    private VciSessionBundle? _session;
    private HashSet<string> _viewerPaths = new(StringComparer.Ordinal);

    public RpcResponse PickWorkspace(RpcRequest request) =>
        Respond(request, () =>
        {
            RequireNoParams(request);
            var folder = PickLocalPath(pickFolder);
            if (folder is null)
            {
                return new { Workspace = (object?)null };
            }

            var workspace = VciSessionDocument.Read(folder);
            lock (_gate)
            {
                ObjectDisposedException.ThrowIf(_disposed, this);
                ClearSession();
                _workspace = workspace;
                _workspaceId = Guid.NewGuid();
                return new
                {
                    Workspace = new { WorkspaceId = _workspaceId, workspace.Screens, workspace.Diagnostics },
                };
            }
        });

    public RpcResponse GetRegistry(RpcRequest request) =>
        Respond(request, () =>
        {
            RequireNoParams(request);
            lock (_gate)
            {
                return _registry.Snapshot();
            }
        });

    public RpcResponse PickRegistry(RpcRequest request) =>
        Respond(request, () =>
        {
            RequireNoParams(request);
            var directory = PickLocalPath(options?.PickRegistryFolder);
            lock (_gate)
            {
                if (directory is not null)
                {
                    _registry.Open(directory);
                }
                return _registry.Snapshot();
            }
        }, "The faceplate registry could not be opened.");

    public RpcResponse ImportCapture(RpcRequest request) =>
        Respond(request, () =>
        {
            var registryId = RequireId(RequireParams(request.Params), "registryId");
            lock (_gate)
            {
                _registry.Require(registryId);
            }
            var directory = PickLocalPath(options?.PickCaptureFolder);
            var capture = directory is null ? null : FaceplateCapture.Read(directory);
            lock (_gate)
            {
                var registry = _registry.Require(registryId);
                var result = capture is null ? null : registry.Import(capture);
                return new { Selection = _registry.Snapshot(), Import = result };
            }
        }, "The faceplate capture could not be imported.");

    public RpcResponse RememberRegistry(RpcRequest request) =>
        Respond(request, () =>
        {
            var registryId = RequireId(RequireParams(request.Params), "registryId");
            lock (_gate)
            {
                _registry.Remember(registryId);
                return _registry.Snapshot();
            }
        }, "The default registry setting could not be saved.");

    public RpcResponse ClearRegistry(RpcRequest request) =>
        Respond(request, () =>
        {
            var registryId = RequireId(RequireParams(request.Params), "registryId");
            lock (_gate)
            {
                _registry.Clear(registryId);
                return _registry.Snapshot();
            }
        });

    public RpcResponse ChooseFaceplateContent(RpcRequest request) =>
        Respond(request, () =>
        {
            var parameters = RequireParams(request.Params);
            var registryId = RequireId(parameters, "registryId");
            var containedType = RequireString(parameters, "containedType");
            var contentHash = RequireString(parameters, "contentHash");
            lock (_gate)
            {
                _registry.Require(registryId).Select(containedType, contentHash);
                return _registry.Snapshot();
            }
        }, "The faceplate definition preference could not be saved.");

    public RpcResponse Plan(RpcRequest request) =>
        Respond(request, () =>
        {
            var selection = ParseSelection(request.Params);
            lock (_gate)
            {
                return GetWorkspace(selection.WorkspaceId).Select(selection.Selected, selection.Excluded);
            }
        });

    public RpcResponse Build(RpcRequest request) =>
        Respond(request, () =>
        {
            var selection = ParseSelection(request.Params);
            lock (_gate)
            {
                var workspace = GetWorkspace(selection.WorkspaceId);
                _temporaryRoot ??= Directory.CreateTempSubdirectory("deifinu-vci-");
                var sessionId = Guid.NewGuid();
                var output = Path.Combine(_temporaryRoot.FullName, sessionId.ToString("N"));
                var session = workspace.Write(output, selection.Selected, selection.Excluded, _registry.Active);
                var viewerPaths = ViewerPaths(session);
                ClearSession();
                _session = session;
                _sessionId = sessionId;
                _viewerPaths = viewerPaths;
                return new { SessionId = sessionId, session.Entries };
            }
        });

    public RpcResponse ReadFile(RpcRequest request) =>
        Respond(request, () =>
        {
            var parameters = RequireParams(request.Params);
            var sessionId = RequireId(parameters, "sessionId");
            var path = RequireString(parameters, "path");
            lock (_gate)
            {
                if (_session is not { } session || sessionId != _sessionId)
                {
                    throw Invalid("The VCI session is no longer available.");
                }
                if (!_viewerPaths.Contains(path))
                {
                    throw Invalid("The requested file is not part of the VCI session view.");
                }

                var fullPath = Path.GetFullPath(path, session.DirectoryPath);
                var relative = Path.GetRelativePath(session.DirectoryPath, fullPath)
                    .Replace(Path.DirectorySeparatorChar, '/');
                if (!string.Equals(relative, path, StringComparison.Ordinal))
                {
                    throw Invalid("The VCI session file path is invalid.");
                }
                return new { Content = File.ReadAllText(fullPath) };
            }
        });

    public RpcResponse Export(RpcRequest request) =>
        Respond(request, () =>
        {
            var selection = ParseSelection(request.Params);
            lock (_gate)
            {
                if (GetWorkspace(selection.WorkspaceId).Select(selection.Selected, selection.Excluded).Screens.Count == 0)
                {
                    throw Invalid("Choose screens before exporting a bundle.");
                }
            }
            var output = PickLocalPath(options?.PickArchivePath);
            if (output is null)
            {
                return new { Archive = (object?)null };
            }
            if (File.Exists(output) || Directory.Exists(output))
            {
                throw Invalid("Choose a new .deifinu file. The destination already exists.");
            }

            lock (_gate)
            {
                var workspace = GetWorkspace(selection.WorkspaceId);
                var archive = VciBundleArchive.Write(outputArchive: output, document: workspace,
                    selected: selection.Selected, excluded: selection.Excluded, registry: _registry.Active);
                return new { Archive = new { FileName = Path.GetFileName(archive) } };
            }
        }, "The bundle could not be exported. Check the export folder and selected data.");

    public void Dispose()
    {
        lock (_gate)
        {
            _disposed = true;
            _workspace = null;
            _session = null;
            _viewerPaths.Clear();
            if (_temporaryRoot is { } root)
            {
                RemoveOwnedDirectory(root.FullName);
                _temporaryRoot = null;
            }
        }
    }

    private VciSessionDocument GetWorkspace(Guid workspaceId) =>
        _workspace is { } workspace && workspaceId == _workspaceId
            ? workspace
            : throw Invalid("The selected VCI workspace is no longer available.");

    private void ClearSession()
    {
        var previousSession = _session;
        _session = null;
        _sessionId = Guid.Empty;
        _viewerPaths.Clear();
        if (previousSession is not null)
        {
            RemoveOwnedDirectory(previousSession.DirectoryPath);
        }
    }

    private void RemoveOwnedDirectory(string directory)
    {
        if (_temporaryRoot is not { } root)
        {
            return;
        }

        // Own only this randomly generated root and direct session directories created under it.
        var target = Path.GetFullPath(directory);
        if (target != root.FullName && Path.GetDirectoryName(target) != root.FullName)
        {
            return;
        }
        try
        {
            Directory.Delete(target, recursive: true);
        }
        catch (IOException)
        {
            // Temporary session files may still be held open by another program.
        }
        catch (UnauthorizedAccessException)
        {
            // A cleanup failure must not lose the successfully generated session.
        }
    }

    private string? PickLocalPath(Func<string?>? picker)
    {
        if (picker is null)
        {
            throw Invalid("The desktop picker is unavailable.");
        }
        if (Interlocked.Exchange(ref _picking, 1) != 0)
        {
            throw Invalid("A desktop picker is already open.");
        }

        try
        {
            // The callback invokes a native dialog on the UI thread. Keep it outside the lock.
            return picker();
        }
        finally
        {
            Interlocked.Exchange(ref _picking, 0);
        }
    }

    private static HashSet<string> ViewerPaths(VciSessionBundle session)
    {
        const string manifestPath = "bundle.json";
        using var manifest = JsonDocument.Parse(File.ReadAllText(Path.Combine(session.DirectoryPath, manifestPath)));
        var contents = manifest.RootElement.GetProperty("contents");
        var paths = new HashSet<string>(StringComparer.Ordinal) { manifestPath };
        foreach (var screen in contents.GetProperty("screens").EnumerateArray())
        {
            if (screen.GetString() is { } path && path.StartsWith("screens/", StringComparison.Ordinal))
            {
                paths.Add(path);
            }
        }
        foreach (var faceplate in contents.GetProperty("faceplates").EnumerateArray())
        {
            if (faceplate.GetProperty("path").GetString() is { } path
                && path.StartsWith("faceplates/", StringComparison.Ordinal)
                && path.EndsWith("/definition.json", StringComparison.Ordinal))
            {
                paths.Add(path);
            }
        }
        if (contents.TryGetProperty("inventory", out var inventory) && inventory.GetString() == "reports/inventory.json")
        {
            paths.Add("reports/inventory.json");
        }

        paths.IntersectWith(session.Entries);
        return paths;
    }

    private static RpcResponse Respond(
        RpcRequest request,
        Func<object> action,
        string failureMessage = "The VCI workspace or session could not be opened."
    )
    {
        try
        {
            return RpcResponse.Success(request.Id, action());
        }
        catch (ProtocolException exception)
        {
            return RpcResponse.Failure(request.Id, exception.Code, exception.Message);
        }
        catch (ArgumentException)
        {
            return RpcResponse.Failure(request.Id, ErrorCodes.InvalidRequest, "The VCI session selection is invalid.");
        }
        catch (Exception exception) when (
            exception is IOException or UnauthorizedAccessException or InvalidOperationException or InvalidDataException
                or JsonException or KeyNotFoundException
        )
        {
            return RpcResponse.Failure(
                request.Id,
                ErrorCodes.InternalError,
                failureMessage
            );
        }
    }

    private static void RequireNoParams(RpcRequest request)
    {
        if (request.Params is not null)
        {
            throw Invalid("This desktop request does not accept parameters.");
        }
    }

    private static Selection ParseSelection(JsonElement? value)
    {
        var parameters = RequireParams(value);
        return new(
            RequireId(parameters, "workspaceId"),
            RequireStrings(parameters, "selected"),
            RequireStrings(parameters, "excluded")
        );
    }

    private static JsonElement RequireParams(JsonElement? value) =>
        value ?? throw Invalid("The VCI session request needs parameters.");

    private static Guid RequireId(JsonElement parameters, string key) =>
        Guid.TryParse(RequireString(parameters, key), out var id) && id != Guid.Empty
            ? id
            : throw Invalid($"The request needs a valid {key}.");

    private static string RequireString(JsonElement parameters, string key) =>
        parameters.TryGetProperty(key, out var element)
        && element.ValueKind == JsonValueKind.String
        && element.GetString() is { Length: > 0 } value
            ? value
            : throw Invalid($"The request needs a string {key}.");

    private static string[] RequireStrings(JsonElement parameters, string key)
    {
        if (!parameters.TryGetProperty(key, out var values) || values.ValueKind != JsonValueKind.Array)
        {
            throw Invalid($"The request needs a list of {key} screens.");
        }
        return values.EnumerateArray().Select(value =>
            value.ValueKind == JsonValueKind.String && value.GetString() is { Length: > 0 } path
                ? path
                : throw Invalid($"The {key} screens must have non-empty paths.")
        ).ToArray();
    }

    private static ProtocolException Invalid(string message) =>
        new(ErrorCodes.InvalidRequest, message);

    private sealed record Selection(Guid WorkspaceId, string[] Selected, string[] Excluded);
}
