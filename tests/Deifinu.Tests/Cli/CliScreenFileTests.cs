using System.Text;
using System.Text.Json;
using Xunit;

namespace Deifinu.Tests.Cli;

[Trait("CliContract", "Process")]
public sealed class CliScreenFileTests : IDisposable
{
    private const string ScreenFile = "Test.screen.hmi.yml";
    private const string TextLibraryFile = "Test.screen.TextLibrary.hmi.yml";
    private const string Source = """
        #Version: 2.0
        Screens:
          Test:
            ObjectType: HmiScreen
            Layers:
              Layer_0:
                ObjectType: HmiLayerPart
                Items:
                  Button:
                    ObjectType: HmiButton
                    Left: 12 # Keep the comment
                    Top: 20
                    Text: TextLibrary.Text_1
        """;
    private const string TextLibrary = """
        #Version: 2.0
        TextLibraries:
          TextLibrary:
            DefaultLanguage: pl-PL
            Languages: [pl-PL]
            Entries:
              Text_1:
                ObjectType: HmiText
                Text: [Łódź]
        """;

    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("deifinu-screen-file-");

    [Fact]
    public async Task ScreenFingerprintMatchesTheSharedByteVectors()
    {
        using var resource = typeof(CliScreenFileTests).Assembly.GetManifestResourceStream(
            "Deifinu.Tests.ScreenFingerprints.json"
        )!;
        using var vectors = JsonDocument.Parse(resource);
        Assert.Equal(26, vectors.RootElement.GetArrayLength());
        // A stale precondition returns the package hash before parsing the
        // synthetic byte vectors, including the empty source and companions.
        var ops = Path.Combine(_root.FullName, "ops.json");
        File.WriteAllText(
            ops,
            JsonSerializer.Serialize(new
            {
                screen = "Test",
                operations = Array.Empty<object>(),
                expectHash = new string('0', 64),
            })
        );
        var index = 0;
        foreach (var row in vectors.RootElement.EnumerateArray())
        {
            var folder = _root.CreateSubdirectory($"vector-{index++}");
            void WriteRole(string role, string file)
            {
                if (row.GetProperty(role).GetString() is { } text)
                    File.WriteAllBytes(Path.Combine(folder.FullName, file), Encoding.UTF8.GetBytes(text));
            }

            WriteRole("source", ScreenFile);
            WriteRole("text", TextLibraryFile);
            WriteRole("font", "Test.screen.FontLibrary.hmi.yml");
            WriteRole("event", "Test.screen.VirtualEventModule.hmi.js");
            WriteRole("trigger", "Test.screen.VirtualTriggerModule.hmi.js");
            using var report = await Run(1, Path.Combine(folder.FullName, ScreenFile), "--ops", ops, "--dry-run");
            Assert.Equal("stale_hash", ErrorCode(report));
            Assert.Equal(row.GetProperty("hash").GetString(), report.RootElement.GetProperty("hash").GetString());
            Assert.Empty(report.RootElement.GetProperty("changed").EnumerateArray());
        }
    }

    [Fact]
    public async Task EmptyEditsReadAndCopyAllRolesAndKeepTheirSpelling()
    {
        var (input, _, ops, destination) = Prepare("""{"screen":"Test","operations":[]}""");
        using var pair = await Run(0, input, "--ops", ops, "--dry-run");
        File.WriteAllBytes(Path.Combine(_root.FullName, "Test.screen.fontlibrary.hmi.yml"),
            Utf8WithBom("# 字\nFontLibraries: {}\n"));
        File.WriteAllBytes(Path.Combine(_root.FullName, "Test.screen.VirtualTriggerModule.hmi.js"),
            Utf8WithBom("// Łódź\n"));
        using var preview = await Run(0, input, "--ops", ops, "--dry-run");
        Assert.NotEqual(pair.RootElement.GetProperty("hash").GetString(),
            preview.RootElement.GetProperty("hash").GetString());
        File.WriteAllText(Path.Combine(_root.FullName, "Test.screen.VirtualEventModule.hmi.js"), "");
        using var result = await Run(0, input, "--ops", ops, "--out", destination);
        using var copied = await Run(0, Path.Combine(destination, ScreenFile), "--ops", ops, "--dry-run");
        Assert.Equal(result.RootElement.GetProperty("hash").GetString(),
            copied.RootElement.GetProperty("hash").GetString());
        Assert.Empty(result.RootElement.GetProperty("changed").EnumerateArray());
        var originals = _root.GetFiles("Test.screen.*");
        Assert.Equal(5, originals.Length);
        Assert.Equal(originals.Select(file => file.Name).Order(),
            Directory.GetFiles(destination).Select(Path.GetFileName).Order());
        foreach (var file in originals)
            Assert.Equal(File.ReadAllBytes(file.FullName), File.ReadAllBytes(Path.Combine(destination, file.Name)));
    }

    [Fact]
    public async Task UnknownStandaloneCompanionsCannotBeSilentlyDropped()
    {
        var (input, _, ops, destination) = Prepare("""{"screen":"Test","operations":[]}""");
        File.WriteAllText(Path.Combine(_root.FullName, "Test.screen.Other.hmi.yml"), "other");
        using var result = await Run(1, input, "--ops", ops, "--out", destination);
        Assert.Equal("unsupported_screen_companion", ErrorCode(result));
        Assert.False(Directory.Exists(destination));
    }

    [Fact]
    public async Task EditCopiesThePairAndChangesOnlyTheRequestedValue()
    {
        var (input, library, ops, destination) = Prepare(
            """{"screen":"Test","operations":[{"op":"moveItem","item":"Button","left":40}]}"""
        );

        using var report = await Run(0, input, "--out", destination, "--ops", ops);

        Assert.True(report.RootElement.GetProperty("ok").GetBoolean());
        var changed = Assert.Single(report.RootElement.GetProperty("changed").EnumerateArray());
        Assert.Equal(ScreenFile, changed.GetString());
        Assert.Equal(Utf8WithBom(Source), File.ReadAllBytes(input));
        Assert.Equal(
            Utf8WithBom(Source.Replace("Left: 12", "Left: 40", StringComparison.Ordinal)),
            File.ReadAllBytes(Path.Combine(destination, ScreenFile))
        );
        Assert.Equal(
            File.ReadAllBytes(library),
            File.ReadAllBytes(Path.Combine(destination, TextLibraryFile))
        );
    }

    [Fact]
    public async Task EmptyBatchCopiesBothInputsByteForByte()
    {
        var (input, library, ops, destination) = Prepare("""{"screen":"Test","operations":[]}""");

        using var report = await Run(0, input, "--ops", ops, "--out", destination);

        Assert.Empty(report.RootElement.GetProperty("changed").EnumerateArray());
        Assert.Matches("^[0-9a-f]{64}$", report.RootElement.GetProperty("hash").GetString()!);
        Assert.Equal(
            File.ReadAllBytes(input),
            File.ReadAllBytes(Path.Combine(destination, ScreenFile))
        );
        Assert.Equal(
            File.ReadAllBytes(library),
            File.ReadAllBytes(Path.Combine(destination, TextLibraryFile))
        );
    }

    [Theory]
    [InlineData("""{"op":"moveItem","item":"Button","left":40,"top":2147483648}""")]
    [InlineData("""{"op":"setProperty","item":"Button","property":"Top","value":-2147483649}""")]
    public async Task ARejectedCoordinatePublishesNoneOfTheBatch(string invalid)
    {
        var (input, library, ops, destination) = Prepare(
            $$"""
            {"screen":"Test","operations":[
              {"op":"moveItemBy","item":"Button","dx":4,"dy":0},
              {{invalid}}
            ]}
            """
        );

        using var report = await Run(1, input, "--ops", ops, "--out", destination);
        Assert.Equal("invalid_geometry", ErrorCode(report));
        Assert.Empty(report.RootElement.GetProperty("changed").EnumerateArray());
        Assert.False(Directory.Exists(destination));
        Assert.Equal(Utf8WithBom(Source), File.ReadAllBytes(input));
        Assert.Equal(TextLibrary, File.ReadAllText(library));
    }

    [Fact]
    public async Task OversizedFinalResizePublishesNeitherScreenNorTextChanges()
    {
        var (input, library, ops, destination) = Prepare(
            """
            {"screen":"Test","operations":[
              {"op":"setScreenProperties","width":100,"height":100},
              {"op":"setText","item":"Button","language":"pl-PL","text":"Start"},
              {"op":"moveItem","item":"Button","left":-100},
              {"op":"resizeItem","item":"Button","width":301,"height":40}
            ]}
            """
        );

        using var report = await Run(1, input, "--ops", ops, "--out", destination);

        Assert.Equal("workspace_limit", ErrorCode(report));
        Assert.Empty(report.RootElement.GetProperty("changed").EnumerateArray());
        Assert.False(Directory.Exists(destination));
        Assert.Equal(Utf8WithBom(Source), File.ReadAllBytes(input));
        Assert.Equal(Encoding.UTF8.GetBytes(TextLibrary), File.ReadAllBytes(library));
    }

    [Fact]
    public async Task StaleHashFailsWithoutAnOutputDirectory()
    {
        var (input, _, ops, destination) = Prepare(
            $$"""{"screen":"Test","expectHash":"{{new string('0', 64)}}","operations":[]}"""
        );

        using var report = await Run(1, input, "--ops", ops, "--out", destination);

        Assert.False(report.RootElement.GetProperty("ok").GetBoolean());
        Assert.Empty(report.RootElement.GetProperty("changed").EnumerateArray());
        Assert.Equal("stale_hash", ErrorCode(report));
        Assert.False(Directory.Exists(destination));
    }

    [Fact]
    public async Task StandaloneStaleAndMalformedExpectationsPublishNothingUntilReinspected()
    {
        var (input, _, ops, destination) = Prepare("""{"screen":"Test","operations":[]}""");
        using var initial = await Run(0, input, "--ops", ops, "--dry-run");
        var hash = initial.RootElement.GetProperty("hash").GetString()!;
        File.WriteAllText(Path.Combine(_root.FullName, "Test.screen.FontLibrary.hmi.yml"), "FontLibraries: {}");
        File.WriteAllText(ops, """{"screen":"Test","expectHash":null,"operations":[]}""");
        using var malformed = await Run(1, input, "--ops", ops, "--out", destination);
        Assert.Equal("invalid_batch", ErrorCode(malformed));
        File.WriteAllText(ops, $$"""{"screen":"Test","expectHash":"{{hash}}","operations":[]}""");
        using var stale = await Run(1, input, "--ops", ops, "--out", destination);
        Assert.Equal("stale_hash", ErrorCode(stale));
        Assert.False(Directory.Exists(destination));
        File.WriteAllText(ops, """{"screen":"Test","operations":[]}""");
        using var inspected = await Run(0, input, "--ops", ops, "--dry-run");
        var current = inspected.RootElement.GetProperty("hash").GetString();
        Assert.NotEqual(hash, current);
        File.WriteAllText(ops, $$"""
            {"screen":"Test","expectHash":"{{current}}","operations":[{"op":"moveItem","item":"Button","left":52}]}
            """);
        using var retried = await Run(0, input, "--ops", ops, "--out", destination);
        Assert.Contains("Left: 52", File.ReadAllText(Path.Combine(destination, ScreenFile)));
        Assert.Equal(Utf8WithBom(Source), File.ReadAllBytes(input));
    }

    [Fact]
    public async Task InvalidUsageStillReturnsTheEditorEnvelope()
    {
        using var report = await Run(2, "--ops");

        Assert.False(report.RootElement.GetProperty("ok").GetBoolean());
        Assert.Equal(JsonValueKind.Null, report.RootElement.GetProperty("hash").ValueKind);
        Assert.Equal("invalid_arguments", ErrorCode(report));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task StandaloneSeriesPreviewsUnboundItemsAndRejectsTagChanges(bool tagged)
    {
        var rules = tagged ? """[{"from":"OriginalMotor","pattern":"Motor{n}"}]""" : "[]";
        var (input, _, ops, destination) = Prepare(
            $$"""
            {"screen":"Test","operations":[{"op":"duplicateSeries","item":"Button","layer":"Layer_0",
              "namePattern":"Button{n}","start":1,"count":2,"padding":2,"dx":20,"dy":0,"tagRules":{{rules}}}]}
            """
        );
        if (tagged)
        {
            const string binding = """
                            Dynamics:
                              Visible:
                                ObjectType: HmiTagDynamic
                                Tag: OriginalMotor
                                Direction: Read
                                Property: Visible
                """;
            File.WriteAllBytes(input, Utf8WithBom(Source + "\n" + binding));
            using var refused = await Run(1, input, "--ops", ops, "--out", destination);
            Assert.Equal("series_tags_require_project", ErrorCode(refused));
            Assert.False(Directory.Exists(destination));
            Assert.Equal(Utf8WithBom(Source + "\n" + binding), File.ReadAllBytes(input));
            return;
        }

        using var preview = await Run(0, input, "--ops", ops, "--dry-run");
        var rows = preview
            .RootElement.GetProperty("data")
            .GetProperty("seriesPreview")
            .EnumerateArray();
        Assert.Collection(
            rows,
            first =>
            {
                Assert.Equal("Button01", first.GetProperty("name").GetString());
                Assert.Equal(20, first.GetProperty("dx").GetInt32());
            },
            second =>
            {
                Assert.Equal("Button02", second.GetProperty("name").GetString());
                Assert.Equal(40, second.GetProperty("dx").GetInt32());
            }
        );
        Assert.Equal(Utf8WithBom(Source), File.ReadAllBytes(input));
    }

    private (string Input, string Library, string Ops, string Destination) Prepare(string batch)
    {
        var input = Path.Combine(_root.FullName, ScreenFile);
        var library = Path.Combine(_root.FullName, TextLibraryFile);
        var ops = Path.Combine(_root.FullName, "ops.json");
        File.WriteAllBytes(input, Utf8WithBom(Source));
        File.WriteAllText(library, TextLibrary);
        File.WriteAllText(ops, batch);
        return (input, library, ops, Path.Combine(_root.FullName, "result"));
    }

    private static async Task<JsonDocument> Run(int expectedExitCode, params string[] arguments)
    {
        var (exitCode, output, error) = await CliProcess.RunAsync(["edit", "screen-file", .. arguments]);
        Assert.True(exitCode == expectedExitCode, $"Unexpected exit code {exitCode}: {output} {error}");
        Assert.Empty(error);
        var report = JsonDocument.Parse(output);
        Assert.Equal("1.0", report.RootElement.GetProperty("contract").GetString());
        Assert.Equal("edit screen-file", report.RootElement.GetProperty("command").GetString());
        return report;
    }

    private static string? ErrorCode(JsonDocument report) =>
        Assert
            .Single(report.RootElement.GetProperty("diagnostics").EnumerateArray())
            .GetProperty("code")
            .GetString();

    private static byte[] Utf8WithBom(string source) =>
        [.. Encoding.UTF8.Preamble, .. Encoding.UTF8.GetBytes(source.ReplaceLineEndings("\r\n"))];

    public void Dispose()
    {
        _root.Delete(recursive: true);
    }
}
