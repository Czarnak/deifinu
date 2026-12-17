// Adapted from tia-portal-mcp (MIT, same author): TiaMcpServer/Worker/PersistentWorkerTransport.cs
// Upstream: https://github.com/Czarnak/tia-portal-mcp
using System.Globalization;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;

namespace Deifinu.Core.Worker;

/// <summary>
/// Sends requests to one long-lived worker, one at a time. A worker that crashes, hangs or answers
/// nonsense is ended; the next request starts a new one.
/// </summary>
public sealed class WorkerClient(
    IWorkerConnectionFactory factory,
    WorkerClientOptions? options = null
) : IDisposable
{
    private const int MaxWriteAttempts = 2;

    private readonly WorkerClientOptions _options = options ?? new WorkerClientOptions();
    private readonly SemaphoreSlim _gate = new(1, 1);
    private IWorkerConnection? _connection;
    private long _lastId;
    private bool _disposed;

    public Task<PingResult> PingAsync(CancellationToken cancellationToken = default) =>
        CallAsync<PingResult>(WorkerMethods.Ping, cancellationToken: cancellationToken);

    public Task<ListPortalsResult> ListPortalsAsync(
        CancellationToken cancellationToken = default
    ) =>
        CallAsync<ListPortalsResult>(
            WorkerMethods.ListPortals,
            cancellationToken: cancellationToken
        );

    /// <summary>Returns the worker's response, which may be an error response.</summary>
    /// <param name="timeout">Overrides <see cref="WorkerClientOptions.RequestTimeout"/> for this request.</param>
    /// <param name="progress">Receives the worker's progress lines for this request.</param>
    /// <exception cref="WorkerException">No usable response was received.</exception>
    /// <exception cref="OperationCanceledException">
    /// <paramref name="cancellationToken"/> was cancelled. The worker was asked to stop the request and is
    /// ended only if it did not answer within <see cref="WorkerClientOptions.CancelGrace"/>.
    /// </exception>
    public async Task<RpcResponse> SendAsync(
        string method,
        object? parameters = null,
        TimeSpan? timeout = null,
        CancellationToken cancellationToken = default,
        IProgress<WorkerProgress>? progress = null
    )
    {
        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            var id = (++_lastId).ToString(CultureInfo.InvariantCulture);
            var request = RpcRequest.Create(id, method, parameters);
            return await ExchangeAsync(
                    request,
                    timeout ?? _options.RequestTimeout,
                    progress,
                    cancellationToken
                )
                .ConfigureAwait(false);
        }
        finally
        {
            _gate.Release();
        }
    }

    /// <summary>Sends a request and reads its result as <typeparamref name="T"/>.</summary>
    /// <exception cref="WorkerRemoteException">The worker answered with an error.</exception>
    /// <exception cref="WorkerException">No usable response was received.</exception>
    public async Task<T> CallAsync<T>(
        string method,
        object? parameters = null,
        TimeSpan? timeout = null,
        IProgress<WorkerProgress>? progress = null,
        CancellationToken cancellationToken = default
    )
        where T : class
    {
        var response = await SendAsync(method, parameters, timeout, cancellationToken, progress)
            .ConfigureAwait(false);
        if (response.Error is { } error)
        {
            throw new WorkerRemoteException(error.Code, error.Message);
        }

        try
        {
            return ProtocolJson.ReadResult<T>(response);
        }
        catch (ProtocolException exception)
        {
            throw new WorkerProtocolException(exception.Message, exception);
        }
    }

    public void Dispose()
    {
        _disposed = true;
        Discard();
    }

    private async Task<RpcResponse> ExchangeAsync(
        RpcRequest request,
        TimeSpan timeout,
        IProgress<WorkerProgress>? progress,
        CancellationToken cancellationToken
    )
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        deadline.CancelAfter(timeout);
        IWorkerConnection connection;
        try
        {
            connection = await WriteAsync(ProtocolJson.SerializeLine(request), deadline.Token)
                .ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            // Nothing reached the worker, so there is nothing to cancel there.
            Discard();
            cancellationToken.ThrowIfCancellationRequested();
            throw TimedOut(request, timeout, stopped: true);
        }
        catch (IOException exception)
        {
            throw new WorkerCrashedException(
                "The connection to the worker broke. " + Discard(),
                exception
            );
        }

        var lines = new LineReader(connection.Output);
        try
        {
            return await ReadResponseAsync(lines, request, progress, deadline.Token)
                .ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            var late = await TryCancelAsync(connection, lines, request).ConfigureAwait(false);
            if (late is null)
            {
                Discard();
            }
            else if (late.Ok && !cancellationToken.IsCancellationRequested)
            {
                // The result arrived while the cancel was on its way: it is still the answer.
                return late;
            }

            cancellationToken.ThrowIfCancellationRequested();
            throw TimedOut(request, timeout, stopped: late is null);
        }
        catch (IOException exception)
        {
            throw new WorkerCrashedException(
                "The connection to the worker broke. " + Discard(),
                exception
            );
        }
    }

    /// <summary>Reads lines until the request's response, passing its progress lines on.</summary>
    private async Task<RpcResponse> ReadResponseAsync(
        LineReader lines,
        RpcRequest request,
        IProgress<WorkerProgress>? progress,
        CancellationToken cancellationToken
    )
    {
        while (true)
        {
            var answer = await lines.NextAsync(cancellationToken).ConfigureAwait(false);
            if (answer is null)
            {
                throw new WorkerCrashedException(
                    "The worker exited without answering. " + Discard()
                );
            }

            var line = Parse(answer);
            if (line.Id != request.Id)
            {
                Discard();
                throw new WorkerProtocolException(
                    $"The worker answered with id '{line.Id}' but id '{request.Id}' was expected."
                );
            }

            if (line.Response is { } response)
            {
                return response;
            }

            progress?.Report(line.Progress!);
        }
    }

    /// <summary>
    /// Asks the worker to stop the request and waits a short while for its answer, so a cooperative
    /// worker keeps its process and its attached session. Null when no answer came: the caller ends it.
    /// </summary>
    private async Task<RpcResponse?> TryCancelAsync(
        IWorkerConnection connection,
        LineReader lines,
        RpcRequest request
    )
    {
        using var grace = new CancellationTokenSource(_options.CancelGrace);
        try
        {
            await connection
                .Input.WriteLineAsync(ProtocolJson.SerializeCancelLine(request.Id))
                .WaitAsync(grace.Token)
                .ConfigureAwait(false);
            await connection.Input.FlushAsync(grace.Token).ConfigureAwait(false);
            return await ReadResponseAsync(lines, request, progress: null, grace.Token)
                .ConfigureAwait(false);
        }
        catch (Exception exception)
            when (exception is OperationCanceledException or IOException or WorkerException)
        {
            return null;
        }
    }

    private static WorkerTimeoutException TimedOut(
        RpcRequest request,
        TimeSpan timeout,
        bool stopped
    ) =>
        new(
            $"The worker did not answer \"{request.Method}\" within {timeout.TotalSeconds:0.#} seconds. "
                + (
                    stopped
                        ? "It was stopped and starts again with the next request."
                        : "The request was cancelled; the worker keeps running."
                )
        );

    private WorkerLine Parse(string answer)
    {
        try
        {
            return ProtocolJson.ParseWorkerLine(answer);
        }
        catch (ProtocolException exception)
        {
            Discard();
            throw new WorkerProtocolException(
                "The worker answer was not understood. " + exception.Message,
                exception
            );
        }
    }

    private async Task<IWorkerConnection> WriteAsync(
        string line,
        CancellationToken cancellationToken
    )
    {
        for (var attempt = 1; ; attempt++)
        {
            if (_connection is null or { HasExited: true })
            {
                Discard();
                _connection = factory.Start();
            }

            var connection = _connection;
            try
            {
                await connection
                    .Input.WriteLineAsync(line)
                    .WaitAsync(cancellationToken)
                    .ConfigureAwait(false);
                await connection.Input.FlushAsync(cancellationToken).ConfigureAwait(false);
                return connection;
            }
            // The worker died before it received the request, so sending it again is safe.
            catch (IOException) when (attempt < MaxWriteAttempts)
            {
                Discard();
            }
        }
    }

    /// <summary>Ends the current worker, if any, and returns its last error output.</summary>
    private string Discard()
    {
        var connection = Interlocked.Exchange(ref _connection, null);
        if (connection is null)
        {
            return string.Empty;
        }

        using (connection)
        {
            connection.Kill();
            return connection.RecentDiagnostics;
        }
    }

    /// <summary>
    /// Pipe reads cannot be cancelled: a read whose wait is abandoned stays pending and delivers the next
    /// line to the next wait, so no line is lost between the cancelled wait and the cancel's answer.
    /// </summary>
    private sealed class LineReader(TextReader output)
    {
        private Task<string?>? _pending;

        public async Task<string?> NextAsync(CancellationToken cancellationToken)
        {
            _pending ??= output.ReadLineAsync();
            var line = await _pending.WaitAsync(cancellationToken).ConfigureAwait(false);
            _pending = null;
            return line;
        }
    }
}
