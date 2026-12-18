using System.Buffers;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Runtime.CompilerServices;
using System.Runtime.ExceptionServices;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Serialization;
using Velopack;

namespace Deifinu.App.Updates;

internal interface IUpdateFeedSource
{
    IAsyncEnumerable<UpdateFeedDocument> GetFeedsAsync(
        UpdateOptions options,
        CancellationToken cancellationToken
    );
}

internal sealed record UpdateFeedDocument(
    byte[] Index,
    byte[] Manifest,
    string? ReleaseTag,
    Action<VelopackAsset> ValidatePackage,
    Func<VelopackAsset, CancellationToken, Task<Stream>> OpenPackageAsync
);

internal sealed class LocalUpdateFeedSource(string folder) : IUpdateFeedSource
{
    public async IAsyncEnumerable<UpdateFeedDocument> GetFeedsAsync(
        UpdateOptions options,
        [EnumeratorCancellation] CancellationToken cancellationToken
    )
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (!File.GetAttributes(folder).HasFlag(FileAttributes.Directory))
        {
            throw new IOException("The update source is not a directory.");
        }

        var channel = FeedFiles.GetChannel(options);
        var index = await ReadOptionalAsync(
            UpdateFeedContract.IndexName(channel),
            FeedFiles.MaxIndexSize,
            cancellationToken
        ).ConfigureAwait(false);
        var manifest = await ReadOptionalAsync(
            UpdateFeedContract.ManifestName(channel),
            FeedFiles.MaxManifestSize,
            cancellationToken
        ).ConfigureAwait(false);
        if (index is null && manifest is null)
        {
            yield break;
        }

        if (index is null || manifest is null)
        {
            throw new InvalidDataException("The update index and its manifest must both be present.");
        }

        yield return new UpdateFeedDocument(index, manifest, null, ValidatePackage, OpenPackageAsync);
    }

    private async Task<byte[]?> ReadOptionalAsync(string name, int maximumSize, CancellationToken cancellationToken)
    {
        try
        {
            await using var stream = OpenFile(name);
            return await FeedFiles.ReadMetadataAsync(stream, maximumSize, cancellationToken).ConfigureAwait(false);
        }
        catch (FileNotFoundException)
        {
            return null;
        }
    }

    private void ValidatePackage(VelopackAsset asset)
    {
        try
        {
            if (new FileInfo(GetPath(asset.FileName)).Length != asset.Size)
            {
                throw new InvalidDataException("The update package size disagrees with the index.");
            }
        }
        catch (FileNotFoundException ex)
        {
            throw new InvalidDataException("The indexed update package is missing from the source folder.", ex);
        }
    }

    private Task<Stream> OpenPackageAsync(VelopackAsset asset, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var stream = OpenFile(asset.FileName);
        if (stream.Length == asset.Size)
        {
            return Task.FromResult<Stream>(stream);
        }

        stream.Dispose();
        throw new InvalidDataException("The update package size changed after discovery.");
    }

    private FileStream OpenFile(string name) =>
        new(GetPath(name), FileMode.Open, FileAccess.Read, FileShare.Read, 4096, FileOptions.Asynchronous);

    private string GetPath(string name)
    {
        FeedFiles.RequireSafeName(name);
        return Path.Combine(folder, name);
    }
}

internal sealed class GitHubUpdateFeedSource(HttpClient client, TimeSpan? metadataTimeout = null) : IUpdateFeedSource
{
    private const string Repository = "Czarnak/deifinu";
    private const string ReleasesEndpoint = $"https://api.github.com/repos/{Repository}/releases";
    private const int MaxReleasePageSize = 16 * 1024 * 1024;
    private readonly TimeSpan _metadataTimeout = metadataTimeout ?? TimeSpan.FromSeconds(15);
    private static readonly HttpClient PublicClient = new(new HttpClientHandler
    {
        AllowAutoRedirect = false,
        UseCookies = false,
    });

    public GitHubUpdateFeedSource() : this(PublicClient) { }

    public async IAsyncEnumerable<UpdateFeedDocument> GetFeedsAsync(
        UpdateOptions options,
        [EnumeratorCancellation] CancellationToken cancellationToken
    )
    {
        var channel = FeedFiles.GetChannel(options);
        ExceptionDispatchInfo? firstReleaseFailure = null;
        var hasNextPage = true;
        for (var page = 1; hasNextPage; page++)
        {
            var result = await ReadReleasePageAsync(page, cancellationToken).ConfigureAwait(false);
            hasNextPage = result.HasNextPage;
            foreach (var release in result.Releases)
            {
                cancellationToken.ThrowIfCancellationRequested();
                UpdateFeedDocument? document;
                try
                {
                    document = await ReadPublishedFeedAsync(release, channel, cancellationToken).ConfigureAwait(false);
                }
                catch (Exception ex) when (!cancellationToken.IsCancellationRequested
                    && ex is InvalidDataException or HttpRequestException or IOException or OperationCanceledException)
                {
                    firstReleaseFailure ??= ExceptionDispatchInfo.Capture(ex);
                    continue;
                }

                if (document is not null)
                {
                    yield return document;
                }
            }
        }

        cancellationToken.ThrowIfCancellationRequested();
        firstReleaseFailure?.Throw();
    }

    private async Task<UpdateFeedDocument?> ReadPublishedFeedAsync(
        GitHubRelease? release,
        string channel,
        CancellationToken cancellationToken
    )
    {
        if (release is null)
        {
            throw new InvalidDataException("GitHub returned an invalid release record.");
        }

        if (release.Draft != false
            || release.PublishedAt is null
            || release.Prerelease != (channel == "beta"))
        {
            return null;
        }

        var indexAsset = FindAsset(release, UpdateFeedContract.IndexName(channel));
        var manifestAsset = FindAsset(release, UpdateFeedContract.ManifestName(channel));
        if (indexAsset is null && manifestAsset is null)
        {
            return null;
        }

        if (indexAsset is null || manifestAsset is null || string.IsNullOrEmpty(release.Tag))
        {
            throw new InvalidDataException("The published release has incomplete update metadata.");
        }

        var index = await ReadAssetAsync(
            release.Tag,
            indexAsset,
            FeedFiles.MaxIndexSize,
            cancellationToken
        ).ConfigureAwait(false);
        var manifest = await ReadAssetAsync(
            release.Tag,
            manifestAsset,
            FeedFiles.MaxManifestSize,
            cancellationToken
        ).ConfigureAwait(false);
        return new UpdateFeedDocument(
            index,
            manifest,
            release.Tag,
            asset => ValidatePackage(release, asset),
            (asset, token) => OpenPackageAsync(release, asset, token)
        );
    }

    private async Task<(GitHubRelease?[] Releases, bool HasNextPage)> ReadReleasePageAsync(
        int page,
        CancellationToken cancellationToken
    )
    {
        using var deadline = StartMetadataDeadline(cancellationToken);
        var endpoint = new Uri(ReleasesEndpoint + "?per_page=100&page=" + page.ToString(CultureInfo.InvariantCulture));
        using var response = await SendAsync(endpoint, "application/vnd.github+json", deadline.Token).ConfigureAwait(false);
        response.EnsureSuccessStatusCode();
        await using var stream = await response.Content.ReadAsStreamAsync(deadline.Token).ConfigureAwait(false);
        var bytes = await FeedFiles.ReadMetadataAsync(stream, MaxReleasePageSize, deadline.Token).ConfigureAwait(false);
        try
        {
            var records = JsonSerializer.Deserialize<GitHubRelease?[]>(bytes)
                ?? throw new InvalidDataException("GitHub returned no release list.");

            // Only the presence of the next relation is used. Requests always target our fixed API endpoint.
            var hasNextPage = response.Headers.TryGetValues("Link", out var links)
                && links.SelectMany(link => link.Split(';'))
                    .Any(part => part.TrimStart().StartsWith("rel=\"next\"", StringComparison.OrdinalIgnoreCase));
            return (records, hasNextPage);
        }
        catch (JsonException ex)
        {
            throw new InvalidDataException("GitHub returned malformed release metadata.", ex);
        }
    }

    private async Task<byte[]> ReadAssetAsync(string tag, GitHubAsset asset, int maximumSize, CancellationToken cancellationToken)
    {
        if (asset.Size > maximumSize)
        {
            throw new InvalidDataException("The release metadata asset is too large.");
        }

        using var deadline = StartMetadataDeadline(cancellationToken);
        using var response = await GetAssetResponseAsync(tag, asset.Name!, deadline.Token).ConfigureAwait(false);
        await using var stream = await response.Content.ReadAsStreamAsync(deadline.Token).ConfigureAwait(false);
        var bytes = await FeedFiles.ReadMetadataAsync(stream, maximumSize, deadline.Token).ConfigureAwait(false);
        if (bytes.LongLength != asset.Size || !DigestMatches(asset, Convert.ToHexString(SHA256.HashData(bytes))))
        {
            throw new InvalidDataException("The downloaded feed metadata does not match the published release asset.");
        }

        return bytes;
    }

    private CancellationTokenSource StartMetadataDeadline(CancellationToken cancellationToken)
    {
        var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        deadline.CancelAfter(_metadataTimeout);
        return deadline;
    }

    private static void ValidatePackage(GitHubRelease release, VelopackAsset asset)
    {
        var releaseAsset = FindAsset(release, asset.FileName);
        if (releaseAsset is null || releaseAsset.Size != asset.Size || !DigestMatches(releaseAsset, asset.SHA256))
        {
            throw new InvalidDataException("The update package does not match an uploaded asset in the published release.");
        }
    }

    private async Task<Stream> OpenPackageAsync(GitHubRelease release, VelopackAsset asset, CancellationToken cancellationToken)
    {
        ValidatePackage(release, asset);
        var response = await GetAssetResponseAsync(release.Tag!, asset.FileName, cancellationToken).ConfigureAwait(false);
        try
        {
            if (response.Content.Headers.ContentLength is long length && length != asset.Size)
            {
                throw new InvalidDataException("The update package size changed after discovery.");
            }

            // The caller owns the stream and must close it, which releases the response connection.
            return await response.Content.ReadAsStreamAsync(cancellationToken).ConfigureAwait(false);
        }
        catch
        {
            response.Dispose();
            throw;
        }
    }

    private async Task<HttpResponseMessage> GetAssetResponseAsync(string tag, string name, CancellationToken cancellationToken)
    {
        FeedFiles.RequireSafeName(tag);
        FeedFiles.RequireSafeName(name);
        var uri = new Uri($"https://github.com/{Repository}/releases/download/{Uri.EscapeDataString(tag)}/{Uri.EscapeDataString(name)}");
        var response = await SendAsync(uri, "application/octet-stream", cancellationToken).ConfigureAwait(false);
        if (response.StatusCode is HttpStatusCode.Found or HttpStatusCode.SeeOther or HttpStatusCode.TemporaryRedirect)
        {
            using (var redirect = response)
            {
                var location = redirect.Headers.Location;
                if (location is null || !IsAssetHost(location))
                {
                    throw new InvalidDataException("GitHub returned an unexpected release asset location.");
                }

                response = await SendAsync(location, "application/octet-stream", cancellationToken).ConfigureAwait(false);
            }
        }

        if (!response.IsSuccessStatusCode)
        {
            using (response)
            {
                response.EnsureSuccessStatusCode();
            }
        }

        return response;
    }

    private async Task<HttpResponseMessage> SendAsync(Uri uri, string accept, CancellationToken cancellationToken)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, uri);
        request.Headers.UserAgent.ParseAdd("Deifinu");
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue(accept));
        return await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken).ConfigureAwait(false);
    }

    private static bool IsAssetHost(Uri uri) =>
        uri.IsAbsoluteUri
        && uri.Scheme == Uri.UriSchemeHttps
        && uri.IsDefaultPort
        && uri.UserInfo.Length == 0
        && uri.Host is "release-assets.githubusercontent.com" or "objects.githubusercontent.com" or "github-releases.githubusercontent.com";

    private static GitHubAsset? FindAsset(GitHubRelease release, string name)
    {
        var matches = release.Assets?.Where(asset => string.Equals(asset?.Name, name, StringComparison.OrdinalIgnoreCase)).ToArray();
        if (matches is null || matches.Length == 0)
        {
            return null;
        }

        if (matches.Length != 1 || matches[0] is not { State: "uploaded", Size: > 0 } asset || asset.Name != name)
        {
            throw new InvalidDataException("The published release contains invalid or ambiguous update assets.");
        }

        return asset;
    }

    private static bool DigestMatches(GitHubAsset asset, string? sha256) =>
        asset.Digest is null || (sha256 is not null && string.Equals(asset.Digest, "sha256:" + sha256, StringComparison.OrdinalIgnoreCase));

    private sealed record GitHubRelease(
        [property: JsonPropertyName("tag_name")] string? Tag,
        [property: JsonPropertyName("draft")] bool? Draft,
        [property: JsonPropertyName("prerelease")] bool? Prerelease,
        [property: JsonPropertyName("published_at")] DateTimeOffset? PublishedAt,
        [property: JsonPropertyName("assets")] GitHubAsset?[]? Assets
    );

    private sealed record GitHubAsset(
        [property: JsonPropertyName("name")] string? Name,
        [property: JsonPropertyName("state")] string? State,
        [property: JsonPropertyName("size")] long Size,
        [property: JsonPropertyName("digest")] string? Digest
    );
}

internal static class FeedFiles
{
    internal const int MaxIndexSize = 4 * 1024 * 1024;
    internal const int MaxManifestSize = 64 * 1024;

    internal static string GetChannel(UpdateOptions options) => options.ExplicitChannel switch
    {
        "stable" => "stable",
        "beta" => "beta",
        _ => throw new ArgumentException("An explicit stable or beta update channel is required.", nameof(options)),
    };

    internal static void RequireSafeName(string name)
    {
        if (string.IsNullOrWhiteSpace(name)
            || name is "." or ".."
            || name.IndexOfAny(['/', '\\', ':', '?', '#', '%']) >= 0
            || name.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0)
        {
            throw new InvalidDataException("The update source contains an invalid file or tag name.");
        }
    }

    internal static async Task<byte[]> ReadMetadataAsync(Stream stream, int maximumSize, CancellationToken cancellationToken)
    {
        using var result = new MemoryStream();
        var buffer = ArrayPool<byte>.Shared.Rent(16 * 1024);
        try
        {
            int count;
            while ((count = await stream.ReadAsync(buffer.AsMemory(), cancellationToken).ConfigureAwait(false)) > 0)
            {
                if (result.Length + count > maximumSize)
                {
                    throw new InvalidDataException("The update source metadata is too large.");
                }

                result.Write(buffer.AsSpan(0, count));
            }

            return result.ToArray();
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(buffer);
        }
    }
}
