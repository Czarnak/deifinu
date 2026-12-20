using System.Buffers.Binary;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Deifinu.Cli;
using Deifinu.Core.Faceplates;
using Deifinu.Core.Vci;
using Xunit;

namespace Deifinu.Tests.Core;

public sealed class VciSessionDocumentTests : IDisposable
{
    private const string OverviewPath = "Station/Panel/Screens/Overview.screen.hmi.yml";
    private const string DetailPath = "Station/Panel/Screens/Area/Detail.screen.hmi.yml";
    private readonly DirectoryInfo _temp = Directory.CreateTempSubdirectory("deifinu-session-");

    [Fact]
    public void SessionSelectsDependenciesAndAllowsAnAutomaticScreenToBeExcluded()
    {
        Screen("Overview", OverviewPath, "Detail");
        Screen("Detail", DetailPath, "Overview");
        var session = VciSessionDocument.Read(Workspace);

        var selected = session.Select(["Overview"], []);

        Assert.Collection(
            selected.Screens,
            entry =>
            {
                Assert.True(entry.Explicit);
                Assert.Equal(OverviewPath, entry.Path);
                Assert.Empty(entry.Reasons);
            },
            entry =>
            {
                Assert.False(entry.Explicit);
                Assert.Equal(DetailPath, entry.Path);
                Assert.Equal(OverviewPath, Assert.Single(entry.Reasons).SourcePath);
            }
        );
        var remaining = Assert.Single(session.Select([OverviewPath], [DetailPath]).Screens);
        Assert.Equal(OverviewPath, remaining.Path);
    }

    [Fact]
    public void WritePairsTheProjectionWithUnchangedSourceAndOmitsAnUnselectedScreen()
    {
        var input = Screen("Overview", OverviewPath);
        Screen("Detail", DetailPath);
        var session = VciSessionDocument.Read(Workspace);
        var output = Path.Combine(_temp.FullName, "session");

        var result = session.Write(output, [OverviewPath], []);

        Assert.Equal(output, result.DirectoryPath);
        using var manifest = JsonDocument.Parse(
            File.ReadAllBytes(Path.Combine(output, "bundle.json"))
        );
        var contents = VciBundleAssertions.AssertProductManifest(manifest.RootElement);
        Assert.Equal(
            JsonValueKind.Null,
            manifest.RootElement.GetProperty("source").GetProperty("deviceType").ValueKind
        );
        var screen = Assert.Single(contents.GetProperty("screens").EnumerateArray()).GetString()!;
        var source = Assert.Single(contents.GetProperty("sources").EnumerateArray()).GetString()!;
        Assert.Contains(screen, result.Entries);
        Assert.Equal(input, File.ReadAllBytes(Path.Combine(output, source)));
        Assert.Equal("source/" + OverviewPath, source);
        using var view = JsonDocument.Parse(File.ReadAllBytes(Path.Combine(output, screen)));
        Assert.Equal(OverviewPath, view.RootElement.GetProperty("sourcePath").GetString());
        Assert.Equal(
            "Overview",
            view.RootElement.GetProperty("root").GetProperty("name").GetString()
        );
        Assert.Throws<IOException>(() => session.Write(output, [DetailPath], []));
        Assert.Equal(input, File.ReadAllBytes(Path.Combine(output, source)));
    }

    [Fact]
    public void RefusesANameSharedByTwoScreensAndAWriteInsideItsSource()
    {
        Screen("Overview", OverviewPath);
        Screen("Overview", "Station/Panel/Screens/Area/Overview.screen.hmi.yml");
        var session = VciSessionDocument.Read(Workspace);

        Assert.Throws<ArgumentException>(() => session.Select(["Overview"], []));
        Assert.Throws<ArgumentException>(() =>
            session.Write(Path.Combine(Workspace, "session"), [OverviewPath], [])
        );
        Assert.False(Directory.Exists(Path.Combine(Workspace, "session")));
    }

    [Fact]
    public void WriteEmbedsTheExactResolvedDefinitionAndWholeDeviceTagSource()
    {
        const string tagPath = "Station/Panel/HMI tags/Shared.hmi.yml";
        const string token = "DemoValve_V_1_0";
        const string definition =
            """{"type":"DemoValve","version":"1.0","compiledName":"DemoValve_V_1_0","screenItems":[]}""";
        const string tagTable = """
            #Version: 2.0
            TagTables:
              Shared:
                SimpleTags:
                  Active:
                    ObjectType: HmiSimpleTag
            """;
        var screenPath = Path.Combine(Workspace, OverviewPath);
        Screen("Overview", OverviewPath);
        var screenText = File.ReadAllText(screenPath)
            .Replace(
                "ObjectType: HmiRectangle",
                "ObjectType: HmiFaceplateContainer\n            ContainedType: " + token,
                StringComparison.Ordinal
            );
        File.WriteAllText(screenPath, screenText);
        var sourceTags = Path.Combine(Workspace, tagPath);
        Directory.CreateDirectory(Path.GetDirectoryName(sourceTags)!);
        File.WriteAllText(sourceTags, tagTable);

        var capture = Path.Combine(_temp.FullName, "capture");
        var version = Directory.CreateDirectory(Path.Combine(capture, "DemoValve", "v1.0"));
        File.WriteAllText(Path.Combine(version.FullName, "DemoValve.json"), definition);
        var registry = FaceplateRegistry.Open(Path.Combine(_temp.FullName, "registry"));
        registry.Import(FaceplateCapture.Read(capture));
        var session = VciSessionDocument.Read(Workspace);
        var output = Path.Combine(_temp.FullName, "resolved-session");

        var result = session.Write(output, [OverviewPath], [], registry);

        using var manifest = JsonDocument.Parse(
            File.ReadAllBytes(Path.Combine(output, "bundle.json"))
        );
        var contents = manifest.RootElement.GetProperty("contents");
        var faceplate = Assert.Single(contents.GetProperty("faceplates").EnumerateArray());
        var embedded = faceplate.GetProperty("path").GetString()!;
        Assert.Equal(token, faceplate.GetProperty("containedType").GetString());
        Assert.Contains(embedded, result.Entries);
        Assert.Equal(definition, File.ReadAllText(Path.Combine(output, embedded)));
        var resource = Assert
            .Single(contents.GetProperty("resources").EnumerateArray())
            .GetString()!;
        Assert.Equal("source/" + tagPath, resource);
        Assert.Equal(
            File.ReadAllBytes(sourceTags),
            File.ReadAllBytes(Path.Combine(output, resource))
        );

        var projected = Assert
            .Single(contents.GetProperty("screens").EnumerateArray())
            .GetString()!;
        using var view = JsonDocument.Parse(File.ReadAllBytes(Path.Combine(output, projected)));
        var layer = Assert.Single(
            view.RootElement.GetProperty("root").GetProperty("children").EnumerateArray()
        );
        var item = Assert.Single(layer.GetProperty("children").EnumerateArray());
        var link = item.GetProperty("faceplate");
        Assert.Equal("resolved", link.GetProperty("status").GetString());
        Assert.Equal(embedded, link.GetProperty("path").GetString());

        using var report = JsonDocument.Parse(
            File.ReadAllBytes(Path.Combine(output, contents.GetProperty("inventory").GetString()!))
        );
        Assert.Equal(
            1,
            report.RootElement.GetProperty("faceplates").GetProperty("resolved").GetInt32()
        );
        Assert.NotEmpty(
            report.RootElement.GetProperty("resources").GetProperty("categories").EnumerateArray()
        );
    }

    [Theory]
    [InlineData(
        true,
        "Available versions: 0.8, 0.9.",
        "The registry has no versions of this faceplate type."
    )]
    [InlineData(
        false,
        "No faceplate registry is configured.",
        "No faceplate registry is configured."
    )]
    public void InventoryReportsMissingFaceplateTokensWithAvailableVersions(
        bool useRegistry,
        string versionSkewDetail,
        string unknownTypeDetail
    )
    {
        FaceplateScreen("DemoValve", "RepeatedValve", "UnknownValve");
        var source = Path.Combine(Workspace, OverviewPath);
        File.WriteAllText(
            source,
            File.ReadAllText(source).Replace("RepeatedValve_V_1_0", "DemoValve_V_1_0")
        );
        var registryPath = Path.Combine(_temp.FullName, "registry");
        SeedLegacyFaceplate(registryPath, "DemoValve", version: "0.9");
        SeedLegacyFaceplate(registryPath, "DemoValve", version: "0.8");
        SeedLegacyFaceplate(registryPath, "DemoValve_Single", version: "1.1");
        var registry = useRegistry ? FaceplateRegistry.Open(registryPath) : null;
        var output = Path.Combine(_temp.FullName, "missing-faceplate-session");

        VciSessionDocument.Read(Workspace).Write(output, [OverviewPath], [], registry);

        using var report = JsonDocument.Parse(
            File.ReadAllBytes(Path.Combine(output, "reports", "inventory.json"))
        );
        var inventory = report.RootElement;
        var diagnostics = inventory
            .GetProperty("diagnostics")
            .EnumerateArray()
            .Where(item => item.GetProperty("code").GetString() == "faceplate-missing")
            .ToArray();
        Assert.Equal(2, diagnostics.Length);
        Assert.All(diagnostics, item =>
            Assert.Equal(OverviewPath, item.GetProperty("path").GetString())
        );
        Assert.Contains(diagnostics, item =>
            item.GetProperty("message").GetString()
            == $"Could not resolve faceplate 'DemoValve_V_1_0'. {versionSkewDetail}"
        );
        Assert.Contains(diagnostics, item =>
            item.GetProperty("message").GetString()
            == $"Could not resolve faceplate 'UnknownValve_V_1_0'. {unknownTypeDetail}"
        );
        Assert.Equal(3, inventory.GetProperty("faceplates").GetProperty("missing").GetInt32());
    }

    private string Workspace => Path.Combine(_temp.FullName, "workspace");

    [Theory]
    [InlineData("OrderNumber:6AV2 155-xxxxx-xxxx/21.0.1.0", "PcRuntime")]
    [InlineData("OrderNumber:6AV2 155-xxxxx-xxxx", "PcRuntime")]
    [InlineData("System:Device.PC", "PcRuntime")]
    [InlineData("OrderNumber:6AV2 155-xxxxx-xxxx/unknown", null)]
    [InlineData("OrderNumber:6AV2 155-1EW02-5AA0/21.0.1.0", null)]
    [InlineData("OrderNumber:6AV2 128-3GB06-0AXx/21.0.1.0", null)]
    [InlineData(null, null)]
    public void LiveBundleReportsOnlyPositivelyIdentifiedPcRuntime(
        string? identifier,
        string? expectedType
    )
    {
        Screen("Overview", OverviewPath);
        var project = _temp.CreateSubdirectory("project").FullName;
        var document = VciSessionDocument.ReadLive(
            Workspace,
            Path.Combine(project, "Example.ap21_1"),
            ["Overview"],
            identifier
        );
        var output = Path.Combine(_temp.FullName, "live-session");
        document.Write(output, [OverviewPath], []);
        var disconnectedOutput = Path.Combine(_temp.FullName, "disconnected-session");
        document.AsOffline().Write(disconnectedOutput, [OverviewPath], []);

        foreach (var destination in new[] { output, disconnectedOutput })
        {
            using var manifest = JsonDocument.Parse(
                File.ReadAllBytes(Path.Combine(destination, "bundle.json"))
            );
            Assert.Equal(
                expectedType,
                manifest.RootElement.GetProperty("source").GetProperty("deviceType").GetString()
            );
        }
    }

    [Fact]
    public void RawLiveBundleRefusesFolderAndArchiveDestinationsInsideTheAttachedProject()
    {
        Screen("Overview", OverviewPath);
        var project = _temp.CreateSubdirectory("project").FullName;
        var document = VciSessionDocument.ReadLive(
            Workspace,
            Path.Combine(project, "Example.ap21_1"),
            ["Overview"]
        );
        var inside = Path.Combine(project, "new-exports");
        var folderError = Assert.Throws<ArgumentException>(() =>
            document.Write(Path.Combine(inside, "bundle"), [OverviewPath], [])
        );
        var archiveError = Assert.Throws<ArgumentException>(() =>
            VciBundleArchive.Write(
                document,
                Path.Combine(inside, "bundle.deifinu"),
                [OverviewPath],
                []
            )
        );
        Assert.Contains("outside the live TIA Portal project", folderError.Message);
        Assert.Contains("outside the live TIA Portal project", archiveError.Message);
        Assert.False(Directory.Exists(inside));

        var adjacent = Path.Combine(_temp.FullName, "project-review", "bundle.deifinu");
        Assert.Equal(adjacent, VciBundleArchive.Write(document, adjacent, [OverviewPath], []));
    }

    [Fact]
    public void InvalidUnselectedLegacyDefinitionDoesNotBlockOtherScreens()
    {
        FaceplateScreen("InvalidValve");
        Screen("Detail", DetailPath);
        var registryPath = Path.Combine(_temp.FullName, "legacy");
        SeedLegacyFaceplate(registryPath, "InvalidValve", "\"screenItems\":{},");
        var registry = FaceplateRegistry.Open(registryPath);
        var session = VciSessionDocument.Read(Workspace);
        session.Write(Path.Combine(_temp.FullName, "other-screen"), [DetailPath], [], registry);

        var output = Path.Combine(_temp.FullName, "invalid-session");
        var error = Assert.Throws<IOException>(() =>
            session.Write(output, [OverviewPath], [], registry)
        );
        Assert.Contains("InvalidValve_V_1_0", error.Message);
        Assert.Contains("screenItems", error.Message);
        Assert.Contains("Reimport", error.Message);
        Assert.False(Directory.Exists(output));
    }

    [Fact]
    public void ProjectionBudgetIncludesFaceplatesAndInventoryAtTheExactByteLimit()
    {
        const int fileLimit = 16 * 1024 * 1024;
        var types = new[] { "ValveA", "ValveB", "ValveC", "ValveD" };
        FaceplateScreen(types);
        var registryPath = Path.Combine(_temp.FullName, "registry");
        var definitions = types.Select(type => SeedLegacyFaceplate(registryPath, type)).ToArray();
        var session = VciSessionDocument.Read(Workspace);
        var small = session.Write(
            Path.Combine(_temp.FullName, "measure-session"),
            [OverviewPath],
            [],
            FaceplateRegistry.Open(registryPath)
        );
        var overhead =
            new FileInfo(Path.Combine(small.DirectoryPath, "screens", "0001.json")).Length
            + new FileInfo(Path.Combine(small.DirectoryPath, "reports", "inventory.json")).Length;
        foreach (var path in definitions.Take(3))
        {
            PadWithWhitespace(path, fileLimit);
        }
        PadWithWhitespace(definitions[3], fileLimit - overhead);

        var exact = session.Write(
            Path.Combine(_temp.FullName, "exact-limit"),
            [OverviewPath],
            [],
            FaceplateRegistry.Open(registryPath)
        );
        Assert.Equal(
            4 * (long)fileLimit,
            exact
                .Entries.Where(path =>
                    path.StartsWith("faceplates/", StringComparison.Ordinal)
                    || path.StartsWith("screens/", StringComparison.Ordinal)
                    || path == "reports/inventory.json"
                )
                .Sum(path => new FileInfo(Path.Combine(exact.DirectoryPath, path)).Length)
        );

        PadWithWhitespace(definitions[3], fileLimit - overhead + 1);
        var output = Path.Combine(_temp.FullName, "one-byte-over");
        var error = Assert.Throws<IOException>(() =>
            session.Write(output, [OverviewPath], [], FaceplateRegistry.Open(registryPath))
        );
        Assert.Contains("64 MiB projection", error.Message);
        Assert.False(Directory.Exists(output));
        Assert.Empty(_temp.EnumerateDirectories(".deifinu-*"));
    }

    [Fact]
    public void RejectsOversizedRendererCompanionButAllowsArchiveOnlyScript()
    {
        const int size = 16 * 1024 * 1024 + 1;
        const string script = "Station/Panel/Screens/Overview.screen.VirtualEventModule.hmi.js";
        const string companion = "Station/Panel/Screens/Overview.screen.TextLibrary.hmi.yml";
        Screen("Overview", OverviewPath);
        WriteSource(script, "// archive-only script");
        PadWithWhitespace(Path.Combine(Workspace, script), size);
        var archiveOnly = VciSessionDocument
            .Read(Workspace)
            .Write(Path.Combine(_temp.FullName, "archival-source"), [OverviewPath], []);
        Assert.Contains("source/" + script, archiveOnly.Entries);

        WriteSource(companion, "#Version: 2.0\nTextLibraries: {}\n#");
        PadWithWhitespace(Path.Combine(Workspace, companion), size);
        var session = VciSessionDocument.Read(Workspace);
        var output = Path.Combine(_temp.FullName, "too-big.deifinu");
        var error = Assert.Throws<IOException>(() =>
            VciBundleArchive.Write(session, output, [OverviewPath], [])
        );
        Assert.Contains(companion, error.Message);
        Assert.Contains("16 MiB", error.Message);
        Assert.False(File.Exists(output));
    }

    [Fact]
    public void WriteCollectsTheMatchingUdtCompanionsAndKeepsOtherDevicesOut()
    {
        const string type = "Station/Panel/HMI types/Demo.def.hmi.yml";
        const string integrity = "Station/Panel/HMI types/Demo.LIBINT";
        const string metadata = "Station/Panel/HMI types/Demo.LIBINFO";
        Screen("Overview", OverviewPath);
        WriteSource(type, "#Version: 2.0\nStructureTagTypes: { Demo: { Members: {} } }");
        WriteSource(integrity, "DocumentHash: [{ FileName: Demo.def.hmi.yml }]");
        WriteSource(metadata, "LibraryType: {}\nLibraryVersion: { VersionNumber: 1.0 }");
        WriteSource(
            "Station/Panel/HMI types/Other.LIBINT",
            "DocumentHash: [{ FileName: Other.def.hmi.yml }]"
        );
        WriteSource(
            "Station/Peer/HMI tags/Other.hmi.yml",
            "#Version: 2.0\nTagTables: { Other: {} }"
        );
        var session = VciSessionDocument.Read(Workspace);
        var output = Path.Combine(_temp.FullName, "type-session");

        session.Write(output, [OverviewPath], []);

        using var manifest = JsonDocument.Parse(
            File.ReadAllBytes(Path.Combine(output, "bundle.json"))
        );
        var resources = manifest
            .RootElement.GetProperty("contents")
            .GetProperty("resources")
            .EnumerateArray()
            .Select(value => value.GetString())
            .Order(StringComparer.Ordinal)
            .ToArray();
        Assert.Equal(
            new[] { type, integrity, metadata }
                .Select(path => "source/" + path)
                .Order(StringComparer.Ordinal),
            resources
        );
    }

    [Fact]
    public void WriteOfSelectedScreensRetainsTheDeviceGlobalScriptModuleAndItsMetadata()
    {
        const string module = "Station/Panel/Scripts/Shared.hmi.js";
        const string metadata = "Station/Panel/Scripts/Shared.hmi.yml";
        const string source = "export function readShared() { return 7; }\n";
        Screen("Overview", OverviewPath);
        Screen("Detail", DetailPath);
        WriteSource(module, source);
        WriteSource(metadata, "#Version: 2.0\nScriptModules: { Shared: { ObjectType: HmiScriptModule } }");
        WriteSource("Station/Peer/Scripts/Other.hmi.js", "export function readOther() { return 3; }\n");
        var session = VciSessionDocument.Read(Workspace);
        var output = Path.Combine(_temp.FullName, "script-session");

        session.Write(output, [OverviewPath], []);

        using var manifest = JsonDocument.Parse(File.ReadAllBytes(Path.Combine(output, "bundle.json")));
        var resources = manifest.RootElement.GetProperty("contents").GetProperty("resources");
        Assert.Equal(
            new[] { "source/" + module, "source/" + metadata },
            resources.EnumerateArray().Select(value => value.GetString()).Order(StringComparer.Ordinal)
        );
        Assert.Equal(source, File.ReadAllText(Path.Combine(output, "source", module)));
    }

    private void WriteSource(string path, string content)
    {
        var full = Path.Combine(Workspace, path);
        Directory.CreateDirectory(Path.GetDirectoryName(full)!);
        File.WriteAllText(full, content);
    }

    private void FaceplateScreen(params string[] types)
    {
        const string prefix = """
            #Version: 2.0
            Screens:
              Overview:
                ObjectType: HmiScreen
                Width: 100
                Height: 100
                Layers:
                  Layer_0:
                    ObjectType: HmiLayerPart
                    Items:
            """;
        WriteSource(
            OverviewPath,
            prefix
                + string.Concat(
                    types.Select(type =>
                        $"\n          {type}:\n            ObjectType: HmiFaceplateContainer\n            ContainedType: {type}_V_1_0"
                    )
                )
        );
    }

    private static string SeedLegacyFaceplate(
        string registry,
        string type,
        string properties = "",
        string version = "1.0"
    )
    {
        // A v1 registry hashes canonical property order and ignores insignificant whitespace.
        var definition = Encoding.UTF8.GetBytes(
            $$"""{"compiledName":"{{type}}_V_{{version.Replace('.', '_')}}",{{properties}}"type":"{{type}}","version":"{{version}}"}"""
        );
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        hash.AppendData("deifinu-faceplate-content-v1\0"u8);
        Span<byte> size = stackalloc byte[sizeof(long)];
        BinaryPrimitives.WriteInt64BigEndian(size, definition.Length);
        hash.AppendData(size);
        hash.AppendData(definition);
        var entry = Directory.CreateDirectory(
            Path.Combine(registry, "entries", Convert.ToHexStringLower(hash.GetHashAndReset()))
        );
        File.WriteAllText(Path.Combine(entry.FullName, "entry.json"), """{"formatVersion":1}""");
        var path = Path.Combine(entry.FullName, "definition.json");
        File.WriteAllBytes(path, definition);
        return path;
    }

    private static void PadWithWhitespace(string path, long targetLength)
    {
        using var file = new FileStream(path, FileMode.Append, FileAccess.Write);
        var buffer = new byte[64 * 1024];
        Array.Fill(buffer, (byte)' ');
        while (file.Length < targetLength)
        {
            file.Write(buffer.AsSpan(0, (int)Math.Min(buffer.Length, targetLength - file.Length)));
        }
    }

    private byte[] Screen(string name, string path, string? target = null)
    {
        var text = $$"""
            #Version: 2.0
            #DirectExport
            Screens:
              {{name}}:
                ObjectType: HmiScreen
                Width: 800
                Height: 600
                Layers:
                  Layer_0:
                    ObjectType: HmiLayerPart
                    Items:
                      Frame:
                        ObjectType: {{(target is null ? "HmiRectangle" : "HmiScreenWindow")}}
                        Left: 15
                        Top: 20
                        Width: 100
                        Height: 60
            """;
        if (target is not null)
        {
            text += $"\n            Screen: {target}";
        }
        var bytes = Encoding.UTF8.GetBytes(text.ReplaceLineEndings("\r\n"));
        var full = Path.Combine(Workspace, path);
        Directory.CreateDirectory(Path.GetDirectoryName(full)!);
        File.WriteAllBytes(full, bytes);
        return bytes;
    }

    public void Dispose() => _temp.Delete(recursive: true);
}

internal static class VciBundleAssertions
{
    public static JsonElement AssertProductManifest(JsonElement manifest)
    {
        Assert.Equal("0.5", manifest.GetProperty("schemaVersion").GetString());
        Assert.Equal("V21.1", manifest.GetProperty("source").GetProperty("tiaVersion").GetString());
        var producer = manifest.GetProperty("producer");
        Assert.Equal(2, producer.EnumerateObject().Count());
        Assert.Equal("Deifinu", producer.GetProperty("name").GetString());
        var productVersion = typeof(CliApp)
            .Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()!
            .InformationalVersion.Split('+')[0];
        Assert.Equal(productVersion, producer.GetProperty("version").GetString());
        var contents = manifest.GetProperty("contents");
        Assert.NotEmpty(contents.GetProperty("sources").EnumerateArray());
        return contents;
    }
}
