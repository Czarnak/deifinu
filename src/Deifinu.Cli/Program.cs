using System.Text;
using Deifinu.Cli;
using Deifinu.Core.Doctor;
using Deifinu.Core.Hosting;
using Deifinu.Core.Logging;
using Deifinu.Core.Worker;

ApplicationPaths paths;
try
{
    paths = ApplicationPaths.ResolveForExecutable();
    paths.EnsurePortableRootWritable();
}
catch (PortableRootUnavailableException ex)
{
    Console.Error.WriteLine(ex.Message);
    return 1;
}

InstallationHostLease? hostLease = null;
if (paths.UpdateCoordinationRoot is { } coordinationRoot)
{
    var gate = new InstallationActivityGate(
        Path.Combine(coordinationRoot, "installation-activity"),
        installationRoot: paths.PortableRoot ?? coordinationRoot
    );
    var blocker = gate.TryEnter(InstallationHostRole.Cli, out hostLease);
    if (blocker != InstallationBlockReason.None)
    {
        Console.Error.WriteLine(blocker switch
        {
            InstallationBlockReason.LaunchStatusUnknown => "The last Deifinu update's launch status is unknown.",
            InstallationBlockReason.CoordinationUnavailable => "Deifinu could not coordinate access to this installation.",
            _ => "A Deifinu update is in progress. Try again after it completes.",
        });
        return 1;
    }
}

using var installationLease = hostLease;
var workspaces = TemporaryWorkspaceStore.ForApplication(paths);
var log = new LocalDiagnosticLog(paths.DataRoot, LocalLogHost.Cli);
AppDomain.CurrentDomain.UnhandledException += CaptureDomainFailure;
TaskScheduler.UnobservedTaskException += CaptureUnobservedTask;
DevelopmentSettingsMigration.Run(paths);
workspaces.SweepAbandoned();
log.Write(LocalLogEvent.CliStarted);

// Redirected output is read by other programs: write UTF-8 whatever code page the console uses.
// An interactive console keeps its own writer, so its code page is left alone.
var app = new CliApp(
    () => DoctorRunner.CreateDefault().Run(),
    ProcessWorkerConnectionFactory.ForApplication(paths, log: log),
    Console.IsOutputRedirected ? Utf8Writer(Console.OpenStandardOutput()) : Console.Out,
    Console.IsErrorRedirected ? Utf8Writer(Console.OpenStandardError()) : Console.Error,
    Console.In,
    workspaces
);

var exitCode = await app.RunAsync(args);
if (exitCode != 0)
{
    log.Write(LocalLogEvent.CliFailed, exitCode: exitCode);
}
AppDomain.CurrentDomain.UnhandledException -= CaptureDomainFailure;
TaskScheduler.UnobservedTaskException -= CaptureUnobservedTask;
log.Dispose();
return exitCode;

void CaptureDomainFailure(object? sender, UnhandledExceptionEventArgs args)
{
    log.Write(LocalLogEvent.AppDomainUnhandledException);
    if (args.IsTerminating)
    {
        log.FlushBestEffort();
    }
}

void CaptureUnobservedTask(object? sender, UnobservedTaskExceptionEventArgs args) =>
    log.Write(LocalLogEvent.UnobservedTaskException);

static TextWriter Utf8Writer(Stream stream) =>
    new StreamWriter(stream, new UTF8Encoding(encoderShouldEmitUTF8Identifier: false))
    {
        AutoFlush = true,
    };
