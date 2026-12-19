using System.Globalization;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using Deifinu.App.Updates;
using Velopack;
using Xunit;

namespace Deifinu.Tests.App;

public sealed class DownloadedUpdatePackageTests : IDisposable
{
    private const string Channel = UpdateFeedContract.BetaChannel;
    private const string ManifestName = "DeifinuDesktop.nuspec";
    private const string Manifest = """
        <package xmlns="http://schemas.microsoft.com/packaging/2010/07/nuspec.xsd">
          <metadata>
            <id>DeifinuDesktop</id><version>0.1.0-rc.4</version><channel>beta</channel>
            <rid>win-x64</rid><os>win</os><mainExe>Deifinu.exe</mainExe>
          </metadata>
        </package>
        """;
    private static readonly Entry[] Files =
    [
        new(ManifestName, Manifest),
        new("lib/app/test.txt", new string('a', 2000)),
    ];
    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory(
        "deifinu-update-payload-"
    );

    [Fact]
    public async Task ReconstructedArchivesMatchPayloadAcrossCompressionAndEntryOrder()
    {
        var full = CreateZip("full", Files, CompressionLevel.NoCompression);
        var reconstructed = CreateZip("reconstructed", Files.Reverse(), CompressionLevel.Optimal);
        var fullAsset = Asset(full);
        var reconstructedAsset = Asset(reconstructed);
        Assert.NotEqual(fullAsset.SHA256, reconstructedAsset.SHA256);
        await Assert.ThrowsAsync<InvalidDataException>(() =>
            DownloadedUpdatePackage.VerifyAsync(
                reconstructed,
                fullAsset,
                Channel,
                CancellationToken.None
            )
        );

        var result = await DownloadedUpdatePackage.VerifyPayloadAsync(
            reconstructed,
            fullAsset,
            Channel,
            PayloadHash(Files).ToLowerInvariant(),
            CancellationToken.None
        );

        Assert.Equal(reconstructedAsset.Size, result.Size);
        Assert.Equal(reconstructedAsset.SHA256, result.Sha256);
    }

    [Theory]
    [InlineData("changed")]
    [InlineData("renamed")]
    [InlineData("missing")]
    [InlineData("extra")]
    public async Task RejectsAnArchiveThatDoesNotMatchTheExpectedFileSet(string mutation)
    {
        Entry[] files = mutation switch
        {
            "changed" => [Files[0], Files[1] with { Text = "changed" }],
            "renamed" => [Files[0], Files[1] with { Name = "lib/app/other.txt" }],
            "missing" => [Files[0]],
            "extra" => [.. Files, new Entry("lib/app/extra.txt", "extra")],
            _ => throw new ArgumentOutOfRangeException(nameof(mutation)),
        };
        var path = CreateZip("mutated", files);

        await Assert.ThrowsAsync<InvalidDataException>(() =>
            DownloadedUpdatePackage.VerifyPayloadAsync(
                path,
                Asset(path),
                Channel,
                PayloadHash(Files),
                CancellationToken.None
            )
        );
    }

    [Theory]
    [InlineData("../bad")]
    [InlineData("/bad")]
    [InlineData("lib//bad")]
    [InlineData("lib/./bad")]
    [InlineData("lib/bad/")]
    [InlineData("lib\\bad")]
    [InlineData("lib/bad:stream")]
    [InlineData("lib/bad.")]
    [InlineData("lib/bad ")]
    [InlineData("lib/con.txt")]
    [InlineData("LIB/APP/TEST.txt")]
    [InlineData("lib/app/test.txt/child")]
    public async Task RejectsUnsafeLayoutsEvenWhenTheirPayloadHashesMatch(string name)
    {
        Entry[] files = [.. Files, new(name, "")];
        var path = CreateZip("unsafe", files);

        await Assert.ThrowsAsync<InvalidDataException>(() =>
            DownloadedUpdatePackage.VerifyPayloadAsync(
                path,
                Asset(path),
                Channel,
                PayloadHash(files),
                CancellationToken.None
            )
        );
    }

    [Theory]
    [InlineData(0x10)]
    [InlineData(0x400)]
    [InlineData(unchecked((int)0xA0000000))]
    public async Task RejectsNonRegularEntriesEvenWhenTheirPayloadHashesMatch(int attributes)
    {
        Entry[] files = [.. Files, new("lib/app/unsafe", "", attributes)];
        var path = CreateZip("special", files);

        await Assert.ThrowsAsync<InvalidDataException>(() =>
            DownloadedUpdatePackage.VerifyPayloadAsync(
                path,
                Asset(path),
                Channel,
                PayloadHash(files),
                CancellationToken.None
            )
        );
    }

    [Fact]
    public async Task StillRequiresAValidManifestWhenThePayloadHashMatches()
    {
        Entry[] files =
        [
            new(
                ManifestName,
                Manifest.Replace("0.1.0-rc.4", "0.1.0-rc.5", StringComparison.Ordinal)
            ),
        ];
        var path = CreateZip("wrong-manifest", files);

        await Assert.ThrowsAsync<InvalidDataException>(() =>
            DownloadedUpdatePackage.VerifyPayloadAsync(
                path,
                Asset(path),
                Channel,
                PayloadHash(files),
                CancellationToken.None
            )
        );
    }

    [Fact]
    public async Task DeltaVerificationChecksRawSizeAndHashWithoutRequiringAFullManifest()
    {
        var path = CreateZip("delta", [new("lib/app/test.txt.diff", "fixture")]);
        var delta = Asset(path) with { Type = VelopackAssetType.Delta };
        await DownloadedUpdatePackage.VerifyBytesAsync(path, delta, CancellationToken.None);

        await Assert.ThrowsAsync<InvalidDataException>(() =>
            DownloadedUpdatePackage.VerifyBytesAsync(
                path,
                delta with
                {
                    Size = delta.Size - 1,
                },
                CancellationToken.None
            )
        );
        await Assert.ThrowsAsync<InvalidDataException>(() =>
            DownloadedUpdatePackage.VerifyBytesAsync(
                path,
                delta with
                {
                    SHA256 = new('0', 64),
                },
                CancellationToken.None
            )
        );
    }

    private string CreateZip(
        string name,
        IEnumerable<Entry> files,
        CompressionLevel compression = CompressionLevel.Optimal
    )
    {
        var path = Path.Combine(_root.FullName, name + ".nupkg");
        using var archive = ZipFile.Open(path, ZipArchiveMode.Create);
        foreach (var file in files)
        {
            var entry = archive.CreateEntry(file.Name, compression);
            entry.ExternalAttributes = file.Attributes;
            using var stream = entry.Open();
            stream.Write(Encoding.UTF8.GetBytes(file.Text));
        }

        return path;
    }

    private static string PayloadHash(IEnumerable<Entry> files)
    {
        var canonical = string.Concat(
            files
                .OrderBy(file => file.Name, StringComparer.Ordinal)
                .Select(file =>
                {
                    var payload = Encoding.UTF8.GetBytes(file.Text);
                    var length = payload.Length.ToString(CultureInfo.InvariantCulture);
                    return $"{file.Name}\0{length}\0{Convert.ToHexString(SHA256.HashData(payload))}\n";
                })
        );
        return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(canonical)));
    }

    private static VelopackAsset Asset(string path)
    {
        using var stream = File.OpenRead(path);
        return new VelopackAsset
        {
            PackageId = "DeifinuDesktop",
            Version = SemanticVersion.Parse("0.1.0-rc.4"),
            Type = VelopackAssetType.Full,
            FileName = Path.GetFileName(path),
            Size = stream.Length,
            SHA256 = Convert.ToHexString(SHA256.HashData(stream)),
        };
    }

    public void Dispose() => _root.Delete(recursive: true);

    private sealed record Entry(string Name, string Text, int Attributes = 0);
}
