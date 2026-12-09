using System.Text;
using System.Text.Json;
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
        var bundle = manifest.RootElement;
        Assert.Equal("0.2", bundle.GetProperty("schemaVersion").GetString());
        Assert.Equal("V21.1", bundle.GetProperty("source").GetProperty("tiaVersion").GetString());
        var contents = bundle.GetProperty("contents");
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

    private string Workspace => Path.Combine(_temp.FullName, "workspace");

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

    private void WriteSource(string path, string content)
    {
        var full = Path.Combine(Workspace, path);
        Directory.CreateDirectory(Path.GetDirectoryName(full)!);
        File.WriteAllText(full, content);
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
