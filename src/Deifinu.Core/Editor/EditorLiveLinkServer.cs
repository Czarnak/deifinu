using System.IO.Pipes;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text.Json;

namespace Deifinu.Core.Editor;

/// <summary>One opt-in listener for the open editor project and the interactive Windows user.</summary>
internal sealed class EditorLiveLinkServer : IDisposable, IAsyncDisposable
{
    private static readonly TimeSpan TransferTimeout = TimeSpan.FromSeconds(5);
    private readonly CancellationTokenSource _stopping = new();
    private readonly NamedPipeServerStream _pipe;
    private readonly Task _listener;
    private readonly Lazy<Task> _shutdown;

    private EditorLiveLinkServer(
        NamedPipeServerStream pipe,
        Func<EditorLiveLinkRequest, CancellationToken, Task<EditorLiveLinkResult>> apply
    )
    {
        _pipe = pipe;
        _listener = Task.Run(() => ListenAsync(apply, _stopping.Token));
        _shutdown = new(ShutdownAsync);
    }

    public static EditorLiveLinkServer Start(
        string projectRoot,
        Func<EditorLiveLinkRequest, CancellationToken, Task<EditorLiveLinkResult>> apply
    )
    {
        ArgumentNullException.ThrowIfNull(apply);
        var user = EditorLiveLinkProtocol.CurrentUser();
        var security = new PipeSecurity();
        security.SetOwner(user);
        // The user SID remains specific to the account when Windows uses a group as token owner.
        security.AddAccessRule(new(user, PipeAccessRights.FullControl, AccessControlType.Allow));
        security.AddAccessRule(
            new(
                new SecurityIdentifier(WellKnownSidType.NetworkSid, null),
                PipeAccessRights.FullControl,
                AccessControlType.Deny
            )
        );
        var pipe = NamedPipeServerStreamAcl.Create(
            EditorLiveLinkProtocol.PipeName(projectRoot, user),
            PipeDirection.InOut,
            1,
            PipeTransmissionMode.Byte,
            PipeOptions.Asynchronous | PipeOptions.FirstPipeInstance,
            0,
            0,
            security
        );
        return new(pipe, apply);
    }

    private async Task ListenAsync(
        Func<EditorLiveLinkRequest, CancellationToken, Task<EditorLiveLinkResult>> apply,
        CancellationToken stopping
    )
    {
        try
        {
            while (!stopping.IsCancellationRequested)
            {
                await _pipe.WaitForConnectionAsync(stopping).ConfigureAwait(false);
                try
                {
                    await ServeAsync(apply, stopping).ConfigureAwait(false);
                }
                catch (IOException)
                {
                    // This client disconnected during the transfer. Never apply the batch again.
                }
                catch (OperationCanceledException) when (!stopping.IsCancellationRequested)
                {
                    // A client stalled while reading or writing its frame.
                }
                finally
                {
                    if (!stopping.IsCancellationRequested)
                    {
                        _pipe.Disconnect();
                    }
                }
            }
        }
        catch (Exception exception)
            when (stopping.IsCancellationRequested
                && exception is OperationCanceledException or ObjectDisposedException or IOException
            )
        {
            // Closing the project also closes its pending connection.
        }
    }

    private async Task ServeAsync(
        Func<EditorLiveLinkRequest, CancellationToken, Task<EditorLiveLinkResult>> apply,
        CancellationToken stopping
    )
    {
        EditorLiveLinkRequest request;
        using var receive = CancellationTokenSource.CreateLinkedTokenSource(stopping);
        receive.CancelAfter(TransferTimeout);
        try
        {
            request = await EditorLiveLinkProtocol
                .ReadAsync<EditorLiveLinkRequest>(_pipe, receive.Token)
                .ConfigureAwait(false);
        }
        catch (Exception exception) when (exception is JsonException or InvalidDataException)
        {
            await ReplyAsync(
                    EditorLiveLinkResult.Failure(
                        "invalid_live_request",
                        "The live link request is invalid or too large."
                    ),
                    stopping
                )
                .ConfigureAwait(false);
            return;
        }

        stopping.ThrowIfCancellationRequested();
        EditorLiveLinkResult result;
        try
        {
            result =
                request.Batch.ValueKind == JsonValueKind.Object
                    ? await apply(request, stopping).ConfigureAwait(false)
                    : EditorLiveLinkResult.Failure(
                        "invalid_batch",
                        "The edit batch must be a JSON object."
                    );
        }
        catch (Exception) when (!stopping.IsCancellationRequested)
        {
            result = EditorLiveLinkResult.Failure(
                "live_link_result_unknown",
                "The editor failed to report the live edit result. Check the app before sending another batch."
            );
        }
        await ReplyAsync(result, stopping).ConfigureAwait(false);
    }

    private async Task ReplyAsync(EditorLiveLinkResult result, CancellationToken stopping)
    {
        byte[] bytes;
        try
        {
            bytes = EditorLiveLinkProtocol.Encode(result);
        }
        catch (InvalidDataException)
        {
            // Applying can succeed even when a client cannot receive its report.
            bytes = EditorLiveLinkProtocol.Encode(
                EditorLiveLinkResult.Failure(
                    "live_link_result_unknown",
                    "The live edit result was too large. Check the app before sending another batch."
                )
            );
        }

        using var send = CancellationTokenSource.CreateLinkedTokenSource(stopping);
        send.CancelAfter(TransferTimeout);
        await EditorLiveLinkProtocol.WriteAsync(_pipe, bytes, send.Token).ConfigureAwait(false);
        // Wait for the client to read the response and close. Disconnect discards unread bytes.
        await _pipe.ReadAsync(new byte[1], send.Token).ConfigureAwait(false);
    }

    public void Dispose() => _ = _shutdown.Value;

    public ValueTask DisposeAsync() => new(_shutdown.Value);

    private async Task ShutdownAsync()
    {
        _stopping.Cancel();
        _pipe.Dispose();
        try
        {
            await _listener.ConfigureAwait(false);
        }
        finally
        {
            _stopping.Dispose();
        }
    }
}
