using System.Collections.Concurrent;
using System.Globalization;
using System.IO.Compression;
using System.Runtime.CompilerServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Deifinu.App.Updates;
using Velopack;
using Xunit;

namespace Deifinu.Tests.App;

public sealed partial class DesktopUpdateServiceTests : IDisposable
{
    private readonly DirectoryInfo _cache = Directory.CreateTempSubdirectory("deifinu-updates-");
    private UpdatePreferences _preferences = new(UpdateSourceKind.GitHub, null, true, false);

    [Fact]
    public async Task DisabledSourceDoesNotCreateAnUpdateSource()
    {
        _preferences = _preferences with
        {
            Source = UpdateSourceKind.None,
            IncludePrereleases = true,
        };
        var updates = new DesktopUpdateService(
            SemanticVersion.Parse("0.1.0"), _cache.FullName, () => _preferences,
            _ => throw new InvalidOperationException("The update source must stay disabled.")
        );

        var result = await updates.CheckAsync(CancellationToken.None);

        Assert.Equal(DesktopUpdateStatus.Disabled, result.Status);
        Assert.Empty(result.Channels);
    }

    [Fact]
    public async Task ChannelsAreExplicitAndPrereleasesNeedOptIn()
    {
        var source = new TestSource(channel =>
            channel == "stable" ? Feed("0.1.1", "stable") : Feed("0.2.0-rc.10", "beta")
        );
        var updates = Service(source);

        var stable = await updates.CheckAsync(CancellationToken.None);
        Assert.Equal("0.1.1", stable.Offer!.Asset.Version.ToString());
        Assert.Equal(new[] { "stable" }, source.Channels);

        _preferences = _preferences with { IncludePrereleases = true };
        var both = await updates.CheckAsync(CancellationToken.None);
        Assert.Equal("0.2.0-rc.10", both.Offer!.Asset.Version.ToString());
        Assert.Equal(new[] { "beta", "stable", "stable" }, source.Channels.Order());
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task FailedFeedLeavesValidOfferAvailable(bool malformed)
    {
        _preferences = _preferences with { IncludePrereleases = true };
        var updates = Service(
            new TestSource(channel =>
            {
                if (channel == "beta")
                {
                    return Feed("0.2.0-rc.1", "beta");
                }

            throw malformed ? new InvalidDataException() : new IOException();
        }));

        var result = await updates.CheckAsync(CancellationToken.None);

        Assert.Equal(DesktopUpdateStatus.UpdateAvailable, result.Status);
        Assert.Equal("beta", result.Offer!.Channel);
        Assert.True(result.IsIncomplete);
        Assert.Equal(
            malformed ? DesktopUpdateStatus.InvalidFeed : DesktopUpdateStatus.SourceUnavailable,
            result.Channels[0].Status
        );
    }

    [Fact]
    public async Task OlderFinalPackageDoesNotDowngradeAnInstalledPrerelease()
    {
        var updates = Service(new TestSource(_ => Feed("0.1.0", "stable")), "0.2.0-rc.1");

        var result = await updates.CheckAsync(CancellationToken.None);

        Assert.Equal(DesktopUpdateStatus.UpToDate, result.Status);
        Assert.Null(result.Offer);
    }

    [Fact]
    public async Task InvalidManifestDoesNotHideAnotherReleaseInTheSameChannel()
    {
        var damaged = Feed("0.1.2", "stable") with { Manifest = "{}"u8.ToArray() };
        var updates = Service(new TestSource(_ => new[] { damaged, Feed("0.1.1", "stable") }));

        var result = await updates.CheckAsync(CancellationToken.None);

        Assert.Equal(DesktopUpdateStatus.UpdateAvailable, result.Status);
        Assert.Equal("0.1.1", result.Offer!.Asset.Version.ToString());
        Assert.True(result.IsIncomplete);
        Assert.Equal(DesktopUpdateStatus.InvalidFeed, Assert.Single(result.Channels).Status);
    }

    [Fact]
    public async Task DownloadUsesTheSelectedFeedAndVerifiesAgainBeforeApplying()
    {
        var copies = 0;
        var updates = Service(new TestSource(_ => Feed("0.1.1", "stable", () => copies++)));
        var offer = (await updates.CheckAsync(CancellationToken.None)).Offer!;

        var download = await updates.DownloadAsync(offer, CancellationToken.None);
        await updates.VerifyReadyToApplyAsync(download, CancellationToken.None);
        Assert.Equal(1, copies);
        Assert.Equal("DeifinuDesktop-0.1.1-stable-full.nupkg", Path.GetFileName(download.Path));
        Assert.Equal(download, await updates.DownloadAsync(offer, CancellationToken.None));
        Assert.Equal(1, copies);

        await File.AppendAllTextAsync(download.Path, "changed");
        await Assert.ThrowsAsync<InvalidDataException>(() =>
            updates.VerifyReadyToApplyAsync(download, CancellationToken.None)
        );
        Assert.Equal(download, await updates.DownloadAsync(offer, CancellationToken.None));
        Assert.Equal(2, copies);

        _preferences = _preferences with { IncludePrereleases = true };
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            updates.VerifyReadyToApplyAsync(download, CancellationToken.None)
        );
    }

    [Fact]
    public async Task DownloadUsesVerifiedDeltaWithoutTransferringFullPackage()
    {
        var requests = new List<VelopackAssetType>();
        var fixture = CreateDeltaFixture(requests);
        var reconstructed = Package("0.1.1", "stable", CompressionLevel.NoCompression);
        Assert.False(fixture.Full.AsSpan().SequenceEqual(reconstructed));

        var updates = Service(
            new TestSource(_ => fixture.Feed),
            patchDelta: async (old, delta, output, token) =>
            {
                Assert.Equal(fixture.Base, await File.ReadAllBytesAsync(old, token));
                Assert.Equal(fixture.Delta, await File.ReadAllBytesAsync(delta, token));
                await File.WriteAllBytesAsync(output, reconstructed, token);
            }
        );
        var offer = Assert.IsType<DesktopUpdateOffer>(
            (await updates.CheckAsync(CancellationToken.None)).Offer
        );
        var download = await updates.DownloadAsync(offer, CancellationToken.None);

        Assert.Equal(new[] { VelopackAssetType.Delta }, requests);
        Assert.Equal(reconstructed, await File.ReadAllBytesAsync(download.Path));
        await updates.VerifyReadyToApplyAsync(download, CancellationToken.None);

        await File.AppendAllTextAsync(download.Path, "changed after verification");
        await Assert.ThrowsAsync<InvalidDataException>(() =>
            updates.VerifyReadyToApplyAsync(download, CancellationToken.None)
        );
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task BadDeltaOrReconstructedContentsFallBackToVerifiedFullPackage(
        bool corruptDelta
    )
    {
        var requests = new List<VelopackAssetType>();
        var fixture = CreateDeltaFixture(requests, corruptDelta);
        var patches = 0;
        var updates = Service(
            new TestSource(_ => fixture.Feed),
            patchDelta: (_, _, output, token) =>
            {
                patches++;
                return File.WriteAllBytesAsync(
                    output,
                    Package("0.1.1", "stable", payload: "Wrong file contents"),
                    token
                );
            }
        );
        var offer = Assert.IsType<DesktopUpdateOffer>(
            (await updates.CheckAsync(CancellationToken.None)).Offer
        );
        var download = await updates.DownloadAsync(offer, CancellationToken.None);

        Assert.Equal(corruptDelta ? 0 : 1, patches);
        Assert.Equal(new[] { VelopackAssetType.Delta, VelopackAssetType.Full }, requests);
        Assert.Equal(fixture.Full, await File.ReadAllBytesAsync(download.Path));
        await updates.VerifyReadyToApplyAsync(download, CancellationToken.None);
    }

    [Fact]
    public async Task CancelledDeltaDoesNotTransferTheFullPackage()
    {
        using var cancellation = new CancellationTokenSource();
        var requests = new List<VelopackAssetType>();
        var fixture = CreateDeltaFixture(requests);
        var updates = Service(new TestSource(_ => fixture.Feed), patchDelta: (_, _, _, token) =>
        {
            cancellation.Cancel();
            return Task.FromCanceled(token);
        });
        var offer = Assert.IsType<DesktopUpdateOffer>(
            (await updates.CheckAsync(CancellationToken.None)).Offer
        );

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            updates.DownloadAsync(offer, cancellation.Token)
        );
        Assert.Equal(new[] { VelopackAssetType.Delta }, requests);
    }

    private DesktopUpdateService Service(
        IUpdateFeedSource source,
        string installed = "0.1.0",
        Func<string, string, string, CancellationToken, Task>? patchDelta = null,
        TimeProvider? clock = null
    ) =>
        new(
            SemanticVersion.Parse(installed),
            _cache.FullName,
            () => _preferences,
            _ => source,
            patchDelta,
            clock
        );

    private static UpdateFeedDocument Feed(string version, string channel, Action? open = null)
    {
        var package = Package(version, channel);
        var (index, manifest) = FeedMetadata(
            channel,
            PackageEntry(package, version, channel, "Full")
        );
        return new(
            index,
            manifest,
            null,
            _ => { },
            (_, _) =>
            {
                open?.Invoke();
                return Task.FromResult<Stream>(new MemoryStream(package));
            }
        );
    }

    private DeltaFixture CreateDeltaFixture(
        List<VelopackAssetType> requests,
        bool corruptDelta = false
    )
    {
        const string installed = "0.1.0";
        const string target = "0.1.1";
        const string channel = "stable";
        var basePackage = Package(installed, channel);
        var full = Package(target, channel);
        var delta = "synthetic delta"u8.ToArray();
        var deliveredDelta = delta.ToArray();
        if (corruptDelta)
        {
            deliveredDelta[0] = (byte)'!';
        }

        File.WriteAllBytes(
            Path.Combine(_cache.FullName, $"DeifinuDesktop-{installed}-full.nupkg"),
            basePackage
        );
        var deltaEntry = PackageEntry(delta, target, channel, "Delta");
        deltaEntry.Add(
            "DeifinuDelta",
            new
            {
                BaseVersion = installed,
                BaseSize = basePackage.LongLength,
                BaseSha256 = Convert.ToHexString(SHA256.HashData(basePackage)),
                BasePayloadSha256 = PayloadHash(basePackage),
                TargetPayloadSha256 = PayloadHash(full),
            }
        );
        var (index, manifest) = FeedMetadata(
            channel,
            PackageEntry(full, target, channel, "Full"),
            deltaEntry
        );
        var feed = new UpdateFeedDocument(
            index,
            manifest,
            null,
            _ => { },
            (asset, _) =>
            {
                requests.Add(asset.Type);
                return Task.FromResult<Stream>(
                    new MemoryStream(asset.Type == VelopackAssetType.Delta ? deliveredDelta : full)
                );
            }
        );
        return new(basePackage, full, delta, feed);
    }

    private static byte[] Package(
        string version,
        string channel,
        CompressionLevel compression = CompressionLevel.Optimal,
        string payload = "Fixture executable payload"
    )
    {
        using var buffer = new MemoryStream();
        using (var archive = new ZipArchive(buffer, ZipArchiveMode.Create, leaveOpen: true))
        {
            WriteEntry("lib/app/Deifinu.exe", payload);
            WriteEntry(
                "DeifinuDesktop.nuspec",
                $"""
                <package xmlns="http://schemas.microsoft.com/packaging/2010/07/nuspec.xsd">
                  <metadata>
                    <id>DeifinuDesktop</id><version>{version}</version><channel>{channel}</channel>
                    <rid>win-x64</rid><mainExe>Deifinu.exe</mainExe><os>win</os>
                  </metadata>
                </package>
                """
            );

            void WriteEntry(string name, string content)
            {
                var entry = archive.CreateEntry(name, compression);
                entry.LastWriteTime = new DateTimeOffset(2020, 1, 1, 0, 0, 0, TimeSpan.Zero);
                using var writer = new StreamWriter(entry.Open());
                writer.Write(content);
            }
        }

        return buffer.ToArray();
    }

    private static Dictionary<string, object> PackageEntry(
        byte[] package,
        string version,
        string channel,
        string type
    ) =>
        new()
        {
            ["PackageId"] = "DeifinuDesktop",
            ["Version"] = version,
            ["Type"] = type,
            ["FileName"] = $"DeifinuDesktop-{version}-{channel}-{type.ToLowerInvariant()}.nupkg",
            ["Size"] = package.LongLength,
            ["SHA256"] = Convert.ToHexString(SHA256.HashData(package)),
        };

    private static (byte[] Index, byte[] Manifest) FeedMetadata(
        string channel,
        params Dictionary<string, object>[] assets
    )
    {
        var index = JsonSerializer.SerializeToUtf8Bytes(new { Assets = assets });
        var manifestBytes = JsonSerializer.SerializeToUtf8Bytes(
            new
            {
                schemaVersion = 1,
                packageId = "DeifinuDesktop",
                channel,
                runtimeIdentifier = "win-x64",
                indexSha256 = Convert.ToHexString(SHA256.HashData(index)),
            }
        );

        return (index, manifestBytes);
    }

    private static string PayloadHash(byte[] package)
    {
        using var archive = new ZipArchive(new MemoryStream(package), ZipArchiveMode.Read);
        using var digest = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        foreach (
            var entry in archive.Entries.OrderBy(entry => entry.FullName, StringComparer.Ordinal)
        )
        {
            using var contents = entry.Open();
            var bytes = Encoding.UTF8.GetBytes(
                string.Create(
                    CultureInfo.InvariantCulture,
                    $"{entry.FullName}\0{entry.Length}\0{Convert.ToHexString(SHA256.HashData(contents))}\n"
                )
            );
            digest.AppendData(bytes);
        }

        return Convert.ToHexString(digest.GetHashAndReset());
    }

    public void Dispose() => _cache.Delete(recursive: true);

    private sealed record DeltaFixture(
        byte[] Base,
        byte[] Full,
        byte[] Delta,
        UpdateFeedDocument Feed
    );

    private sealed class TestSource(Func<string, UpdateFeedDocument[]> feeds) : IUpdateFeedSource
    {
        internal TestSource(Func<string, UpdateFeedDocument> feed) : this(channel => [feed(channel)]) { }

        internal ConcurrentQueue<string> Channels { get; } = new();

        public async IAsyncEnumerable<UpdateFeedDocument> GetFeedsAsync(
            UpdateOptions options,
            [EnumeratorCancellation] CancellationToken cancellationToken
        )
        {
            Assert.False(options.AllowVersionDowngrade);
            var channel = Assert.IsType<string>(options.ExplicitChannel);
            Channels.Enqueue(channel);
            await Task.Yield();
            cancellationToken.ThrowIfCancellationRequested();
            foreach (var feed in feeds(channel))
            {
                yield return feed;
            }
        }
    }
}
