using System.IO;
using System.Text.Json;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Vci;

namespace Deifinu.App.Bridge;

/// <summary>Opens one native-picked workspace and serves generated viewer JSON to the app origin.</summary>
internal sealed class VciSessionBridge(Func<string?> pickFolder) : IDisposable
{
    private readonly object _gate = new();
    private int _picking;
    private bool _disposed;
    private DirectoryInfo? _temporaryRoot;
    private Guid _workspaceId;
    private VciSessionDocument? _workspace;
    private Guid _sessionId;
    private VciSessionBundle? _session;

    public RpcResponse PickWorkspace(RpcRequest request) =>
        Respond(request, () =>
        {
            if (request.Params is not null)
            {
                throw Invalid("The VCI folder must be selected in the desktop picker.");
            }
            if (Interlocked.Exchange(ref _picking, 1) != 0)
            {
                throw Invalid("A VCI folder selection is already open.");
            }

            try
            {
                // The callback invokes a native dialog on the UI thread. Keep it outside the lock.
                var folder = pickFolder();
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
            }
            finally
            {
                Interlocked.Exchange(ref _picking, 0);
            }
        });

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
                var session = workspace.Write(output, selection.Selected, selection.Excluded);
                ClearSession();
                _session = session;
                _sessionId = sessionId;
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
                if (!IsViewerJson(path) || !session.Entries.Contains(path, StringComparer.Ordinal))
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

    public void Dispose()
    {
        lock (_gate)
        {
            _disposed = true;
            _workspace = null;
            _session = null;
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

    private static bool IsViewerJson(string path) =>
        path == "bundle.json"
        || (path.StartsWith("screens/", StringComparison.Ordinal)
            && path.EndsWith(".json", StringComparison.Ordinal));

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
        catch (ArgumentException)
        {
            return RpcResponse.Failure(request.Id, ErrorCodes.InvalidRequest, "The VCI session selection is invalid.");
        }
        catch (Exception exception) when (
            exception is IOException or UnauthorizedAccessException or InvalidOperationException or InvalidDataException
        )
        {
            return RpcResponse.Failure(
                request.Id,
                ErrorCodes.InternalError,
                "The VCI workspace or session could not be opened."
            );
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
