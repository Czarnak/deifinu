using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Worker.Dispatch;
using Xunit;

namespace Deifinu.Tests.Worker;

public class WorkerDispatcherTests
{
    [Fact]
    public void PingAnswersWithoutTouchingThePortalLister()
    {
        var lister = new FakePortalLister();
        var dispatcher = new WorkerDispatcher(lister);

        var response = ProtocolJson.ParseResponse(
            dispatcher.HandleLine("{\"id\":\"1\",\"method\":\"ping\",\"params\":null}")
        );
        var ping = ProtocolJson.ReadResult<PingResult>(response);

        Assert.Equal("1", response.Id);
        Assert.Equal(ProtocolInfo.Version, ping.ProtocolVersion);
        Assert.False(string.IsNullOrWhiteSpace(ping.WorkerVersion));
        Assert.False(string.IsNullOrWhiteSpace(ping.Framework));
        Assert.Equal(Environment.Is64BitProcess, ping.Is64Bit);
        Assert.Equal(0, lister.Calls);
    }

    [Fact]
    public void ListPortalsReturnsWhatTheListerFound()
    {
        var lister = new FakePortalLister
        {
            Result = new ListPortalsResult
            {
                Portals =
                {
                    new PortalInfo
                    {
                        ProcessId = 42,
                        ProjectPath = @"C:\Projects\Demo\Demo.ap21",
                        Mode = "WithUserInterface",
                    },
                    new PortalInfo
                    {
                        ProcessId = 43,
                        ProjectPath = null,
                        Mode = "WithoutUserInterface",
                    },
                },
            },
        };
        var dispatcher = new WorkerDispatcher(lister);

        var response = ProtocolJson.ParseResponse(
            dispatcher.HandleLine("{\"id\":\"2\",\"method\":\"listPortals\"}")
        );
        var portals = ProtocolJson.ReadResult<ListPortalsResult>(response).Portals;

        Assert.Equal(2, portals.Count);
        Assert.Equal(42, portals[0].ProcessId);
        Assert.Equal(@"C:\Projects\Demo\Demo.ap21", portals[0].ProjectPath);
        Assert.Null(portals[1].ProjectPath);
        Assert.Equal("WithoutUserInterface", portals[1].Mode);
    }

    [Fact]
    public void ListPortalsMapsOpennessUnavailableToItsErrorCode()
    {
        var lister = new FakePortalLister
        {
            Failure = new OpennessUnavailableException("TIA Portal V21 Openness was not found."),
        };
        var dispatcher = new WorkerDispatcher(lister);

        var response = ProtocolJson.ParseResponse(
            dispatcher.HandleLine("{\"id\":\"3\",\"method\":\"listPortals\"}")
        );

        Assert.False(response.Ok);
        Assert.Equal(ErrorCodes.OpennessUnavailable, response.Error!.Code);
        Assert.Equal("TIA Portal V21 Openness was not found.", response.Error.Message);
    }

    [Fact]
    public void UnexpectedExceptionsBecomeInternalErrors()
    {
        var lister = new FakePortalLister { Failure = new InvalidOperationException("boom") };
        var dispatcher = new WorkerDispatcher(lister);

        var response = ProtocolJson.ParseResponse(
            dispatcher.HandleLine("{\"id\":\"4\",\"method\":\"listPortals\"}")
        );

        Assert.Equal("4", response.Id);
        Assert.Equal(ErrorCodes.InternalError, response.Error!.Code);
        Assert.Contains("boom", response.Error.Message);
    }

    [Fact]
    public void UnknownMethodIsReportedWithTheRequestId()
    {
        var dispatcher = new WorkerDispatcher(new FakePortalLister());

        var response = ProtocolJson.ParseResponse(
            dispatcher.HandleLine("{\"id\":\"5\",\"method\":\"attach\"}")
        );

        Assert.Equal("5", response.Id);
        Assert.Equal(ErrorCodes.UnknownMethod, response.Error!.Code);
        Assert.Contains("attach", response.Error.Message);
    }

    [Fact]
    public void InvalidJsonIsAnInvalidRequestWithEmptyId()
    {
        var dispatcher = new WorkerDispatcher(new FakePortalLister());

        var response = ProtocolJson.ParseResponse(dispatcher.HandleLine("{oops"));

        Assert.Equal(string.Empty, response.Id);
        Assert.Equal(ErrorCodes.InvalidRequest, response.Error!.Code);
    }

    [Fact]
    public void MissingMethodKeepsTheIdWhenItCanBeRead()
    {
        var dispatcher = new WorkerDispatcher(new FakePortalLister());

        var response = ProtocolJson.ParseResponse(dispatcher.HandleLine("{\"id\":\"6\"}"));

        Assert.Equal("6", response.Id);
        Assert.Equal(ErrorCodes.InvalidRequest, response.Error!.Code);
    }

    // Valid enough for the JSON reader, but not text: an unpaired surrogate, escaped or raw.
    [Theory]
    [InlineData("{\"id\":\"\\ud800\",\"method\":\"ping\"}", "")]
    [InlineData("{\"id\":\"7\",\"method\":\"\\udc00\"}", "7")]
    [InlineData("{\"id\":\"8\",\"method\":\"ping\",\"\\ud800\":1}", "")]
    public void AnUnpairedSurrogateIsAnInvalidRequest(string line, string id)
    {
        var dispatcher = new WorkerDispatcher(new FakePortalLister());

        var response = ProtocolJson.ParseResponse(dispatcher.HandleLine(line));

        Assert.Equal(id, response.Id);
        Assert.Equal(ErrorCodes.InvalidRequest, response.Error!.Code);
    }

    [Fact]
    public void ARawUnpairedSurrogateIsAnInvalidRequest()
    {
        // Built here: an attribute argument cannot carry an unpaired surrogate.
        var line = "{\"id\":\"" + '\ud800' + "\",\"method\":\"ping\"}";
        var dispatcher = new WorkerDispatcher(new FakePortalLister());

        var response = ProtocolJson.ParseResponse(dispatcher.HandleLine(line));

        Assert.Equal(string.Empty, response.Id);
        Assert.Equal(ErrorCodes.InvalidRequest, response.Error!.Code);
    }

    [Fact]
    public void LoopAnswersEveryNonBlankLineUntilEndOfInput()
    {
        var dispatcher = new WorkerDispatcher(new FakePortalLister());
        var input = new StringReader(
            "{\"id\":\"a\",\"method\":\"ping\"}\n\n   \n{\"id\":\"b\",\"method\":\"nope\"}\n"
        );
        var output = new StringWriter();

        WorkerLoop.Run(input, output, dispatcher);

        var lines = output
            .ToString()
            .Split('\n', StringSplitOptions.RemoveEmptyEntries)
            .Select(l => l.TrimEnd('\r'))
            .ToArray();
        Assert.Equal(2, lines.Length);
        Assert.Equal("a", ProtocolJson.ParseResponse(lines[0]).Id);
        Assert.Equal(ErrorCodes.UnknownMethod, ProtocolJson.ParseResponse(lines[1]).Error!.Code);
    }

    [Fact]
    public void PingFactoryReportsInformationalVersionOfTheGivenAssembly()
    {
        var ping = PingResultFactory.Create(typeof(WorkerDispatcherTests).Assembly);

        Assert.Equal(ProtocolInfo.Version, ping.ProtocolVersion);
        Assert.False(string.IsNullOrWhiteSpace(ping.WorkerVersion));
        Assert.DoesNotContain("+", ping.WorkerVersion);
    }

    private sealed class FakePortalLister : IPortalLister
    {
        public ListPortalsResult Result { get; init; } = new();

        public Exception? Failure { get; init; }

        public int Calls { get; private set; }

        public ListPortalsResult ListPortals()
        {
            Calls++;
            if (Failure is not null)
            {
                throw Failure;
            }

            return Result;
        }
    }
}
