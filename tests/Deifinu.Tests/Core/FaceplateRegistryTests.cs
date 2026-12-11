using System.Text;
using Deifinu.Core.Faceplates;
using Xunit;

namespace Deifinu.Tests.Core;

public sealed class FaceplateRegistryTests : IDisposable
{
    private const string Token = "DemoValve_V_1_0";
    private const string VersionGuid = "d9b544ea-2d78-4cd7-a7d2-4eb52bd33f71";
    private const string Definition = """
        {
          "type": "DemoValve",
          "version": "1.0",
          "compiledName": "DemoValve_V_1_0",
          "source": "decoded-capture-a",
          "screenItems": [{"Graphic": {"graphic": "graphics/symbol.png"}, "left": 7}]
        }
        """;
    private readonly DirectoryInfo _temp = Directory.CreateTempSubdirectory("deifinu-registry-");

    [Fact]
    public void ImportsAndReopensAnExactVersionWithOriginalDefinitionAndReferencedFiles()
    {
        var capturePath = Capture("input", Definition, [1, 2, 3]);
        var catalogPath = Path.Combine(_temp.FullName, "example registry");
        var capture = FaceplateCapture.Read(capturePath);
        Assert.Empty(capture.Diagnostics);
        var input = Assert.Single(capture.Entries);
        Assert.Equal(new Guid(VersionGuid), input.VersionGuid);
        Assert.Equal(
            ["definition.json", "decoded.xml", "graphics/symbol.png"],
            input.Files.Select(file => file.RelativePath).ToArray()
        );

        var registry = FaceplateRegistry.Open(catalogPath);
        Assert.False(Directory.Exists(catalogPath));
        Assert.Equal("example registry", registry.Name);
        Assert.Equal(1, registry.Import(capture).Added);
        Assert.Equal(1, registry.Import(capture).Existing);
        var reopened = FaceplateRegistry.Open(catalogPath);
        var resolution = reopened.Resolve(Token);
        Assert.Equal(FaceplateResolutionStatus.Resolved, resolution.Status);
        var entry = Assert.IsType<FaceplateEntry>(resolution.Entry);
        Assert.Equal(input.ContentHash, entry.ContentHash);
        Assert.Equal(input.VersionGuid, entry.VersionGuid);
        Assert.Equal(input.Files[0].Content.ToArray(), entry.Files[0].Content.ToArray());
        Assert.Equal(new byte[] { 1, 2, 3 }, entry.Files[2].Content.ToArray());
        Assert.Equal(FaceplateResolutionStatus.Missing, reopened.Resolve("DemoValve_V_1_1").Status);
        Assert.Equal(FaceplateResolutionStatus.Missing, reopened.Resolve("demovalve_V_1_0").Status);
    }

    [Fact]
    public void CanonicalHashIgnoresPropertyOrderAndProvenanceButDetectsAssetConflicts()
    {
        const string reordered = """
            {"screenItems":[{"left":7,"Graphic":{"graphic":"graphics/symbol.png"}}],
            "compiledName":"DemoValve_V_1_0","version":"1.0","type":"DemoValve","source":"decoded-capture-b"}
            """;
        var first = FaceplateCapture.Read(Capture("first", Definition, [1, 2, 3]));
        var reorderedSame = FaceplateCapture.Read(Capture("reordered", reordered, [1, 2, 3]));
        var different = FaceplateCapture.Read(Capture("different", reordered, [1, 2, 4]));
        var firstHash = Assert.Single(first.Entries).ContentHash;
        var differentHash = Assert.Single(different.Entries).ContentHash;
        Assert.Equal(firstHash, Assert.Single(reorderedSame.Entries).ContentHash);
        Assert.NotEqual(firstHash, differentHash);

        var catalogPath = Path.Combine(_temp.FullName, "registry");
        var registry = FaceplateRegistry.Open(catalogPath);
        registry.Import(first);
        Assert.Equal(1, registry.Import(reorderedSame).Existing);
        Assert.Equal(1, registry.Import(different).Conflicts);
        var conflict = registry.Resolve(Token);
        Assert.Equal(FaceplateResolutionStatus.Conflict, conflict.Status);
        Assert.Null(conflict.Entry);
        Assert.Equal(2, conflict.Candidates.Count);
        Assert.Throws<ArgumentException>(() => registry.Select(Token, new string('0', 64)));
        registry.Select(Token, differentHash);
        var preferred = FaceplateRegistry.Open(catalogPath).Resolve(Token);
        Assert.Equal(FaceplateResolutionStatus.Resolved, preferred.Status);
        Assert.Equal(differentHash, preferred.Entry?.ContentHash);
        Assert.Equal(2, preferred.Candidates.Count);
    }

    [Fact]
    public void ReportsMissingGraphicsAndRejectsGraphicPathsOutsideTheVersion()
    {
        var partial = FaceplateCapture.Read(Capture("partial", Definition, null));
        Assert.Equal(["graphics/symbol.png"], Assert.Single(partial.Entries).MissingGraphics);
        Assert.Single(partial.Diagnostics);
        var invalid = FaceplateCapture.Read(
            Capture(
                "invalid",
                Definition.Replace("graphics/symbol.png", "graphics/../../symbol.png"),
                null
            )
        );
        Assert.Empty(invalid.Entries);
        Assert.Single(invalid.Diagnostics);
    }

    [Fact]
    public void ImportsSingletonAndArrayScriptFieldsWithoutRewritingTheDefinition()
    {
        const string definition = """
            {
              "type": "DemoValve",
              "version": "1.0",
              "compiledName": "DemoValve_V_1_0",
              "faceplate": {"events": {"eventName": null, "eventId": "Loaded", "script": "return 1;"}},
              "screenItems": [{"events": [{"eventId": "Down", "eventHandler": {"elementId": 5}}]}],
              "scriptModules": [
                {},
                {"objectID": 2, "scripts": {"elementID": 5, "functionName": "Press", "code": "return 1;"}},
                {"name": "Events", "scripts": [{"elementID": 9, "code": "return 2;"}], "extension": true}
              ]
            }
            """;
        var path = Capture("typed", definition, null);
        var capture = FaceplateCapture.Read(path);
        Assert.Empty(capture.Diagnostics);
        var entry = Assert.Single(capture.Entries);
        var raw = Assert.Single(entry.Files, file => file.RelativePath == "definition.json");
        Assert.Equal(
            File.ReadAllBytes(Path.Combine(path, "DemoValve", "v1.0", "DemoValve.json")),
            raw.Content.ToArray()
        );
    }

    [Theory]
    [InlineData("\"screenItems\": {}", "screenItems")]
    [InlineData("\"screenItems\": [{\"elementId\": 1.5}]", "screenItems[0].elementId")]
    [InlineData("\"faceplate\": {\"dynamics\": {\"Text\": []}}", "faceplate.dynamics.Text")]
    [InlineData("\"faceplate\": {\"parts\": [true]}", "faceplate.parts[0]")]
    [InlineData("\"interface\": [{\"name\": 7}]", "interface[0].name")]
    [InlineData("\"localTags\": [{\"dataType\": false}]", "localTags[0].dataType")]
    [InlineData("\"scriptModules\": [null]", "scriptModules[0]")]
    [InlineData("\"scriptModules\": [{\"objectID\": 1.5}]", "scriptModules[0].objectID")]
    [InlineData("\"scriptModules\": [{\"scripts\": {\"code\": 4}}]", "scriptModules[0].scripts.code")]
    [InlineData("\"scriptModules\": [{\"scripts\": [false]}]", "scriptModules[0].scripts[0]")]
    [InlineData("\"faceplate\": {\"events\": false}", "faceplate.events")]
    [InlineData(
        "\"screenItems\": [{\"events\": [{\"eventName\": 9}]}]",
        "screenItems[0].events[0].eventName"
    )]
    public void MixedCaptureImportsOnlyDefinitionsTheViewerCanRead(string property, string field)
    {
        var capturePath = Capture("mixed", Definition, [1, 2, 3]);
        var invalid = Directory.CreateDirectory(Path.Combine(capturePath, "DemoValve", "v1.1"));
        File.WriteAllText(
            Path.Combine(invalid.FullName, "DemoValve.json"),
            $$"""{"type":"DemoValve","version":"1.1","compiledName":"DemoValve_V_1_1",{{property}}}"""
        );

        var capture = FaceplateCapture.Read(capturePath);
        Assert.Equal(Token, Assert.Single(capture.Entries).ContainedType);
        var diagnostic = Assert.Single(capture.Diagnostics);
        Assert.Equal("DemoValve/v1.1", diagnostic.Path);
        Assert.Contains(field, diagnostic.Message);
        var registry = FaceplateRegistry.Open(Path.Combine(_temp.FullName, "registry"));
        Assert.Equal(1, registry.Import(capture).Added);
        Assert.Equal(FaceplateResolutionStatus.Missing, registry.Resolve("DemoValve_V_1_1").Status);
    }

    [Fact]
    public void RefusesToOpenARegistryWithTamperedContent()
    {
        var registryPath = Path.Combine(_temp.FullName, "registry");
        var capture = FaceplateCapture.Read(Capture("input", Definition, [1, 2, 3]));
        var registry = FaceplateRegistry.Open(registryPath);
        registry.Import(capture);
        var entry = Assert.Single(registry.Entries);
        var asset = Path.Combine(
            registryPath,
            "entries",
            entry.ContentHash,
            "graphics",
            "symbol.png"
        );
        File.WriteAllBytes(asset, [3, 2, 1]);

        Assert.Throws<IOException>(() => FaceplateRegistry.Open(registryPath));
    }

    private string Capture(string folder, string definition, byte[]? asset)
    {
        var capture = Path.Combine(_temp.FullName, folder);
        var family = Path.Combine(capture, "DemoValve");
        var version = Path.Combine(family, "v1.0");
        Directory.CreateDirectory(version);
        File.WriteAllText(
            Path.Combine(family, "_type.json"),
            $$"""{"name":"DemoValve","versions":[{"versionNumber":"1.0","Guid":"{{VersionGuid}}"}]}"""
        );
        File.WriteAllText(Path.Combine(version, "DemoValve.json"), definition, Encoding.UTF8);
        File.WriteAllText(Path.Combine(version, "DemoValve.xml"), "<Faceplate />");
        if (asset is not null)
        {
            var graphics = Path.Combine(version, "graphics");
            Directory.CreateDirectory(graphics);
            File.WriteAllBytes(Path.Combine(graphics, "symbol.png"), asset);
            File.WriteAllText(Path.Combine(graphics, "unreferenced.txt"), "Unused fixture.");
        }
        return capture;
    }

    public void Dispose() => _temp.Delete(recursive: true);
}
