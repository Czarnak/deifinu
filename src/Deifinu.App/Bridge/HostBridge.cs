using System.IO;
using System.Text.Json;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Hosting;
using Deifinu.Core.HostMessages;
using Deifinu.Core.Logging;
using Deifinu.Core.Worker;

namespace Deifinu.App.Bridge;

internal enum HostRestartBlocker
{
    None,
    HostClosed,
    RestartInProgress,
    HostOperation,
    EditorUnsaved,
    TiaOperation,
    TiaAttached,
    WorkerActive,
}

/// <summary>Answers the web messages of the UI. Same envelope as the worker protocol.</summary>
public sealed partial class HostBridge(
    string appVersion,
    Func<DoctorResult> runDoctor,
    Func<string?>? pickVciWorkspace = null,
    VciDesktopOptions? vciOptions = null,
    IWorkerConnectionFactory? workers = null,
    Action<string>? post = null,
    Func<DirectoryInfo>? createLiveWorkspace = null,
    LocalDiagnosticLog? log = null,
    DiagnosticsBridge? diagnostics = null,
    TemporaryWorkspaceStore? workspaces = null,
    Func<bool>? openOfflineHelp = null,
    EditorDesktopOptions? editorOptions = null,
    Action<bool>? setViewerTheme = null
) : IDisposable
{
    internal const string CheckTiaIntegrationMethod = "host.readiness.checkTia";
    internal const string CancelTiaIntegrationMethod = "host.readiness.cancelTia";
    internal const string OfflineHelpMethod = "host.help.offline";
    internal const string EditorDirtyMethod = "host.editor.dirty";
    private const int PendingTiaCancellationsLimit = 16;

    private readonly VciSessionBridge? _vci = pickVciWorkspace is null
        ? null
        : new VciSessionBridge(pickVciWorkspace, vciOptions, workspaces);

    private readonly EditorProjectBridge? _editor = editorOptions is null
        ? null
        : new EditorProjectBridge(editorOptions, workspaces ?? TemporaryWorkspaceStore.Default, post);

    private readonly object _workspaceGate = new();
    private readonly Queue<string> _pendingTiaCancellations = new();
    private TiaLiveBridge? _tia;
    private TiaReadinessOperation? _tiaReadiness;
    private string? _workspaceMethod;
    private bool _editorBatchPending;
    private int _activeHostRequests;
    private int _activeTiaRequests;
    private bool _restartReserved;
    private EditorChangeState _editorChanges = new(false, []);
    private bool _disposed;

    internal bool HasUnsavedEditorChanges => EditorChanges.Unsaved;

    internal static bool IsEditorChangeReport(string message)
    {
        // WebView2Transport posts { id, method, params }. Avoid parsing large file payloads
        // on the dispatcher, and never select a method from a match in the payload alone.
        if (!message.AsSpan(0, Math.Min(message.Length, 256)).Contains(EditorDirtyMethod, StringComparison.Ordinal))
        {
            return false;
        }
        try
        {
            return ProtocolJson.ParseRequest(message).Method == EditorDirtyMethod;
        }
        catch (ProtocolException)
        {
            return false;
        }
    }

    internal EditorChangeState EditorChanges
    {
        get
        {
            lock (_workspaceGate)
            {
                return _editorChanges;
            }
        }
    }

    /// <summary>
    /// "Read from TIA" needs the worker and a VCI session to open the export in. Created on first use, so the
    /// app starts no worker until the user reads from TIA Portal; messages arrive on parallel threads.
    /// </summary>
    private TiaLiveBridge? Tia
    {
        get
        {
            lock (_workspaceGate)
            {
                if (_disposed || workers is null || _vci is null)
                {
                    return null;
                }
                return _tia ??= new TiaLiveBridge(
                    workers,
                    _vci,
                    post,
                    createLiveWorkspace,
                    workspaces
                );
            }
        }
    }

    /// <summary>
    /// Returns the response JSON, or null when the message does not come from the app origin and is
    /// ignored.
    /// </summary>
    public string? Handle(string source, string messageJson) => Handle(source, messageJson, null);

    private string? Handle(string source, string messageJson, WebDelivery? delivery)
    {
        if (!AppOrigin.IsAppUri(source))
        {
            return null;
        }

        var response = Respond(messageJson, delivery);
        if (!response.Ok)
        {
            log?.Write(LocalLogEvent.BridgeRequestFailed);
        }
        return ProtocolJson.SerializeLine(response);
    }

    private RpcResponse Respond(string messageJson, WebDelivery? delivery)
    {
        RpcRequest request;
        try
        {
            request = ProtocolJson.ParseRequest(messageJson);
        }
        catch (ProtocolException exception)
        {
            var id = ProtocolJson.TryReadId(messageJson) ?? string.Empty;
            return RpcResponse.Failure(id, exception.Code, exception.Message);
        }

        var response = Dispatch(request, delivery);
        if (!response.Ok && !DiagnosticsBridge.IsDiagnosticsMethod(request.Method))
        {
            diagnostics?.RememberFailure(response.Error?.Code);
        }

        return response;
    }

    private RpcResponse Dispatch(RpcRequest request, WebDelivery? delivery)
    {
        var changesWorkspace = ChangesWorkspace(request.Method);
        var intakeRequest = request.Method is EditorProjectBridge.CreateMethod
            or EditorProjectBridge.ReadIntakeMethod or EditorProjectBridge.PublishIntakeMethod
            or EditorProjectBridge.CancelIntakeMethod;
        var tiaRequest = request.Method.StartsWith("host.tia.", StringComparison.Ordinal);
        var liveRequest = tiaRequest && request.Method != HostMethods.TiaStatus;
        var protect = request.Method is HostMethods.TiaCompile or EditorProjectBridge.ReviewDirectImportMethod;
        int document;
        // A rejected command can also lose its reply. Preserve recovery guidance without
        // acquiring a reservation for a rejected command or a cancellable read.
        if (delivery is not null && (protect || request.Method == HostMethods.TiaRead))
            delivery.Method = request.Method;
        lock (_workspaceGate)
        {
            document = _document;
            if (_disposed || _closeReserved || (intakeRequest && _navigation.HasValue) || delivery is not null &&
                (delivery.Document != _document ||
                    delivery.Navigating && (protect || intakeRequest || request.Method == EditorProjectBridge.SetLiveLinkMethod)))
            {
                return RpcResponse.Failure(
                    request.Id,
                    ErrorCodes.Cancelled,
                    DesktopText.Get("DesktopHostClosed")
                );
            }
            if (_restartReserved)
            {
                return RpcResponse.Failure(
                    request.Id,
                    HostErrorCodes.WorkspaceBusy,
                    DesktopText.Get("DesktopRestartReserved")
                );
            }
            if (request.Method == ResultDisplayedMethod)
            {
                return ConfirmDisplay(request);
            }
            if (request.Method == EditorDirtyMethod && _editor is not null)
            {
                if (_editorChanges.Update(request.Params) is not { } changes)
                {
                    return RpcResponse.Failure(
                        request.Id,
                        ErrorCodes.InvalidRequest,
                        DesktopText.Get("EditorDirtyParameters")
                    );
                }

                _editorChanges = changes;
                return RpcResponse.Success(request.Id, new { dirty = changes.Unsaved });
            }
            if (_editorChanges.Unsaved && EditorProjectBridge.IsImportPlanMethod(request.Method))
            {
                return RpcResponse.Failure(
                    request.Id,
                    "editor_project_unsaved",
                    DesktopText.Get(
                        _editorChanges.Drafts.Count > 0 ? "EditorImportDrafts" : "EditorImportUnsaved"
                    )
                );
            }
            if (changesWorkspace && _editorBatchPending)
            {
                return RpcResponse.Failure(
                    request.Id,
                    "editor_busy",
                    "Wait for the current agent batch to finish."
                );
            }
            if (changesWorkspace && _workspaceMethod is not null || protect && _pendingLive is not null)
            {
                return RpcResponse.Failure(
                    request.Id,
                    HostErrorCodes.WorkspaceBusy,
                    DesktopText.Get("DesktopWorkspaceOperationBusy")
                );
            }
            if (liveRequest && _tiaReadiness is not null)
            {
                return TiaReadinessBusy(request);
            }
            if (protect)
            {
                _pendingLive = delivery ?? new WebDelivery(_document);
                _pendingLive.Method = request.Method;
                _pendingLive.Id = request.Id;
            }
            if (changesWorkspace)
            {
                _workspaceMethod = request.Method;
                // The new session replaces the old one. Keep this document and workspace
                // reserved until its WebView reply has been posted.
                if (delivery is not null && request.Method == EditorProjectBridge.PublishIntakeMethod)
                    delivery.Method = request.Method;
            }
            if (liveRequest)
            {
                _activeTiaRequests++;
            }
            else
            {
                _activeHostRequests++;
            }
        }

        void TrackIntake(Guid id)
        {
            lock (_workspaceGate)
            {
                if (_disposed || _closeReserved || document != _document || _navigation.HasValue)
                    throw new ProtocolException(ErrorCodes.Cancelled, DesktopText.Get("DesktopHostClosed"));
                if (delivery is not null) delivery.IntakeId = id;
            }
        }

        try
        {
            if (changesWorkspace && !tiaRequest && !EditorProjectBridge.Handles(request.Method))
            {
                _tia?.RefreshStatus();
            }
            return request.Method switch
            {
                HostMethods.Info => RpcResponse.Success(request.Id, Info()),
                HostMethods.Doctor => RpcResponse.Success(request.Id, runDoctor()),
                CheckTiaIntegrationMethod => CheckTiaIntegration(request),
                CancelTiaIntegrationMethod => CancelTiaIntegration(request),
                OfflineHelpMethod => request.Params is null
                    ? RpcResponse.Success(
                        request.Id,
                        new { opened = openOfflineHelp?.Invoke() == true }
                    )
                    : UnexpectedParameters(request),
                "host.viewer.license" => ReadViewerDocument(request, "LICENSE"),
                "host.viewer.notices" => ReadViewerDocument(request, "THIRD-PARTY-NOTICES.txt"),
                "host.viewer.theme" when setViewerTheme is not null => ApplyViewerTheme(request, setViewerTheme),
                _ when diagnostics is not null
                        && DiagnosticsBridge.IsDiagnosticsMethod(request.Method) =>
                    diagnostics.Handle(request),
                _ when _editor is not null && EditorProjectBridge.Handles(request.Method) =>
                    _editor.Handle(request, () => ReserveEditorBatch(document), TrackIntake,
                        EditorProjectBridge.IsDirectImportMethod(request.Method) ? Tia : null),
                HostMethods.PickVciWorkspace when _vci is not null => _vci.PickWorkspace(request),
                HostMethods.PickCompiledGraphicsFolder when _vci is not null =>
                    _vci.PickCompiledGraphicsFolder(request),
                HostMethods.ClearCompiledGraphicsFolder when _vci is not null =>
                    _vci.ClearCompiledGraphicsFolder(request),
                HostMethods.PlanVciSession when _vci is not null => _vci.Plan(request),
                HostMethods.BuildVciSession when _vci is not null => _vci.Build(request),
                HostMethods.ReadVciSessionFile when _vci is not null => _vci.ReadFile(request),
                HostMethods.ExportVciSession when _vci is not null => _vci.Export(request),
                HostMethods.GetFaceplateRegistry when _vci is not null => _vci.GetRegistry(request),
                HostMethods.PickFaceplateRegistry when _vci is not null => _vci.PickRegistry(
                    request
                ),
                HostMethods.ImportFaceplateCapture when _vci is not null => _vci.ImportCapture(
                    request
                ),
                HostMethods.InspectCompiledFaceplateCapture when _vci is not null =>
                    _vci.InspectCompiledCapture(request),
                HostMethods.RegisterCompiledFaceplateCapture when _vci is not null =>
                    _vci.RegisterCompiledCapture(request),
                HostMethods.DiscardCompiledFaceplateCapture when _vci is not null =>
                    _vci.DiscardCompiledCapture(request),
                HostMethods.RememberFaceplateRegistry when _vci is not null =>
                    _vci.RememberRegistry(request),
                HostMethods.ClearFaceplateRegistry when _vci is not null => _vci.ClearRegistry(
                    request
                ),
                HostMethods.ChooseFaceplateContent when _vci is not null =>
                    _vci.ChooseFaceplateContent(request),
                HostMethods.ReadFaceplatePackage when _vci is not null =>
                    _vci.ReadFaceplatePackage(request),
                HostMethods.TiaListPortals when Tia is { } tia => tia.ListPortals(request),
                HostMethods.TiaAttach when Tia is { } tia => tia.Attach(request),
                HostMethods.TiaListScreens when Tia is { } tia => tia.ListScreens(request),
                HostMethods.TiaRead when Tia is { } tia => tia.Read(request),
                HostMethods.TiaCancelRead when Tia is { } tia => tia.CancelRead(request),
                HostMethods.TiaCompile when Tia is { } tia => tia.Compile(request),
                HostMethods.TiaStatus when workers is not null && _vci is not null => ReadTiaStatus(
                    request
                ),
                HostMethods.TiaDisconnect when Tia is { } tia => tia.Disconnect(request),
                _ => RpcResponse.Failure(
                    request.Id,
                    ErrorCodes.UnknownMethod,
                    DesktopText.Format("UnknownMethod", request.Method)
                ),
            };
        }
        catch (Exception exception)
        {
            // Boundary to the UI: an unanswered request would only show up as a timeout there.
            return RpcResponse.Failure(request.Id, ErrorCodes.InternalError, exception.Message);
        }
        finally
        {
            lock (_workspaceGate)
            {
                if (protect && delivery is null)
                {
                    _pendingLive = null;
                }
                if (changesWorkspace && delivery?.PublishingIntake != true)
                {
                    _workspaceMethod = null;
                }
                if (liveRequest)
                {
                    _activeTiaRequests--;
                }
                else
                {
                    _activeHostRequests--;
                }
            }
        }
    }

    private static RpcResponse ApplyViewerTheme(RpcRequest request, Action<bool> applyTheme)
    {
        var theme = request.Params is { } parameters
            && parameters.TryGetProperty("theme", out var value)
            && value.ValueKind == JsonValueKind.String
            ? value.GetString()
            : null;
        if (theme is not ("light" or "dark"))
        {
            return RpcResponse.Failure(request.Id, ErrorCodes.InvalidRequest, DesktopText.Get("ViewerThemeParameters"));
        }

        applyTheme(theme == "dark");
        return RpcResponse.Success(request.Id, new { theme });
    }

    private static RpcResponse ReadViewerDocument(RpcRequest request, string fileName)
    {
        if (request.Params is not null)
        {
            return UnexpectedParameters(request);
        }

        string? text;
        try
        {
            text = File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "wwwroot", fileName));
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
        {
            text = null;
        }
        return RpcResponse.Success(request.Id, new { text });
    }

    private RpcResponse CheckTiaIntegration(RpcRequest request)
    {
        if (request.Params is not null)
        {
            return UnexpectedParameters(request);
        }

        TiaReadinessOperation operation;
        lock (_workspaceGate)
        {
            if (_disposed)
            {
                return RpcResponse.Failure(
                    request.Id,
                    ErrorCodes.Cancelled,
                    DesktopText.Get("DesktopHostClosed")
                );
            }
            if (_pendingTiaCancellations.Contains(request.Id))
            {
                return RpcResponse.Success(request.Id, new TiaReadinessResult("cancelled"));
            }
            if (
                _tiaReadiness is not null
                || _activeTiaRequests > 0
                || _tia?.HasCurrentAttachment == true
            )
            {
                return TiaReadinessBusy(request);
            }
            operation = new(request.Id, new CancellationTokenSource());
            _tiaReadiness = operation;
        }

        try
        {
            var result = TiaReadinessProbe
                .RunAsync(workers, operation.Cancellation.Token)
                .GetAwaiter()
                .GetResult();
            return RpcResponse.Success(request.Id, result);
        }
        finally
        {
            lock (_workspaceGate)
            {
                _tiaReadiness = null;
                operation.Cancellation.Dispose();
            }
        }
    }

    private RpcResponse CancelTiaIntegration(RpcRequest request)
    {
        if (
            request.Params is not { ValueKind: JsonValueKind.Object } parameters
            || !parameters.TryGetProperty("requestId", out var id)
            || id.ValueKind != JsonValueKind.String
            || id.GetString() is not { Length: > 0 and <= 128 } requestId
            || string.IsNullOrWhiteSpace(requestId)
        )
        {
            return RpcResponse.Failure(
                request.Id,
                ErrorCodes.InvalidRequest,
                DesktopText.Get("TiaReadinessMissingRequest")
            );
        }

        lock (_workspaceGate)
        {
            if (_tiaReadiness is { } operation && operation.RequestId == requestId)
            {
                operation.Cancellation.Cancel();
                return RpcResponse.Success(request.Id, new { cancelled = true });
            }

            // WebView messages are dispatched on parallel threads. A posted check may not have reserved its worker yet.
            if (!_pendingTiaCancellations.Contains(requestId))
            {
                if (_pendingTiaCancellations.Count == PendingTiaCancellationsLimit)
                {
                    _pendingTiaCancellations.Dequeue();
                }
                _pendingTiaCancellations.Enqueue(requestId);
            }
            return RpcResponse.Success(request.Id, new { cancelled = false });
        }
    }

    private RpcResponse ReadTiaStatus(RpcRequest request)
    {
        TiaLiveBridge? tia;
        lock (_workspaceGate)
        {
            tia = _tia;
        }
        if (tia is not null)
        {
            return tia.Status(request);
        }

        return
            request.Params is { } value
            && (value.ValueKind != JsonValueKind.Object || value.EnumerateObject().Any())
            ? UnexpectedParameters(request)
            : RpcResponse.Success(request.Id, new TiaAttachmentStatus());
    }

    private static RpcResponse UnexpectedParameters(RpcRequest request) =>
        RpcResponse.Failure(
            request.Id,
            ErrorCodes.InvalidRequest,
            DesktopText.Get("DesktopUnexpectedParameters")
        );

    private static RpcResponse TiaReadinessBusy(RpcRequest request) =>
        RpcResponse.Failure(
            request.Id,
            HostErrorCodes.WorkspaceBusy,
            DesktopText.Get("TiaReadinessBusy")
        );

    private sealed record TiaReadinessOperation(
        string RequestId,
        CancellationTokenSource Cancellation
    );

    internal async Task<(
        IDisposable? Reservation,
        HostRestartBlocker Blocker
    )> TryReserveRestartAsync(CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        TiaLiveBridge? tia;
        lock (_workspaceGate)
        {
            if (_disposed || _closeReserved)
            {
                return (null, HostRestartBlocker.HostClosed);
            }
            if (_restartReserved)
            {
                return (null, HostRestartBlocker.RestartInProgress);
            }
            if (_activeTiaRequests > 0 || _tiaReadiness is not null || _pendingLive is not null)
            {
                return (null, HostRestartBlocker.TiaOperation);
            }
            if (_activeHostRequests > 0 || _editorBatchPending || _workspaceMethod == EditorProjectBridge.PublishIntakeMethod)
            {
                return (null, HostRestartBlocker.HostOperation);
            }
            if (_editorChanges.Unsaved)
            {
                return (null, HostRestartBlocker.EditorUnsaved);
            }
            _restartReserved = true;
            tia = _tia;
        }

        var reservation = new RestartReservation(this);
        var keepReservation = false;
        try
        {
            var blocker = tia is null
                ? HostRestartBlocker.None
                : await tia.PrepareRestartAsync(cancellationToken).ConfigureAwait(false);
            if (blocker != HostRestartBlocker.None)
            {
                return (null, blocker);
            }
            lock (_workspaceGate)
            {
                if (_disposed)
                {
                    return (null, HostRestartBlocker.HostClosed);
                }
                keepReservation = true;
                return (reservation, HostRestartBlocker.None);
            }
        }
        finally
        {
            if (!keepReservation)
            {
                reservation.Dispose();
            }
        }
    }

    private sealed class RestartReservation(HostBridge owner) : IDisposable
    {
        private HostBridge? _owner = owner;

        public void Dispose()
        {
            if (Interlocked.Exchange(ref _owner, null) is { } host)
            {
                lock (host._workspaceGate)
                {
                    host._restartReserved = false;
                }
            }
        }
    }

    public void Dispose()
    {
        TiaLiveBridge? tia;
        lock (_workspaceGate)
        {
            if (_disposed)
            {
                return;
            }
            _disposed = true;
            _tiaReadiness?.Cancellation.Cancel();
            _vci?.PreventPublication();
            tia = _tia;
            _tia = null;
        }
        tia?.Dispose();
        _vci?.Dispose();
        _editor?.Dispose();
    }

    private static bool ChangesWorkspace(string method) =>
        method
            is HostMethods.PickVciWorkspace
                or HostMethods.PickCompiledGraphicsFolder
                or HostMethods.ClearCompiledGraphicsFolder
                or HostMethods.BuildVciSession
                or HostMethods.ExportVciSession
                or HostMethods.PickFaceplateRegistry
                or HostMethods.ImportFaceplateCapture
                or HostMethods.InspectCompiledFaceplateCapture
                or HostMethods.RegisterCompiledFaceplateCapture
                or HostMethods.DiscardCompiledFaceplateCapture
                or HostMethods.RememberFaceplateRegistry
                or HostMethods.ClearFaceplateRegistry
                or HostMethods.ChooseFaceplateContent
                or HostMethods.TiaAttach
                or HostMethods.TiaRead
                or HostMethods.TiaDisconnect
                or EditorProjectBridge.OpenMethod
                or EditorProjectBridge.CreateMethod
                or EditorProjectBridge.PublishIntakeMethod
                or EditorProjectBridge.SaveMethod
                or EditorProjectBridge.AcceptReloadMethod
                or EditorProjectBridge.CloseMethod
                or EditorProjectBridge.PickImportComparisonMethod
            || EditorProjectBridge.IsImportPlanMethod(method);

    private HostInfoResult Info() =>
        new()
        {
            AppVersion = appVersion,
            ProtocolVersion = HostProtocolInfo.Version,
            Mode = HostInfoResult.DesktopMode,
        };
}
