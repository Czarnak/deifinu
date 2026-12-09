using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Xml;
using Deifinu.Core.Graphics;
using Xunit;

namespace Deifinu.Tests.Core;

public sealed class ImageLibraryDecoderTests
{
    private static readonly byte[] Png = Convert.FromBase64String(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZsAAAAASUVORK5CYII="
    );

    [Fact]
    public void ReadsPngAndGzippedSvgWithoutChangingTheImageBytes()
    {
        var svg = Encoding.UTF8.GetBytes(
            """<svg xmlns="http://www.w3.org/2000/svg" width="12.3px" height="25.4mm"/>"""
        );
        using var xml = Library(
            Entry("4", "PNG,5", Base64(Png)),
            Entry("7", "SVG,6", Base64(Gzip(svg)))
        );

        var result = ImageLibraryDecoder.Decode(xml);

        Assert.Empty(result.Diagnostics);
        Assert.Equal(0, result.SkippedCount);
        Assert.True(xml.CanRead);
        Assert.Collection(
            result.Graphics,
            png => AssertGraphic(png, 4, "png", 1, 1, Png),
            vector => AssertGraphic(vector, 7, "svg", 13, 96, svg)
        );
    }

    [Fact]
    public void StreamsSplitBase64WithWhitespaceAndCdata()
    {
        var svg = Encoding.UTF8.GetBytes($"<svg><!-- {new string('x', 30_000)} --></svg>");
        var encoded = Base64(svg);
        using var xml = Library(
            Entry("4", "SVG,6", $"{encoded[..11]} \n <![CDATA[{encoded[11..]}]]>")
        );

        var result = ImageLibraryDecoder.Decode(xml);

        Assert.Empty(result.Diagnostics);
        AssertGraphic(Assert.Single(result.Graphics), 4, "svg", null, null, svg);
    }

    [Fact]
    public void ReadsSvgWithALegacyExternalDoctypeWithoutResolvingIt()
    {
        var svg = Encoding.UTF8.GetBytes(
            """<!DOCTYPE svg SYSTEM "https://example.invalid/svg.dtd"><svg xmlns="http://www.w3.org/2000/svg"/>"""
        );
        using var xml = Library(Entry("4", "SVG,6", Base64(svg)));

        var result = ImageLibraryDecoder.Decode(xml);

        Assert.Empty(result.Diagnostics);
        AssertGraphic(Assert.Single(result.Graphics), 4, "svg", null, null, svg);
    }

    [Fact]
    public void RejectsNestedOrOverlongEntryMetadataAndContinuesDecoding()
    {
        using var xml = Library(
            Entry("<unexpected/>", "PNG,5", Base64(Png)),
            Entry("1", new string('x', 5000), Base64(Png)),
            Entry("2", "PNG,5", Base64(Png))
        );

        var result = ImageLibraryDecoder.Decode(xml);

        Assert.Equal(2, Assert.Single(result.Graphics).Id);
        Assert.Equal(2, result.SkippedCount);
        Assert.Collection(
            result.Diagnostics,
            diagnostic => Assert.Equal("invalid-graphic-id", diagnostic.Code),
            diagnostic => Assert.Equal("unreadable-graphic", diagnostic.Code)
        );
    }

    [Fact]
    public void InvalidEntriesDoNotHideLaterGoodEntries()
    {
        var corruptPng = Png.ToArray();
        corruptPng[20] ^= 1;
        using var xml = Library(
            Entry("1", "PNG,5", "bad!"),
            Entry("2", "PNG,5", Base64(corruptPng)),
            Entry("3", "PNG,5", Base64([0x1f, 0x8b])),
            Entry("4", "GIF,2", Base64(Png)),
            Entry("5", "SVG,6", Base64(Encoding.UTF8.GetBytes("<svg><unclosed></svg>"))),
            Entry("6", "SVG,6", Base64(Encoding.UTF8.GetBytes("<html/>"))),
            Entry(
                "7",
                "SVG,6",
                Base64(Encoding.UTF8.GetBytes("<!DOCTYPE svg [<!ENTITY x 'test'>]><svg>&x;</svg>"))
            ),
            Entry("8", "PNG,5", ""),
            Entry("9", "PNG,5", "<unexpected/>"),
            Entry("10", "PNG,5", "YWJj=YWJj"),
            Entry("0", "PNG,5", Base64(Png)),
            Entry("11", "PNG,5", Base64(Png))
        );

        var result = ImageLibraryDecoder.Decode(xml);

        Assert.Equal(11, Assert.Single(result.Graphics).Id);
        Assert.Equal(11, result.SkippedCount);
        Assert.Equal(11, result.Diagnostics.Count);
        Assert.All(result.Diagnostics.Take(10), diagnostic =>
            Assert.Equal("unreadable-graphic", diagnostic.Code)
        );
        Assert.Equal("invalid-graphic-id", result.Diagnostics[^1].Code);
    }

    [Fact]
    public void DuplicateIdsAreAmbiguousEvenWhenAnEntryIsUnreadable()
    {
        using var xml = Library(
            Entry("1", "PNG,5", Base64(Png)),
            Entry("1", "PNG,5", "bad!"),
            Entry("2", "PNG,5", "bad!"),
            Entry("2", "PNG,5", Base64(Png)),
            Entry("3", "PNG,5", Base64(Png))
        );

        var result = ImageLibraryDecoder.Decode(xml);

        Assert.Equal(3, Assert.Single(result.Graphics).Id);
        Assert.Equal(4, result.SkippedCount);
        Assert.Equal(
            new int?[] { 1, 2 },
            result.Diagnostics.Where(x => x.Code == "duplicate-graphic-id").Select(x => x.Id)
        );
    }

    [Fact]
    public void RejectsBothOversizedPayloadsAndOversizedInflatedImages()
    {
        var svg = Encoding.UTF8.GetBytes($"<svg><!-- {new string('x', 2_000)} --></svg>");
        using var xml = Library(
            Entry("1", "SVG,6", Base64(svg)),
            Entry("2", "SVG,6", Base64(Gzip(svg))),
            Entry("3", "PNG,5", Base64(Png))
        );

        var result = ImageLibraryDecoder.Decode(xml, maximumImageBytes: 128);

        Assert.Equal(3, Assert.Single(result.Graphics).Id);
        Assert.Equal(2, result.SkippedCount);
        Assert.All(result.Diagnostics, diagnostic => Assert.Contains("128", diagnostic.Message));
    }

    [Fact]
    public void StopsAfterExceedingTheTotalRetainedImageBytes()
    {
        using var xml = Library(
            Entry("1", "PNG,5", Base64(Png)),
            Entry("2", "PNG,5", Base64(Gzip(Png))),
            Entry("3", "PNG,5", Base64(Png)),
            Entry("4", "PNG,5", "invalid but unread")
        );

        var result = ImageLibraryDecoder.Decode(xml, maximumTotalImageBytes: 2L * Png.Length);

        Assert.Equal(new[] { 1, 2 }, result.Graphics.Select(graphic => graphic.Id));
        Assert.Equal(1, result.SkippedCount);
        Assert.True(result.Truncated);
        var diagnostic = Assert.Single(result.Diagnostics);
        Assert.Equal("image-library-limit-reached", diagnostic.Code);
        Assert.Equal(3, diagnostic.Id);
        Assert.Contains("unknown", diagnostic.Message);
    }

    [Fact]
    public void EntryLimitIncludesMalformedEntriesAndDoesNotReadTheNextPayload()
    {
        using var xml = Library(
            Entry("1", "PNG,5", Base64(Png)),
            Entry("2", "PNG,5", "bad!"),
            Entry("3", "PNG,5", "invalid but unread"),
            Entry("4", "PNG,5", Base64(Png))
        );

        var result = ImageLibraryDecoder.Decode(xml, maximumEntries: 2);

        Assert.Equal(1, Assert.Single(result.Graphics).Id);
        Assert.Equal(2, result.SkippedCount);
        Assert.True(result.Truncated);
        Assert.Collection(
            result.Diagnostics,
            diagnostic => Assert.Equal("unreadable-graphic", diagnostic.Code),
            diagnostic =>
            {
                Assert.Equal("image-library-limit-reached", diagnostic.Code);
                Assert.Contains("2-entry", diagnostic.Message);
                Assert.Contains("unknown", diagnostic.Message);
            }
        );
    }

    [Fact]
    public void BytesFreedByDuplicateIdsCanBeUsedByLaterEntries()
    {
        using var xml = Library(
            Entry("1", "PNG,5", Base64(Png)),
            Entry("1", "PNG,5", Base64(Png)),
            Entry("2", "PNG,5", Base64(Png))
        );

        var result = ImageLibraryDecoder.Decode(
            xml,
            maximumTotalImageBytes: Png.Length,
            maximumEntries: 3
        );

        Assert.Equal(2, Assert.Single(result.Graphics).Id);
        Assert.Equal(2, result.SkippedCount);
        Assert.False(result.Truncated);
        Assert.Equal("duplicate-graphic-id", Assert.Single(result.Diagnostics).Code);
    }

    [Fact]
    public void RejectsATruncatedGzipEvenIfItInflatesACompleteImage()
    {
        var gzippedPng = Gzip(Png);
        using var xml = Library(Entry("1", "PNG,5", Base64(gzippedPng[..^4])));

        var result = ImageLibraryDecoder.Decode(xml);

        Assert.Empty(result.Graphics);
        Assert.Equal(1, result.SkippedCount);
        Assert.Equal("unreadable-graphic", Assert.Single(result.Diagnostics).Code);
    }

    [Theory]
    [InlineData("<Other />")]
    [InlineData("<RDF xmlns='http://www.siemens.com/rdf'>")]
    [InlineData("<!DOCTYPE RDF><RDF xmlns='http://www.siemens.com/rdf'/>")]
    public void RejectsUnreadableLibraryXml(string xml)
    {
        using var stream = new MemoryStream(Encoding.UTF8.GetBytes(xml));

        Assert.Throws<XmlException>(() => ImageLibraryDecoder.Decode(stream));
    }

    [Fact]
    public void LanguageLibraryInspectionDoesNotDecodeResourceData()
    {
        using var empty = Library();
        using var localized = Library(Entry("1", "PNG,5", "base64 intentionally ignored"));

        Assert.Null(ImageLibraryDecoder.InspectLanguageLibrary("imageLibrary_1033.rdf", empty));
        var warning = ImageLibraryDecoder.InspectLanguageLibrary(
            "imageLibrary_1033.rdf",
            localized
        );
        Assert.NotNull(warning);
        Assert.Equal("language-library-ignored", warning.Code);
        Assert.Contains("imageLibrary_1033.rdf", warning.Message);
    }

    [Fact]
    public void DiscoversNeutralAndNonemptyNumericLanguageFilesOnlyInGraphicsDirectory()
    {
        var directory = Directory.CreateTempSubdirectory("deifinu-graphics-test-");
        try
        {
            var graphics = directory.CreateSubdirectory("graphics");
            string Add(string name, string data)
            {
                var path = Path.Combine(graphics.FullName, name);
                File.WriteAllText(path, data);
                return path;
            }

            var neutral = Add("imageLibrary_127.rdf", "neutral");
            var localized = Add("imageLibrary_1033.rdf", "localized");
            Add("imageLibrary_1045.rdf", string.Empty);
            Add("imageLibrary_notes.rdf", "unrelated");
            Add("imageLibrary_1046.xml", "unrelated");
            File.WriteAllText(
                Path.Combine(directory.FullName, "imageLibrary_1031.rdf"),
                "wrong directory"
            );

            var files = ImageLibraryFiles.Discover(directory.FullName);

            Assert.Equal(neutral, files.NeutralPath);
            Assert.Equal(localized, Assert.Single(files.LanguagePaths));
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    [Fact]
    public void RespectsCancellationBeforeStarting()
    {
        using var xml = Library(Entry("4", "PNG,5", Base64(Png)));
        var canceled = new CancellationToken(canceled: true);

        Assert.Throws<OperationCanceledException>(() => ImageLibraryDecoder.Decode(xml, canceled));
    }

    private static MemoryStream Library(params string[] entries) =>
        new(
            Encoding.UTF8.GetBytes(
                $"""
                <RDF xmlns="http://www.siemens.com/rdf" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">
                  <globalCatalog><subcatalog xsi:type="ResourceLibrary"><subcatalog xsi:type="GraphicResourceLibrary">
                    {string.Concat(entries)}
                  </subcatalog></subcatalog></globalCatalog>
                </RDF>
                """
            )
        );

    private static string Entry(string id, string format, string encoded) => $"""
        <element xsi:type="BinaryResourceLibraryEntryContainerElement">
          <data xsi:type="BinaryResourceLibraryEntry">
            <elementID>{id}</elementID>
            <format>{format}</format>
            <resource xsi:type="xsd:base64Binary">{encoded}</resource>
          </data>
        </element>
        """;

    private static string Base64(byte[] data) => Convert.ToBase64String(data);

    private static byte[] Gzip(byte[] bytes)
    {
        using var output = new MemoryStream();
        using (var gzip = new GZipStream(output, CompressionLevel.Fastest, leaveOpen: true))
            gzip.Write(bytes);
        return output.ToArray();
    }

    private static void AssertGraphic(
        DecodedGraphic graphic,
        int id,
        string format,
        int? width,
        int? height,
        byte[] bytes
    )
    {
        Assert.Equal(id, graphic.Id);
        Assert.Equal(format, graphic.Format);
        Assert.Equal(width, graphic.Width);
        Assert.Equal(height, graphic.Height);
        Assert.Equal(bytes, graphic.Data);
        Assert.Equal(Convert.ToHexStringLower(SHA256.HashData(bytes)), graphic.Sha256);
    }
}
