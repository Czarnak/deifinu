using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Navigation;
using Deifinu.App.Bridge;
using Deifinu.App.Updates;
using Deifinu.Contracts.Host;
using Deifinu.Core.Diagnostics;
using Deifinu.Core.Doctor;
using Deifinu.Core.Logging;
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
        _updatePreferences = new UpdatePreferenceStore(_app.Paths);
        var updateLocator = VelopackLocator.IsCurrentSet ? VelopackLocator.Current : null;
        _installedVersion = updateLocator?.CurrentlyInstalledVersion?.ToString() ?? AppVersion();
        Updates = new DesktopUpdateService(
            updateLocator?.CurrentlyInstalledVersion,
            updateLocator?.PackagesDir,
            _updatePreferences.Read,
            DesktopUpdateService.CreateSource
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
            checkRdf2Xml: () => DoctorRunner.CreateDefault().CheckRdf2Xml()
        );
        Loaded += OnLoaded;
        Loaded += CheckUpdatesAtStartup;
        Closing += (_, args) =>
        {
            if (_restartRequestRunning)
            {
                args.Cancel = true;
            }
        };
        Closed += (_, _) =>
        {
            _closed = true;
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
        _updateSettingsInitialization ??= Task.Run(
            () => new UpdateSettingsController(_updatePreferences, Updates, RestartToUpdateAsync)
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
        UpdateSettingsWindow.SetLiveText(UpdateNotice, version is null ? "" : DesktopText.Format(message, version));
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
        try
        {
            result = await Task.Run(
                () => DesktopUpdateRestart.TryStartHandoffAsync(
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
        }

        if (result.Reservation is not { } reservation)
        {
            return DesktopText.Get(result.MessageResource ?? "UpdateRestartStartFailed");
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

    private string? PickVciArchivePath()
    {
        if (_closed)
        {
            return null;
        }
        var dialog = new SaveFileDialog
        {
            Title = DesktopText.Get("SaveDeifinuBundle"),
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

    private async void OnLoaded(object sender, RoutedEventArgs e)
    {
        var webRoot = Path.Combine(AppContext.BaseDirectory, "wwwroot");
        if (!File.Exists(Path.Combine(webRoot, "index.html")))
        {
            _app.Log.Write(LocalLogEvent.WebViewStartupFailed);
            ShowMessage(DesktopText.Get("UiNotBuilt"));
            return;
        }

        try
        {
            await StartBrowserAsync(webRoot);
        }
        catch (Exception exception)
        {
            // Last chance handler of an async event: show the problem instead of ending the app.
            _app.Log.Write(LocalLogEvent.WebViewStartupFailed);
            ShowMessage(DesktopText.Format("WebViewStartupFailed", exception.Message));
        }
    }

    private async Task StartBrowserAsync(string webRoot)
    {
        var environment = await CoreWebView2Environment.CreateAsync(
            userDataFolder: _app.Paths.WebView2Root
        );
        _webViewVersion = environment.BrowserVersionString.Split(' ', 2)[0];
        await Browser.EnsureCoreWebView2Async(environment);

        var web = Browser.CoreWebView2;
        web.SetVirtualHostNameToFolderMapping(
            AppOrigin.HostName,
            webRoot,
            CoreWebView2HostResourceAccessKind.DenyCors
        );

        // The window shows the app and nothing else.
        web.NavigationStarting += BlockForeignNavigation;
        web.FrameNavigationStarting += BlockForeignNavigation;
        web.NewWindowRequested += (_, args) => args.Handled = true;
        web.WebMessageReceived += OnWebMessageReceived;
        web.Navigate(AppOrigin.StartPage);
    }

    private static void BlockForeignNavigation(
        object? sender,
        CoreWebView2NavigationStartingEventArgs e
    ) => e.Cancel = !AppOrigin.IsAppUri(e.Uri);

    private async void OnWebMessageReceived(
        object? sender,
        CoreWebView2WebMessageReceivedEventArgs e
    )
    {
        var source = e.Source;
        var message = e.WebMessageAsJson;

        // Keep the system check and offline session file access off the UI thread.
        var response = await Task.Run(() => _bridge.Handle(source, message));
        if (response is not null && !_closed)
        {
            Browser.CoreWebView2.PostWebMessageAsJson(response);
        }
    }

    /// <summary>
    /// Posts a message the host sends on its own, such as a progress step, in order and ahead of the response
    /// of the same request, which is also posted through the dispatcher.
    /// </summary>
    private void PostToUi(string json) =>
        Dispatcher.InvokeAsync(() =>
        {
            if (!_closed)
            {
                Browser.CoreWebView2?.PostWebMessageAsJson(json);
            }
        });

    private void ShowMessage(string text)
    {
        Browser.Visibility = Visibility.Collapsed;
        Message.Text = text;
        Message.Visibility = Visibility.Visible;
    }
}
