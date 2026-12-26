using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows;
using Deifinu.App.Bridge;
using Deifinu.App.Startup;
using Deifinu.Core.Logging;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;

namespace Deifinu.App;

public partial class MainWindow
{
    private static readonly TimeSpan ViewerTimeout = TimeSpan.FromSeconds(25);
    private static readonly TimeSpan ReadyPollInterval = TimeSpan.FromMilliseconds(50);
    private readonly CancellationTokenSource _viewerLifetime = new();
    private WebView2? _browser;
    private ViewerStartupResult? _viewerRecovery;
    private bool _viewerStarting;

    private void InitializeViewerStartupText()
    {
        RecoveryTitle.Text = DesktopText.Get("ViewerRecoveryTitle");
        RetryViewerButton.Content = DesktopText.Get("ViewerRetry");
        CopyRecoveryButton.Content = DesktopText.Get("ViewerCopyDiagnostics");
        OfflineHelpButton.Content = DesktopText.Get("ViewerOfflineHelp");
        ExitViewerButton.Content = DesktopText.Get("ViewerExit");
    }

    private async void OnLoaded(object sender, RoutedEventArgs args)
    {
        Loaded -= OnLoaded;
        await StartViewerAsync();
    }

    private async void RetryViewer(object sender, RoutedEventArgs args) => await StartViewerAsync();

    private async Task StartViewerAsync()
    {
        if (_closed || _viewerStarting)
        {
            return;
        }

        _viewerStarting = true;
        _viewerRecovery = null;
        _webViewVersion = null;
        RecoveryPanel.Visibility = Visibility.Collapsed;
        RecoveryFeedback.Text = string.Empty;
        var webRoot = Path.Combine(AppContext.BaseDirectory, "wwwroot");
        ViewerStartupResult result;
        try
        {
            result = await ViewerStartup.RunAsync(
                webRoot,
                (reportVersion, token) => StartBrowserAsync(webRoot, reportVersion, token),
                ViewerTimeout,
                _viewerLifetime.Token
            );
        }
        catch (OperationCanceledException) when (_closed)
        {
            return;
        }
        finally
        {
            _viewerStarting = false;
        }

        if (!_closed)
        {
            _webViewVersion = result.RuntimeVersion;
            if (result.Failure is { } failure)
            {
                RetireBrowser();
                ShowViewerRecovery(result, failure);
            }
        }
    }

    private async Task StartBrowserAsync(
        string webRoot,
        Action<string> reportVersion,
        CancellationToken cancellationToken
    )
    {
        var environment = await CreateViewerEnvironmentAsync(cancellationToken);
        var version = environment.BrowserVersionString.Split(' ', 2)[0];
        if (!Version.TryParse(version, out _))
        {
            throw new ViewerStartupException(ViewerFailure.RuntimeIncompatible);
        }
        reportVersion(version);
        _webViewVersion = version;

        cancellationToken.ThrowIfCancellationRequested();
        var browser = new WebView2();
        _browser = browser;
        BrowserHost.Content = browser;
        try
        {
            await browser.EnsureCoreWebView2Async(environment).WaitAsync(cancellationToken);
            cancellationToken.ThrowIfCancellationRequested();
            var web = browser.CoreWebView2;
            web.SetVirtualHostNameToFolderMapping(
                AppOrigin.HostName,
                webRoot,
                CoreWebView2HostResourceAccessKind.DenyCors
            );
            web.NavigationStarting += GuardViewerNavigation;
            web.NavigationCompleted += (_, args) => _bridge.NavigationCompleted(args.NavigationId);
            web.FrameNavigationStarting += BlockForeignNavigation;
            web.NewWindowRequested += (_, args) => args.Handled = true;
            web.WebMessageReceived += OnWebMessageReceived;

            await WaitForViewerAsync(web, cancellationToken);
        }
        catch (Exception exception) when (exception is not (OperationCanceledException or ViewerStartupException))
        {
            throw new ViewerStartupException(ClassifyBrowserFailure(exception));
        }
    }

    private async Task<CoreWebView2Environment> CreateViewerEnvironmentAsync(CancellationToken cancellationToken)
    {
        try
        {
            Directory.CreateDirectory(_app.Paths.WebView2Root);
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
        {
            throw new ViewerStartupException(ViewerFailure.ProfileInaccessible);
        }

        try
        {
            cancellationToken.ThrowIfCancellationRequested();
            return await CoreWebView2Environment.CreateAsync(userDataFolder: _app.Paths.WebView2Root)
                .WaitAsync(cancellationToken);
        }
        catch (Exception exception) when (exception is not OperationCanceledException)
        {
            throw new ViewerStartupException(ClassifyBrowserFailure(exception));
        }
    }

    private static ViewerFailure ClassifyBrowserFailure(Exception exception) => exception switch
    {
        WebView2RuntimeNotFoundException or FileNotFoundException or DirectoryNotFoundException =>
            ViewerFailure.RuntimeMissing,
        DllNotFoundException => ViewerFailure.AssetsMissing,
        BadImageFormatException or NotSupportedException or NotImplementedException =>
            ViewerFailure.RuntimeIncompatible,
        UnauthorizedAccessException => ViewerFailure.ProfileInaccessible,
        // HRESULT_FROM_WIN32 for path/file not found, disk full, file exists or a locked profile.
        _ => unchecked((uint)exception.HResult) switch
        {
            0x80070002 or 0x80070003 or 0x8007064E => ViewerFailure.RuntimeMissing,
            0x80004002 or 0x80070032 => ViewerFailure.RuntimeIncompatible,
            0x80070005 or 0x80070020 or 0x80070021 or 0x80070050 or 0x80070070 or 0x800700B7 =>
                ViewerFailure.ProfileInaccessible,
            _ => ViewerFailure.InitializationFailed,
        },
    };

    private async Task WaitForViewerAsync(CoreWebView2 web, CancellationToken cancellationToken)
    {
        var navigation = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        ulong? navigationId = null;
        void Starting(object? sender, CoreWebView2NavigationStartingEventArgs args)
        {
            if (args.Uri == AppOrigin.StartPage)
            {
                navigationId = args.NavigationId;
            }
        }
        void Completed(object? sender, CoreWebView2NavigationCompletedEventArgs args)
        {
            if (args.NavigationId == navigationId)
            {
                navigation.TrySetResult(args.IsSuccess && web.Source == AppOrigin.StartPage);
            }
        }

        web.NavigationStarting += Starting;
        web.NavigationCompleted += Completed;
        try
        {
            web.Navigate(AppOrigin.StartPage);
            if (!await navigation.Task.WaitAsync(cancellationToken))
            {
                throw new ViewerStartupException(ViewerFailure.InitializationFailed);
            }
        }
        finally
        {
            if (ReferenceEquals(_browser?.CoreWebView2, web))
            {
                web.NavigationStarting -= Starting;
                web.NavigationCompleted -= Completed;
            }
        }

        while (web.Source == AppOrigin.StartPage)
        {
            // Read the initial theme when the viewer is ready, even if its first message arrived during navigation.
            var ready = await web.ExecuteScriptAsync("""
                document.documentElement.dataset.viewerReady === 'true'
                    ? (document.documentElement.dataset.theme ?? 'ready')
                    : null
                """).WaitAsync(cancellationToken);
            if (web.Source == AppOrigin.StartPage && ready is "\"dark\"" or "\"light\"" or "\"ready\"")
            {
                if (ready is "\"dark\"" or "\"light\"")
                {
                    _app.SetViewerTheme(dark: ready == "\"dark\"");
                }
                return;
            }
            await Task.Delay(ReadyPollInterval, cancellationToken);
        }
        throw new ViewerStartupException(ViewerFailure.InitializationFailed);
    }

    private void ShowViewerRecovery(ViewerStartupResult result, ViewerFailure failure)
    {
        _viewerRecovery = result;
        _app.Log.Write(LocalLogEvent.WebViewStartupFailed);
        RecoveryMessage.Text = DesktopText.Get("Viewer" + failure);
        RecoveryRuntime.Text = result.RuntimeVersion is null
            ? DesktopText.Get("ViewerVersionUnavailable")
            : DesktopText.Format("ViewerVersion", result.RuntimeVersion);
        CopyRecoveryButton.IsEnabled = true;
        RecoveryPanel.Visibility = Visibility.Visible;
        RetryViewerButton.Focus();
    }

    private async void CopyRecoveryDiagnostics(object sender, RoutedEventArgs args)
    {
        if (_viewerRecovery is not { Failure: { } failure } recovery)
        {
            return;
        }

        CopyRecoveryButton.IsEnabled = false;
        try
        {
            var report = await Task.Run(() => CreateDiagnosticsReport(ViewerStartup.DiagnosticCode(failure)));
            if (!_closed && ReferenceEquals(_viewerRecovery, recovery))
            {
                RecoveryFeedback.Text = DesktopText.Get(
                    CopyDiagnostics(report.Text) ? "ViewerDiagnosticsCopied" : "ViewerDiagnosticsCopyFailed"
                );
            }
        }
        catch (ExternalException)
        {
            if (!_closed && ReferenceEquals(_viewerRecovery, recovery))
            {
                RecoveryFeedback.Text = DesktopText.Get("ViewerDiagnosticsCopyFailed");
            }
        }
        finally
        {
            if (!_closed && ReferenceEquals(_viewerRecovery, recovery))
            {
                CopyRecoveryButton.IsEnabled = true;
            }
        }
    }

    private void OpenRecoveryHelp(object sender, RoutedEventArgs args)
    {
        RecoveryFeedback.Text = OpenOfflineHelp() ? string.Empty : DesktopText.Get("ViewerHelpUnavailable");
    }

    internal bool OpenOfflineHelp()
    {
        var guide = Path.Combine(AppContext.BaseDirectory, "guide", "index.html");
        if (!File.Exists(guide))
        {
            return false;
        }
        try
        {
            Process.Start(new ProcessStartInfo(guide) { UseShellExecute = true })?.Dispose();
            return true;
        }
        catch (Exception exception) when (exception is Win32Exception or InvalidOperationException)
        {
            return false;
        }
    }

    private void ExitViewer(object sender, RoutedEventArgs args) => Close();

    private void CloseViewer()
    {
        _viewerLifetime.Cancel();
        RetireBrowser();
        _viewerLifetime.Dispose();
    }

    private void RetireBrowser()
    {
        var browser = _browser;
        _browser = null;
        if (browser is not null)
        {
            BrowserHost.Content = null;
            browser.Dispose();
        }
    }
}
