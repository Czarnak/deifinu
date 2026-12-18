using System.IO;
using System.Text.RegularExpressions;
using Deifinu.Core.Diagnostics;

namespace Deifinu.App.Startup;

internal enum ViewerFailure
{
    RuntimeMissing,
    RuntimeIncompatible,
    ProfileInaccessible,
    AssetsMissing,
    InitializationTimedOut,
    InitializationFailed,
}

internal sealed class ViewerStartupException(ViewerFailure failure) : Exception
{
    internal ViewerFailure Failure { get; } = failure;
}

internal sealed record ViewerStartupResult(string? RuntimeVersion, ViewerFailure? Failure);

internal static partial class ViewerStartup
{
    // Vite emits a local module and any stylesheets under the assets directory.
    [GeneratedRegex("<(?:script|link)\\b[^>]*?\\s(?:src|href)=[\"']\\./(?<path>assets/[A-Za-z0-9._-]+\\.(?:js|css))[\"']")]
    private static partial Regex EntryAssets();

    internal static bool HasViewerAssets(string webRoot)
    {
        try
        {
            var html = File.ReadAllText(Path.Combine(webRoot, "index.html"));
            var entries = EntryAssets().Matches(html).Select(match => match.Groups["path"].Value);
            return entries.Any(path => path.EndsWith(".js", StringComparison.Ordinal))
                && entries.All(path => File.Exists(Path.Combine(webRoot, path)));
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
        {
            return false;
        }
    }

    internal static async Task<ViewerStartupResult> RunAsync(
        string webRoot,
        Func<Action<string>, CancellationToken, Task> startBrowser,
        TimeSpan timeout,
        CancellationToken cancellationToken
    )
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (!HasViewerAssets(webRoot))
        {
            return new(null, ViewerFailure.AssetsMissing);
        }

        string? runtimeVersion = null;
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        deadline.CancelAfter(timeout);
        try
        {
            // The browser adapter waits with this token at every asynchronous startup boundary.
            await startBrowser(version => runtimeVersion = version, deadline.Token);
            deadline.Token.ThrowIfCancellationRequested();
            return new(runtimeVersion, null);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (OperationCanceledException) when (deadline.IsCancellationRequested)
        {
            return new(runtimeVersion, ViewerFailure.InitializationTimedOut);
        }
        catch (ViewerStartupException exception)
        {
            return new(runtimeVersion, exception.Failure);
        }
        catch (Exception)
        {
            return new(runtimeVersion, ViewerFailure.InitializationFailed);
        }
    }

    internal static string DiagnosticCode(ViewerFailure failure) => failure switch
    {
        ViewerFailure.RuntimeMissing => ViewerStartupErrorCodes.RuntimeMissing,
        ViewerFailure.RuntimeIncompatible => ViewerStartupErrorCodes.RuntimeIncompatible,
        ViewerFailure.ProfileInaccessible => ViewerStartupErrorCodes.ProfileInaccessible,
        ViewerFailure.AssetsMissing => ViewerStartupErrorCodes.AssetsMissing,
        ViewerFailure.InitializationTimedOut => ViewerStartupErrorCodes.InitializationTimedOut,
        _ => ViewerStartupErrorCodes.InitializationFailed,
    };
}
