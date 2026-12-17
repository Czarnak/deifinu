using System.IO;
using System.Reflection;
using System.Windows;
using Deifinu.App.Bridge;
using Deifinu.Core.Doctor;
using Deifinu.Core.Hosting;
using Deifinu.Core.Worker;
using Microsoft.Web.WebView2.Core;
using Microsoft.Win32;

namespace Deifinu.App;

public partial class MainWindow : Window
{
    private const string UiNotBuilt = "UI not built: run npm run build in web/";

    private readonly HostBridge _bridge;
    private bool _closed;

    public MainWindow()
    {
        InitializeComponent();
        var paths = ApplicationPaths.Resolve(ApplicationMode.Development);
        _bridge = new(
            AppVersion(),
            () => DoctorRunner.CreateDefault().Run(),
            () => Dispatcher.Invoke(() => PickFolder("Open WinCC Unified VCI workspace")),
            new VciDesktopOptions(
                () => Dispatcher.Invoke(() => PickFolder("Choose local faceplate registry")),
                () => Dispatcher.Invoke(() => PickFolder("Import faceplate capture")),
                () => Dispatcher.Invoke(PickVciArchivePath),
                Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "Deifinu",
                    "default-faceplate-registry.json"
                ),
                PickCompiledGraphicsFolder: () =>
                    Dispatcher.Invoke(() => PickFolder("Choose compiled project or Saved folder"))
            ),
            ProcessWorkerConnectionFactory.ForApplication(paths),
            PostToUi
        );
        Loaded += OnLoaded;
        Closed += (_, _) =>
        {
            _closed = true;
            _bridge.Dispose();
        };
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
            Title = "Save Deifinu bundle",
            Filter = "Deifinu bundle (*.deifinu)|*.deifinu",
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

    private async void OnLoaded(object sender, RoutedEventArgs e)
    {
        var webRoot = Path.Combine(AppContext.BaseDirectory, "wwwroot");
        if (!File.Exists(Path.Combine(webRoot, "index.html")))
        {
            ShowMessage(UiNotBuilt);
            return;
        }

        try
        {
            await StartBrowserAsync(webRoot);
        }
        catch (Exception exception)
        {
            // Last chance handler of an async event: show the problem instead of ending the app.
            ShowMessage(
                "The user interface could not start. Check that the Microsoft Edge WebView2 Runtime "
                    + $"is installed.\n\n{exception.Message}"
            );
        }
    }

    private async Task StartBrowserAsync(string webRoot)
    {
        // The default user data folder is next to the exe, which may be read only.
        var userData = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "Deifinu",
            "WebView2"
        );
        var environment = await CoreWebView2Environment.CreateAsync(userDataFolder: userData);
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
