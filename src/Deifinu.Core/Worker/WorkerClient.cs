// Adapted from tia-portal-mcp (MIT, same author): TiaMcpServer/Worker/PersistentWorkerTransport.cs
// Upstream: https://github.com/Czarnak/tia-portal-mcp
using System.Globalization;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Core.HostMessages;

namespace Deifinu.Core.Worker;

public enum WorkerDisconnectStatus
{
    Disconnected,
    Lost,
    Busy,
    Failed,
}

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
    private IWorkerConnection? _closingConnection;
    private volatile LiveAttachment? _attachment;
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
            if (_closingConnection is { HasExited: false })
            {
                throw new WorkerRemoteException(
                    HostErrorCodes.WorkspaceBusy,
                    "The worker is still shutting down."
                );
            }

            var request = CreateRequest(method, parameters);
            var response = await ExchangeAsync(
                    request,
                    timeout ?? _options.RequestTimeout,
                    progress,
                    cancellationToken
                )
                .ConfigureAwait(false);
            TrackAttachment(method, response);
            return response;
        }
        finally
        {
            _gate.Release();
        }
    }

    /// <summary>Checks the latest acknowledged attachment without starting or talking to a worker.</summary>
    public bool IsAttachedTo(Guid workerAttachmentId) =>
        workerAttachmentId != Guid.Empty
        && _attachment is { } attachment
        && attachment.Id == workerAttachmentId
        && ReferenceEquals(attachment.Connection, Volatile.Read(ref _connection))
        && !attachment.Connection.HasExited;

    /// <summary>Confirms a TIA detach on the existing worker and lets it stop without forcing exit.</summary>
    public async Task<WorkerDisconnectStatus> DisconnectAsync(
        Guid workerAttachmentId,
        CancellationToken cancellationToken = default
    )
    {
        if (!await _gate.WaitAsync(0, cancellationToken).ConfigureAwait(false))
        {
            return WorkerDisconnectStatus.Busy;
        }

        try
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            if (!IsAttachedTo(workerAttachmentId) || _connection is not { } connection)
            {
                return WorkerDisconnectStatus.Lost;
            }

            var status = await RequestDetachAsync(connection, workerAttachmentId, cancellationToken)
                .ConfigureAwait(false);
            if (status == WorkerDisconnectStatus.Disconnected)
            {
                await CloseAndDrainAsync(connection, CancellationToken.None).ConfigureAwait(false);
            }

            return status;
        }
        finally
        {
            _gate.Release();
        }
    }

    /// <summary>Stops an idle, unattached worker before an updater handoff, without starting or killing it.</summary>
    public async Task<bool> TryStopIdleAsync(CancellationToken cancellationToken = default)
    {
        if (!await _gate.WaitAsync(0, cancellationToken).ConfigureAwait(false))
        {
            return false;
        }

        try
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            if (_connection is not { } connection)
            {
                return true;
            }

            if (connection.HasExited || ReferenceEquals(connection, _closingConnection))
            {
                return await CloseAndDrainAsync(connection, cancellationToken)
                    .ConfigureAwait(false);
            }

            if (_attachment is not null)
            {
                return false;
            }

            var status = await RequestDetachAsync(connection, Guid.Empty, cancellationToken)
                .ConfigureAwait(false);
            return (status == WorkerDisconnectStatus.Disconnected || connection.HasExited)
                && await CloseAndDrainAsync(connection, cancellationToken).ConfigureAwait(false);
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
        return ReadResult<T>(response);
    }

    /// <summary>Sends a live request only to the worker that acknowledged the expected attachment.</summary>
    public async Task<T> CallAttachedAsync<T>(
        Guid workerAttachmentId,
        string method,
        object? parameters = null,
        TimeSpan? timeout = null,
        IProgress<WorkerProgress>? progress = null,
        CancellationToken cancellationToken = default
    )
        where T : class
    {
        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            if (!IsAttachedTo(workerAttachmentId) || _connection is not { } connection)
            {
                throw AttachedWorkerLost();
            }

            RpcResponse response;
            try
            {
                response = await ExchangeAsync(
                        CreateRequest(method, parameters),
                        timeout ?? _options.RequestTimeout,
                        progress,
                        cancellationToken,
                        connection
                    )
                    .ConfigureAwait(false);
            }
            catch (WorkerException) when (!IsAttachedTo(workerAttachmentId))
            {
                throw AttachedWorkerLost();
            }

            TrackAttachment(method, response);
            return ReadResult<T>(response);
        }
        finally
        {
            _gate.Release();
        }
    }

    private static WorkerRemoteException AttachedWorkerLost() =>
        new(
            ErrorCodes.SessionLost,
            "The attached TIA worker is no longer available. Attach again to continue."
        );

    private static T ReadResult<T>(RpcResponse response)
        where T : class
    {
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

    private RpcRequest CreateRequest(string method, object? parameters) =>
        RpcRequest.Create((++_lastId).ToString(CultureInfo.InvariantCulture), method, parameters);

    private void TrackAttachment(string method, RpcResponse response)
    {
        if (response.Error?.Code is ErrorCodes.SessionLost or ErrorCodes.OpennessAccessDenied)
        {
            _attachment = null;
        }
        else if (method == WorkerMethods.SessionAttach)
        {
            _attachment = null;
            if (!response.Ok || _connection is not { } connection)
            {
                return;
            }

            try
            {
                var attached = ProtocolJson.ReadResult<SessionAttachResult>(response);
                _attachment =
                    attached.WorkerAttachmentId == Guid.Empty
                        ? null
                        : new LiveAttachment(connection, attached.WorkerAttachmentId);
            }
            catch (ProtocolException)
            {
                _attachment = null;
            }
        }
    }

    private async Task<WorkerDisconnectStatus> RequestDetachAsync(
        IWorkerConnection connection,
        Guid attachmentId,
        CancellationToken cancellationToken
    )
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        deadline.CancelAfter(_options.RequestTimeout);
        var request = CreateRequest(
            WorkerMethods.SessionDetach,
            new SessionDetachParams { WorkerAttachmentId = attachmentId }
        );

        try
        {
            await connection
                .Input.WriteLineAsync(ProtocolJson.SerializeLine(request))
                .WaitAsync(deadline.Token)
                .ConfigureAwait(false);
            await connection.Input.FlushAsync(deadline.Token).ConfigureAwait(false);
            var answer = await new LineReader(connection.Output)
                .NextAsync(deadline.Token)
                .ConfigureAwait(false);
            if (answer is null)
            {
                await CloseAndDrainAsync(connection, CancellationToken.None).ConfigureAwait(false);
                return WorkerDisconnectStatus.Lost;
            }

            var line = ProtocolJson.ParseWorkerLine(answer);
            var response = line.Id == request.Id ? line.Response : null;
            if (response?.Error is { } error)
            {
                if (
                    error.Code
                    is ErrorCodes.SessionLost
                        or ErrorCodes.NotAttached
                        or ErrorCodes.OpennessAccessDenied
                )
                {
                    _attachment = null;
                    return WorkerDisconnectStatus.Lost;
                }

                return WorkerDisconnectStatus.Failed;
            }

            if (
                response is not null
                && ProtocolJson.ReadResult<SessionDetachResult>(response)
                    is { Confirmed: true } result
                && result.WorkerAttachmentId == attachmentId
            )
            {
                return WorkerDisconnectStatus.Disconnected;
            }
        }
        catch (Exception exception) when (exception is IOException or ObjectDisposedException)
        {
            await CloseAndDrainAsync(connection, CancellationToken.None).ConfigureAwait(false);
            return WorkerDisconnectStatus.Lost;
        }
        catch (Exception exception)
            when (exception is ProtocolException or OperationCanceledException)
        {
            // A half-finished or malformed exchange cannot be reused for a different request.
        }

        await CloseAndDrainAsync(connection, CancellationToken.None).ConfigureAwait(false);
        cancellationToken.ThrowIfCancellationRequested();
        return WorkerDisconnectStatus.Failed;
    }

    private async Task<bool> CloseAndDrainAsync(
        IWorkerConnection connection,
        CancellationToken cancellationToken
    )
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        deadline.CancelAfter(_options.CancelGrace);
        try
        {
            _attachment = null;
            if (!connection.HasExited && !ReferenceEquals(connection, _closingConnection))
            {
                _closingConnection = connection;
                try
                {
                    await connection
                        .Input.DisposeAsync()
                        .AsTask()
                        .WaitAsync(deadline.Token)
                        .ConfigureAwait(false);
                }
                catch (Exception exception)
                    when (exception is IOException or InvalidOperationException)
                {
                    // Closing a pipe can race its final write or the worker's exit.
                }
            }

            while (!connection.HasExited)
            {
                await Task.Delay(TimeSpan.FromMilliseconds(20), deadline.Token)
                    .ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            return false;
        }

        if (
            ReferenceEquals(
                Interlocked.CompareExchange(ref _connection, null, connection),
                connection
            )
        )
        {
            _closingConnection = null;
            connection.Dispose();
        }

        return true;
    }

    private async Task<RpcResponse> ExchangeAsync(
        RpcRequest request,
        TimeSpan timeout,
        IProgress<WorkerProgress>? progress,
        CancellationToken cancellationToken,
        IWorkerConnection? attached = null
    )
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        deadline.CancelAfter(timeout);
        IWorkerConnection connection;
        try
        {
            var line = ProtocolJson.SerializeLine(request);
            if (attached is null)
            {
                connection = await WriteAsync(line, deadline.Token).ConfigureAwait(false);
            }
            else
            {
                connection = attached;
                await WriteLineAsync(connection, line, deadline.Token).ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException)
        {
            // Nothing reached the worker, so there is nothing to cancel there.
            await EndFailedExchangeAsync(attached).ConfigureAwait(false);
            cancellationToken.ThrowIfCancellationRequested();
            throw TimedOut(request, timeout, stopped: attached is null);
        }
        catch (IOException exception)
        {
            var diagnostics = await EndFailedExchangeAsync(attached).ConfigureAwait(false);
            throw new WorkerCrashedException(
                "The connection to the worker broke. " + diagnostics,
                exception
            );
        }
        catch (ObjectDisposedException) when (attached is not null)
        {
            await EndFailedExchangeAsync(attached).ConfigureAwait(false);
            throw AttachedWorkerLost();
        }

        var lines = new LineReader(connection.Output);
        try
        {
            return await ReadResponseAsync(
                    lines,
                    request,
                    progress,
                    deadline.Token,
                    attached is null
                )
                .ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            var late = await TryCancelAsync(connection, lines, request, attached is null)
                .ConfigureAwait(false);
            if (late is null)
            {
                await EndFailedExchangeAsync(attached).ConfigureAwait(false);
            }
            else if (late.Ok && !cancellationToken.IsCancellationRequested)
            {
                // The result arrived while the cancel was on its way: it is still the answer.
                return late;
            }

            cancellationToken.ThrowIfCancellationRequested();
            throw TimedOut(request, timeout, stopped: late is null && attached is null);
        }
        catch (Exception exception)
            when (exception is IOException
                || (exception is ObjectDisposedException && attached is not null)
            )
        {
            var diagnostics = await EndFailedExchangeAsync(attached).ConfigureAwait(false);
            throw new WorkerCrashedException(
                "The connection to the worker broke. " + diagnostics,
                exception
            );
        }
        catch (WorkerException) when (attached is not null)
        {
            await EndFailedExchangeAsync(attached).ConfigureAwait(false);
            throw;
        }
    }

    private async Task<string> EndFailedExchangeAsync(IWorkerConnection? attached)
    {
        if (attached is null)
        {
            return Discard();
        }

        var diagnostics = attached.RecentDiagnostics;
        await CloseAndDrainAsync(attached, CancellationToken.None).ConfigureAwait(false);
        return diagnostics;
    }

    /// <summary>Reads lines until the request's response, passing its progress lines on.</summary>
    private async Task<RpcResponse> ReadResponseAsync(
        LineReader lines,
        RpcRequest request,
        IProgress<WorkerProgress>? progress,
        CancellationToken cancellationToken,
        bool discardOnFailure
    )
    {
        while (true)
        {
            var answer = await lines.NextAsync(cancellationToken).ConfigureAwait(false);
            if (answer is null)
            {
                throw new WorkerCrashedException(
                    "The worker exited without answering. "
                        + (discardOnFailure ? Discard() : string.Empty)
                );
            }

            var line = Parse(answer, discardOnFailure);
            if (line.Id != request.Id)
            {
                if (discardOnFailure)
                {
                    Discard();
                }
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
        RpcRequest request,
        bool discardOnFailure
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
            return await ReadResponseAsync(
                    lines,
                    request,
                    progress: null,
                    grace.Token,
                    discardOnFailure
                )
                .ConfigureAwait(false);
        }
        catch (Exception exception)
            when (exception
                    is OperationCanceledException
                        or IOException
                        or WorkerException
                        or ObjectDisposedException
            )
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

    private WorkerLine Parse(string answer, bool discardOnFailure)
    {
        try
        {
            return ProtocolJson.ParseWorkerLine(answer);
        }
        catch (ProtocolException exception)
        {
            if (discardOnFailure)
            {
                Discard();
            }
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
            cancellationToken.ThrowIfCancellationRequested();
            if (_connection is null or { HasExited: true })
            {
                Discard();
                _connection = factory.Start(cancellationToken);
                cancellationToken.ThrowIfCancellationRequested();
            }

            var connection = _connection;
            try
            {
                await WriteLineAsync(connection, line, cancellationToken).ConfigureAwait(false);
                return connection;
            }
            // The worker died before it received the request, so sending it again is safe.
            catch (IOException) when (attempt < MaxWriteAttempts)
            {
                Discard();
            }
        }
    }

    private static async Task WriteLineAsync(
        IWorkerConnection connection,
        string line,
        CancellationToken cancellationToken
    )
    {
        await connection
            .Input.WriteLineAsync(line)
            .WaitAsync(cancellationToken)
            .ConfigureAwait(false);
        await connection.Input.FlushAsync(cancellationToken).ConfigureAwait(false);
    }

    /// <summary>Ends the current worker, if any, and returns its last error output.</summary>
    private string Discard()
    {
        var connection = Interlocked.Exchange(ref _connection, null);
        _attachment = null;
        _closingConnection = null;
        if (connection is null)
        {
            return string.Empty;
        }

        using (connection)
        {
            if (!connection.HasExited)
            {
                connection.Kill();
            }
            return connection.RecentDiagnostics;
        }
    }

    private sealed record LiveAttachment(IWorkerConnection Connection, Guid Id);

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
