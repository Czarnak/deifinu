// Adapted from tia-portal-mcp (MIT, same author): TiaMcpServer/Worker/PersistentWorkerTransport.cs
// Upstream: https://github.com/Czarnak/tia-portal-mcp
using System.Collections.Concurrent;
using System.ComponentModel;
using System.Diagnostics;
using System.Text;
using Deifinu.Core.Hosting;
using Deifinu.Core.Logging;

namespace Deifinu.Core.Worker;

/// <summary>Starts the worker executable with redirected standard streams.</summary>
public sealed class ProcessWorkerConnectionFactory(string? workerPath = null)
    : IWorkerConnectionFactory
{
    private const string WorkerExecutableName = "Deifinu.Worker.exe";
    private readonly string _workerPath = workerPath ?? DefaultWorkerPath;
    private readonly VerifiedWorkerCache? _workerCache;
    private readonly LocalDiagnosticLog? _log;

    public ProcessWorkerConnectionFactory(string? workerPath, LocalDiagnosticLog log)
        : this(workerPath) => _log = log;

    private ProcessWorkerConnectionFactory(
        string workerPath,
        VerifiedWorkerCache workerCache,
        LocalDiagnosticLog? log
    )
        : this(workerPath)
    {
        _workerCache = workerCache;
        _log = log;
    }

    /// <summary>The build places the worker in worker\ next to the application.</summary>
    public static string DefaultWorkerPath =>
        Path.Combine(AppContext.BaseDirectory, "worker", WorkerExecutableName);

    public static ProcessWorkerConnectionFactory ForApplication(
        ApplicationPaths paths,
        string? applicationDirectory = null,
        LocalDiagnosticLog? log = null
    )
    {
        var applicationRoot = applicationDirectory ?? AppContext.BaseDirectory;
        var workerDirectory = Path.Combine(applicationRoot, "worker");
        var lockFile =
            paths.Mode == ApplicationMode.Development
                ? null
                : Path.Combine(applicationRoot, "worker.lock");
        return new(
            Path.Combine(workerDirectory, WorkerExecutableName),
            new VerifiedWorkerCache(workerDirectory, paths.WorkerRoot, lockFile),
            log
        );
    }

    public IWorkerConnection Start() => Start(CancellationToken.None);

    public IWorkerConnection Start(CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var session = _log is null ? Guid.Empty : Guid.NewGuid();
        try
        {
            return _workerCache is null
                ? StartWorker(_workerPath, _log, session, cancellationToken)
                : _workerCache.Start(
                    path => StartWorker(path, _log, session, cancellationToken),
                    cancellationToken
                );
        }
        catch (WorkerCrashedException)
        {
            _log?.Write(LocalLogEvent.WorkerStartFailed, session);
            throw;
        }
    }

    private static IWorkerConnection StartWorker(
        string workerPath,
        LocalDiagnosticLog? log,
        Guid session,
        CancellationToken cancellationToken
    )
    {
        if (!File.Exists(workerPath))
        {
            throw new WorkerCrashedException(
                $"The worker was not found at '{workerPath}'. Rebuild or reinstall Deifinu."
            );
        }

        try
        {
            cancellationToken.ThrowIfCancellationRequested();
            return new ProcessWorkerConnection(workerPath, log, session);
        }
        catch (Win32Exception exception)
        {
            throw new WorkerCrashedException(
                $"The worker at '{workerPath}' could not be started: {exception.Message}",
                exception
            );
        }
    }

    private sealed class ProcessWorkerConnection : IWorkerConnection
    {
        private const int KeptErrorLines = 20;
        private static readonly TimeSpan ExitWait = TimeSpan.FromSeconds(2);
        private static readonly UTF8Encoding Utf8NoBom = new(
            encoderShouldEmitUTF8Identifier: false
        );

        private readonly ConcurrentQueue<string> _errorLines = new();
        private readonly Process _process;
        private readonly Task _errorPump;
        private readonly LocalDiagnosticLog? _log;
        private readonly Guid _session;
        private readonly object _exitLogGate = new();
        private bool _exitWritten;
        private bool _disposed;

        public ProcessWorkerConnection(string path, LocalDiagnosticLog? log, Guid session)
        {
            _log = log;
            _session = session;
            var startInfo = new ProcessStartInfo(path)
            {
                WorkingDirectory = Path.GetDirectoryName(path),
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                CreateNoWindow = true,
                StandardInputEncoding = Utf8NoBom,
                StandardOutputEncoding = Utf8NoBom,
                StandardErrorEncoding = Utf8NoBom,
            };
            _process = Process.Start(startInfo)!;
            ProcessId = _process.Id;
            _log?.Write(LocalLogEvent.WorkerStarted, _session);
            _errorPump = Task.Run(PumpErrorsAsync);
            if (_log is not null)
            {
                _ = ObserveExitAsync();
            }
        }

        public TextWriter Input => _process.StandardInput;

        public TextReader Output => _process.StandardOutput;

        public bool HasExited => _disposed || _process.HasExited;

        public int? ProcessId { get; }

        public string RecentDiagnostics => string.Join(" | ", _errorLines);

        public void Kill()
        {
            if (_disposed)
            {
                return;
            }

            try
            {
                _process.Kill();
            }
            catch (Exception exception)
                when (exception is InvalidOperationException or Win32Exception)
            {
                // The process is already gone or going.
            }

            var exited = _process.WaitForExit(ExitWait);
            // Let the last error lines arrive.
            _errorPump.Wait(ExitWait);
            if (exited)
            {
                RecordExit();
            }
        }

        public void Dispose()
        {
            if (_disposed)
            {
                return;
            }

            if (!HasExited)
            {
                Kill();
            }
            else
            {
                _errorPump.Wait(ExitWait);
                RecordExit();
            }
            _disposed = true;
            _process.Dispose();
        }

        private async Task PumpErrorsAsync()
        {
            try
            {
                while (
                    await _process.StandardError.ReadLineAsync().ConfigureAwait(false) is { } line
                )
                {
                    if (string.IsNullOrWhiteSpace(line))
                    {
                        continue;
                    }

                    _errorLines.Enqueue(line.Trim());
                    while (_errorLines.Count > KeptErrorLines)
                    {
                        _errorLines.TryDequeue(out _);
                    }

                    _log?.Write(LocalLogEvent.WorkerStandardError, _session);
                }
            }
            catch (Exception exception) when (exception is IOException or ObjectDisposedException)
            {
                // The stream closed while the process was being ended.
            }
        }

        private async Task ObserveExitAsync()
        {
            try
            {
                await _process.WaitForExitAsync().ConfigureAwait(false);
            }
            catch (Exception exception)
                when (exception is InvalidOperationException or Win32Exception)
            {
                // Kill records an observed exit before closing the process handle.
                return;
            }

            RecordExit();
        }

        private void RecordExit()
        {
            if (_log is null)
            {
                return;
            }

            lock (_exitLogGate)
            {
                if (_exitWritten)
                {
                    return;
                }

                int? exitCode = null;
                try
                {
                    exitCode = _process.ExitCode;
                }
                catch (Exception exception)
                    when (exception is InvalidOperationException or Win32Exception)
                {
                    // Closing the handle can race the exit observer.
                }

                _log.Write(LocalLogEvent.WorkerExited, _session, exitCode);
                _exitWritten = true;
            }
        }
    }
}
