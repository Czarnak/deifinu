using System.Windows;
using System.Windows.Threading;
using Deifinu.App.Bridge;
using Deifinu.Core.Hosting;
using Deifinu.Core.Logging;

namespace Deifinu.App;

public partial class App : Application
{
    [STAThread]
    public static int Main(string[] args)
    {
        var isFastHook = DesktopUpdateStartup.IsFastHook(args);
        if (isFastHook && !DesktopUpdateStartup.HasHookVersion(args))
        {
            return 1;
        }

        ApplicationPaths? paths = null;
        try
        {
            if (!isFastHook)
            {
                paths = ApplicationPaths.ResolveForExecutable();
                paths.EnsurePortableRootWritable();
            }
        }
        catch (PortableRootUnavailableException)
        {
            MessageBox.Show(
                DesktopText.Get("PortableRootUnavailable"),
                "Deifinu",
                MessageBoxButton.OK,
                MessageBoxImage.Error
            );
            return 1;
        }

        DesktopUpdateStartup.Create(args, paths).SetAutoApplyOnStartup(false).Run();
        if (paths is null)
        {
            return 0;
        }

        var app = new App(paths);
        app.InitializeComponent();
        return app.Run();
    }

    internal App(ApplicationPaths paths)
    {
        Paths = paths;
        Workspaces = TemporaryWorkspaceStore.ForApplication(paths);
        Log = new LocalDiagnosticLog(paths.DataRoot, LocalLogHost.Desktop);
        DispatcherUnhandledException += CaptureDispatcherFailure;
        AppDomain.CurrentDomain.UnhandledException += CaptureDomainFailure;
        TaskScheduler.UnobservedTaskException += CaptureUnobservedTask;
    }

    internal ApplicationPaths Paths { get; }
    internal TemporaryWorkspaceStore Workspaces { get; }
    internal LocalDiagnosticLog Log { get; }

    protected override void OnStartup(StartupEventArgs e)
    {
        DevelopmentSettingsMigration.Run(Paths);
        Workspaces.SweepAbandoned();
        Log.Write(LocalLogEvent.DesktopStarted);
        base.OnStartup(e);
    }

    protected override void OnExit(ExitEventArgs e)
    {
        base.OnExit(e);
        DispatcherUnhandledException -= CaptureDispatcherFailure;
        AppDomain.CurrentDomain.UnhandledException -= CaptureDomainFailure;
        TaskScheduler.UnobservedTaskException -= CaptureUnobservedTask;
        Log.Dispose();
    }

    private void CaptureDispatcherFailure(
        object? sender,
        DispatcherUnhandledExceptionEventArgs args
    )
    {
        Log.Write(LocalLogEvent.DispatcherUnhandledException);
        Log.FlushBestEffort();
    }

    private void CaptureDomainFailure(object? sender, UnhandledExceptionEventArgs args)
    {
        Log.Write(LocalLogEvent.AppDomainUnhandledException);
        if (args.IsTerminating)
        {
            Log.FlushBestEffort();
        }
    }

    private void CaptureUnobservedTask(object? sender, UnobservedTaskExceptionEventArgs args) =>
        Log.Write(LocalLogEvent.UnobservedTaskException);
}
