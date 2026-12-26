using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Navigation;
using Deifinu.App.Bridge;
using Deifinu.App.Updates;
using Deifinu.Core.Diagnostics;
using Deifinu.Core.Doctor;
using Deifinu.Core.HostMessages;
using Deifinu.Core.Worker;
using Microsoft.Web.WebView2.Core;
using Microsoft.Win32;
using Velopack.Locators;

namespace Deifinu.App;

public partial class MainWindow : Window
{
    private const string PublicIssueReportingSwitch = "Deifinu.PublicIssueReporting";

    private readonly App _app;
    private readonly HostBridge _bridge;
    private readonly UpdatePreferenceStore _updatePreferences;
    private readonly string _installedVersion;
    private Task<UpdateSettingsController>? _updateSettingsInitialization;
    private UpdateSettingsController? _updateSettings;
    private UpdateSettingsWindow? _updateSettingsWindow;
    private bool _closed;
    private bool _restartRequestRunning;
    private IDisposable? _restartReservation;
    private volatile string? _webViewVersion;

    public MainWindow()
    {
        _app =
            Application.Current as App
            ?? throw new InvalidOperationException(DesktopText.Get("DesktopApplicationNotStarted"));
        InitializeComponent();
        InitializeViewerStartupText();
        _updatePreferences = new UpdatePreferenceStore(_app.Paths);
        var updateLocator = VelopackLocator.IsCurrentSet ? VelopackLocator.Current : null;
        _installedVersion = updateLocator?.CurrentlyInstalledVersion?.ToString() ?? AppVersion();
        Updates = new DesktopUpdateService(
            updateLocator?.CurrentlyInstalledVersion,
            updateLocator?.PackagesDir,
            _updatePreferences.Read,
            DesktopUpdateService.CreateSource,
            updateLocator?.UpdateExePath is { } updater
                ? (basePackage, delta, output, token) =>
                    DesktopDeltaPatcher.PatchAsync(updater, basePackage, delta, output, token)
                : null
        );
        _bridge = new(
            AppVersion(),
            RunDoctor,
            () => Dispatcher.Invoke(() => PickFolder(DesktopText.Get("OpenVciWorkspace"))),
            new VciDesktopOptions(
                () => Dispatcher.Invoke(() => PickFolder(DesktopText.Get("ChooseLocalRegistry"))),
                () =>
                    Dispatcher.Invoke(() => PickFolder(DesktopText.Get("ImportFaceplateCapture"))),
                () => Dispatcher.Invoke(PickVciArchivePath),
                _app.Paths.RegistryPreferencePath,
                PickCompiledGraphicsFolder: () =>
                    Dispatcher.Invoke(() => PickFolder(DesktopText.Get("ChooseCompiledProject")))
            ),
            ProcessWorkerConnectionFactory.ForApplication(_app.Paths, log: _app.Log),
            PostToUi,
            log: _app.Log,
            diagnostics: new DiagnosticsBridge(
                CreateDiagnosticsReport,
                CopyDiagnostics,
                ConfirmIssueDraft,
                OpenIssueDraft,
                AppContext.TryGetSwitch(PublicIssueReportingSwitch, out var enabled) && enabled
            ),
            workspaces: _app.Workspaces,
            openOfflineHelp: OpenOfflineHelp,
            editorOptions: new EditorDesktopOptions(
                () => Dispatcher.Invoke(() => PickFolder(DesktopText.Get("OpenEditorProject"))),
                () => Dispatcher.Invoke(() => PickDeifinuPath(DesktopText.Get("NewEditorProject"))),
                () =>
                    Dispatcher.Invoke(() =>
                        PickFolder(DesktopText.Get("ChooseEditorProjectInput"))
                    ),
                PickImportTarget: () =>
                    Dispatcher.Invoke(() => PickFolder("Choose a fresh target VCI export")),
                ShowImportReview: review =>
                    Dispatcher.Invoke(() => OpenEditorImportApproval(review)),
                PickApprovedHandoff: () =>
                    Dispatcher.Invoke(() =>
                        PickFolder("Choose an approved Deifinu handoff folder")
                    ),
                PickComparisonExport: () =>
                    Dispatcher.Invoke(() => PickFolder("Choose the fresh VCI export after import")),
                VerifyDirectImportScreen: VerifyDirectImportScreen
            ),
            setViewerTheme: dark => Dispatcher.Invoke(() =>
            {
                if (!_closed)
                {
                    _app.SetViewerTheme(dark);
                }
            })
        );
        Loaded += OnLoaded;
        Loaded += CheckUpdatesAtStartup;
        Closing += (_, args) =>
        {
            // Restart already owns the exclusive reservation and has completed its checks.
            if (_restartReservation is not null) return;
            if (_restartRequestRunning)
            {
                args.Cancel = true;
                return;
            }

            var changes = _bridge.EditorChanges;
            if (changes.Drafts.Count > 0)
            {
                var dialog = new EditorDraftCloseWindow(changes) { Owner = this };
                args.Cancel = dialog.ShowDialog() != true;
            }
            else if (changes.Applied)
            {
                args.Cancel =
                    MessageBox.Show(
                        this,
                        changes.CloseWarning,
                        Title,
                        MessageBoxButton.YesNo,
                        MessageBoxImage.Warning,
                        MessageBoxResult.No
                    ) != MessageBoxResult.Yes;
            }
            if (args.Cancel) return;
            var blocker = _bridge.TryReserveClose(changes);
            args.Cancel = blocker != HostRestartBlocker.None;
            if (blocker == HostRestartBlocker.TiaOperation)
            {
                ShowLiveWarning(DesktopText.Get("LiveOperationBusy"));
            }
            else if (blocker == HostRestartBlocker.HostOperation)
            {
                ShowLiveWarning(DesktopText.Get("DesktopWorkspaceOperationBusy"));
            }
        };
        Closed += (_, _) =>
        {
            _closed = true;
            CloseViewer();
            if (_updateSettings is { } updates)
            {
                updates.Changed -= RefreshUpdateNotice;
                updates.Dispose();
            }
            _bridge.Dispose();
            _restartReservation?.Dispose();
        };
    }

    private DesktopUpdateService Updates { get; }

    private async void CheckUpdatesAtStartup(object sender, RoutedEventArgs args)
    {
        Loaded -= CheckUpdatesAtStartup;
        if (await GetUpdateSettingsAsync() is { } updates)
        {
            await updates.StartAsync();
        }
    }

    private async void OpenUpdateSettings(object sender, RoutedEventArgs args)
    {
        if (await GetUpdateSettingsAsync() is not { } updates)
        {
            return;
        }

        if (_updateSettingsWindow is { } existing)
        {
            existing.Activate();
            return;
        }

        var settings = new UpdateSettingsWindow(updates, _installedVersion) { Owner = this };
        settings.Closed += (_, _) => _updateSettingsWindow = null;
        _updateSettingsWindow = settings;
        settings.Show();
    }

    private async Task<UpdateSettingsController?> GetUpdateSettingsAsync()
    {
        _updateSettingsInitialization ??= Task.Run(() =>
            new UpdateSettingsController(_updatePreferences, Updates, RestartToUpdateAsync)
        );
        var settings = await _updateSettingsInitialization;
        if (_closed)
        {
            settings.Dispose();
            return null;
        }

        if (_updateSettings is null)
        {
            _updateSettings = settings;
            settings.Changed += RefreshUpdateNotice;
        }

        return settings;
    }

    private void RefreshUpdateNotice()
    {
        var state = _updateSettings!.State;
        var version = state.OfferVersion;
        var message = state.IsPrerelease ? "UpdateQuietPrereleaseOffer" : "UpdateQuietOffer";
        UpdateSettingsWindow.SetLiveText(
            UpdateNotice,
            version is null ? "" : DesktopText.Format(message, version)
        );
    }

    internal async Task<string?> RestartToUpdateAsync(
        DownloadedDesktopUpdate download,
        CancellationToken cancellationToken
    )
    {
        if (_closed || _restartRequestRunning)
        {
            return DesktopText.Get("UpdateInProgress");
        }

        DesktopRestartResult result;
        _restartRequestRunning = true;
        BrowserHost.IsEnabled = false;
        try
        {
            result = await Task.Run(
                () =>
                    DesktopUpdateRestart.TryStartHandoffAsync(
                        Updates,
                        download,
                        _app.ActivityGate,
                        _app.HostLease,
                        VelopackLocator.IsCurrentSet ? VelopackLocator.Current : null,
                        _bridge.TryReserveRestartAsync,
                        cancellationToken
                    ),
                cancellationToken
            );
        }
        finally
        {
            _restartRequestRunning = false;
            BrowserHost.IsEnabled = true;
        }

        if (result.Reservation is not { } reservation)
        {
            return result.MessageResource == "UpdateRestartEditorUnsaved"
                ? _bridge.EditorChanges.RestartWarning
                : DesktopText.Get(result.MessageResource ?? "UpdateRestartStartFailed");
        }

        _restartReservation = reservation;
        Close();
        return null;
    }

    private void OpenPrivacyLink(object sender, RequestNavigateEventArgs args)
    {
        args.Handled = true;
        var url = args.Uri.OriginalString;
        if (
            url
            is not (
                "https://aka.ms/privacy"
                or "https://learn.microsoft.com/en-us/legal/microsoft-edge/privacy#smartscreen"
            )
        )
        {
            return;
        }

        try
        {
            Process.Start(new ProcessStartInfo(url) { UseShellExecute = true })?.Dispose();
        }
        catch (Win32Exception)
        {
            MessageBox.Show(
                this,
                DesktopText.Format("BrowserCannotOpenLink", url),
                DesktopText.Get("PrivacyInformation")
            );
        }
    }

    private string? PickFolder(string title)
    {
        if (_closed)
        {
            return null;
        }
        var dialog = new OpenFolderDialog { Title = title };
        return dialog.ShowDialog(this) == true ? dialog.FolderName : null;
    }

    private string? PickVciArchivePath() => PickDeifinuPath(DesktopText.Get("SaveDeifinuBundle"));

    private string? PickDeifinuPath(string title)
    {
        if (_closed)
        {
            return null;
        }
        var dialog = new SaveFileDialog
        {
            Title = title,
            Filter = DesktopText.Format("BundleFileDescription", "*.deifinu") + "|*.deifinu",
            DefaultExt = ".deifinu",
            AddExtension = true,
            OverwritePrompt = false,
        };
        return dialog.ShowDialog(this) == true ? dialog.FileName : null;
    }

    private static string AppVersion() =>
        typeof(MainWindow)
            .Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()
            ?.InformationalVersion.Split('+')[0]
        ?? "unknown";

    private static DoctorResult RunDoctor() => DoctorRunner.CreateDefault().Run();

    private DiagnosticReport CreateDiagnosticsReport(string? errorCode) =>
        DiagnosticReport.Create(
            _app.Paths.Mode,
            new DiagnosticVersions(AppVersion(), ReadWorkerVersion(), _webViewVersion),
            Environment.OSVersion.Version,
            RuntimeInformation.OSArchitecture,
            RunDoctor(),
            errorCode
        );

    private static string? ReadWorkerVersion()
    {
        var path = ProcessWorkerConnectionFactory.DefaultWorkerPath;
        try
        {
            return File.Exists(path)
                ? FileVersionInfo.GetVersionInfo(path).ProductVersion?.Split('+')[0]
                : null;
        }
        catch (Exception exception)
            when (exception is IOException or UnauthorizedAccessException or Win32Exception)
        {
            return null;
        }
    }

    private bool CopyDiagnostics(string text) =>
        Dispatcher.Invoke(() =>
        {
            if (_closed)
            {
                return false;
            }

            Clipboard.SetText(text);
            return true;
        });

    private bool ConfirmIssueDraft(string text) =>
        Dispatcher.Invoke(() =>
            !_closed && new DiagnosticsPreviewWindow(text) { Owner = this }.ShowDialog() is true
        );

    private bool OpenIssueDraft(Uri uri) =>
        Dispatcher.Invoke(() =>
        {
            if (_closed)
            {
                return false;
            }

            Process
                .Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true })
                ?.Dispose();
            return true;
        });

    private static void BlockForeignNavigation(
        object? sender,
        CoreWebView2NavigationStartingEventArgs e
    ) => e.Cancel = !AppOrigin.IsAppUri(e.Uri);

    private void GuardViewerNavigation(object? sender, CoreWebView2NavigationStartingEventArgs e)
    {
        BlockForeignNavigation(sender, e);
        if (e.Cancel) return;
        var blocker = _bridge.TryNavigate(e.NavigationId);
        if (blocker == HostRestartBlocker.None) return;
        e.Cancel = true;
        // Avoid opening a nested message loop during a WebView2 callback.
        Dispatcher.InvokeAsync(() =>
        {
            if (!_closed)
            {
                MessageBox.Show(
                    this,
                    DesktopText.Get(blocker switch
                    {
                        HostRestartBlocker.EditorUnsaved => "EditorReloadUnsaved",
                        HostRestartBlocker.HostOperation => "DesktopWorkspaceOperationBusy",
                        _ => "LiveOperationBusy",
                    }),
                    Title,
                    MessageBoxButton.OK,
                    MessageBoxImage.Warning
                );
            }
        });
    }

    private async void OnWebMessageReceived(
        object? sender,
        CoreWebView2WebMessageReceivedEventArgs e
    )
    {
        if (
            _closed
            || sender is not CoreWebView2 web
            || !ReferenceEquals(_browser?.CoreWebView2, web)
        )
        {
            return;
        }
        var source = e.Source;
        var message = e.WebMessageAsJson;

        await _bridge.HandleWebMessageAsync(source, message, response =>
        {
            if (_closed || !ReferenceEquals(_browser?.CoreWebView2, web)) return false;
            try
            {
                web.PostWebMessageAsJson(response);
                return true;
            }
            catch (Exception exception) when (exception is COMException or InvalidOperationException)
            {
                return false;
            }
        }, ShowLiveWarning);
    }

    private void ShowLiveWarning(string message) =>
        MessageBox.Show(this, message, Title, MessageBoxButton.OK, MessageBoxImage.Warning);

    /// <summary>
    /// Posts a message the host sends on its own, such as a progress step, in order and ahead of the response
    /// of the same request, which is also posted through the dispatcher.
    /// </summary>
    private void PostToUi(string json) =>
        Dispatcher.InvokeAsync(() =>
        {
            if (!_closed)
            {
                _browser?.CoreWebView2?.PostWebMessageAsJson(json);
            }
        });
}
