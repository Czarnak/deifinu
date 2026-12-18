using System.Collections.Concurrent;
using System.IO.Compression;
using System.Runtime.CompilerServices;
using System.Security.Cryptography;
using System.Text.Json;
using Deifinu.App.Updates;
using Velopack;
using Xunit;

namespace Deifinu.Tests.App;

public sealed class DesktopUpdateServiceTests : IDisposable
{
    private readonly DirectoryInfo _cache = Directory.CreateTempSubdirectory("deifinu-updates-");
    private UpdatePreferences _preferences = new(UpdateSourceKind.GitHub, null, true, false);

    [Fact]
    public async Task DisabledSourceDoesNotCreateAnUpdateSource()
    {
        _preferences = _preferences with { Source = UpdateSourceKind.None, IncludePrereleases = true };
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
        var updates = Service(new TestSource(channel =>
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

    private DesktopUpdateService Service(IUpdateFeedSource source, string installed = "0.1.0") =>
        new(SemanticVersion.Parse(installed), _cache.FullName, () => _preferences, _ => source);

    private static UpdateFeedDocument Feed(string version, string channel, Action? open = null)
    {
        using var buffer = new MemoryStream();
        using (var archive = new ZipArchive(buffer, ZipArchiveMode.Create, leaveOpen: true))
        {
            using var manifest = new StreamWriter(archive.CreateEntry("DeifinuDesktop.nuspec").Open());
            manifest.Write($"""
                <package xmlns="http://schemas.microsoft.com/packaging/2010/07/nuspec.xsd">
                  <metadata>
                    <id>DeifinuDesktop</id><version>{version}</version><channel>{channel}</channel>
                    <rid>win-x64</rid><mainExe>Deifinu.exe</mainExe><os>win</os>
                  </metadata>
                </package>
                """);
        }

        var package = buffer.ToArray();
        var index = JsonSerializer.SerializeToUtf8Bytes(new
        {
            Assets = new[]
            {
                new
                {
                    PackageId = "DeifinuDesktop",
                    Version = version,
                    Type = "Full",
                    FileName = $"DeifinuDesktop-{version}-{channel}-full.nupkg",
                    Size = package.LongLength,
                    SHA256 = Convert.ToHexString(SHA256.HashData(package)),
                },
            },
        });
        var manifestBytes = JsonSerializer.SerializeToUtf8Bytes(new
        {
            schemaVersion = 1,
            packageId = "DeifinuDesktop",
            channel,
            runtimeIdentifier = "win-x64",
            indexSha256 = Convert.ToHexString(SHA256.HashData(index)),
        });
        return new(index, manifestBytes, null, _ => { }, (_, _) =>
        {
            open?.Invoke();
            return Task.FromResult<Stream>(new MemoryStream(package));
        });
    }

    public void Dispose() => _cache.Delete(recursive: true);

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
