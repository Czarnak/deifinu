using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using Deifinu.App.Updates;
using Velopack;
using Xunit;

namespace Deifinu.Tests.App;

public sealed class UpdateFeedSourceTests
{
    private const string IndexFile = "releases.stable.json";
    private const string ManifestFile = "deifinu-updates.stable.json";
    private const string PackageFile = "DeifinuDesktop-0.1.0-stable-full.nupkg";
    private static readonly byte[] Index = "synthetic index"u8.ToArray();
    private static readonly byte[] Manifest = "synthetic manifest"u8.ToArray();
    private static readonly byte[] Package = "synthetic package"u8.ToArray();

    [Fact]
    public async Task ReachableEmptyFolderDiffersFromUnavailableFolderAndIncompleteFeed()
    {
        using var folder = new LocalFeedFolder();
        Assert.Empty(await ReadFeedsAsync(new LocalUpdateFeedSource(folder.Path)));
        var missingFolder = new LocalUpdateFeedSource(Path.Combine(folder.Path, "missing-share"));
        Assert.IsAssignableFrom<IOException>(await Record.ExceptionAsync(() => ReadFeedsAsync(missingFolder)));

        folder.Write(IndexFile, Index);
        await Assert.ThrowsAsync<InvalidDataException>(() => ReadFeedsAsync(new LocalUpdateFeedSource(folder.Path)));
    }

    [Fact]
    public async Task LocalPackageMustExistAndItsSizeMustMatchTheSelectedAsset()
    {
        using var folder = new LocalFeedFolder();
        folder.Write(IndexFile, Index);
        folder.Write(ManifestFile, Manifest);
        var document = Assert.Single(await ReadFeedsAsync(new LocalUpdateFeedSource(folder.Path)));
        Assert.Equal(Index, document.Index);
        Assert.Equal(Manifest, document.Manifest);
        Assert.Null(document.ReleaseTag);

        Assert.Throws<InvalidDataException>(() => document.ValidatePackage(TestPackage()));
        folder.Write(PackageFile, Package);
        document.ValidatePackage(TestPackage());
        Assert.Throws<InvalidDataException>(() => document.ValidatePackage(TestPackage(size: 1)));

        await using var stream = await document.OpenPackageAsync(TestPackage(), CancellationToken.None);
        using var copied = new MemoryStream();
        await stream.CopyToAsync(copied);
        Assert.Equal(Package, copied.ToArray());
    }

    [Fact]
    public async Task GitHubPaginatesPastTenPrereleasesAndIgnoresDraftAndUnpublishedReleases()
    {
        var publishedStable = StableRelease();
        var firstPage = Enumerable.Range(1, 10)
            .Select(number => Release($"v0.2.0-rc.{number}", prerelease: true))
            .Append(Release("v0.2.0", draft: true, assets: StableAssets()))
            .Append(Release("v0.3.0", published: false, assets: StableAssets()))
            .ToArray();
        using var handler = new TestHandler(request =>
        {
            if (request.Host == "api.github.com" && request.Query.EndsWith("page=1", StringComparison.Ordinal))
            {
                var response = JsonResponse(firstPage);
                response.Headers.TryAddWithoutValidation("Link", "<https://example.invalid/ignore>; rel=\"next\"");
                return response;
            }

            if (request.Host == "api.github.com" && request.Query.EndsWith("page=2", StringComparison.Ordinal))
            {
                return JsonResponse(new[] { publishedStable });
            }

            if (request.AbsolutePath.EndsWith("/v0.1.0/" + PackageFile, StringComparison.Ordinal))
            {
                var redirect = new HttpResponseMessage(HttpStatusCode.Found);
                redirect.Headers.Location = new Uri("https://release-assets.githubusercontent.com/package");
                return redirect;
            }

            if (request.Host == "release-assets.githubusercontent.com")
            {
                return BytesResponse(Package);
            }

            return StableMetadata(request);
        });
        using var client = new HttpClient(handler);

        var document = Assert.Single(await ReadFeedsAsync(new GitHubUpdateFeedSource(client)));
        Assert.Equal("v0.1.0", document.ReleaseTag);
        Assert.Equal(Index, document.Index);
        Assert.Equal(Manifest, document.Manifest);
        document.ValidatePackage(TestPackage());
        Assert.Throws<InvalidDataException>(() => document.ValidatePackage(TestPackage(sha256: new string('0', 64))));
        await using var stream = await document.OpenPackageAsync(TestPackage(), CancellationToken.None);
        using var copied = new MemoryStream();
        await stream.CopyToAsync(copied);
        Assert.Equal(Package, copied.ToArray());
        Assert.DoesNotContain(handler.Requests, uri => uri.Host == "example.invalid");
        Assert.Equal(2, handler.Requests.Count(uri => uri.Host == "api.github.com"));
    }

    [Fact]
    public async Task GitHubBetaChannelInspectsPublishedPrereleasesOfTheSameChannel()
    {
        const string betaIndex = "releases.beta.json";
        const string betaManifest = "deifinu-updates.beta.json";
        const string betaTag = "v0.2.0-rc.2";
        using var handler = new TestHandler(request => request.AbsolutePath switch
        {
            "/repos/Czarnak/deifinu/releases" => JsonResponse(new[]
            {
                StableRelease(),
                Release(betaTag, prerelease: true, assets: [Asset(betaIndex, Index), Asset(betaManifest, Manifest)]),
            }),
            $"/Czarnak/deifinu/releases/download/{betaTag}/{betaIndex}" => BytesResponse(Index),
            $"/Czarnak/deifinu/releases/download/{betaTag}/{betaManifest}" => BytesResponse(Manifest),
            _ => throw new InvalidOperationException("Unexpected update request: " + request),
        });
        using var client = new HttpClient(handler);
        var document = Assert.Single(await ReadFeedsAsync(new GitHubUpdateFeedSource(client), "beta"));
        Assert.Equal(betaTag, document.ReleaseTag);
    }

    [Fact]
    public async Task LaterUnavailableGitHubPageDoesNotEraseAFeedAlreadyYielded()
    {
        using var handler = new TestHandler(request =>
        {
            if (request.Host != "api.github.com")
            {
                return StableMetadata(request);
            }

            if (!request.Query.EndsWith("page=1", StringComparison.Ordinal))
            {
                return new HttpResponseMessage(HttpStatusCode.ServiceUnavailable);
            }

            var response = JsonResponse(new[] { StableRelease() });
            response.Headers.TryAddWithoutValidation("Link", "<https://api.github.com/repos/Czarnak/deifinu/releases?page=2>; rel=\"next\"");
            return response;
        });
        using var client = new HttpClient(handler);
        await using var feeds = new GitHubUpdateFeedSource(client).GetFeedsAsync(Options(), CancellationToken.None).GetAsyncEnumerator();
        Assert.True(await feeds.MoveNextAsync());
        Assert.Equal("v0.1.0", feeds.Current.ReleaseTag);
        await Assert.ThrowsAsync<HttpRequestException>(() => feeds.MoveNextAsync().AsTask());
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task GitHubReturnsAnOlderValidReleaseBeforeReportingTheNewerReleaseFailure(bool incompleteMetadata)
    {
        object[] assets = incompleteMetadata ? [Asset(IndexFile, Index)] : StableAssets();
        using var handler = new TestHandler(request =>
        {
            if (request.Host == "api.github.com")
            {
                return JsonResponse(new[] { Release("v0.2.0", assets: assets), StableRelease() });
            }

            if (request.AbsolutePath.Contains("/v0.2.0/", StringComparison.Ordinal))
            {
                return new HttpResponseMessage(HttpStatusCode.ServiceUnavailable);
            }

            return StableMetadata(request);
        });
        using var client = new HttpClient(handler);
        await using var feeds = new GitHubUpdateFeedSource(client).GetFeedsAsync(Options(), CancellationToken.None).GetAsyncEnumerator();
        Assert.True(await feeds.MoveNextAsync());
        Assert.Equal("v0.1.0", feeds.Current.ReleaseTag);

        var failure = await Record.ExceptionAsync(() => feeds.MoveNextAsync().AsTask());
        if (incompleteMetadata)
        {
            Assert.IsType<InvalidDataException>(failure);
        }
        else
        {
            Assert.IsType<HttpRequestException>(failure);
        }
    }

    [Fact]
    public async Task GitHubMetadataDeadlineCancelsAStalledResponseBody()
    {
        using var handler = new TestHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StreamContent(new StalledStream()),
        });
        using var client = new HttpClient(handler);
        var source = new GitHubUpdateFeedSource(client, TimeSpan.FromMilliseconds(500));

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => ReadFeedsAsync(source));
        Assert.Single(handler.Requests);
    }

    [Fact]
    public async Task GitHubRejectsAnAssetRedirectOutsideTheApprovedDownloadHosts()
    {
        using var handler = new TestHandler(request =>
        {
            if (request.Host == "api.github.com")
            {
                return JsonResponse(new[] { StableRelease() });
            }

            var redirect = new HttpResponseMessage(HttpStatusCode.Found);
            redirect.Headers.Location = new Uri("https://example.invalid/package");
            return redirect;
        });
        using var client = new HttpClient(handler);
        await Assert.ThrowsAsync<InvalidDataException>(() => ReadFeedsAsync(new GitHubUpdateFeedSource(client)));
        Assert.DoesNotContain(handler.Requests, uri => uri.Host == "example.invalid");
    }

    private static async Task<List<UpdateFeedDocument>> ReadFeedsAsync(IUpdateFeedSource source, string channel = "stable")
    {
        var documents = new List<UpdateFeedDocument>();
        await foreach (var document in source.GetFeedsAsync(Options(channel), CancellationToken.None))
        {
            documents.Add(document);
        }

        return documents;
    }

    private static UpdateOptions Options(string channel = "stable") =>
        new() { ExplicitChannel = channel, AllowVersionDowngrade = false };

    private static VelopackAsset TestPackage(long? size = null, string? sha256 = null) =>
        new() { FileName = PackageFile, Size = size ?? Package.Length, SHA256 = sha256 ?? Hash(Package) };

    private static object StableRelease() => Release("v0.1.0", assets: StableAssets());

    private static object[] StableAssets() => [Asset(IndexFile, Index), Asset(ManifestFile, Manifest), Asset(PackageFile, Package)];

    private static object Release(string tag, bool prerelease = false, bool draft = false, bool published = true, object[]? assets = null) =>
        new { tag_name = tag, prerelease, draft, published_at = published ? "2026-01-01T10:00:00Z" : null, assets = assets ?? [] };

    private static object Asset(string name, byte[] bytes) =>
        new { name, size = bytes.Length, state = "uploaded", digest = "sha256:" + Hash(bytes) };

    private static string Hash(byte[] bytes) => Convert.ToHexString(SHA256.HashData(bytes));

    private static HttpResponseMessage JsonResponse(object value) =>
        BytesResponse(System.Text.Json.JsonSerializer.SerializeToUtf8Bytes(value), "application/json");

    private static HttpResponseMessage StableMetadata(Uri uri) => uri.AbsolutePath switch
    {
        "/Czarnak/deifinu/releases/download/v0.1.0/" + IndexFile => BytesResponse(Index),
        "/Czarnak/deifinu/releases/download/v0.1.0/" + ManifestFile => BytesResponse(Manifest),
        _ => throw new InvalidOperationException("Unexpected update request: " + uri),
    };

    private static HttpResponseMessage BytesResponse(byte[] bytes, string mediaType = "application/octet-stream") =>
        new(HttpStatusCode.OK) { Content = new ByteArrayContent(bytes) { Headers = { ContentType = new MediaTypeHeaderValue(mediaType) } } };

    private sealed class TestHandler(Func<Uri, HttpResponseMessage> respond) : HttpMessageHandler
    {
        public List<Uri> Requests { get; } = [];

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Assert.Null(request.Headers.Authorization);
            Requests.Add(request.RequestUri!);
            return Task.FromResult(respond(request.RequestUri!));
        }
    }

    private sealed class LocalFeedFolder : IDisposable
    {
        private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("deifinu-feed-");

        public string Path => _root.FullName;

        public void Write(string name, byte[] data) => File.WriteAllBytes(System.IO.Path.Combine(Path, name), data);

        public void Dispose() => _root.Delete(recursive: true);
    }

    private sealed class StalledStream : MemoryStream
    {
        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            await Task.Delay(Timeout.InfiniteTimeSpan, cancellationToken);
            return 0;
        }
    }
}
