using Deifinu.App.Bridge;
using Deifinu.Contracts.Host;
using Deifinu.Contracts.Protocol;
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
        Assert.Equal("0.1", info.ProtocolVersion);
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
        using var bridge = new HostBridge("1.2.3", () => new DoctorResult(), () =>
        {
            picks++;
            return null;
        });
        var request = RpcRequest.Create("vci", HostMethods.PickVciWorkspace);

        Assert.Null(bridge.Handle("https://example.com/", ProtocolJson.SerializeLine(request)));
        var injectedPath = Send(bridge, HostMethods.PickVciWorkspace, new { path = "some-folder" });
        Assert.Equal(ErrorCodes.InvalidRequest, injectedPath.Error?.Code);
        Assert.Equal(0, picks);

        var canceled = Send(bridge, HostMethods.PickVciWorkspace);
        Assert.True(canceled.Ok);
        Assert.Equal(System.Text.Json.JsonValueKind.Null, canceled.Result!.Value.GetProperty("workspace").ValueKind);
        Assert.Equal(1, picks);
    }

    [Fact]
    public void VciSessionServesViewerJsonAndRefusesSourceFiles()
    {
        const string relativeScreen = "Station/Panel/Screens/Example.screen.hmi.yml";
        var directory = Directory.CreateTempSubdirectory("deifinu-bridge-test-");
        try
        {
            var source = Path.Combine(directory.FullName, relativeScreen);
            Directory.CreateDirectory(Path.GetDirectoryName(source)!);
            File.WriteAllText(source, """
                #Version: 2.0
                #DirectExport
                Screens:
                  Example:
                    ObjectType: HmiScreen
                    Width: 120
                    Height: 80
                """);
            using var bridge = new HostBridge("1.2.3", () => new DoctorResult(), () => directory.FullName);
            var picked = Send(bridge, HostMethods.PickVciWorkspace);
            Assert.True(picked.Ok, picked.Error?.Message);
            var workspaceId = picked.Result!.Value.GetProperty("workspace").GetProperty("workspaceId").GetGuid();
            var selection = new { workspaceId, selected = new[] { relativeScreen }, excluded = Array.Empty<string>() };

            var preview = Send(bridge, HostMethods.PlanVciSession, selection);
            Assert.True(preview.Ok, preview.Error?.Message);
            Assert.Single(preview.Result!.Value.GetProperty("screens").EnumerateArray());
            var built = Send(bridge, HostMethods.BuildVciSession, selection);
            Assert.True(built.Ok, built.Error?.Message);
            var sessionId = built.Result!.Value.GetProperty("sessionId").GetGuid();
            var sessionEntries = built.Result.Value.GetProperty("entries").EnumerateArray().Select(entry => entry.GetString()!).ToArray();
            var viewPath = Assert.Single(sessionEntries, path => path.StartsWith("screens/", StringComparison.Ordinal));
            var sourcePath = Assert.Single(sessionEntries, path => path.StartsWith("source/", StringComparison.Ordinal));

            Assert.True(Send(bridge, HostMethods.ReadVciSessionFile, new { sessionId, path = "bundle.json" }).Ok);
            Assert.True(Send(bridge, HostMethods.ReadVciSessionFile, new { sessionId, path = viewPath }).Ok);
            Assert.Equal(ErrorCodes.InvalidRequest,
                Send(bridge, HostMethods.ReadVciSessionFile, new { sessionId, path = sourcePath }).Error?.Code);
            Assert.Equal(ErrorCodes.InvalidRequest,
                Send(bridge, HostMethods.ReadVciSessionFile, new { sessionId, path = "screens/../bundle.json" }).Error?.Code);
            Assert.Equal(ErrorCodes.InvalidRequest,
                Send(bridge, HostMethods.ReadVciSessionFile, new { sessionId = Guid.NewGuid(), path = viewPath }).Error?.Code);

            var repicked = Send(bridge, HostMethods.PickVciWorkspace);
            Assert.True(repicked.Ok, repicked.Error?.Message);
            Assert.NotEqual(workspaceId, repicked.Result!.Value.GetProperty("workspace").GetProperty("workspaceId").GetGuid());
            Assert.Equal(ErrorCodes.InvalidRequest,
                Send(bridge, HostMethods.ReadVciSessionFile, new { sessionId, path = viewPath }).Error?.Code);
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    private static RpcResponse Send(HostBridge bridge, string method, object? parameters = null) =>
        ProtocolJson.ParseResponse(
            bridge.Handle(Source, ProtocolJson.SerializeLine(RpcRequest.Create("vci", method, parameters)))!
        );

    private RpcResponse Send(string message) =>
        ProtocolJson.ParseResponse(Bridge().Handle(Source, message)!);

    private HostBridge Bridge() =>
        new(
            "1.2.3",
            () =>
            {
                _doctorRuns++;
                return _doctorFailure is null
                    ? new DoctorResult { Checks = { new DoctorCheck { Id = "demo" } } }
                    : throw _doctorFailure;
            }
        );
}
