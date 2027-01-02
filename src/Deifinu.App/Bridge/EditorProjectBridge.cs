using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Editor;
using Deifinu.Core.Hosting;
using Deifinu.Core.Vci.ImportPlanning;

namespace Deifinu.App.Bridge;

public sealed record EditorDesktopOptions(
    Func<string?> PickProject,
    Func<string?> PickNewProject,
    Func<string?> PickInput,
    Func<string?>? PickImportTarget = null,
    Action<EditorImportReview>? ShowImportReview = null,
    Func<string?>? PickApprovedHandoff = null,
    Func<string?>? PickComparisonExport = null,
    Func<string?, Task<string?>>? VerifyDirectImportScreen = null
)
{
    internal TimeSpan LiveBatchTimeout { get; init; } = TimeSpan.FromSeconds(35);
    internal TimeSpan IntakeTimeout { get; init; } = TimeSpan.FromMinutes(2);
}

public sealed record EditorImportReview(
    VciImportPlan Plan,
    Action<IReadOnlySet<string>, string> Approve,
    string? LiveTarget = null,
    Func<IReadOnlySet<string>, string, Task<string>>? ImportDirectly = null
);

/// <summary>Exposes only files in the native-picked editable project to the bundled viewer.</summary>
internal sealed partial class EditorProjectBridge : IDisposable
{
    public const string OpenMethod = "host.editor.open";
    public const string CreateMethod = "host.editor.create";
    public const string ReadMethod = "host.editor.read";
    public const string SaveMethod = "host.editor.save";

    private readonly object _gate = new();
    private Session? _session;

    private readonly EditorDesktopOptions _options;
    private readonly TemporaryWorkspaceStore _workspaces;

    public EditorProjectBridge(EditorDesktopOptions options, TemporaryWorkspaceStore workspaces, Action<string>? postLive = null)
    {
        _options = options;
        _workspaces = workspaces;
        _postLive = postLive;
    }

    public static bool Handles(string method) =>
        method is OpenMethod or CreateMethod or ReadMethod or SaveMethod
        || method is ReadIntakeMethod or PublishIntakeMethod or CancelIntakeMethod
        || method is ReloadMethod or AcceptReloadMethod or CloseMethod
        || method is SetLiveLinkMethod or LiveLinkResultMethod
        || IsImportPlanMethod(method)
        || method is PickImportComparisonMethod or ReadImportComparisonMethod;

    public RpcResponse Handle(
        RpcRequest request,
        Func<Action?> reserveBatch,
        Action<Guid> trackIntake,
        TiaLiveBridge? tia = null
    )
    {
        try
        {
            return RpcResponse.Success(
                request.Id,
                request.Method switch
                {
                    OpenMethod => new { Project = Open(request) },
                    CreateMethod => Create(request, trackIntake),
                    ReadIntakeMethod => ReadIntake(request, trackIntake),
                    PublishIntakeMethod => new { Project = PublishIntake(request) },
                    CancelIntakeMethod => CancelIntake(request),
                    ReadMethod => Read(request),
                    SaveMethod => new { Project = Save(request) },
                    ReloadMethod => new { Project = Reload(request) },
                    AcceptReloadMethod => new { Project = AcceptReload(request) },
                    CloseMethod => Close(request),
                    SetLiveLinkMethod => SetLiveLink(request, reserveBatch),
                    LiveLinkResultMethod => CompleteLiveBatch(request),
                    PickImportTargetMethod => new { Target = PickImportTarget(request) },
                    ReviewImportMethod => new { Handoff = ReviewImport(request) },
                    PickDirectImportTargetMethod => new { Target = PickDirectImportTarget(request, tia) },
                    ReviewDirectImportMethod => new { Direct = ReviewDirectImport(request, tia) },
                    PickImportComparisonMethod => new
                    {
                        Comparison = PickImportComparison(request),
                    },
                    ReadImportComparisonMethod => ReadImportComparison(request),
                    _ => throw new ProtocolException(
                        ErrorCodes.UnknownMethod,
                        "Unknown project method."
                    ),
                }
            );
        }
        catch (ProtocolException exception)
        {
            return RpcResponse.Failure(request.Id, exception.Code, exception.Message);
        }
        catch (EditorProjectException exception)
        {
            return RpcResponse.Failure(request.Id, exception.Code, exception.Message);
        }
        catch (Exception exception) when (EditorProjectPaths.IsFileError(exception))
        {
            return RpcResponse.Failure(request.Id, "editor_project_error", exception.Message);
        }
    }

    private object? Open(RpcRequest request)
    {
        if (request.Params is not null)
        {
            throw Invalid("Opening a project uses the native folder picker.");
        }

        DiscardIntake();
        var path = _options.PickProject();
        return path is null ? null : Publish(EditorProjectSnapshot.Open(path));
    }

    private object Create(RpcRequest request, Action<Guid> trackIntake)
    {
        DiscardIntake();
        var cancelled = new { Project = (object?)null };
        string? input = null;
        if (request.Params is not null)
        {
            var parameters = Parameters(request);
            if (
                !parameters.TryGetProperty("fromBundle", out var fromBundle)
                || fromBundle.ValueKind is not (JsonValueKind.True or JsonValueKind.False)
            )
            {
                throw Invalid("Select whether to start from an existing bundle.");
            }
            if (fromBundle.GetBoolean())
            {
                if (!parameters.TryGetProperty("workspaceIntake", out var intake)
                    || intake.ValueKind != JsonValueKind.True)
                    throw Invalid("Creating an editable project from a bundle requires the workspace planner.");
                input = _options.PickInput();
                if (input is null)
                {
                    return cancelled;
                }
            }
        }

        var path = _options.PickNewProject();
        if (path is null)
        {
            return cancelled;
        }
        if (_workspaces.IsInternalDestination(path))
        {
            throw Invalid("Choose a project folder outside Deifinu's temporary workspace.");
        }

        if (input is not null)
            return PrepareIntake(path, input, trackIntake);

        EditorProject.Create(path, null);
        return new { Project = Publish(EditorProjectSnapshot.Open(path)) };
    }

    private object Read(RpcRequest request)
    {
        var parameters = Parameters(request);
        var path = RequireString(parameters, "path");
        var version = RequireString(parameters, "version");
        Session session;
        lock (_gate)
        {
            session = RequireSession(parameters, allowRefresh: true);
        }
        return new { Base64 = Convert.ToBase64String(session.Snapshot.Read(path, version)) };
    }

    private object Save(RpcRequest request)
    {
        var parameters = Parameters(request);
        var changes = ReadChanges(parameters);
        lock (_gate)
        {
            var current = RequireSession(parameters);
            var saved = current with
            {
                Id = Guid.NewGuid(),
                Snapshot = current.Snapshot.Save(changes),
            };
            _session = saved;
            DiscardIntake();
            _refreshCandidate = null;
            _importTarget = null;
            return Describe(saved);
        }
    }

    private static Dictionary<string, byte[]?> ReadChanges(
        JsonElement parameters,
        IReadOnlySet<string>? intakeSources = null
    )
    {
        if (
            !parameters.TryGetProperty("changes", out var input)
            || input.ValueKind != JsonValueKind.Array
        )
        {
            throw Invalid("A save needs a list of changed project files.");
        }

        var files = new Dictionary<string, byte[]?>(StringComparer.Ordinal);
        var paths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var remaining = 64 * 1024 * 1024;
        foreach (var item in input.EnumerateArray())
        {
            var path = RequireString(item, "path");
            if (!paths.Add(path) || !item.TryGetProperty("base64", out var content))
            {
                throw Invalid(
                    "Each changed file needs a distinct path and its replacement content."
                );
            }
            if (intakeSources is not null && (!intakeSources.Contains(path) || content.ValueKind == JsonValueKind.Null))
                throw Invalid("Only listed screen sources can be replaced during project creation.");
            if (content.ValueKind == JsonValueKind.Null)
            {
                files.Add(path, null);
                continue;
            }
            var limit = Math.Min(remaining, EditorProjectSnapshot.MaximumFileSize);
            if (
                content.ValueKind != JsonValueKind.String
                || content.GetString()!.Length > (limit + 2) / 3 * 4
                || !content.TryGetBytesFromBase64(out var bytes)
                || bytes.Length > limit
            )
            {
                throw Invalid(
                    $"'{path}' needs base64 content within the 32 MiB file limit."
                    + (intakeSources is null ? "" : " The project creation batch is limited to 64 MiB.")
                );
            }
            if (intakeSources is not null) remaining -= bytes.Length;
            files.Add(path, bytes);
        }

        return files;
    }

    private object Publish(EditorProjectSnapshot snapshot)
    {
        var key = Convert.ToHexString(
            SHA256.HashData(Encoding.UTF8.GetBytes(snapshot.Root.ToUpperInvariant()))
        );
        var session = new Session(Guid.NewGuid(), key, snapshot);
        lock (_gate)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            var watch = new ProjectWatch(snapshot.Root);
            StopLiveLink();
            _watch?.Dispose();
            _watch = watch;
            // Check once after installing the watch to cover writes between capture and setup.
            _checkedRevision = -1;
            _refreshCandidate = null;
            _session = session;
            _importTarget = null;
            return Describe(session);
        }
    }

    private Session RequireSession(JsonElement parameters, bool allowRefresh = false)
    {
        if (Guid.TryParse(RequireString(parameters, "sessionId"), out var requested))
        {
            if (_session is { } session && requested == session.Id)
                return session;
            if (allowRefresh && _refreshCandidate is { } refresh && requested == refresh.Id)
                return refresh;
        }
        throw new EditorProjectException(
            "editor_session_unavailable",
            "Open the project folder again to continue editing."
        );
    }

    private static object Describe(Session session) =>
        new
        {
            SessionId = session.Id,
            session.RecoveryKey,
            session.Snapshot.Name,
            session.Snapshot.Files,
        };

    private static JsonElement Parameters(RpcRequest request) =>
        request.Params is { ValueKind: JsonValueKind.Object } parameters
            ? parameters
            : throw Invalid("Expected project request parameters.");

    private static string RequireString(JsonElement parameters, string key) =>
        parameters.ValueKind == JsonValueKind.Object
        && parameters.TryGetProperty(key, out var value)
        && value.ValueKind == JsonValueKind.String
        && value.GetString() is { Length: > 0 } text
            ? text
            : throw Invalid($"The project request needs '{key}'.");

    private static ProtocolException Invalid(string message) =>
        new(ErrorCodes.InvalidRequest, message);

    private sealed record Session(Guid Id, string RecoveryKey, EditorProjectSnapshot Snapshot);
}
