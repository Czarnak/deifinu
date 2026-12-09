using System.Security.Cryptography;
using System.Xml.Linq;
using Deifinu.Cli;
using Deifinu.Core.Graphics;
using Xunit;

namespace Deifinu.Tests.Core.Graphics;

public sealed class CompiledGraphicsTests : IDisposable
{
    private static readonly XNamespace Rdf = "http://www.siemens.com/rdf";
    private static readonly XNamespace Xsi = "http://www.w3.org/2001/XMLSchema-instance";
    private readonly FakeRdfTool _tool = new();

    [Fact]
    public async Task DecoderUsesASeparateWorkingCopyAndRemovesItOnDispose()
    {
        var input = WriteFile("project graphics", "image library.rdf", "<RDF/>");
        var decoder = _tool.CreateDecoder();
        string output;
        using (var document = await decoder.DecodeAsync(input))
        {
            output = document.FilePath;
            Assert.NotEqual(Path.GetDirectoryName(input), Path.GetDirectoryName(output));
            Assert.Equal(new[] { "image library.rdf" }, _tool.Invocations());
            using var reader = new StreamReader(document.OpenRead());
            Assert.Equal("<RDF/>", await reader.ReadToEndAsync());
            Assert.Equal(
                Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(input))),
                await document.GetSourceSha256Async()
            );
        }
        Assert.False(Directory.Exists(Path.GetDirectoryName(output)));
        Assert.False(File.Exists(Path.ChangeExtension(input, ".xml")));
        Assert.Equal("<RDF/>", File.ReadAllText(input));
    }

    [Theory]
    [InlineData("missing-marker")]
    [InlineData("missing-output")]
    [InlineData("nonzero")]
    public async Task DecoderRequiresToolSuccessAndAnOutputFile(string failure)
    {
        var input = WriteFile("project", "sample.rdf", failure);
        await Assert.ThrowsAsync<InvalidDataException>(() =>
            _tool.CreateDecoder().DecodeAsync(input)
        );
        Assert.Equal(failure, File.ReadAllText(input));
    }

    [Fact]
    public async Task DecoderTimesOutAndStopsTheTool()
    {
        var input = WriteFile("project", "sample.rdf", "timeout");
        var decoder = _tool.CreateDecoder(TimeSpan.FromMilliseconds(500));

        var error = await Assert.ThrowsAsync<IOException>(() => decoder.DecodeAsync(input));

        Assert.Contains("timed out", error.Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task DecoderPreservesCallerCancellation()
    {
        var input = WriteFile("project", "sample.rdf", "timeout");
        using var cancellation = new CancellationTokenSource(TimeSpan.FromMilliseconds(500));

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            _tool.CreateDecoder().DecodeAsync(input, cancellation.Token)
        );
    }

    [Fact]
    public async Task LocatorPrefersAnExactScreenSetForAProjectPath()
    {
        var project = WriteFile("project", "project.ap21", "");
        WriteDevice(1, ["Overview", "Other"]);
        var savedPath = WriteDevice(2, ["Overview"]);
        var locator = new CompiledHmiLocator(_tool.CreateDecoder());

        var device = await locator.LocateAsync(project, ["Overview"]);

        Assert.Equal("I/2", device.Device);
        Assert.Equal(savedPath, device.SavedDirectory);
        Assert.Equal("Overview", device.Screens[1]);
        Assert.Equal(Path.Combine(savedPath, "screens", "screen_1.rdf"), device.ScreenPath(1));
        Assert.Equal(new DateTimeOffset(2020, 1, 1, 0, 0, 0, TimeSpan.Zero), device.CompiledAt);
        Assert.Equal(
            new[]
            {
                new CompiledGraphicName(11, "Test graphic"),
                new CompiledGraphicName(11, "Conflicting spelling"),
            },
            device.GraphicNames
        );
    }

    [Fact]
    public async Task LocatorRejectsAmbiguousProjectButAcceptsAnExplicitPartlyMatchingDevice()
    {
        var first = WriteDevice(1, ["Overview"]);
        WriteDevice(2, ["Overview"]);
        var locator = new CompiledHmiLocator(_tool.CreateDecoder());

        var error = await Assert.ThrowsAsync<InvalidDataException>(() =>
            locator.LocateAsync(Path.Combine(_tool.Root, "project"), ["Overview"])
        );
        Assert.Contains("More than one", error.Message, StringComparison.Ordinal);
        var explicitDevice = await locator.LocateAsync(first, ["Overview", "New screen"]);
        Assert.Equal("I/1", explicitDevice.Device);
        await Assert.ThrowsAsync<InvalidDataException>(() =>
            locator.LocateAsync(first, ["Different screen"])
        );
    }

    [Fact]
    public async Task LocatorCanIdentifyAnOlderCompileMissingAnAddedVciScreen()
    {
        var savedPath = WriteDevice(1, ["Overview"]);
        WriteDevice(2, ["Unrelated screen"]);
        var locator = new CompiledHmiLocator(_tool.CreateDecoder());

        var device = await locator.LocateAsync(
            Path.Combine(_tool.Root, "project"),
            ["Overview", "New screen"]
        );

        Assert.Equal(savedPath, device.SavedDirectory);
    }

    [Fact]
    public async Task ProbeCountsNeutralLibraryEntries()
    {
        var savedPath = WriteDevice(1, ["Overview"]);
        var graphics = Path.Combine(savedPath, "graphics");
        Directory.CreateDirectory(graphics);
        new XElement(
            Rdf + "RDF",
            new XElement(Rdf + "data", new XAttribute(Xsi + "type", "BinaryResourceLibraryEntry")),
            new XElement(Rdf + "data", new XAttribute(Xsi + "type", "BinaryResourceLibraryEntry")),
            new XElement(Rdf + "data", new XAttribute(Xsi + "type", "Unrelated"))
        ).Save(Path.Combine(graphics, "imageLibrary_127.rdf"));
        File.WriteAllText(Path.Combine(graphics, "imageLibrary_1033.rdf"), "nonzero");

        var result = await new CompiledHmiLocator(_tool.CreateDecoder()).ProbeAsync(savedPath);

        Assert.Equal("I/1", result.Device.Device);
        Assert.Equal(2, result.ImageCount);
        Assert.Equal(
            new[] { "ChromIdentification.rdf", "imageLibrary_127.rdf" },
            _tool.Invocations()
        );
    }

    [Fact]
    public void CliParsesGraphicsProbe()
    {
        var command = CliParser.Parse(["graphics", "probe", "a compiled folder"]);

        Assert.Equal(CliCommandKind.GraphicsProbe, command.Kind);
        Assert.Equal("a compiled folder", command.CompiledPath);
        Assert.Equal(CliCommandKind.Invalid, CliParser.Parse(["graphics", "probe", "--json"]).Kind);
    }

    [Fact]
    public async Task LocatorReadsNamesFromTheDevicesOwnGraphicLibrary()
    {
        // A TH panel compile numbered its GraphicCollection 1289 instead of 257 (2026-12-10).
        var savedPath = WriteDevice(1, ["Overview"], graphicLibrary: 1289);

        var device = await new CompiledHmiLocator(_tool.CreateDecoder()).LocateAsync(
            savedPath,
            ["Overview"]
        );

        Assert.Equal(1289, device.GraphicCollectionId);
        Assert.Equal(new[] { new CompiledGraphicName(17, "Panel graphic") }, device.GraphicNames);
    }

    private string WriteDevice(int number, string[] screenNames, int? graphicLibrary = null)
    {
        var saved = Path.Combine("project", "IM", "HMI", "I", number.ToString(), "Saved");
        var entries = screenNames.Select(
            (screen, index) =>
                new XElement(
                    Rdf + "element",
                    new XElement(
                        Rdf + "data",
                        new XAttribute(Xsi + "type", "ObjectMap"),
                        new XElement(Rdf + "objectId", index + 1),
                        new XElement(Rdf + "objectTypeId", "Screen,0x00060003"),
                        new XElement(Rdf + "objectName", screen)
                    )
                )
        );
        var chrom = new XElement(
            Rdf + "RDF",
            new XElement(
                Rdf + "subcatalog",
                entries,
                Map(257, Graphic(11, "Test graphic"), Graphic(11, "Conflicting spelling")),
                Map(270, Graphic(12, "Unrelated list")),
                graphicLibrary is { } library
                    ? new XElement[]
                    {
                        new(
                            Rdf + "element",
                            new XElement(
                                Rdf + "data",
                                new XAttribute(Xsi + "type", "ObjectMap"),
                                new XElement(Rdf + "objectId", library),
                                new XElement(Rdf + "objectTypeId", "GraphicLibrary,0x00000052"),
                                new XElement(Rdf + "objectName", "GraphicCollection")
                            )
                        ),
                        Map(library, Graphic(17, "Panel graphic")),
                    }
                    : []
            )
        );
        WriteFile(
            Path.Combine(saved, "general"),
            "ChromIdentification.rdf",
            chrom.ToString(SaveOptions.DisableFormatting)
        );
        WriteFile(
            Path.Combine(saved, "config"),
            "CompileTimestamp.txt",
            "2020-01-01T00:00:00.0000000Z"
        );
        for (var index = 0; index < screenNames.Length; index++)
        {
            WriteFile(Path.Combine(saved, "screens"), $"screen_{index + 1}.rdf", "");
        }
        return Path.Combine(_tool.Root, saved);
    }

    private static XElement Map(int type, params XElement[] entries) =>
        new(
            Rdf + "data",
            new XAttribute(Xsi + "type", "ElementMap"),
            new XElement(Rdf + "chromTypeId", type),
            entries
        );

    private static XElement Graphic(int id, string name) =>
        new(Rdf + "element", new XElement(Rdf + "elementId", id), new XElement(Rdf + "name", name));

    private string WriteFile(string relativeFolder, string fileName, string contents)
    {
        var directory = Directory
            .CreateDirectory(Path.Combine(_tool.Root, relativeFolder))
            .FullName;
        var path = Path.Combine(directory, fileName);
        File.WriteAllText(path, contents);
        return path;
    }

    public void Dispose() => _tool.Dispose();
}
