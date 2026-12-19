using System.Buffers.Binary;
using System.Diagnostics;
using System.IO.Compression;
using System.Text;
using Xunit;

namespace Deifinu.Tests.Scripts;

public sealed class PrivateImageAuditTests : IDisposable
{
    private const string SyntheticTerm = "fixture-mention";
    private const string SvgNamespace = "http://www.w3.org/2000/svg";
    private readonly DirectoryInfo _fixture = Directory.CreateTempSubdirectory("deifinu-image-audit-");

    [Fact]
    public async Task AValidPngIsAccepted()
    {
        Assert.Empty(await Scan("image.PNG", CreatePng()));
    }

    [Theory]
    [InlineData("tEXt")]
    [InlineData("zTXt")]
    [InlineData("iTXt")]
    [InlineData("eXIf")]
    public async Task PngMetadataIsReportedWithoutItsContent(string type)
    {
        var term = Encoding.UTF8.GetBytes(SyntheticTerm);
        byte[] payload = type switch
        {
            "tEXt" => [.. "Description\0"u8, .. term],
            "zTXt" => [.. "Description\0\0"u8, .. Compress(term)],
            "iTXt" => [.. "Description\0\0\0\0\0"u8, .. term],
            "eXIf" => [0x49, 0x49, 42, 0, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0],
            _ => throw new ArgumentOutOfRangeException(nameof(type)),
        };
        var findings = await Scan("image.png", CreatePng(Chunk(type, payload)));

        Assert.Equal(["png-excluded-metadata"], findings);
    }

    [Fact]
    public async Task PngMetadataWithAnInvalidChecksumIsRejectedAsMalformed()
    {
        var metadata = Chunk("tEXt", "Description\0fixture-mention"u8.ToArray());
        metadata[^1] ^= 1;

        Assert.Equal(["png-invalid"], await Scan("image.png", CreatePng(metadata)));
    }

    [Theory]
    [InlineData("signature")]
    [InlineData("chunk length")]
    [InlineData("checksum")]
    [InlineData("missing end")]
    [InlineData("truncated end")]
    [InlineData("trailing bytes")]
    public async Task MalformedPngFramingIsRejected(string fault)
    {
        var png = CreatePng();
        switch (fault)
        {
            case "signature":
                png[0] = 0;
                break;
            case "chunk length":
                BinaryPrimitives.WriteUInt32BigEndian(png.AsSpan(8), uint.MaxValue);
                break;
            case "checksum":
                png[^1] ^= 1;
                break;
            case "missing end":
                png = png[..^12];
                break;
            case "truncated end":
                png = png[..^1];
                break;
            case "trailing bytes":
                png = [.. png, 1];
                break;
            default:
                throw new ArgumentOutOfRangeException(nameof(fault));
        }

        Assert.Equal(["png-invalid"], await Scan("image.png", png));
    }

    [Fact]
    public async Task SvgAllowsNamespacesFragmentsVectorCommandsAndRelativeLinks()
    {
        var svg = """
            <svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">
              <defs><path id="edge" d="M 0,0 L 10,5 Z" /></defs>
              <style><![CDATA[path { marker-start: url('#/shapes/edge'); }]]></style>
              <use xlink:href="#edge" />
              <use href="#/shapes/edge" />
              <path style="clip-path: url('#/clips/edge')" fill="url(#/paints/gradient)" />
              <image href="./images/input.png" />
              <image href="../images/other.png" />
              <text>Scale 1/100</text>
            </svg>
            """;

        Assert.Empty(await Scan("image.SVG", Encoding.UTF8.GetBytes(svg)));
    }

    [Theory]
    [InlineData("<text>fixture-mention</text>")]
    [InlineData("<!-- fixture-mention -->")]
    [InlineData("""<path aria-label="fixture-mention" />""")]
    [InlineData("<metadata><![CDATA[fixture-mention]]></metadata>")]
    [InlineData("""<image href="./fixture%2Dmention.png" />""")]
    [InlineData("""<use href="#/fixture-mention" />""")]
    [InlineData("""<path style="fill: url(#/fixture%2Dmention)" />""")]
    public async Task SvgPrivateTermsAreReportedWithoutTheirContent(string body)
    {
        Assert.Equal(["svg-private-term"], await Scan("image.svg", WrapSvg(body)));
    }

    [Theory]
    [InlineData("""<image href="https://example.invalid/reference.png" />""")]
    [InlineData("""<image href="file&#58;///C:/synthetic/image.png" />""")]
    [InlineData("""<image href="%2F%2Fexample.invalid%2Fimage.png" />""")]
    [InlineData("""<image href="\\example.invalid\share\picture.png" />""")]
    [InlineData("""<desc>C:\synthetic\image.png</desc>""")]
    [InlineData("<!-- /synthetic/path/image.png -->")]
    [InlineData("<metadata>#/synthetic/path/image.png</metadata>")]
    [InlineData("""<path style="clip-path: url(#/shape); filter: url(https://example.invalid/filter.svg)" />""")]
    [InlineData("""<style>/* url(#/synthetic/path/image.png) */</style>""")]
    public async Task SvgAbsolutePathsAreReportedWithoutTheirContent(string body)
    {
        Assert.Equal(["svg-external-path"], await Scan("image.svg", WrapSvg(body)));
    }

    [Theory]
    [InlineData("")]
    [InlineData("<html/>")]
    [InlineData($"""<svg xmlns="{SvgNamespace}"><g></svg>""")]
    [InlineData($"""<!DOCTYPE svg []><svg xmlns="{SvgNamespace}"/>""")]
    public async Task SvgInvalidDocumentsAndDtdsAreRejected(string svg)
    {
        Assert.Equal(["svg-invalid"], await Scan("image.svg", Encoding.UTF8.GetBytes(svg)));
    }

    public void Dispose() => _fixture.Delete(recursive: true);

    private static byte[] WrapSvg(string body) =>
        Encoding.UTF8.GetBytes($"""<svg xmlns="{SvgNamespace}">{body}</svg>""");

    private static byte[] CreatePng(params byte[][] chunks) =>
        [
            137, 80, 78, 71, 13, 10, 26, 10,
            .. Chunk("IHDR", [0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0]),
            .. chunks.SelectMany(chunk => chunk),
            .. Chunk("IDAT", Compress([0, 0])),
            .. Chunk("IEND", []),
        ];

    private static byte[] Chunk(string type, byte[] payload)
    {
        var bytes = new byte[12 + payload.Length];
        BinaryPrimitives.WriteUInt32BigEndian(bytes, (uint)payload.Length);
        Encoding.ASCII.GetBytes(type, bytes.AsSpan(4, 4));
        payload.AsSpan().CopyTo(bytes.AsSpan(8));

        var crc = uint.MaxValue;
        foreach (var value in bytes.AsSpan(4, 4 + payload.Length))
        {
            crc ^= value;
            for (var bit = 0; bit < 8; bit++)
            {
                crc = (crc >> 1) ^ ((crc & 1) != 0 ? 0xedb88320u : 0u);
            }
        }

        BinaryPrimitives.WriteUInt32BigEndian(bytes.AsSpan(^4), crc ^ uint.MaxValue);
        return bytes;
    }

    private static byte[] Compress(byte[] input)
    {
        using var buffer = new MemoryStream();
        using (var stream = new ZLibStream(buffer, CompressionLevel.Fastest, leaveOpen: true))
        {
            stream.Write(input);
        }
        return buffer.ToArray();
    }

    private async Task<string[]> Scan(string fileName, byte[] bytes)
    {
        var image = Path.Combine(_fixture.FullName, fileName);
        var wrapper = Path.Combine(_fixture.FullName, "scan.ps1");
        await File.WriteAllBytesAsync(image, bytes);
        await File.WriteAllTextAsync(
            wrapper,
            """
            param([string]$AuditScript, [string]$Image, [string]$PrivateTerm)
            Set-StrictMode -Version Latest
            $ErrorActionPreference = 'Stop'
            . $AuditScript
            Get-ImageAuditFindings -RelativePath $Image -Bytes ([IO.File]::ReadAllBytes($Image)) -FindPrivateTerm {
                param([string]$Value)
                $Value.Contains($PrivateTerm, [StringComparison]::Ordinal)
            }
            """
        );

        var start = new ProcessStartInfo("pwsh")
        {
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true,
        };
        foreach (
            var argument in new[] { "-NoProfile", "-File", wrapper, FindAuditScript(), image, SyntheticTerm }
        )
        {
            start.ArgumentList.Add(argument);
        }

        using var process = Process.Start(start)!;
        var output = process.StandardOutput.ReadToEndAsync();
        var error = process.StandardError.ReadToEndAsync();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(60));
        try
        {
            await process.WaitForExitAsync(timeout.Token);
        }
        catch (OperationCanceledException)
        {
            if (!process.HasExited)
            {
                process.Kill(entireProcessTree: true);
            }
            throw;
        }

        var stderr = await error;
        Assert.True(process.ExitCode == 0, stderr);
        Assert.Empty(stderr);
        return (await output).Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
    }

    private static string FindAuditScript()
    {
        for (var folder = new DirectoryInfo(AppContext.BaseDirectory); folder is not null; folder = folder.Parent)
        {
            var script = Path.Combine(folder.FullName, "scripts", "private-data-images.ps1");
            if (File.Exists(script))
            {
                return script;
            }
        }
        throw new FileNotFoundException("scripts/private-data-images.ps1 was not found above the test output folder.");
    }
}
