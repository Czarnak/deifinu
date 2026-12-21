using System.Diagnostics;
using System.IO;
using System.Windows;
using System.Windows.Threading;
using Deifinu.App.Bridge;
using Deifinu.App.Rendering;
using Deifinu.App.Updates;
using Deifinu.Core.Hosting;
using Deifinu.Core.Logging;

namespace Deifinu.App;

public partial class App : Application
{
    private DesktopTheme? _desktopTheme;

    [STAThread]
    public static int Main(string[] args)
    {
        if (ScreenRenderHost.IsRenderRequest(args))
        {
            return ScreenRenderHost.Run(args);
        }

        if (DesktopUpdateRestart.IsHelper(args))
        {
            var status = DesktopUpdateRestart.RunHelper(args);
            if (status == DesktopUpdateHelperStatus.Failed)
            {
                MessageBox.Show(
                    DesktopText.Get("UpdateRestartHelperFailed"),
                    "Deifinu",
                    MessageBoxButton.OK,
                    MessageBoxImage.Warning
                );
            }

            return status == DesktopUpdateHelperStatus.Started ? 0 : 1;
        }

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

        InstallationActivityGate? activityGate = null;
        InstallationHostLease? hostLease = null;
        if (paths?.UpdateCoordinationRoot is { } coordinationRoot)
        {
            activityGate = new InstallationActivityGate(
                Path.Combine(coordinationRoot, "installation-activity"),
                installationRoot: paths.PortableRoot ?? coordinationRoot
            );
            var resume = DesktopUpdateRestart.ReadResumeNonce(args);
            var blocker = EnterInstallation(activityGate, resume, out hostLease);
            if (blocker != InstallationBlockReason.None)
            {
                MessageBox.Show(
                    DesktopText.Get(blocker switch
                    {
                        InstallationBlockReason.LaunchStatusUnknown => "UpdateLaunchStatusUnknown",
                        InstallationBlockReason.CoordinationUnavailable => "UpdateCoordinationUnavailable",
                        _ => "UpdateInProgress",
                    }),
                    "Deifinu",
                    MessageBoxButton.OK,
                    MessageBoxImage.Warning
                );
                return 1;
            }
        }

        using var installationLease = hostLease;
        DesktopUpdateStartup.Create(args, paths).SetAutoApplyOnStartup(false).Run();
        if (paths is null)
        {
            return 0;
        }

        var app = new App(paths, activityGate, hostLease);
        app.InitializeComponent();
        return app.Run();
    }

    private static InstallationBlockReason EnterInstallation(
        InstallationActivityGate gate, Guid? resume, out InstallationHostLease? lease
    )
    {
        var deadline = Stopwatch.StartNew();
        var status = gate.TryEnter(InstallationHostRole.Desktop, out lease, resume);
        while (resume.HasValue && status == InstallationBlockReason.ResumePending
            && deadline.Elapsed < TimeSpan.FromSeconds(15))
        {
            Thread.Sleep(75);
            status = gate.TryEnter(InstallationHostRole.Desktop, out lease, resume);
        }

        return status;
    }

    internal App(
        ApplicationPaths paths,
        InstallationActivityGate? activityGate = null,
        InstallationHostLease? hostLease = null
    )
    {
        Paths = paths;
        ActivityGate = activityGate;
        HostLease = hostLease;
        Workspaces = TemporaryWorkspaceStore.ForApplication(paths);
        Log = new LocalDiagnosticLog(paths.DataRoot, LocalLogHost.Desktop);
        DispatcherUnhandledException += CaptureDispatcherFailure;
        AppDomain.CurrentDomain.UnhandledException += CaptureDomainFailure;
        TaskScheduler.UnobservedTaskException += CaptureUnobservedTask;
    }

    internal ApplicationPaths Paths { get; }
    internal InstallationActivityGate? ActivityGate { get; }
    internal InstallationHostLease? HostLease { get; }
    internal TemporaryWorkspaceStore Workspaces { get; }
    internal LocalDiagnosticLog Log { get; }

    internal void SetViewerTheme(bool dark) => _desktopTheme?.SetViewerTheme(dark);

    protected override void OnStartup(StartupEventArgs e)
    {
        _desktopTheme = new DesktopTheme(this);
        DevelopmentSettingsMigration.Run(Paths);
        Workspaces.SweepAbandoned();
        Log.Write(LocalLogEvent.DesktopStarted);
        base.OnStartup(e);
    }

    protected override void OnExit(ExitEventArgs e)
    {
        base.OnExit(e);
        _desktopTheme?.Dispose();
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
