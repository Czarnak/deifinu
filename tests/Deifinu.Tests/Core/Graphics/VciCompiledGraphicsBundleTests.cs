using System.IO.Compression;
using System.Text.Json;
using Deifinu.App.Bridge;
using Deifinu.Contracts.Host;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Graphics;
using Deifinu.Core.Vci;
using Xunit;

namespace Deifinu.Tests.Core.Graphics;

public sealed class VciCompiledGraphicsBundleTests : IDisposable
{
    private const string Png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGPQz5z9HwAEMQIzkqfM6gAAAABJRU5ErkJggg==";
    private readonly FakeRdfTool _tool = new();

    [Fact]
    public void WritesWholeDeviceGraphicsAndFreshnessToASelectionArchive()
    {
        var source = PrepareCompiledProject();
        var doc = VciSessionDocument.Read(Workspace);
        var options = new VciCompiledGraphicsOptions(source, _tool.CreateDecoder());
        Assert.Throws<ArgumentException>(() => VciBundleArchive.WriteWithReport(doc,
            Path.Combine(source, "bad.deifinu"), ["Overview"], [], registry: null, options));

        var archivePath = Path.Combine(_tool.Root, "session.deifinu");
        var result = VciBundleArchive.WriteWithReport(doc, archivePath, ["Overview"], [], registry: null, options);

        Assert.Equal(archivePath, result.Path);
        Assert.Equal(new VciGraphicsReport(3, 2, 1, 1, 2), result.Graphics);
        Assert.Empty(Directory.GetFiles(source, "*.xml", SearchOption.AllDirectories));
        using var archive = ZipFile.OpenRead(archivePath);
        using var manifest = JsonDocument.Parse(archive.GetEntry("bundle.json")!.Open());
        Assert.Equal("0.3", manifest.RootElement.GetProperty("schemaVersion").GetString());
        var contents = manifest.RootElement.GetProperty("contents");
        Assert.Single(contents.GetProperty("screens").EnumerateArray());
        Assert.Equal(GraphicsIndex.RelativePath, contents.GetProperty("graphics").GetString());
        using var indexStream = archive.GetEntry(GraphicsIndex.RelativePath)!.Open();
        var index = JsonSerializer.Deserialize<GraphicsIndex>(indexStream, new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
        Assert.Equal("I/2", index.Source.Device);
        Assert.Contains(index.Diagnostics!, issue => issue.Code == "stale-compiled");
        Assert.Equal(new string?[] { null, "marker/blue", "marker:blue" }, index.Graphics.Select(entry => entry.Name));
        Assert.Equal("graphics/graphic-1.png", index.Graphics[0].File);
        Assert.Equal("graphics/marker-blue.png", index.Graphics[1].File);
        Assert.Equal(3, index.Graphics.Select(entry => entry.File).Distinct(StringComparer.OrdinalIgnoreCase).Count());
        foreach (var entry in index.Graphics)
        {
            using var png = archive.GetEntry(entry.File)!.Open();
            using var bytes = new MemoryStream();
            png.CopyTo(bytes);
            Assert.Equal(Convert.FromBase64String(Png), bytes.ToArray());
        }
    }

    [Fact]
    public void DesktopUsesTheNativeCompiledFolderAndServesIndexAndBinaryGraphics()
    {
        var source = PrepareCompiledProject();
        using var bridge = new HostBridge("test", () => new DoctorResult(), () => Workspace,
            new VciDesktopOptions(() => null, () => null, () => null,
                PickCompiledGraphicsFolder: () => source, CompiledGraphicsDecoder: _tool.CreateDecoder()));
        var workspaceId = Call(bridge, HostMethods.PickVciWorkspace).GetProperty("workspace").GetProperty("workspaceId").GetGuid();
        var selection = new { workspaceId, selected = new[] { "Overview" }, excluded = Array.Empty<string>(), includeCompiledGraphics = true };
        Assert.Equal(ErrorCodes.InvalidRequest, Send(bridge, HostMethods.BuildVciSession, selection).Error?.Code);
        Assert.Equal(ErrorCodes.InvalidRequest, Send(bridge, HostMethods.PickCompiledGraphicsFolder, new { workspaceId = Guid.NewGuid() }).Error?.Code);
        Assert.Equal(source, Call(bridge, HostMethods.PickCompiledGraphicsFolder, new { workspaceId }).GetProperty("folder").GetString());

        var session = Call(bridge, HostMethods.BuildVciSession, selection);
        var sessionId = session.GetProperty("sessionId").GetGuid();
        var indexResult = Call(bridge, HostMethods.ReadVciSessionFile, new { sessionId, path = GraphicsIndex.RelativePath });
        using var index = JsonDocument.Parse(indexResult.GetProperty("content").GetString()!);
        Assert.Equal(3, index.RootElement.GetProperty("graphics").GetArrayLength());

        const string graphicPath = "graphics/marker-blue.png";
        Assert.Equal(ErrorCodes.InvalidRequest, Send(bridge, HostMethods.ReadVciSessionFile, new { sessionId, path = graphicPath }).Error?.Code);
        var graphic = Call(bridge, HostMethods.ReadVciSessionFile, new { sessionId, path = graphicPath, encoding = "base64" });
        Assert.Equal(Png, graphic.GetProperty("content").GetString());
        Assert.Equal(ErrorCodes.InvalidRequest, Send(bridge, HostMethods.ReadVciSessionFile,
            new { sessionId, path = "graphics/../bundle.json", encoding = "base64" }).Error?.Code);

        File.WriteAllText(Path.Combine(source, "general", "ChromIdentification.rdf"), "<RDF xmlns='http://www.siemens.com/rdf'><broken>");
        var unreadable = Send(bridge, HostMethods.BuildVciSession, selection);
        Assert.Equal(ErrorCodes.InvalidRequest, unreadable.Error?.Code);
        Assert.Contains("compiled HMI catalog is unreadable", unreadable.Error!.Message, StringComparison.Ordinal);
    }

    private string Workspace => Path.Combine(_tool.Root, "workspace");

    private static JsonElement Call(HostBridge bridge, string method, object? parameters = null)
    {
        var response = Send(bridge, method, parameters);
        Assert.True(response.Ok, response.Error?.Message);
        return response.Result!.Value;
    }

    private static RpcResponse Send(HostBridge bridge, string method, object? parameters = null) =>
        ProtocolJson.ParseResponse(bridge.Handle(AppOrigin.StartPage,
            ProtocolJson.SerializeLine(RpcRequest.Create("graphics-test", method, parameters)))!);

    private string PrepareCompiledProject()
    {
        WriteScreen("Overview", "marker/blue");
        WriteScreen("Other", "marker:blue");
        const string saved = "project/IM/HMI/I/2/Saved";
        Put($"{saved}/general/ChromIdentification.rdf", """
            <RDF xmlns="http://www.siemens.com/rdf" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
              <subcatalog>
                <element><data xsi:type="ObjectMap"><objectId>1</objectId><objectTypeId>Screen,0x00060003</objectTypeId><objectName>Overview</objectName></data></element>
                <element><data xsi:type="ObjectMap"><objectId>2</objectId><objectTypeId>Screen,0x00060003</objectTypeId><objectName>Other</objectName></data></element>
              </subcatalog>
            </RDF>
            """);
        Put($"{saved}/config/CompileTimestamp.txt", "2020-01-01T00:00:00.0000000Z");
        Put($"{saved}/screens/screen_1.rdf", ScreenRdf(2));
        Put($"{saved}/screens/screen_2.rdf", ScreenRdf(3));
        Put($"{saved}/graphics/imageLibrary_127.rdf", $"""
            <RDF xmlns="http://www.siemens.com/rdf" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">
              <globalCatalog><subcatalog xsi:type="ResourceLibrary"><subcatalog xsi:type="GraphicResourceLibrary">
                {Resource(1, Png)}{Resource(2, Png)}{Resource(3, Png)}{Resource(4, "broken")}
              </subcatalog></subcatalog></globalCatalog>
            </RDF>
            """);
        return Path.GetFullPath(Path.Combine(_tool.Root, saved));
    }

    private void WriteScreen(string screen, string graphic) => Put($"workspace/Demo/Hmi/Screens/{screen}.screen.hmi.yml", $"""
        #Version: 2.0
        Screens:
          {screen}:
            ObjectType: HmiScreen
            Width: 100
            Height: 100
            Layers:
              ItemsLayer:
                ObjectType: HmiLayerPart
                Items:
                  Marker:
                    ObjectType: HmiGraphicView
                    Graphic: GraphicCollection.{graphic}
        """);

    private static string ScreenRdf(int id) => FormattableString.Invariant($"""
        <RDF xmlns="http://www.siemens.com/rdf">
          <screenItem><elementId>1</elementId>
            <property><id>Name,0x1</id><value>Marker</value></property>
            <property><id>Graphic,0x2</id><value><systemId>3</systemId><objectId>257</objectId><elementId>{id}</elementId></value></property>
          </screenItem>
        </RDF>
        """);

    private static string Resource(int id, string bytes) => FormattableString.Invariant($"""
        <element xsi:type="BinaryResourceLibraryEntryContainerElement"><data xsi:type="BinaryResourceLibraryEntry">
          <elementID>{id}</elementID><format>PNG,5</format><resource xsi:type="xsd:base64Binary">{bytes}</resource>
        </data></element>
        """);

    private void Put(string relativePath, string content)
    {
        var path = Path.Combine(_tool.Root, relativePath);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllText(path, content);
    }

    public void Dispose() => _tool.Dispose();
}
