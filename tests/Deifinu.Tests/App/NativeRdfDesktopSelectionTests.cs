using System.Text.Json;
using Deifinu.App.Bridge;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.HostMessages;
using Deifinu.Core.Vci;
using Deifinu.Rdf;
using Deifinu.Tests.Core.Rdf;
using Xunit;
using static Deifinu.Tests.Core.Rdf.RdfListFixture;

namespace Deifinu.Tests.App;

public sealed class NativeRdfDesktopSelectionTests : IDisposable
{
    private const string ScreenPath = "Station/Hmi/Screens/Overview.screen.hmi.yml";
    private const string Screen = """
        #Version: 2.0
        Screens:
          Overview:
            ObjectType: HmiScreen
            Width: 100
            Height: 100
            Layers:
              Main:
                ObjectType: HmiLayerPart
                Items:
                  State:
                    ObjectType: HmiTextField
                    Dynamics:
                      Text:
                        ObjectType: HmiResourceListDynamic
                        ResourceList: list-17
                        Tag: State
        """;
    private const string RequiredGraphic = """

                  Marker:
                    ObjectType: HmiGraphicView
                    Dynamics:
                      Graphic:
                        ObjectType: HmiResourceListDynamic
                        ResourceList: list-18
                        Tag: State
        """;

    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("deifinu-rdf-desktop-");
    private string Workspace => Path.Combine(_root.FullName, "workspace");
    private string Project => Path.Combine(_root.FullName, "project", "Plant.ap21_1");
    private string Saved => Path.Combine(_root.FullName, "project", "IM", "HMI", "I", "2", "Saved");
    private string Archive => Path.Combine(_root.FullName, "workspace.deifinu");

    [Fact]
    public void MovedSavedPreservesTheLiveViewerAndPreventsArchivePublication()
    {
        PrepareInputs();
        using var bridge = Bridge();
        var workspaceId = OpenLive(bridge);
        var vciOnly = Selection(workspaceId, false);
        Pick(bridge, workspaceId);
        var compiled = Selection(workspaceId, true);
        var priorSession = Result(bridge.Build(Request(HostMethods.BuildVciSession, compiled)))
            .GetProperty("sessionId").GetGuid();

        Directory.Move(Saved, Saved + "-moved");

        Assert.False(bridge.Build(Request(HostMethods.BuildVciSession, compiled)).Ok);
        Assert.False(bridge.Export(Request(HostMethods.ExportVciSession, compiled)).Ok);
        Assert.False(File.Exists(Archive));
        Assert.True(Read(bridge, priorSession, "bundle.json").Ok);
        Assert.True(bridge.Build(Request(HostMethods.BuildVciSession, vciOnly)).Ok);
        Assert.True(bridge.Export(Request(HostMethods.ExportVciSession, vciOnly)).Ok);
        Assert.True(File.Exists(Archive));
    }

    [Fact]
    public void CancellingThePickerRetainsTheSelectionAndClearingItPreservesTheViewer()
    {
        PrepareInputs();
        string? selectedFolder = Saved;
        using var bridge = Bridge(pickSavedFolder: () => selectedFolder);
        var workspaceId = OpenLive(bridge);
        var picker = Request(HostMethods.PickCompiledGraphicsFolder, new { workspaceId });
        var build = Request(HostMethods.BuildVciSession, Selection(workspaceId, true));
        Assert.Equal(Saved, Result(bridge.PickCompiledGraphicsFolder(picker)).GetProperty("folder").GetString());

        selectedFolder = null;
        Assert.Equal(
            JsonValueKind.Null,
            Result(bridge.PickCompiledGraphicsFolder(picker)).GetProperty("folder").ValueKind
        );
        var sessionId = Result(bridge.Build(build)).GetProperty("sessionId").GetGuid();

        var wrongClear = Request(
            HostMethods.ClearCompiledGraphicsFolder,
            new { workspaceId = Guid.NewGuid() }
        );
        Assert.False(bridge.ClearCompiledGraphicsFolder(wrongClear).Ok);
        var clear = Request(HostMethods.ClearCompiledGraphicsFolder, new { workspaceId });
        Assert.True(Result(bridge.ClearCompiledGraphicsFolder(clear)).GetProperty("cleared").GetBoolean());
        Assert.False(bridge.Build(build).Ok);
        Assert.True(Read(bridge, sessionId, "bundle.json").Ok);

        bridge.ChangeLiveAttachment(Guid.NewGuid());
        Assert.False(bridge.PickCompiledGraphicsFolder(picker).Ok);
    }

    [Fact]
    public void ReplacingTheWorkspaceDuringTheSavedPickerPreservesTheNewViewer()
    {
        PrepareInputs();
        VciSessionBridge? current = null;
        var replacement = Guid.Empty;
        var viewer = Guid.Empty;
        using var bridge = Bridge(pickSavedFolder: () =>
        {
            replacement = OpenLive(current!);
            viewer = Result(current!.Build(Request(HostMethods.BuildVciSession, Selection(replacement, false))))
                .GetProperty("sessionId").GetGuid();
            return Saved;
        });
        current = bridge;
        var workspaceId = OpenOffline(bridge);
        var stale = bridge.PickCompiledGraphicsFolder(Request(HostMethods.PickCompiledGraphicsFolder, new { workspaceId }));

        Assert.NotEqual(workspaceId, replacement);
        Assert.Equal(ErrorCodes.InvalidRequest, stale.Error?.Code);
        Assert.False(bridge.Build(Request(HostMethods.BuildVciSession, Selection(workspaceId, false))).Ok);
        Assert.False(bridge.Build(Request(HostMethods.BuildVciSession, Selection(replacement, true))).Ok);
        Assert.True(Read(bridge, viewer, "bundle.json").Ok);
    }

    [Fact]
    public void PartialPreviewConsentIsSingleUseAndExpiresWhenTheCompileChanges()
    {
        PrepareInputs(incomplete: true);
        using var bridge = Bridge();
        var workspaceId = OpenOffline(bridge);
        var priorSession = Result(bridge.Build(Request(
                HostMethods.BuildVciSession,
                Selection(workspaceId, false)
            )))
            .GetProperty("sessionId").GetGuid();
        Pick(bridge, workspaceId);
        var unconfirmed = bridge.Build(Request(
            HostMethods.BuildVciSession,
            Selection(workspaceId, true)
        ));
        Assert.False(unconfirmed.Ok);
        Assert.Contains("Confirm this exact pair", unconfirmed.Error?.Message);

        var compiled = Selection(workspaceId, true, confirmUnverified: true);
        Assert.False(bridge.Export(Request(HostMethods.ExportVciSession, compiled)).Ok);
        Assert.False(File.Exists(Archive));
        var offer = Consent(bridge, compiled);
        Assert.True(Read(bridge, priorSession, "bundle.json").Ok);
        var token = Consent(bridge, compiled);
        Assert.NotEqual(offer, token);
        Assert.False(bridge.Build(Request(
            HostMethods.BuildVciSession,
            Selection(workspaceId, true, true, offer)
        )).Ok);

        var pending = Consent(bridge, compiled);
        new RdfListFixture(Saved).WriteTexts(2, 1033, [(42u, "Changed")]);
        var stale = bridge.Build(Request(
            HostMethods.BuildVciSession,
            Selection(workspaceId, true, true, pending)
        ));
        Assert.False(stale.Ok);
        Assert.True(Read(bridge, priorSession, "bundle.json").Ok);

        Pick(bridge, workspaceId);
        var fresh = Consent(bridge, compiled);
        var partial = Result(bridge.Build(Request(
            HostMethods.BuildVciSession,
            Selection(workspaceId, true, true, fresh)
        )));
        Assert.NotEmpty(partial.GetProperty("requiredGaps").EnumerateArray());
        var partialSession = partial.GetProperty("sessionId").GetGuid();
        Assert.False(Read(bridge, priorSession, "bundle.json").Ok);
        var replay = bridge.Build(Request(HostMethods.BuildVciSession, Selection(workspaceId, true, true, fresh)));
        Assert.Equal(ErrorCodes.InvalidRequest, replay.Error?.Code);
        var adopted = Result(Read(bridge, partialSession, "bundle.json")).GetProperty("content").GetString()!;
        Assert.DoesNotContain(fresh.ToString(), adopted, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("previewConsentToken", adopted, StringComparison.OrdinalIgnoreCase);
        using var inventory = JsonDocument.Parse(Result(Read(
            bridge,
            partialSession,
            "reports/inventory.json"
        )).GetProperty("content").GetString()!);
        Assert.True(inventory.RootElement.GetProperty("incomplete").GetBoolean());
        Assert.NotEqual(fresh, Consent(bridge, compiled));
        Assert.True(Read(bridge, partialSession, "bundle.json").Ok);
        Assert.False(bridge.Export(Request(HostMethods.ExportVciSession, compiled)).Ok);
        Assert.False(File.Exists(Archive));
    }

    [Fact]
    public void ASelectionChangedDuringTheSaveDialogCannotBePublished()
    {
        PrepareInputs();
        VciSessionBridge? current = null;
        var workspaceId = Guid.Empty;
        using var bridge = Bridge(pickArchivePath: () =>
        {
            Assert.True(current!.ClearCompiledGraphicsFolder(Request(
                HostMethods.ClearCompiledGraphicsFolder,
                new { workspaceId }
            )).Ok);
            return Archive;
        });
        current = bridge;
        workspaceId = OpenOffline(bridge);
        Pick(bridge, workspaceId);
        var rejected = bridge.Export(Request(
            HostMethods.ExportVciSession,
            Selection(workspaceId, true, true)
        ));
        Assert.False(rejected.Ok);
        Assert.False(File.Exists(Archive));
    }

    private VciSessionBridge Bridge(
        Func<string?>? pickArchivePath = null,
        Func<string?>? pickSavedFolder = null
    ) =>
        new(
            () => Workspace,
            new VciDesktopOptions(
                () => null,
                () => null,
                pickArchivePath ?? (() => Archive),
                PickCompiledGraphicsFolder: pickSavedFolder ?? (() => Saved)
            )
        );

    private Guid OpenLive(VciSessionBridge bridge)
    {
        var attachment = Guid.NewGuid();
        bridge.ChangeLiveAttachment(attachment);
        return JsonSerializer.SerializeToElement(bridge.OpenHostWorkspace(
                VciSessionDocument.ReadLive(
                    Workspace,
                    Project,
                    ["Overview"],
                    liveDeviceTypeIdentifier: null,
                    stationName: "Station",
                    softwareName: "Hmi"
                ),
                new(attachment, Project, "Station", "Hmi")
            ))
            .GetProperty("WorkspaceId")
            .GetGuid();
    }

    private static Guid OpenOffline(VciSessionBridge bridge) =>
        Result(bridge.PickWorkspace(RpcRequest.Create("pick", HostMethods.PickVciWorkspace)))
            .GetProperty("workspace").GetProperty("workspaceId").GetGuid();

    private static void Pick(VciSessionBridge bridge, Guid workspaceId) =>
        Assert.NotNull(Result(bridge.PickCompiledGraphicsFolder(Request(
            HostMethods.PickCompiledGraphicsFolder,
            new { workspaceId }
        ))).GetProperty("folder").GetString());

    private static Guid Consent(VciSessionBridge bridge, object selection)
    {
        var offer = Result(bridge.Build(Request(HostMethods.BuildVciSession, selection)));
        Assert.True(offer.GetProperty("previewConsentRequired").GetBoolean());
        Assert.Contains(offer.GetProperty("requiredGaps").EnumerateArray(), gap =>
            gap.GetProperty("message").GetString()!.Contains("list-18", StringComparison.Ordinal)
        );
        return offer.GetProperty("previewConsentToken").GetGuid();
    }

    private static object Selection(
        Guid workspaceId,
        bool includeCompiledGraphics,
        bool confirmUnverified = false,
        Guid? consent = null
    )
    {
        var values = new Dictionary<string, object>
        {
            ["workspaceId"] = workspaceId,
            ["selected"] = new[] { ScreenPath },
            ["excluded"] = Array.Empty<string>(),
            ["includeCompiledGraphics"] = includeCompiledGraphics,
            ["confirmUnverifiedCompiled"] = confirmUnverified,
        };
        if (consent is { } token)
            values["previewConsentToken"] = token;
        return values;
    }

    private void PrepareInputs(bool incomplete = false)
    {
        Put(Saved, RdfIdentification.CatalogPath, NativeRdfSelectionTests.Catalog("Marker"));
        Put(Saved, RdfIdentification.DownloadTaskPath, System.Text.Encoding.UTF8.GetBytes("""
            <DownloadTask>
              <ProjectInfo ProjectId="f43ea021-53ad-47e0-8d06-9daeb4af2a0f" ESProjectName="Plant"
                ESDeviceName="Hmi" DeviceType="Synthetic PC" DeviceVersion="21.1.0.0" />
            </DownloadTask>
            """));
        File.WriteAllText(Project, "");
        var lists = new RdfListFixture(Saved);
        lists.WriteLists(RdfListKind.Text, (417, [List(17, 2, 0, Entry(0, 42, 0))]));
        lists.WriteTexts(2, 1033, [(42u, "Ready")]);
        if (incomplete)
            lists.WriteLists(RdfListKind.Graphic, (453, [List(18, 8, 0, Entry(128, 99))]));
        Put(Workspace, ScreenPath, System.Text.Encoding.UTF8.GetBytes(
            incomplete ? Screen + RequiredGraphic : Screen
        ));
    }

    private static void Put(string root, string relative, byte[] bytes)
    {
        var file = Path.Combine(root, relative);
        Directory.CreateDirectory(Path.GetDirectoryName(file)!);
        File.WriteAllBytes(file, bytes);
    }

    private static RpcRequest Request(string method, object parameters) =>
        RpcRequest.Create("test", method, parameters);

    private static RpcResponse Read(VciSessionBridge bridge, Guid sessionId, string path) =>
        bridge.ReadFile(Request(HostMethods.ReadVciSessionFile, new { sessionId, path }));

    private static JsonElement Result(RpcResponse response)
    {
        Assert.True(response.Ok, response.Error?.Message);
        return response.Result!.Value;
    }

    public void Dispose() => _root.Delete(recursive: true);

}
