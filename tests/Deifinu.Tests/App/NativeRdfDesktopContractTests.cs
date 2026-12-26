using System.IO.Compression;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;
using Deifinu.App.Bridge;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Graphics;
using Deifinu.Core.HostMessages;
using Xunit;

namespace Deifinu.Tests.App;

public sealed class NativeRdfDesktopContractTests : IDisposable
{
    private const string ScreenPath = "Demo/Panel/Screens/Overview.screen.hmi.yml";
    private const string Asset = "graphics/Marker.png";
    private const string Inventory = "reports/inventory.json";
    private const string AssetDigest =
        "f8c84cbb9e8a138116bfb1229384376ce0cc0b6bb25ba966fd61773ea65f0cd3";
    private const string ImageLibrary = "graphics/imageLibrary_127.rdf";

    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("deifinu-binary-bridge-");
    private static string Fixture => Path.Combine(AppContext.BaseDirectory, "producer-rdf");
    private string Workspace => Path.Combine(_root.FullName, "workspace");
    private string Saved => Path.Combine(_root.FullName, "project", "IM", "HMI", "I", "1", "Saved");
    private string Registry => Path.Combine(_root.FullName, "registry");
    private string Archive => Path.Combine(_root.FullName, "bundle.deifinu");

    [Fact]
    public void SharedBinaryFixtureProducesTheSameAssetsListsAndLinksInPreviewAndZip()
    {
        CopyInputs("faceplate-screen.hmi.yml");
        const string companion = "Overview.screen.VirtualEventModule.hmi.js";
        File.Copy(Path.Combine(Fixture, companion), Path.Combine(Workspace, "Demo/Panel/Screens", companion));
        using var bridge = Bridge();
        var registry = Result(bridge.PickRegistry(RpcRequest.Create("registry", HostMethods.PickFaceplateRegistry)));
        var registryId = registry.GetProperty("registry").GetProperty("registryId").GetGuid();
        var review = Result(bridge.InspectCompiledCapture(Request(
            HostMethods.InspectCompiledFaceplateCapture,
            new { registryId, containedType = "Outer_V_1_0" }
        ))).GetProperty("preview");
        Assert.Empty(review.GetProperty("inspection").GetProperty("review")
            .GetProperty("diagnostics").EnumerateArray());
        var reviewId = review.GetProperty("reviewId").GetGuid();
        var registered = Result(bridge.RegisterCompiledCapture(Request(
            HostMethods.RegisterCompiledFaceplateCapture,
            new { registryId, reviewId }
        )));
        Assert.Equal(2, registered.GetProperty("import").GetProperty("added").GetInt32());

        var workspaceId = OpenAndPick(bridge);
        var selection = Selection(workspaceId);
        var preview = Result(bridge.Build(Request(HostMethods.BuildVciSession, selection)));
        var sessionId = preview.GetProperty("sessionId").GetGuid();
        Assert.Empty(preview.GetProperty("requiredGaps").EnumerateArray());
        Assert.True(bridge.Export(Request(HostMethods.ExportVciSession, selection)).Ok);
        using var archive = ZipFile.OpenRead(Archive);

        foreach (var path in new[] { "bundle.json", GraphicsIndex.RelativePath, ResourceListsIndex.RelativePath, Inventory })
        {
            using var displayed = ReadJson(bridge, sessionId, path);
            using var archivedEntry = archive.GetEntry(path)!.Open();
            using var saved = JsonDocument.Parse(archivedEntry);
            if (path == "bundle.json")
            {
                Assert.Equal("0.6", displayed.RootElement.GetProperty("schemaVersion").GetString());
                var contents = displayed.RootElement.GetProperty("contents");
                Assert.True(JsonNode.DeepEquals(Manifest(displayed), Manifest(saved)));
                var faceplates = contents.GetProperty("faceplates").EnumerateArray().ToArray();
                var outer = Assert.Single(faceplates, f => f.GetProperty("containedType").GetString() == "Outer_V_1_0");
                var inner = Assert.Single(faceplates, f => f.GetProperty("containedType").GetString() == "Inner_V_1_1");
                var child = Assert.Single(outer.GetProperty("children").EnumerateArray());
                Assert.Equal(inner.GetProperty("contentHash").GetString(), child.GetProperty("contentHash").GetString());
                var childPath = child.GetProperty("path").GetString()!;
                Assert.Equal(inner.GetProperty("path").GetString(), childPath);
                using var childPreview = ReadJson(bridge, sessionId, childPath);
                using var archivedChild = archive.GetEntry(childPath)!.Open();
                using var childZip = JsonDocument.Parse(archivedChild);
                Assert.Equal("Inner_V_1_1", childPreview.RootElement.GetProperty("compiledName").GetString());
                Assert.True(JsonElement.DeepEquals(childPreview.RootElement, childZip.RootElement));
                VerifyPulse(childPreview.RootElement, "Tapped", 6, "Trigger_OnTapped");
                var outerPath = outer.GetProperty("path").GetString()!;
                var screenPath = Assert.Single(contents.GetProperty("screens").EnumerateArray()).GetString()!;
                using var screenPreview = ReadJson(bridge, sessionId, screenPath);
                using var archivedScreen = archive.GetEntry(screenPath)!.Open();
                using var screenZip = JsonDocument.Parse(archivedScreen);
                Assert.True(JsonElement.DeepEquals(screenPreview.RootElement, screenZip.RootElement), screenPath);
                var layer = Assert.Single(screenPreview.RootElement.GetProperty("root").GetProperty("children").EnumerateArray());
                var containers = layer.GetProperty("children");
                Assert.Equal(2, containers.GetArrayLength());
                foreach (var container in containers.EnumerateArray())
                {
                    var link = container.GetProperty("faceplate");
                    Assert.Equal("resolved", link.GetProperty("status").GetString());
                    Assert.Equal(outerPath, link.GetProperty("path").GetString());
                }
                using var outerPreview = ReadJson(bridge, sessionId, outerPath);
                using var archivedOuter = archive.GetEntry(outerPath)!.Open();
                using var outerZip = JsonDocument.Parse(archivedOuter);
                Assert.True(JsonElement.DeepEquals(outerPreview.RootElement, outerZip.RootElement));
                VerifyPulse(outerPreview.RootElement, "Pulse", 5, "Child_OnPulse");
                continue;
            }

            Assert.True(JsonElement.DeepEquals(displayed.RootElement, saved.RootElement), path);
            if (path == GraphicsIndex.RelativePath)
                VerifyGraphics(displayed.RootElement);
            if (path == ResourceListsIndex.RelativePath)
                VerifyLists(displayed.RootElement, expectGraphics: true);
        }

        var previewBytes = Convert.FromBase64String(ReadFile(bridge, sessionId, Asset, "base64"));
        using var zipImage = archive.GetEntry(Asset)!.Open();
        Assert.Equal(AssetDigest, Convert.ToHexStringLower(SHA256.HashData(previewBytes)));
        Assert.Equal(AssetDigest, Convert.ToHexStringLower(SHA256.HashData(zipImage)));
    }

    [Fact]
    public void ImageFreeSelectionExportsButAMissingRequiredImageKeepsTheCurrentViewer()
    {
        CopyInputs("text-only-screen.hmi.yml");
        File.Delete(Path.Combine(Saved, ImageLibrary));
        File.Delete(Path.Combine(Saved, "graphics/graphicListLibrary.rdf"));
        using var bridge = Bridge();
        var workspaceId = OpenAndPick(bridge);
        var selection = Selection(workspaceId);
        var complete = Result(bridge.Build(Request(HostMethods.BuildVciSession, selection)));
        var sessionId = complete.GetProperty("sessionId").GetGuid();
        using var completeManifest = ReadJson(bridge, sessionId, "bundle.json");
        Assert.False(completeManifest.RootElement.GetProperty("contents").TryGetProperty("graphics", out _));
        using var completeLists = ReadJson(bridge, sessionId, ResourceListsIndex.RelativePath);
        VerifyLists(completeLists.RootElement, expectGraphics: false);
        Assert.True(bridge.Export(Request(HostMethods.ExportVciSession, selection)).Ok);
        var publishedArchive = File.ReadAllBytes(Archive);

        // A new Saved selection can be read even when the requested image payload is missing.
        // Open a separate VCI workspace instead of changing files in the loaded workspace.
        var rejectedArchive = Path.Combine(_root.FullName, "rejected.deifinu");
        using var incompleteBridge = Bridge(Workspace + "-required", rejectedArchive);
        var newWorkspace = Workspace + "-required";
        CopyTree(Path.Combine(Fixture, "workspace"), newWorkspace);
        File.Copy(
            Path.Combine(Fixture, "project", "IM", "HMI", "I", "1", "Saved", "graphics", "graphicListLibrary.rdf"),
            Path.Combine(Saved, "graphics", "graphicListLibrary.rdf")
        );
        var incompleteId = OpenAndPick(incompleteBridge);
        var previous = Result(incompleteBridge.Build(Request(
            HostMethods.BuildVciSession,
            Selection(incompleteId, includeCompiledGraphics: false)
        ))).GetProperty("sessionId").GetGuid();
        var incomplete = Selection(incompleteId);
        var offered = Result(incompleteBridge.Build(Request(HostMethods.BuildVciSession, incomplete)));
        Assert.True(offered.GetProperty("previewConsentRequired").GetBoolean());
        Assert.Contains(offered.GetProperty("requiredGaps").EnumerateArray(), gap =>
            gap.GetProperty("message").GetString()!.Contains("Signals", StringComparison.Ordinal)
        );
        Assert.False(incompleteBridge.Export(Request(HostMethods.ExportVciSession, incomplete)).Ok);
        Assert.False(File.Exists(rejectedArchive));
        Assert.Equal(publishedArchive, File.ReadAllBytes(Archive));
        using var priorManifest = ReadJson(incompleteBridge, previous, "bundle.json");
        Assert.Equal("0.5", priorManifest.RootElement.GetProperty("schemaVersion").GetString());

        VerifyExcludedGraphicPreview();
    }

    private void VerifyExcludedGraphicPreview()
    {
        var fixture = Path.Combine(Fixture, "graphic-identity");
        var workspace = Workspace + "-identity";
        CopyTree(Path.Combine(Fixture, "workspace"), workspace);
        File.Copy(Path.Combine(fixture, "Overview.screen.hmi.yml"), Path.Combine(workspace, ScreenPath), true);
        File.Copy(Path.Combine(fixture, "ChromIdentification.rdf"), Path.Combine(Saved, "general/ChromIdentification.rdf"), true);
        File.Copy(Path.Combine(fixture, "excluded.rdf"), Path.Combine(Saved, ImageLibrary));
        var archive = Path.Combine(_root.FullName, "identity.deifinu");
        using var bridge = Bridge(workspace, archive);
        var workspaceId = OpenAndPick(bridge);
        var offer = Result(bridge.Build(Request(HostMethods.BuildVciSession, Selection(workspaceId))));
        Assert.True(offer.GetProperty("previewConsentRequired").GetBoolean());
        var gap = Assert.Single(offer.GetProperty("requiredGaps").EnumerateArray());
        Assert.Equal("required-graphic", gap.GetProperty("code").GetString());
        Assert.Contains("GraphicCollection.graphic-7", gap.GetProperty("message").GetString());

        var accepted = JsonSerializer.SerializeToNode(Selection(workspaceId))!.AsObject();
        accepted["previewConsentToken"] = offer.GetProperty("previewConsentToken").GetGuid();
        var preview = Result(bridge.Build(Request(HostMethods.BuildVciSession, accepted)));
        Assert.True(JsonElement.DeepEquals(offer.GetProperty("requiredGaps"), preview.GetProperty("requiredGaps")));
        var session = preview.GetProperty("sessionId").GetGuid();
        using var index = ReadJson(bridge, session, GraphicsIndex.RelativePath);
        Assert.Contains(index.RootElement.GetProperty("diagnostics").EnumerateArray(), diagnostic =>
            diagnostic.GetProperty("code").GetString() == "unsupported-graphic"
            && diagnostic.GetProperty("id").GetInt32() == 9
            && diagnostic.GetProperty("name").GetString() == "graphic-7"
        );
        var image = ReadFile(bridge, session, "graphics/graphic-11.svg", "base64");
        Assert.Equal(
            "65f42970c36cc1f1f942cefbae490e03886ba073d9f49aab48454b32d46d465d",
            Convert.ToHexStringLower(SHA256.HashData(Convert.FromBase64String(image)))
        );
        Assert.False(bridge.Export(Request(HostMethods.ExportVciSession, Selection(workspaceId))).Ok);
        Assert.False(File.Exists(archive));
    }

    private static void VerifyGraphics(JsonElement index)
    {
        var source = index.GetProperty("source");
        Assert.Equal("compiled", source.GetProperty("kind").GetString());
        Assert.Equal("Native RDF", source.GetProperty("tool").GetString());
        Assert.Equal("I/1", source.GetProperty("device").GetString());
        var marker = Assert.Single(index.GetProperty("graphics").EnumerateArray());
        Assert.Equal(7, marker.GetProperty("id").GetInt32());
        Assert.Equal("Marker", marker.GetProperty("name").GetString());
        Assert.Equal(Asset, marker.GetProperty("file").GetString());
        Assert.Equal(AssetDigest, marker.GetProperty("sha256").GetString());
        Assert.Contains(index.GetProperty("diagnostics").EnumerateArray(), item =>
            item.GetProperty("code").GetString() == "compiled-identity-user-confirmed"
        );
    }

    private static void VerifyPulse(JsonElement definition, string eventName, int elementId, string functionName)
    {
        var declaration = Assert.Single(definition.GetProperty("interfaceEvents").EnumerateArray());
        Assert.Equal("Pulse", declaration.GetProperty("name").GetString());
        var parameter = Assert.Single(declaration.GetProperty("params").EnumerateArray());
        Assert.Equal("Code", parameter.GetProperty("name").GetString());
        Assert.Equal("Int, 0x3", parameter.GetProperty("typeSpecifier").GetString());
        Assert.False(parameter.GetProperty("isArray").GetBoolean());

        var element = Assert.Single(definition.GetProperty("screenItems").EnumerateArray());
        Assert.Equal(elementId, element.GetProperty("elementId").GetInt32());
        var binding = Assert.Single(element.GetProperty("events").EnumerateArray());
        Assert.Equal(eventName, binding.GetProperty(eventName == "Pulse" ? "eventName" : "eventId").GetString());
        var handler = binding.GetProperty("eventHandler");
        var module = Assert.Single(definition.GetProperty("scriptModules").EnumerateArray());
        var function = module.GetProperty("scripts");
        Assert.Equal(module.GetProperty("objectID").GetUInt32(), handler.GetProperty("objectId").GetUInt32());
        Assert.Equal(function.GetProperty("elementID").GetUInt32(), handler.GetProperty("elementId").GetUInt32());
        Assert.Equal(functionName, function.GetProperty("functionName").GetString());
        Assert.Equal(function.GetProperty("code").GetString(), binding.GetProperty("script").GetString());
    }

    private static void VerifyLists(JsonElement index, bool expectGraphics)
    {
        var mode = index.GetProperty("textLists").GetProperty("Mode");
        Assert.Equal(473, mode.GetProperty("objectId").GetInt32());
        Assert.Equal(12, mode.GetProperty("id").GetInt32());
        var automatic = Assert.Single(mode.GetProperty("entries").EnumerateArray());
        Assert.Equal(1, automatic.GetProperty("value").GetInt32());
        Assert.Equal("Automatic", automatic.GetProperty("text").GetProperty("en-US").GetString());
        var graphics = index.GetProperty("graphicLists");
        if (!expectGraphics)
        {
            Assert.Empty(graphics.EnumerateObject());
            return;
        }
        var signals = graphics.GetProperty("Signals");
        Assert.Equal(453, signals.GetProperty("objectId").GetInt32());
        Assert.Equal(18, signals.GetProperty("id").GetInt32());
        Assert.Equal("Marker", Assert.Single(signals.GetProperty("entries").EnumerateArray())
            .GetProperty("graphic").GetString());
    }

    private void CopyInputs(string screen)
    {
        CopyTree(Path.Combine(Fixture, "workspace"), Workspace);
        CopyTree(Path.Combine(Fixture, "project"), Path.Combine(_root.FullName, "project"));
        File.Copy(Path.Combine(Fixture, screen), Path.Combine(Workspace, ScreenPath), overwrite: true);
        Directory.CreateDirectory(Registry);
    }

    private static void CopyTree(string source, string destination)
    {
        foreach (var file in Directory.EnumerateFiles(source, "*", SearchOption.AllDirectories))
        {
            var target = Path.Combine(destination, Path.GetRelativePath(source, file));
            Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            File.Copy(file, target);
        }
    }

    private VciSessionBridge Bridge(string? workspace = null, string? archive = null) =>
        new(() => workspace ?? Workspace, new(
            () => Registry,
            () => null,
            () => archive ?? Archive,
            PickCompiledGraphicsFolder: () => Saved
        ));

    private static Guid OpenAndPick(VciSessionBridge bridge)
    {
        var opened = Result(bridge.PickWorkspace(RpcRequest.Create("workspace", HostMethods.PickVciWorkspace)));
        var workspaceId = opened.GetProperty("workspace").GetProperty("workspaceId").GetGuid();
        Result(bridge.PickCompiledGraphicsFolder(Request(HostMethods.PickCompiledGraphicsFolder, new { workspaceId })));
        return workspaceId;
    }

    private static object Selection(Guid workspaceId, bool includeCompiledGraphics = true) => new
    {
        workspaceId,
        selected = new[] { ScreenPath },
        excluded = Array.Empty<string>(),
        includeCompiledGraphics,
        confirmUnverifiedCompiled = true,
    };

    private static JsonObject Manifest(JsonDocument document)
    {
        var manifest = JsonNode.Parse(document.RootElement.GetRawText())!.AsObject();
        Assert.True(manifest.Remove("createdAt"));
        return manifest;
    }

    private static JsonDocument ReadJson(VciSessionBridge bridge, Guid sessionId, string path) =>
        JsonDocument.Parse(ReadFile(bridge, sessionId, path, "text"));

    private static string ReadFile(VciSessionBridge bridge, Guid sessionId, string path, string encoding) =>
        Result(bridge.ReadFile(Request(HostMethods.ReadVciSessionFile, new { sessionId, path, encoding })))
            .GetProperty("content").GetString()!;

    private static RpcRequest Request(string method, object parameters) =>
        RpcRequest.Create("test", method, parameters);

    private static JsonElement Result(RpcResponse response)
    {
        Assert.True(response.Ok, response.Error?.Message);
        return response.Result!.Value;
    }

    public void Dispose() => _root.Delete(recursive: true);
}
