using System.Text.Json;
using System.Threading;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Editor;

namespace Deifinu.App.Bridge;

internal sealed partial class EditorProjectBridge
{
    public const string SetLiveLinkMethod = "host.editor.setLiveLink";
    public const string LiveLinkResultMethod = "host.editor.liveLinkResult";
    private const string LiveBatchNotification = "host.editor.liveBatch";
    private static readonly JsonSerializerOptions LiveResultJson = new(JsonSerializerDefaults.Web);
    private readonly Action<string>? _postLive;
    private EditorLiveLinkServer? _liveLink;
    private bool _livePaused;
    private LiveBatch? _liveBatch;

    private object SetLiveLink(RpcRequest request, Func<Action?> reserveBatch)
    {
        var parameters = Parameters(request);
        var state = RequireString(parameters, "state");
        lock (_gate)
        {
            var session = RequireSession(parameters);
            if (_postLive is null)
                throw new EditorProjectException("live_link_unavailable", "Live edits require the desktop editor.");
            if (_liveBatch is not null)
                throw new EditorProjectException("editor_busy", "Wait for the current agent batch to finish.");

            switch (state)
            {
                case "off":
                    StopLiveLink();
                    break;
                case "on":
                    _liveLink ??= EditorLiveLinkServer.Start(session.Snapshot.Root,
                        (batch, stopping) => SendLiveBatchAsync(batch, stopping, reserveBatch));
                    _livePaused = false;
                    break;
                case "paused" when _liveLink is not null:
                    _livePaused = true;
                    break;
                default:
                    throw Invalid("Choose a supported live link state.");
            }
            return new { State = state };
        }
    }

    private object CompleteLiveBatch(RpcRequest request)
    {
        var parameters = Parameters(request);
        var id = RequireString(parameters, "id");
        lock (_gate)
        {
            if (_liveBatch is not { } batch || id != batch.Id || DateTimeOffset.UtcNow >= batch.ExpiresAt
                || !Guid.TryParse(RequireString(parameters, "sessionId"), out var sessionId) || sessionId != batch.SessionId)
                throw ExpiredBatch();

            if (!parameters.TryGetProperty("result", out var payload) || payload.ValueKind != JsonValueKind.Object)
                throw Invalid("The live edit needs a result.");
            try
            {
                var result = payload.Deserialize<EditorLiveLinkResult>(LiveResultJson);
                if (result?.Changed is null || result.Diagnostics is null)
                    throw Invalid("The live edit result is incomplete.");
                if (!batch.Completion.TrySetResult(result)) throw ExpiredBatch();
                return new { Accepted = true };
            }
            catch (JsonException)
            {
                throw Invalid("The live edit result is invalid.");
            }
        }
    }

    private async Task<EditorLiveLinkResult> SendLiveBatchAsync(
        EditorLiveLinkRequest request,
        CancellationToken stopping,
        Func<Action?> reserveBatch
    )
    {
        LiveBatch batch;
        Action<string> post;
        Action release;
        lock (_gate)
        {
            if (stopping.IsCancellationRequested || _liveLink is null || _session is not { } current || _postLive is null)
                return EditorLiveLinkResult.Failure("live_link_unavailable", "The editor's live link is closed.");
            if (_livePaused)
                return EditorLiveLinkResult.Failure("live_link_paused", "The editor's live link is paused.");
            if (_refreshCandidate is not null || _liveBatch is not null || reserveBatch() is not { } endBatch)
                return EditorLiveLinkResult.Failure("editor_busy", "Wait for the editor to finish reloading or applying edits.");

            release = endBatch;
            batch = new(Guid.NewGuid().ToString("N"), current.Id, DateTimeOffset.UtcNow.Add(_options.LiveBatchTimeout),
                new(TaskCreationOptions.RunContinuationsAsynchronously));
            _liveBatch = batch;
            post = _postLive;
        }

        try
        {
            // A timeout and a reply must settle the same completion exactly once.
            using var timer = new Timer(_ => batch.Completion.TrySetResult(EditorLiveLinkResult.Failure(
                "live_link_result_unknown", "The editor did not return a result. Check the app before sending another batch."
            )), null, _options.LiveBatchTimeout, Timeout.InfiniteTimeSpan);
            post(ProtocolJson.Serialize(new
            {
                method = LiveBatchNotification,
                @params = new
                {
                    batch.Id,
                    batch.SessionId,
                    request.Batch,
                    request.DryRun,
                    expiresAt = batch.ExpiresAt.ToUnixTimeMilliseconds(),
                },
            }));
            return await batch.Completion.Task.WaitAsync(stopping).ConfigureAwait(false);
        }
        finally
        {
            lock (_gate)
            {
                if (_liveBatch == batch) _liveBatch = null;
            }
            release();
        }
    }

    private void StopLiveLink()
    {
        _liveLink?.Dispose();
        _liveLink = null;
        _livePaused = false;
        _liveBatch = null;
    }

    private static EditorProjectException ExpiredBatch() =>
        new("live_request_expired", "That live edit request is no longer active.");

    private sealed record LiveBatch(
        string Id, Guid SessionId, DateTimeOffset ExpiresAt, TaskCompletionSource<EditorLiveLinkResult> Completion
    );
}
