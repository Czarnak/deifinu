using System.IO.Compression;
using System.Security.Cryptography;
using System.Text.Json;
using Deifinu.App.Updates;
using Velopack;
using Xunit;

namespace Deifinu.Tests.App;

public sealed class UpdateFeedContractTests
{
    private const string Beta = UpdateFeedContract.BetaChannel;
    private const string Stable = UpdateFeedContract.StableChannel;
    private static readonly string Hash = new('a', 64);

    [Fact]
    public void ReadsAStockChannelIndexBoundToTheManifest()
    {
        var index = Index(
            Entry("0.1.0-rc.2", Beta),
            Entry("0.1.0-rc.10", Beta),
            Entry("0.1.0-rc.10", Beta, type: "Delta")
        );

        var packages = UpdateFeedContract.Parse(index, Manifest(index), Beta, releaseTag: null);

        Assert.Equal(3, packages.Count);
        Assert.Equal(VelopackAssetType.Delta, packages[2].Type);
        Assert.Equal(Hash.ToUpperInvariant(), packages[0].SHA256);
        Assert.True(UpdateFeedContract.CompareVersions(packages[0].Version, packages[1].Version) < 0);
        Assert.Equal("releases.beta.json", UpdateFeedContract.IndexName(Beta));
        Assert.Equal("deifinu-updates.beta.json", UpdateFeedContract.ManifestName(Beta));
    }

    [Theory]
    [InlineData("1.0.0-rc.9", "1.0.0-rc.10")]
    [InlineData("1.0.0-rc.2147483648", "1.0.0-rc.10000000000")]
    [InlineData("1.0.0-ALPHA", "1.0.0-alpha")]
    [InlineData("1.0.0-alpha", "1.0.0-alpha.1")]
    [InlineData("1.0.0-rc.1", "1.0.0")]
    [InlineData("1.0.0", "1.1.0-rc.1")]
    [InlineData("1.0.0-999", "1.0.0-alpha")]
    public void ComparesVersionsBySemVerPrecedence(string earlier, string later) =>
        Assert.True(UpdateFeedContract.CompareVersions(SemanticVersion.Parse(earlier), SemanticVersion.Parse(later)) < 0);

    [Fact]
    public void BuildMetadataDoesNotAffectSemVerPrecedence() => Assert.Equal(
        0,
        UpdateFeedContract.CompareVersions(SemanticVersion.Parse("1.0.0+build.2"), SemanticVersion.Parse("1.0.0+build.1"))
    );

    [Fact]
    public void ALocalEmptyIndexIsDifferentFromAnIncompleteGitHubRelease()
    {
        var index = Index();
        Assert.Empty(UpdateFeedContract.Parse(index, Manifest(index, Stable), Stable, releaseTag: null));
        Assert.Throws<InvalidDataException>(() => UpdateFeedContract.Parse(index, Manifest(index, Stable), Stable, "v0.1.0"));
    }

    [Theory]
    [InlineData(2, "DeifinuDesktop", Beta, "win-x64")]
    [InlineData(1, "AnotherProduct", Beta, "win-x64")]
    [InlineData(1, "DeifinuDesktop", Stable, "win-x64")]
    [InlineData(1, "DeifinuDesktop", Beta, "win-arm64")]
    public void RejectsMismatchedPackagingManifest(int schema, string packageId, string channel, string rid)
    {
        var index = Index(Entry("0.1.0-rc.1", Beta));
        var manifest = Manifest(index, channel, schema, packageId, rid);

        Assert.Throws<InvalidDataException>(() => UpdateFeedContract.Parse(index, manifest, Beta, releaseTag: null));
    }

    [Fact]
    public void RejectsAnIndexWithDifferentBytesEvenWhenItsAssetsAreUnchanged()
    {
        var index = Index(Entry("0.1.0", Stable));
        var manifest = Manifest(index, Stable);
        var differentlyFormatted = index.Append((byte)' ').ToArray();

        Assert.Throws<InvalidDataException>(() => UpdateFeedContract.Parse(differentlyFormatted, manifest, Stable, releaseTag: null));
    }

    [Theory]
    [InlineData("0.1.0", Beta, "Full", "DeifinuDesktop")]
    [InlineData("0.1.0-rc.1", Stable, "Full", "DeifinuDesktop")]
    [InlineData("0.1.0-rc.01", Beta, "Full", "DeifinuDesktop")]
    [InlineData("0.1.0-rc.1+build", Beta, "Full", "DeifinuDesktop")]
    [InlineData("0.1.0-rc.1", Beta, "Installer", "DeifinuDesktop")]
    [InlineData("0.1.0-rc.1", Beta, "Full", "OtherProduct")]
    [InlineData("0.1.0-rc.1", Beta, "Delta", "DeifinuDesktop")]
    public void RejectsAssetsWithInvalidIdentity(string version, string channel, string type, string packageId)
    {
        var index = Index(Entry(version, channel, type) with { PackageId = packageId });
        Assert.Throws<InvalidDataException>(() => UpdateFeedContract.Parse(index, Manifest(index, channel), channel, releaseTag: null));
    }

    [Fact]
    public void RejectsDuplicatesAndAPackageThatDoesNotMatchTheGitHubReleaseVersion()
    {
        var valid = Entry("0.1.0-rc.1", Beta);
        var index = Index(valid);
        Assert.Single(UpdateFeedContract.Parse(index, Manifest(index), Beta, "v0.1.0-rc.1"));
        Assert.Throws<InvalidDataException>(() => UpdateFeedContract.Parse(index, Manifest(index), Beta, "v0.1.0-rc.2"));

        var duplicates = Index(valid, valid);
        Assert.Throws<InvalidDataException>(() => UpdateFeedContract.Parse(duplicates, Manifest(duplicates), Beta, releaseTag: null));
    }

    [Fact]
    public void RejectsNonCanonicalFileNamesAndInvalidChecksumsAndSizes()
    {
        var valid = Entry("0.1.0", Stable);
        foreach (var invalid in new[]
        {
            valid with { FileName = $"other/{valid.FileName}" },
            valid with { SHA256 = new string('z', 64) },
            valid with { Size = 0 },
        })
        {
            var index = Index(invalid);
            Assert.Throws<InvalidDataException>(() => UpdateFeedContract.Parse(index, Manifest(index, Stable), Stable, releaseTag: null));
        }
    }

    [Fact]
    public async Task VerifiesTheActualPackageAndRejectsBadSizeAndDigest()
    {
        using var fixture = new PackageFixture();
        await DownloadedUpdatePackage.VerifyAsync(fixture.Path, fixture.Asset, Beta, CancellationToken.None);
        await Assert.ThrowsAsync<InvalidDataException>(() => DownloadedUpdatePackage.VerifyAsync(
            fixture.Path,
            fixture.Asset with { Size = fixture.Asset.Size - 1 },
            Beta,
            CancellationToken.None
        ));
        await Assert.ThrowsAsync<InvalidDataException>(() => DownloadedUpdatePackage.VerifyAsync(
            fixture.Path,
            fixture.Asset with { SHA256 = Hash },
            Beta,
            CancellationToken.None
        ));
    }

    [Theory]
    [InlineData("<id>DeifinuDesktop</id>", "<id>OtherProduct</id>")]
    [InlineData("<version>0.1.0-rc.1</version>", "<version>0.1.0-rc.2</version>")]
    [InlineData("<channel>beta</channel>", "<channel>stable</channel>")]
    [InlineData("<rid>win-x64</rid>", "<rid>win-arm64</rid>")]
    [InlineData("<rid>win-x64</rid>", "<rid>win-x64</rid><rid>win-arm64</rid>")]
    [InlineData("<rid>win-x64</rid>", "<rid>win-x64</rid><platform><rid>win-arm64</rid></platform>")]
    [InlineData("<rid>win-x64</rid>", "<rid>win-x64</rid><rid xmlns=\"urn:other\">win-arm64</rid>")]
    public async Task RejectsAPackageWithDifferentMetadataEvenWhenItsBytesMatchTheIndex(string original, string replacement)
    {
        using var fixture = new PackageFixture(original, replacement);

        await Assert.ThrowsAsync<InvalidDataException>(() => DownloadedUpdatePackage.VerifyAsync(
            fixture.Path,
            fixture.Asset,
            Beta,
            CancellationToken.None
        ));
    }

    [Fact]
    public async Task ValidatesTheManifestAsSelectedByTheNativeZipReader()
    {
        using var fixture = new PackageFixture(addNestedManifest: true);

        await Assert.ThrowsAsync<InvalidDataException>(() => DownloadedUpdatePackage.VerifyAsync(
            fixture.Path,
            fixture.Asset,
            Beta,
            CancellationToken.None
        ));
    }

    private static byte[] Index(params PackageEntry[] entries) => JsonSerializer.SerializeToUtf8Bytes(new { Assets = entries });

    private static byte[] Manifest(byte[] index, string channel = Beta, int schema = 1, string id = "DeifinuDesktop", string rid = "win-x64") =>
        JsonSerializer.SerializeToUtf8Bytes(new
        {
            schemaVersion = schema,
            packageId = id,
            channel,
            runtimeIdentifier = rid,
            indexSha256 = Convert.ToHexString(SHA256.HashData(index)),
        });

    private static PackageEntry Entry(string version, string channel, string type = "Full") => new(
        "DeifinuDesktop",
        version,
        type,
        $"DeifinuDesktop-{version}-{channel}-{type.ToLowerInvariant()}.nupkg",
        Hash,
        Size: 100
    );

    private sealed record PackageEntry(string PackageId, string Version, string Type, string FileName, string SHA256, long Size);

    private sealed class PackageFixture : IDisposable
    {
        private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("deifinu-update-");

        public PackageFixture(string? original = null, string? replacement = null, bool addNestedManifest = false)
        {
            Path = System.IO.Path.Combine(_root.FullName, "DeifinuDesktop-0.1.0-rc.1-beta-full.nupkg");
            const string nuspec = """
                <package xmlns="http://schemas.microsoft.com/packaging/2010/07/nuspec.xsd">
                    <metadata>
                        <id>DeifinuDesktop</id>
                        <version>0.1.0-rc.1</version>
                        <channel>beta</channel>
                        <rid>win-x64</rid>
                        <os>win</os>
                        <mainExe>Deifinu.exe</mainExe>
                    </metadata>
                </package>
                """;
            using (var zip = ZipFile.Open(Path, ZipArchiveMode.Create))
            {
                if (addNestedManifest)
                {
                    using var nested = new StreamWriter(zip.CreateEntry("other/AnotherProduct.nuspec").Open());
                    nested.Write(nuspec);
                }

                using var writer = new StreamWriter(zip.CreateEntry("DeifinuDesktop.nuspec").Open());
                writer.Write(original is null ? nuspec : nuspec.Replace(original, replacement, StringComparison.Ordinal));
            }

            var bytes = File.ReadAllBytes(Path);
            Asset = new VelopackAsset
            {
                PackageId = "DeifinuDesktop",
                Version = SemanticVersion.Parse("0.1.0-rc.1"),
                Type = VelopackAssetType.Full,
                FileName = System.IO.Path.GetFileName(Path),
                Size = bytes.LongLength,
                SHA256 = Convert.ToHexString(SHA256.HashData(bytes)),
            };
        }

        public string Path { get; }
        public VelopackAsset Asset { get; }

        public void Dispose() => _root.Delete(recursive: true);
    }
}
