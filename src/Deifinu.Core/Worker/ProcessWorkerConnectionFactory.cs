// Adapted from tia-portal-mcp (MIT, same author): TiaMcpServer/Worker/PersistentWorkerTransport.cs
// Upstream: https://github.com/Czarnak/tia-portal-mcp
using System.Collections.Concurrent;
using System.ComponentModel;
using System.Diagnostics;
using System.Text;
using Deifinu.Core.Hosting;

namespace Deifinu.Core.Worker;

/// <summary>Starts the worker executable with redirected standard streams.</summary>
public sealed class ProcessWorkerConnectionFactory(string? workerPath = null)
    : IWorkerConnectionFactory
{
    private const string WorkerExecutableName = "Deifinu.Worker.exe";
    private readonly string _workerPath = workerPath ?? DefaultWorkerPath;
    private readonly VerifiedWorkerCache? _workerCache;

    private ProcessWorkerConnectionFactory(string workerPath, VerifiedWorkerCache workerCache)
        : this(workerPath) => _workerCache = workerCache;

    /// <summary>The build places the worker in worker\ next to the application.</summary>
    public static string DefaultWorkerPath =>
        Path.Combine(AppContext.BaseDirectory, "worker", WorkerExecutableName);

    public static ProcessWorkerConnectionFactory ForApplication(
        ApplicationPaths paths,
        string? applicationDirectory = null
    )
    {
        var applicationRoot = applicationDirectory ?? AppContext.BaseDirectory;
        var workerDirectory = Path.Combine(applicationRoot, "worker");
        var lockFile = paths.Mode == ApplicationMode.Development
            ? null
            : Path.Combine(applicationRoot, "worker.lock");
        return new(
            Path.Combine(workerDirectory, WorkerExecutableName),
            new VerifiedWorkerCache(workerDirectory, paths.WorkerRoot, lockFile)
        );
    }

    public IWorkerConnection Start() =>
        _workerCache is null ? StartWorker(_workerPath) : _workerCache.Start(StartWorker);

    private static IWorkerConnection StartWorker(string workerPath)
    {
        if (!File.Exists(workerPath))
        {
            throw new WorkerCrashedException(
                $"The worker was not found at '{workerPath}'. Rebuild or reinstall Deifinu."
            );
        }

        try
        {
            return new ProcessWorkerConnection(workerPath);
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
        private bool _disposed;

        public ProcessWorkerConnection(string path)
        {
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
            _errorPump = Task.Run(PumpErrorsAsync);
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

            _process.WaitForExit(ExitWait);
            // Let the last error lines arrive.
            _errorPump.Wait(ExitWait);
        }

        public void Dispose()
        {
            if (_disposed)
            {
                return;
            }

            Kill();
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
                }
            }
            catch (Exception exception) when (exception is IOException or ObjectDisposedException)
            {
                // The stream closed while the process was being ended.
            }
        }
    }
}
