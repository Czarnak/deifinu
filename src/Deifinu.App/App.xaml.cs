using System.Windows;
using System.Windows.Threading;
using Deifinu.Core.Hosting;
using Deifinu.Core.Logging;

namespace Deifinu.App;

public partial class App : Application
{
    public App()
        : this(ApplicationPaths.Resolve(ApplicationMode.Development)) { }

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
