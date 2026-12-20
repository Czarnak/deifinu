using System.Text.Json;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Core.HostMessages;
using Xunit;

namespace Deifinu.Tests.Contracts;

public class ProtocolJsonTests
{
    [Fact]
    public void ProtocolVersionIsZeroPointTwo()
    {
        Assert.Equal("0.2", ProtocolInfo.Version);
    }

    [Fact]
    public void RequestSerializesAsSingleCamelCaseLine()
    {
        var request = RpcRequest.Create("1", WorkerMethods.Ping);

        var line = ProtocolJson.SerializeLine(request);

        Assert.Equal("{\"id\":\"1\",\"method\":\"ping\",\"params\":null}", line);
    }

    [Fact]
    public void SerializedLineNeverContainsNewlinesEvenWhenValuesDo()
    {
        var request = RpcRequest.Create("a\nb", "x\r\ny", new { text = "line1\nline2" });

        var line = ProtocolJson.SerializeLine(request);

        Assert.DoesNotContain('\n', line);
        Assert.DoesNotContain('\r', line);
        var parsed = ProtocolJson.ParseRequest(line);
        Assert.Equal("a\nb", parsed.Id);
        Assert.Equal("line1\nline2", parsed.Params!.Value.GetProperty("text").GetString());
    }

    [Fact]
    public void SuccessResponseOmitsErrorAndKeepsNullResultFields()
    {
        var response = RpcResponse.Success(
            "7",
            new ListPortalsResult
            {
                Portals =
                {
                    new PortalInfo
                    {
                        ProcessId = 123,
                        ProjectPath = null,
                        Mode = "WithUserInterface",
                    },
                },
            }
        );

        var line = ProtocolJson.SerializeLine(response);

        Assert.Equal(
            "{\"id\":\"7\",\"ok\":true,\"result\":{\"portals\":[{\"processId\":123,\"projectPath\":null,\"mode\":\"WithUserInterface\"}]}}",
            line
        );
    }

    [Fact]
    public void FailureResponseOmitsResult()
    {
        var response = RpcResponse.Failure("9", ErrorCodes.UnknownMethod, "Unknown method 'x'.");

        var line = ProtocolJson.SerializeLine(response);

        Assert.Equal(
            "{\"id\":\"9\",\"ok\":false,\"error\":{\"code\":\"unknown_method\",\"message\":\"Unknown method 'x'.\"}}",
            line
        );
    }

    [Fact]
    public void ErrorCodesMatchTheSpecification()
    {
        Assert.Equal("unknown_method", ErrorCodes.UnknownMethod);
        Assert.Equal("invalid_request", ErrorCodes.InvalidRequest);
        Assert.Equal("openness_unavailable", ErrorCodes.OpennessUnavailable);
        Assert.Equal("internal_error", ErrorCodes.InternalError);
    }

    [Fact]
    public void PingResultRoundTrips()
    {
        var response = RpcResponse.Success(
            "p",
            new PingResult
            {
                ProtocolVersion = ProtocolInfo.Version,
                WorkerVersion = "0.0.1",
                Framework = ".NET Framework 4.8.9300.0",
                Is64Bit = true,
            }
        );

        var parsed = ProtocolJson.ParseResponse(ProtocolJson.SerializeLine(response));
        var ping = ProtocolJson.ReadResult<PingResult>(parsed);

        Assert.True(parsed.Ok);
        Assert.Equal("0.2", ping.ProtocolVersion);
        Assert.Equal("0.0.1", ping.WorkerVersion);
        Assert.Equal(".NET Framework 4.8.9300.0", ping.Framework);
        Assert.True(ping.Is64Bit);
    }

    [Fact]
    public void DoctorResultSerializesStatusStringsAndNullFix()
    {
        var result = new DoctorResult
        {
            Checks =
            {
                new DoctorCheck
                {
                    Id = "os",
                    Title = "Operating system",
                    Status = DoctorStatus.Pass,
                    Detail = "Windows 11 x64",
                    Fix = null,
                },
            },
        };

        var json = ProtocolJson.Serialize(result);

        Assert.Equal(
            "{\"checks\":[{\"id\":\"os\",\"title\":\"Operating system\",\"status\":\"pass\",\"detail\":\"Windows 11 x64\",\"fix\":null}]}",
            json
        );
    }

    [Fact]
    public void HostInfoSerializesExpectedShape()
    {
        var json = ProtocolJson.Serialize(
            new HostInfoResult
            {
                AppVersion = "0.0.1",
                ProtocolVersion = ProtocolInfo.Version,
                Mode = HostInfoResult.DesktopMode,
            }
        );

        Assert.Equal(
            "{\"appVersion\":\"0.0.1\",\"protocolVersion\":\"0.2\",\"mode\":\"desktop\"}",
            json
        );
    }

    [Fact]
    public void MethodNamesMatchTheSpecification()
    {
        Assert.Equal("ping", WorkerMethods.Ping);
        Assert.Equal("listPortals", WorkerMethods.ListPortals);
        Assert.Equal("host.info", HostMethods.Info);
        Assert.Equal("host.doctor", HostMethods.Doctor);
    }

    [Theory]
    [InlineData("{\"id\":\"1\",\"method\":\"ping\"}")]
    [InlineData("{\"id\":\"1\",\"method\":\"ping\",\"params\":null}")]
    [InlineData("{\"id\":\"1\",\"method\":\"ping\",\"params\":{\"a\":1}}")]
    public void ParseRequestAcceptsValidRequests(string line)
    {
        var request = ProtocolJson.ParseRequest(line);

        Assert.Equal("1", request.Id);
        Assert.Equal("ping", request.Method);
    }

    [Theory]
    [InlineData("")]
    [InlineData("not json")]
    [InlineData("[]")]
    [InlineData("{\"method\":\"ping\"}")]
    [InlineData("{\"id\":\"\",\"method\":\"ping\"}")]
    [InlineData("{\"id\":1,\"method\":\"ping\"}")]
    [InlineData("{\"id\":\"1\"}")]
    [InlineData("{\"id\":\"1\",\"method\":\"\"}")]
    [InlineData("{\"id\":\"1\",\"method\":\"ping\",\"params\":[1]}")]
    public void ParseRequestRejectsInvalidRequests(string line)
    {
        var exception = Assert.Throws<ProtocolException>(() => ProtocolJson.ParseRequest(line));

        Assert.Equal(ErrorCodes.InvalidRequest, exception.Code);
    }

    [Fact]
    public void TryReadIdReturnsIdFromObjectWithMissingMethod()
    {
        Assert.Equal("5", ProtocolJson.TryReadId("{\"id\":\"5\"}"));
        Assert.Null(ProtocolJson.TryReadId("garbage"));
        Assert.Null(ProtocolJson.TryReadId("{\"id\":5}"));
    }

    [Theory]
    [InlineData("{\"id\":\"1\",\"ok\":true,\"result\":{}}")]
    [InlineData(
        "{\"id\":\"1\",\"ok\":false,\"error\":{\"code\":\"internal_error\",\"message\":\"m\"}}"
    )]
    public void ParseResponseAcceptsValidResponses(string line)
    {
        var response = ProtocolJson.ParseResponse(line);

        Assert.Equal("1", response.Id);
    }

    [Theory]
    [InlineData("nope")]
    [InlineData("{\"ok\":true,\"result\":{}}")]
    [InlineData("{\"id\":\"1\",\"result\":{}}")]
    [InlineData("{\"id\":\"1\",\"ok\":true}")]
    [InlineData("{\"id\":\"1\",\"ok\":false}")]
    [InlineData("{\"id\":\"1\",\"ok\":false,\"error\":{\"code\":\"x\"}}")]
    [InlineData("{\"id\":\"1\",\"ok\":\"yes\",\"result\":{}}")]
    public void ParseResponseRejectsMalformedResponses(string line)
    {
        Assert.Throws<ProtocolException>(() => ProtocolJson.ParseResponse(line));
    }

    [Fact]
    public void ParsedErrorResponseExposesCodeAndMessage()
    {
        var response = ProtocolJson.ParseResponse(
            "{\"id\":\"1\",\"ok\":false,\"error\":{\"code\":\"openness_unavailable\",\"message\":\"TIA missing\"}}"
        );

        Assert.False(response.Ok);
        Assert.Equal("openness_unavailable", response.Error!.Code);
        Assert.Equal("TIA missing", response.Error.Message);
    }

    [Fact]
    public void ReadResultFromErrorResponseThrowsWithRemoteCode()
    {
        var response = RpcResponse.Failure("1", ErrorCodes.InternalError, "boom");

        var exception = Assert.Throws<ProtocolException>(() =>
            ProtocolJson.ReadResult<PingResult>(response)
        );

        Assert.Equal(ErrorCodes.InternalError, exception.Code);
        Assert.Contains("boom", exception.Message);
    }

    [Fact]
    public void ReadResultWithNullJsonThrowsInvalidRequest()
    {
        var response = new RpcResponse
        {
            Id = "1",
            Ok = true,
            Result = JsonDocument.Parse("null").RootElement,
        };

        Assert.Throws<ProtocolException>(() => ProtocolJson.ReadResult<PingResult>(response));
    }
}
