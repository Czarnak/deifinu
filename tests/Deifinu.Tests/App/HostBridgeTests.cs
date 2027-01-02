using System.Globalization;
using System.Text.Json;
using Deifinu.App.Bridge;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.HostMessages;
using Deifinu.Tests.Core;
using Xunit;

namespace Deifinu.Tests.App;

public sealed class HostBridgeTests
{
    private const string Source = "https://app.deifinu.local/index.html";

    private int _doctorRuns;
    private Exception? _doctorFailure;

    [Theory]
    [InlineData("https://app.deifinu.local/")]
    [InlineData("https://app.deifinu.local/index.html?x=1#bundle")]
    [InlineData("HTTPS://APP.DEIFINU.LOCAL/assets/app.js")]
    [InlineData("https://app.deifinu.local:443/")]
    public void TheAppOriginIsAccepted(string uri)
    {
        Assert.True(AppOrigin.IsAppUri(uri));
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("about:blank")]
    [InlineData("index.html")]
    [InlineData("http://app.deifinu.local/")]
    [InlineData("https://app.deifinu.local:8443/")]
    [InlineData("https://app.deifinu.local.example.com/")]
    [InlineData("https://sub.app.deifinu.local/")]
    [InlineData("https://example.com/https://app.deifinu.local/")]
    [InlineData("https://app.deifinu.local@example.com/")]
    [InlineData("https://user@app.deifinu.local/")]
    [InlineData("file:///C:/app.deifinu.local/index.html")]
    [InlineData("data:text/html,https://app.deifinu.local/")]
    public void EveryOtherAddressIsRejected(string? uri)
    {
        Assert.False(AppOrigin.IsAppUri(uri));
    }

    [Fact]
    public void TheStartPageBelongsToTheAppOrigin()
    {
        Assert.Equal("https://app.deifinu.local/index.html", AppOrigin.StartPage);
        Assert.True(AppOrigin.IsAppUri(AppOrigin.StartPage));
    }

    [Fact]
    public void HostInfoReportsVersionProtocolAndDesktopMode()
    {
        var response = Send("{\"id\":\"1\",\"method\":\"host.info\",\"params\":null}");

        var info = ProtocolJson.ReadResult<HostInfoResult>(response);
        Assert.Equal("1", response.Id);
        Assert.Equal("1.2.3", info.AppVersion);
        Assert.Equal("0.2", info.ProtocolVersion);
        Assert.Equal("desktop", info.Mode);
        Assert.Equal(0, _doctorRuns);
    }

    [Fact]
    public void HostDoctorReturnsTheChecks()
    {
        var response = Send("{\"id\":\"2\",\"method\":\"host.doctor\"}");

        var report = ProtocolJson.ReadResult<DoctorResult>(response);
        Assert.Equal("demo", Assert.Single(report.Checks).Id);
        Assert.Equal(1, _doctorRuns);
    }

    [Fact]
    public void ViewerThemeAcceptsOnlyTheAppOriginAndKnownPalettes()
    {
        var changes = new List<bool>();
        using var bridge = Bridge(setViewerTheme: changes.Add);

        Assert.Null(
            bridge.Handle("https://example.com/", """{"id":"theme","method":"host.viewer.theme","params":{"theme":"dark"}}""")
        );
        Assert.Equal(ErrorCodes.InvalidRequest, Send(bridge, "host.viewer.theme", new { theme = "other" }).Error?.Code);
        Assert.Empty(changes);

        Assert.True(Send(bridge, "host.viewer.theme", new { theme = "dark" }).Ok);
        Assert.True(Send(bridge, "host.viewer.theme", new { theme = "light" }).Ok);
        Assert.Equal(new[] { true, false }, changes);
        Assert.Equal(0, _doctorRuns);
    }

    [Fact]
    public void OfflineHelpReportsUnavailableWithoutALocalLauncher()
    {
        using var bridge = Bridge();

        var response = Send(bridge, "host.help.offline");

        Assert.True(response.Ok);
        Assert.False(response.Result!.Value.GetProperty("opened").GetBoolean());
        Assert.Equal(0, _doctorRuns);
    }

    [Fact]
    public void OfflineHelpInvokesOnlyTheFixedLauncherForTheAppOrigin()
    {
        var launches = 0;
        using var bridge = new HostBridge(
            "1.2.3",
            () => throw new InvalidOperationException("Help does not require doctor."),
            openOfflineHelp: () =>
            {
                launches++;
                return true;
            }
        );

        Assert.Null(
            bridge.Handle("https://example.com/", """{"id":"help","method":"host.help.offline"}""")
        );
        Assert.Equal(
            ErrorCodes.InvalidRequest,
            Send(bridge, "host.help.offline", new { path = "ignored" }).Error?.Code
        );
        Assert.Equal(0, launches);

        var response = Send(bridge, "host.help.offline");

        Assert.True(response.Ok);
        Assert.True(response.Result!.Value.GetProperty("opened").GetBoolean());
        Assert.Equal(1, launches);
    }

    [Fact]
    public void UnsupportedUiCultureUsesNeutralDesktopErrorMessage()
    {
        var previous = CultureInfo.CurrentUICulture;
        try
        {
            CultureInfo.CurrentUICulture = CultureInfo.GetCultureInfo("pl-PL");
            var response = Send("""{"id":"localization","method":"ping"}""");
            Assert.Equal("localization", response.Id);
            Assert.False(response.Ok);
            Assert.Equal(ErrorCodes.UnknownMethod, response.Error!.Code);
            Assert.Equal("Unknown method 'ping'.", response.Error.Message);
        }
        finally
        {
            CultureInfo.CurrentUICulture = previous;
        }
    }

    [Theory]
    [InlineData("host.viewer.license")]
    [InlineData("host.viewer.notices")]
    public void ViewerLegalDocumentsAcceptNoCallerSuppliedPath(string method)
    {
        using var bridge = Bridge();
        var response = Send(bridge, method, new { path = "ignored" });
        Assert.Equal(ErrorCodes.InvalidRequest, response.Error?.Code);
        Assert.True(Send(bridge, method).Ok);
        Assert.Equal(0, _doctorRuns);
    }

    [Theory]
    [InlineData("{\"id\":\"3\",\"method\":\"ping\"}", "3", ErrorCodes.UnknownMethod)]
    [InlineData("{\"id\":\"4\"}", "4", ErrorCodes.InvalidRequest)]
    [InlineData("\"{\\\"id\\\":\\\"5\\\"}\"", "", ErrorCodes.InvalidRequest)]
    [InlineData("{\"id\":\"\\ud800\",\"method\":\"host.info\"}", "", ErrorCodes.InvalidRequest)]
    [InlineData("{\"id\":\"8\",\"method\":\"\\udc00\"}", "8", ErrorCodes.InvalidRequest)]
    public void BadRequestsGetAnErrorResponse(string message, string id, string code)
    {
        var response = Send(message);

        Assert.False(response.Ok);
        Assert.Equal(id, response.Id);
        Assert.Equal(code, response.Error!.Code);
    }

    [Fact]
    public void AFailingHandlerBecomesAnInternalError()
    {
        _doctorFailure = new InvalidOperationException("registry unreadable");

        var response = Send("{\"id\":\"6\",\"method\":\"host.doctor\"}");

        Assert.Equal(ErrorCodes.InternalError, response.Error!.Code);
        Assert.Contains("registry unreadable", response.Error.Message);
    }

    [Fact]
    public void PostedNoticesAndUnknownEditorMethodsAreNotCallable()
    {
        using var bridge = new HostBridge(
            "1.2.3",
            () => new(),
            editorOptions: new(() => null, () => null, () => null)
        );
        foreach (var method in new[]
        {
            HostMethods.TiaAttachmentChanged,
            "host.editor.setLiveLink",
            "host.editor.liveBatch",
            "host.editor.liveLinkResult",
            "host.editor.unknown",
        })
        {
            var response = Send(bridge, method);
            Assert.Equal("vci", response.Id);
            Assert.Equal(ErrorCodes.UnknownMethod, response.Error?.Code);
        }
    }

    [Fact]
    public void MessagesFromOtherOriginsAreIgnored()
    {
        var answer = Bridge()
            .Handle("https://example.com/", "{\"id\":\"7\",\"method\":\"host.doctor\"}");

        Assert.Null(answer);
        Assert.Equal(0, _doctorRuns);
    }

    [Fact]
    public void VciFolderCanOnlyBeProvidedByTheNativePicker()
    {
        var picks = 0;
        using var bridge = new HostBridge(
            "1.2.3",
            () => new DoctorResult(),
            () =>
            {
                picks++;
                return null;
            }
        );
        var request = RpcRequest.Create("vci", HostMethods.PickVciWorkspace);

        Assert.Null(bridge.Handle("https://example.com/", ProtocolJson.SerializeLine(request)));
        var injectedPath = Send(bridge, HostMethods.PickVciWorkspace, new { path = "some-folder" });
        Assert.Equal(ErrorCodes.InvalidRequest, injectedPath.Error?.Code);
        Assert.Equal(0, picks);

        var canceled = Send(bridge, HostMethods.PickVciWorkspace);
        Assert.True(canceled.Ok);
        Assert.Equal(
            System.Text.Json.JsonValueKind.Null,
            canceled.Result!.Value.GetProperty("workspace").ValueKind
        );
        Assert.Equal(1, picks);
    }

    [Fact]
    public void VciSessionServesViewerFilesAndRefusesRawScreensAndScripts()
    {
        const string relativeScreen = "Station/Panel/Screens/Example.screen.hmi.yml";
        const string relativeTexts = "Station/Panel/Screens/Example.screen.TextLibrary.hmi.yml";
        const string relativeFonts = "Station/Panel/Screens/Example.screen.FontLibrary.hmi.yml";
        const string relativeTags = "Station/Panel/HMI tags/Example.hmi.yml";
        const string relativeScript =
            "Station/Panel/Screens/Example.screen.VirtualEventModule.hmi.js";
        byte[] graphic = [137, 80, 78, 71, 0, 255];
        var directory = Directory.CreateTempSubdirectory("deifinu-bridge-test-");
        try
        {
            var workspace = directory.CreateSubdirectory("workspace").FullName;
            WriteFixture(
                workspace,
                relativeScreen,
                """
                #Version: 2.0
                #DirectExport
                Screens:
                  Example:
                    ObjectType: HmiScreen
                    Width: 120
                    Height: 80
                    Layers:
                      Layer_0:
                        ObjectType: HmiLayerPart
                        Items:
                          Valve:
                            ObjectType: HmiFaceplateContainer
                            ContainedType: DemoValve_V_1_0
                """
            );
            WriteFixture(
                workspace,
                relativeTexts,
                """
                #Version: 2.0
                TextLibraries: { TextLibrary: { Entries: {} } }
                """
            );
            WriteFixture(
                workspace,
                relativeFonts,
                """
                #Version: 2.0
                FontDescLibraries: { FontLibrary: { Entries: {} } }
                """
            );
            WriteFixture(
                workspace,
                relativeTags,
                """
                #Version: 2.0
                TagTables: { Example: { SimpleTags: { Speed: { DataType: Int } } } }
                """
            );
            WriteFixture(workspace, relativeScript, "// Synthetic script");

            var capture = directory.CreateSubdirectory("capture").FullName;
            WriteFixture(
                capture,
                "DemoValve/v1.0/DemoValve.json",
                """
                {
                  "type": "DemoValve",
                  "version": "1.0",
                  "compiledName": "DemoValve_V_1_0",
                  "screenItems": [{ "Graphic": { "graphic": "graphics/demo.png" } }]
                }
                """
            );
            var graphics = Directory.CreateDirectory(
                Path.Combine(capture, "DemoValve/v1.0/graphics")
            );
            File.WriteAllBytes(Path.Combine(graphics.FullName, "demo.png"), graphic);
            using var bridge = new HostBridge(
                "1.2.3",
                () => new DoctorResult(),
                () => workspace,
                new VciDesktopOptions(
                    () => Path.Combine(directory.FullName, "registry"),
                    () => capture,
                    () => null
                )
            );
            var registry = Send(bridge, HostMethods.PickFaceplateRegistry);
            Assert.True(registry.Ok, registry.Error?.Message);
            var registryId = registry
                .Result!.Value.GetProperty("registry")
                .GetProperty("registryId")
                .GetGuid();
            var import = Send(bridge, HostMethods.ImportFaceplateCapture, new { registryId });
            Assert.True(import.Ok, import.Error?.Message);

            var picked = Send(bridge, HostMethods.PickVciWorkspace);
            Assert.True(picked.Ok, picked.Error?.Message);
            var workspaceId = picked
                .Result!.Value.GetProperty("workspace")
                .GetProperty("workspaceId")
                .GetGuid();
            var selection = new
            {
                workspaceId,
                selected = new[] { relativeScreen },
                excluded = Array.Empty<string>(),
            };

            var preview = Send(bridge, HostMethods.PlanVciSession, selection);
            Assert.True(preview.Ok, preview.Error?.Message);
            Assert.Single(preview.Result!.Value.GetProperty("screens").EnumerateArray());
            var built = Send(bridge, HostMethods.BuildVciSession, selection);
            Assert.True(built.Ok, built.Error?.Message);
            var sessionId = built.Result!.Value.GetProperty("sessionId").GetGuid();
            var sessionEntries = built
                .Result.Value.GetProperty("entries")
                .EnumerateArray()
                .Select(entry => entry.GetString()!)
                .ToArray();
            var viewPath = Assert.Single(sessionEntries, path =>
                path.StartsWith("screens/", StringComparison.Ordinal)
            );
            var definitionPath = Assert.Single(sessionEntries, path =>
                path.EndsWith("/definition.json", StringComparison.Ordinal)
            );
            var graphicPath = Assert.Single(sessionEntries, path =>
                path.EndsWith("/graphics/demo.png", StringComparison.Ordinal)
            );

            var manifestFile = Send(
                bridge,
                HostMethods.ReadVciSessionFile,
                new { sessionId, path = "bundle.json" }
            );
            Assert.True(manifestFile.Ok, manifestFile.Error?.Message);
            using var manifest = JsonDocument.Parse(
                manifestFile.Result!.Value.GetProperty("content").GetString()!
            );
            VciBundleAssertions.AssertProductManifest(manifest.RootElement);
            Assert.True(
                Send(bridge, HostMethods.ReadVciSessionFile, new { sessionId, path = viewPath }).Ok
            );
            Assert.True(
                Send(
                    bridge,
                    HostMethods.ReadVciSessionFile,
                    new { sessionId, path = definitionPath }
                ).Ok
            );
            foreach (var source in new[] { relativeTexts, relativeFonts, relativeTags })
            {
                var allowed = Send(
                    bridge,
                    HostMethods.ReadVciSessionFile,
                    new { sessionId, path = "source/" + source }
                );
                Assert.True(allowed.Ok, allowed.Error?.Message);
                Assert.Equal(
                    File.ReadAllText(Path.Combine(workspace, source)),
                    allowed.Result!.Value.GetProperty("content").GetString()
                );
            }
            var binary = Send(
                bridge,
                HostMethods.ReadVciSessionFile,
                new
                {
                    sessionId,
                    path = graphicPath,
                    encoding = "base64",
                }
            );
            Assert.True(binary.Ok, binary.Error?.Message);
            Assert.Equal(
                graphic,
                Convert.FromBase64String(binary.Result!.Value.GetProperty("content").GetString()!)
            );
            var sizes = built.Result.Value.GetProperty("entrySizes");
            Assert.Equal(graphic.Length, sizes.GetProperty(graphicPath).GetInt64());
            Assert.False(sizes.TryGetProperty("source/" + relativeScreen, out _));
            Assert.Contains("source/" + relativeScript, sessionEntries);
            foreach (var source in new[] { relativeScreen, relativeScript })
            {
                var denied = Send(
                    bridge,
                    HostMethods.ReadVciSessionFile,
                    new
                    {
                        sessionId,
                        path = "source/" + source,
                        encoding = "base64",
                    }
                );
                Assert.Equal(ErrorCodes.InvalidRequest, denied.Error?.Code);
            }
            Assert.Equal(
                ErrorCodes.InvalidRequest,
                Send(
                    bridge,
                    HostMethods.ReadVciSessionFile,
                    new { sessionId, path = graphicPath }
                ).Error?.Code
            );
            Assert.Equal(
                ErrorCodes.InvalidRequest,
                Send(
                    bridge,
                    HostMethods.ReadVciSessionFile,
                    new
                    {
                        sessionId,
                        path = viewPath,
                        encoding = "unknown",
                    }
                ).Error?.Code
            );
            Assert.Equal(
                ErrorCodes.InvalidRequest,
                Send(
                    bridge,
                    HostMethods.ReadVciSessionFile,
                    new { sessionId, path = "screens/../bundle.json" }
                ).Error?.Code
            );
            Assert.Equal(
                ErrorCodes.InvalidRequest,
                Send(
                    bridge,
                    HostMethods.ReadVciSessionFile,
                    new { sessionId = Guid.NewGuid(), path = viewPath }
                ).Error?.Code
            );

            var repicked = Send(bridge, HostMethods.PickVciWorkspace);
            Assert.True(repicked.Ok, repicked.Error?.Message);
            Assert.NotEqual(
                workspaceId,
                repicked.Result!.Value.GetProperty("workspace").GetProperty("workspaceId").GetGuid()
            );
            Assert.Equal(
                ErrorCodes.InvalidRequest,
                Send(
                    bridge,
                    HostMethods.ReadVciSessionFile,
                    new { sessionId, path = viewPath }
                ).Error?.Code
            );
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    private static void WriteFixture(string workspace, string path, string content)
    {
        var fullPath = Path.Combine(workspace, path);
        Directory.CreateDirectory(Path.GetDirectoryName(fullPath)!);
        File.WriteAllText(fullPath, content);
    }

    private static RpcResponse Send(HostBridge bridge, string method, object? parameters = null) =>
        ProtocolJson.ParseResponse(
            bridge.Handle(
                Source,
                ProtocolJson.SerializeLine(RpcRequest.Create("vci", method, parameters))
            )!
        );

    private RpcResponse Send(string message) =>
        ProtocolJson.ParseResponse(Bridge().Handle(Source, message)!);

    private HostBridge Bridge(Action<bool>? setViewerTheme = null) =>
        new(
            "1.2.3",
            () =>
            {
                _doctorRuns++;
                return _doctorFailure is null
                    ? new DoctorResult { Checks = { new DoctorCheck { Id = "demo" } } }
                    : throw _doctorFailure;
            },
            setViewerTheme: setViewerTheme
        );
}
