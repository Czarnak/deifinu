using System.IO.Pipes;
using System.Security.Principal;
using System.Text.Json;

namespace Deifinu.Core.Editor;

internal static class EditorLiveLinkClient
{
    private static readonly TimeSpan ConnectTimeout = TimeSpan.FromSeconds(2);
    private static readonly TimeSpan ResultTimeout = TimeSpan.FromSeconds(45);

    public static async Task<EditorLiveLinkResult> SendAsync(
        string projectRoot,
        EditorLiveLinkRequest request,
        CancellationToken cancellationToken = default
    )
    {
        if (!OperatingSystem.IsWindows())
            return EditorLiveLinkResult.Failure(
                "live_link_unsupported",
                "The live link requires Windows."
            );

        byte[] bytes;
        try
        {
            bytes = EditorLiveLinkProtocol.Encode(request);
        }
        catch (InvalidDataException exception)
        {
            return EditorLiveLinkResult.Failure("live_batch_too_large", exception.Message);
        }

        var user = EditorLiveLinkProtocol.CurrentUser();
        using var pipe = new NamedPipeClientStream(
            ".",
            EditorLiveLinkProtocol.PipeName(projectRoot, user),
            PipeDirection.InOut,
            PipeOptions.Asynchronous,
            TokenImpersonationLevel.Identification
        );
        try
        {
            await pipe.ConnectAsync(ConnectTimeout, cancellationToken).ConfigureAwait(false);
            if (!user.Equals(pipe.GetAccessControl().GetOwner(typeof(SecurityIdentifier))))
            {
                return EditorLiveLinkResult.Failure(
                    "live_link_access_denied",
                    "The live link belongs to a different Windows user."
                );
            }
        }
        catch (TimeoutException)
        {
            return EditorLiveLinkResult.Failure(
                "live_link_unavailable",
                "The live link could not be reached. Open this project in Deifinu and enable the live link."
            );
        }
        catch (Exception exception) when (exception is UnauthorizedAccessException or IOException)
        {
            return EditorLiveLinkResult.Failure(
                "live_link_access_denied",
                "The CLI could not connect securely to the Deifinu live link."
            );
        }

        using var resultTimeout = CancellationTokenSource.CreateLinkedTokenSource(
            cancellationToken
        );
        resultTimeout.CancelAfter(ResultTimeout);
        try
        {
            await EditorLiveLinkProtocol
                .WriteAsync(pipe, bytes, resultTimeout.Token)
                .ConfigureAwait(false);
            return await EditorLiveLinkProtocol
                .ReadAsync<EditorLiveLinkResult>(pipe, resultTimeout.Token)
                .ConfigureAwait(false);
        }
        catch (Exception exception)
            when (exception
                    is IOException
                        or InvalidDataException
                        or JsonException
                        or OperationCanceledException
            )
        {
            return EditorLiveLinkResult.Failure(
                "live_link_result_unknown",
                "The live link closed before returning a result. Check the app before sending another batch."
            );
        }
    }
}
