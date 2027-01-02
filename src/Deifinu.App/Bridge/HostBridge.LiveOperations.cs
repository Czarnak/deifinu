using System.Text.Json;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.HostMessages;

namespace Deifinu.App.Bridge;

public sealed partial class HostBridge
{
    internal const string ResultDisplayedMethod = "host.tia.resultDisplayed";
    private bool _closeReserved;
    private int _document;
    private ulong? _navigation;
    private WebDelivery? _pendingLive;

    // The local pipe enters outside RPC dispatch. Keep its owning WebView document and
    // workspace available until the result arrives, the deadline expires or the link closes.
    private Action? ReserveEditorBatch(int document)
    {
        lock (_workspaceGate)
        {
            if (_disposed || _closeReserved || _restartReserved || _navigation.HasValue ||
                    document != _document || _workspaceMethod is not null || _editorBatchPending)
                return null;
            _editorBatchPending = true;
            return () =>
            {
                lock (_workspaceGate) _editorBatchPending = false;
            };
        }
    }

    // Called after any modal close prompt. The dispatcher can receive messages while it is open.
    internal HostRestartBlocker TryReserveClose(EditorChangeState reviewed)
    {
        lock (_workspaceGate)
        {
            if (_disposed || _closeReserved) return HostRestartBlocker.HostClosed;
            if (_restartReserved) return HostRestartBlocker.RestartInProgress;
            if (_pendingLive is not null) return HostRestartBlocker.TiaOperation;
            if (_editorBatchPending || _workspaceMethod == EditorProjectBridge.PublishIntakeMethod)
                return HostRestartBlocker.HostOperation;
            if (_editorChanges.Unsaved && _editorChanges != reviewed)
                return HostRestartBlocker.EditorUnsaved;
            _closeReserved = true;
        }
        // The editor can enter _workspaceGate while holding its own lock. Never invert that order.
        _editor?.DiscardIntake();
        return HostRestartBlocker.None;
    }

    internal HostRestartBlocker TryNavigate(ulong navigationId)
    {
        lock (_workspaceGate)
        {
            if (_disposed || _closeReserved) return HostRestartBlocker.HostClosed;
            if (_restartReserved) return HostRestartBlocker.RestartInProgress;
            if (_pendingLive is not null) return HostRestartBlocker.TiaOperation;
            if (_editorBatchPending || _workspaceMethod == EditorProjectBridge.PublishIntakeMethod)
                return HostRestartBlocker.HostOperation;
            if (_editorChanges.Unsaved) return HostRestartBlocker.EditorUnsaved;
            // Invalidate queued requests received in the document we are leaving.
            _document++;
            _navigation = navigationId;
        }
        _editor?.DiscardIntake();
        return HostRestartBlocker.None;
    }

    internal void NavigationCompleted(ulong navigationId)
    {
        lock (_workspaceGate)
        {
            if (_navigation == navigationId) _navigation = null;
        }
    }

    private sealed class WebDelivery(int document, bool navigating = false)
    {
        internal int Document { get; } = document;
        internal bool Navigating { get; } = navigating;
        internal Guid? IntakeId { get; set; }
        internal bool PublishingIntake => Method == EditorProjectBridge.PublishIntakeMethod;
        internal string? Method { get; set; }
        internal string? Id { get; set; }
        internal TaskCompletionSource? Displayed { get; set; }
    }

    // Called under _workspaceGate. Only a React commit for this specific reply can finish it.
    private RpcResponse ConfirmDisplay(RpcRequest request)
    {
        if (request.Params is not { ValueKind: JsonValueKind.Object } fields ||
            !fields.TryGetProperty("requestId", out var id) || id.ValueKind != JsonValueKind.String)
            return UnexpectedParameters(request);
        var confirmed = _pendingLive is { Displayed: { } displayed } live &&
            live.Id == id.GetString() && displayed.TrySetResult();
        return RpcResponse.Success(request.Id, new { confirmed });
    }

    // Enter on the dispatcher. Only dirty notifications need synchronous dispatch. The
    // continuation returns to the dispatcher to post the response or report a delivery failure.
    internal async Task HandleWebMessageAsync(
        string source,
        string message,
        Func<string, bool> postResponse,
        Action<string> reportUndelivered,
        TimeSpan? displayTimeout = null,
        Func<Func<string?>, Task<string?>>? dispatchAsync = null
    )
    {
        WebDelivery delivery;
        lock (_workspaceGate) delivery = new WebDelivery(_document, _navigation.HasValue);
        dispatchAsync ??= work => Task.Run(work);
        try
        {
            var response = IsEditorChangeReport(message)
                ? Handle(source, message, delivery)
                : await dispatchAsync(() => Handle(source, message, delivery));
            if (response is null) return;
            lock (_workspaceGate)
            {
                if (_disposed || _closeReserved || delivery.Document != _document) return;
                if (_pendingLive == delivery && delivery.Method == HostMethods.TiaCompile)
                    delivery.Displayed = new(TaskCreationOptions.RunContinuationsAsynchronously);
            }
            if (postResponse(response))
            {
                delivery.IntakeId = null;
                // Direct import reports the result in its native modal review before returning.
                if (delivery.Displayed is not { } displayed) return;
                try
                {
                    await displayed.Task.WaitAsync(displayTimeout ?? TimeSpan.FromSeconds(30));
                    return;
                }
                catch (TimeoutException) { }
            }
            if (delivery.Method is not null) reportUndelivered(UndeliveredResult(delivery.Method, response));
        }
        finally
        {
            if (delivery.IntakeId is { } id) _editor?.DiscardIntake(id);
            lock (_workspaceGate)
            {
                if (_pendingLive == delivery) _pendingLive = null;
                if (delivery.PublishingIntake) _workspaceMethod = null;
            }
        }
    }

    private static string UndeliveredResult(string method, string response)
    {
        if (method == EditorProjectBridge.PublishIntakeMethod)
            return DesktopText.Get("EditorIntakeDeliveryFailed");
        if (method == HostMethods.TiaRead)
            return DesktopText.Get("ReadDeliveryFailed");
        if (method == EditorProjectBridge.ReviewDirectImportMethod)
            return DesktopText.Get("DirectImportDeliveryFailed");
        var reply = ProtocolJson.ParseResponse(response);
        return DesktopText.Get(reply.Ok && reply.Result is { } result &&
            result.TryGetProperty("saved", out var saved) && saved.ValueKind == JsonValueKind.True
            ? "CompileSavedDeliveryFailed"
            : "CompileDeliveryFailed");
    }
}
