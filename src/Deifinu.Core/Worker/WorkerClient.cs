// Adapted from tia-portal-mcp (MIT, same author): TiaMcpServer/Worker/PersistentWorkerTransport.cs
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
        CallAsync<PingResult>(WorkerMethods.Ping, cancellationToken);

    public Task<ListPortalsResult> ListPortalsAsync(
        CancellationToken cancellationToken = default
    ) => CallAsync<ListPortalsResult>(WorkerMethods.ListPortals, cancellationToken);

    /// <summary>Returns the worker's response, which may be an error response.</summary>
    /// <exception cref="WorkerException">No usable response was received.</exception>
    public async Task<RpcResponse> SendAsync(
        string method,
        object? parameters = null,
        TimeSpan? timeout = null,
        CancellationToken cancellationToken = default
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
                    cancellationToken
                )
                .ConfigureAwait(false);
        }
        finally
        {
            _gate.Release();
        }
    }

    public void Dispose()
    {
        _disposed = true;
        Discard();
    }

    private async Task<T> CallAsync<T>(string method, CancellationToken cancellationToken)
        where T : class
    {
        var response = await SendAsync(method, cancellationToken: cancellationToken)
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

    private async Task<RpcResponse> ExchangeAsync(
        RpcRequest request,
        TimeSpan timeout,
        CancellationToken cancellationToken
    )
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        deadline.CancelAfter(timeout);
        try
        {
            var line = ProtocolJson.SerializeLine(request);
            var connection = await WriteAsync(line, deadline.Token).ConfigureAwait(false);

            // Pipe reads cannot be cancelled: the wait is abandoned and ending the worker ends the read.
            var answer = await connection
                .Output.ReadLineAsync()
                .WaitAsync(deadline.Token)
                .ConfigureAwait(false);
            if (answer is null)
            {
                throw new WorkerCrashedException(
                    "The worker exited without answering. " + Discard()
                );
            }

            return Correlate(request, answer);
        }
        catch (OperationCanceledException)
        {
            Discard();
            cancellationToken.ThrowIfCancellationRequested();
            throw new WorkerTimeoutException(
                $"The worker did not answer \"{request.Method}\" within {timeout.TotalSeconds:0.#} seconds. "
                    + "It was stopped and starts again with the next request."
            );
        }
        catch (IOException exception)
        {
            throw new WorkerCrashedException(
                "The connection to the worker broke. " + Discard(),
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

    private RpcResponse Correlate(RpcRequest request, string answer)
    {
        RpcResponse response;
        try
        {
            response = ProtocolJson.ParseResponse(answer);
        }
        catch (ProtocolException exception)
        {
            Discard();
            throw new WorkerProtocolException(
                "The worker answer was not understood. " + exception.Message,
                exception
            );
        }

        if (response.Id != request.Id)
        {
            Discard();
            throw new WorkerProtocolException(
                $"The worker answered with id '{response.Id}' but id '{request.Id}' was expected."
            );
        }

        return response;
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
}
