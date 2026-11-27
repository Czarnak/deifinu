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
