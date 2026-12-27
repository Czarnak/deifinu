using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Deifinu.App.Bridge;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Editor;
using Deifinu.Core.Faceplates;
using Deifinu.Core.HostMessages;
using Xunit;

namespace Deifinu.Tests.App;

public sealed class EditorRegistryFaceplateTests : IDisposable
{
    private const string Origin = "https://app.deifinu.local/index.html";
    private const string Token = "DemoValve_V_1_0";
    private const string Definition = """
        {
          "type": "DemoValve",
          "version": "1.0",
          "compiledName": "DemoValve_V_1_0",
          "source": "decoded-capture-a",
          "faceplate": {"properties": {"Width": 200, "Height": 120}},
          "screenItems": [{"Graphic": {"graphic": "graphics/symbol.png"}, "left": 7}]
        }
        """;
    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("deifinu-editor-fp-");

    [Fact]
    public void ReadFaceplatePackageReturnsDefinitionAndGraphicsAndRejectsMissingOrConflict()
    {
        var capturePath = CreateCapture("cap1", Definition, [1, 2, 3]);
        var registryPath = Path.Combine(_root.FullName, "reg");
        using var host = new HostBridge(
            "0.1.0",
            () => new(),
            pickVciWorkspace: () => null,
            vciOptions: new VciDesktopOptions(
                PickRegistryFolder: () => registryPath,
                PickCaptureFolder: () => capturePath,
                PickArchivePath: () => null,
                DefaultRegistryFile: Path.Combine(_root.FullName, "default-reg.txt")
            )
        );

        var picked = Call(host, HostMethods.PickFaceplateRegistry);
        Assert.True(picked.Ok);
        var registryId = JsonSerializer.SerializeToElement(picked.Result)
            .GetProperty("registry").GetProperty("registryId").GetString()!;

        var imported = Call(host, HostMethods.ImportFaceplateCapture, new { registryId });
        Assert.True(imported.Ok);

        var packageResponse = Call(host, HostMethods.ReadFaceplatePackage, new { registryId, containedType = Token });
        Assert.True(packageResponse.Ok, packageResponse.Error?.Message);
        var package = JsonSerializer.SerializeToElement(packageResponse.Result);
        Assert.Equal("reg", package.GetProperty("registryName").GetString());
        Assert.Equal(Token, package.GetProperty("root").GetProperty("containedType").GetString());
        var entry = Assert.Single(package.GetProperty("entries").EnumerateArray());
        var files = entry.GetProperty("files").EnumerateArray().ToArray();
        Assert.Equal(
            new[] { "definition.json", "graphics/symbol.png" },
            files.Select(file => file.GetProperty("relativePath").GetString()!).ToArray()
        );
        Assert.Equal(new byte[] { 1, 2, 3 }, Convert.FromBase64String(files[1].GetProperty("base64").GetString()!));

        // Missing faceplate fails cleanly
        var missing = Call(host, HostMethods.ReadFaceplatePackage, new { registryId, containedType = "Unknown_V_1_0" });
        Assert.False(missing.Ok);

        // Import conflicting definition -> fails without explicit contentHash
        var capturePath2 = CreateCapture("cap2", Definition, [9, 9, 9]);
        var registry = FaceplateRegistry.Open(registryPath);
        registry.Import(FaceplateCapture.Read(capturePath2));
        var conflict = Call(host, HostMethods.ReadFaceplatePackage, new { registryId, containedType = Token });
        Assert.False(conflict.Ok);
    }

    [Fact]
    public void EditorProjectSnapshotAllowsReferencedFaceplateFilesAndRejectsUnreferencedOnes()
    {
        var projectDir = Path.Combine(_root.FullName, "Draft.deifinu");
        EditorProject.Create(projectDir, null);
        var snapshot = EditorProjectSnapshot.Open(projectDir);

        var hash = new string('a', 64);
        var defPath = $"faceplates/0001/{hash}/definition.json";
        var defBytes = Encoding.UTF8.GetBytes(Definition);

        // Unreferenced faceplate path must still be rejected
        Assert.Throws<InvalidDataException>(() => snapshot.Save(new Dictionary<string, byte[]?>
        {
            [defPath] = defBytes,
        }));

        // Referenced in bundle.json contents.faceplates must succeed
        var manifestNode = JsonNode.Parse(snapshot.Read(EditorProject.ManifestFile, snapshot.Files.Single(f => f.Path == EditorProject.ManifestFile).Version))!.AsObject();
        manifestNode["contents"]!["faceplates"] = new JsonArray(new JsonObject
        {
            ["type"] = "DemoValve",
            ["version"] = "1.0",
            ["containedType"] = Token,
            ["contentHash"] = hash,
            ["path"] = defPath,
            ["files"] = new JsonArray(),
        });
        var saved = snapshot.Save(new Dictionary<string, byte[]?>
        {
            [EditorProject.ManifestFile] = Encoding.UTF8.GetBytes(manifestNode.ToJsonString()),
            [defPath] = defBytes,
        });
        Assert.Contains(saved.Files, file => file.Path == defPath);
    }

    private string CreateCapture(string name, string definition, byte[] png)
    {
        var capture = Path.Combine(_root.FullName, name);
        var family = Path.Combine(capture, "DemoValve");
        var version = Path.Combine(family, "v1.0");
        var graphics = Path.Combine(version, "graphics");
        Directory.CreateDirectory(graphics);
        File.WriteAllText(
            Path.Combine(family, "_type.json"),
            """{"name":"DemoValve","versions":[{"versionNumber":"1.0","Guid":"d9b544ea-2d78-4cd7-a7d2-4eb52bd33f71"}]}"""
        );
        File.WriteAllText(Path.Combine(version, "DemoValve.json"), definition, Encoding.UTF8);
        File.WriteAllText(Path.Combine(version, "DemoValve.xml"), "<Faceplate />");
        File.WriteAllBytes(Path.Combine(graphics, "symbol.png"), png);
        return capture;
    }

    private static RpcResponse Call(HostBridge host, string method, object? parameters = null)
    {
        var request = ProtocolJson.SerializeLine(RpcRequest.Create("req", method, parameters));
        var response = host.Handle(Origin, request) ?? throw new InvalidOperationException("Host ignored request.");
        return ProtocolJson.ParseResponse(response);
    }

    public void Dispose()
    {
        try { _root.Delete(true); } catch { /* Best-effort temp cleanup. */ }
    }
}
