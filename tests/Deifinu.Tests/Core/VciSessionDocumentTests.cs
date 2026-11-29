using System.Text;
using System.Text.Json;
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
        using var manifest = JsonDocument.Parse(File.ReadAllBytes(Path.Combine(output, "bundle.json")));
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
        Assert.Equal("Overview", view.RootElement.GetProperty("root").GetProperty("name").GetString());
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
        Assert.Throws<ArgumentException>(() => session.Write(Path.Combine(Workspace, "session"), [OverviewPath], []));
        Assert.False(Directory.Exists(Path.Combine(Workspace, "session")));
    }

    private string Workspace => Path.Combine(_temp.FullName, "workspace");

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
