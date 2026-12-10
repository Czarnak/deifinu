using System.IO.Pipes;
using System.Text;
using Deifinu.Contracts.Protocol;
using Deifinu.Worker.Dispatch;
using Xunit;

namespace Deifinu.Tests.Worker;

public class WorkerLoopCancellationTests
{
    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(10);

    [Fact]
    public void HandlersSeeTheirParametersAndAnswerAsResults()
    {
        var dispatcher = new WorkerDispatcher(
            new NoPortals(),
            new Dictionary<string, WorkerHandler>
            {
                ["echo"] = (request, _) => new { method = request.Method, ok = true },
            }
        );

        var response = ProtocolJson.ParseResponse(
            dispatcher.HandleLine("{\"id\":\"1\",\"method\":\"echo\"}")
        );

        Assert.True(response.Ok);
        Assert.Equal("{\"method\":\"echo\",\"ok\":true}", response.Result!.Value.GetRawText());
    }

    [Fact]
    public void AHandlersOwnErrorKeepsItsCode()
    {
        var dispatcher = new WorkerDispatcher(
            new NoPortals(),
            new Dictionary<string, WorkerHandler>
            {
                ["lost"] = (_, _) => throw new WorkerRequestException("session_lost", "gone"),
                ["bad"] = (request, _) => ProtocolJson.ReadParams<NeedsNumber>(request),
            }
        );

        var lost = ProtocolJson.ParseResponse(
            dispatcher.HandleLine("{\"id\":\"1\",\"method\":\"lost\"}")
        );
        var bad = ProtocolJson.ParseResponse(
            dispatcher.HandleLine("{\"id\":\"2\",\"method\":\"bad\",\"params\":{\"n\":\"x\"}}")
        );

        Assert.Equal("session_lost", lost.Error!.Code);
        Assert.Equal("gone", lost.Error.Message);
        Assert.Equal(ErrorCodes.InvalidRequest, bad.Error!.Code);
    }

    [Fact]
    public void AnOperationCanceledWithoutACancelIsAnInternalError()
    {
        var dispatcher = new WorkerDispatcher(
            new NoPortals(),
            new Dictionary<string, WorkerHandler>
            {
                ["x"] = (_, _) => throw new OperationCanceledException("not ours"),
            }
        );

        var response = ProtocolJson.ParseResponse(
            dispatcher.HandleLine("{\"id\":\"1\",\"method\":\"x\"}")
        );

        Assert.Equal(ErrorCodes.InternalError, response.Error!.Code);
    }

    [Fact]
    public void ProgressLinesComeBeforeTheResponse()
    {
        var dispatcher = new WorkerDispatcher(
            new NoPortals(),
            new Dictionary<string, WorkerHandler>
            {
                ["count"] = (_, context) =>
                {
                    context.Report(1, 2, "first");
                    context.Report(2, 2);
                    return new { };
                },
            }
        );
        var output = new StringWriter();

        WorkerLoop.Run(
            new StringReader("{\"id\":\"9\",\"method\":\"count\"}\n"),
            output,
            dispatcher
        );

        var lines = output
            .ToString()
            .Split('\n', StringSplitOptions.RemoveEmptyEntries)
            .Select(ProtocolJson.ParseWorkerLine)
            .ToArray();
        Assert.Equal(3, lines.Length);
        Assert.Equal("first", lines[0].Progress!.Message);
        Assert.Null(lines[1].Progress!.Message);
        Assert.True(lines[2].Response!.Ok);
        Assert.All(lines, line => Assert.Equal("9", line.Id));
    }

    [Fact]
    public async Task ACancelReachesTheRunningRequestAndTheLoopKeepsServing()
    {
        using var started = new ManualResetEventSlim();
        var dispatcher = new WorkerDispatcher(
            new NoPortals(),
            new Dictionary<string, WorkerHandler>
            {
                ["wait"] = (_, context) =>
                {
                    started.Set();
                    context.Cancellation.WaitHandle.WaitOne(Patience);
                    context.Cancellation.ThrowIfCancellationRequested();
                    return new { finished = true };
                },
            }
        );
        using var hostToWorker = new AnonymousPipeServerStream(PipeDirection.Out);
        using var workerReads = new AnonymousPipeClientStream(
            PipeDirection.In,
            hostToWorker.ClientSafePipeHandle
        );
        var utf8 = new UTF8Encoding(false);
        using var input = new StreamWriter(hostToWorker, utf8) { AutoFlush = true, NewLine = "\n" };
        var output = new SynchronizedLines();

        var loop = Task.Run(() =>
            WorkerLoop.Run(new StreamReader(workerReads, utf8), output, dispatcher)
        );
        input.WriteLine("{\"id\":\"1\",\"method\":\"wait\"}");
        Assert.True(started.Wait(Patience));
        input.WriteLine(ProtocolJson.SerializeCancelLine("1"));
        input.WriteLine("{\"id\":\"2\",\"method\":\"ping\"}");
        input.Dispose();
        await loop.WaitAsync(Patience);

        var responses = output.Lines.Select(ProtocolJson.ParseResponse).ToArray();
        Assert.Equal(2, responses.Length);
        Assert.Equal("1", responses[0].Id);
        Assert.Equal(ErrorCodes.Cancelled, responses[0].Error!.Code);
        Assert.Equal("2", responses[1].Id);
        Assert.True(responses[1].Ok);
    }

    [Fact]
    public void ACancelForAnUnknownRequestIsIgnoredSilently()
    {
        var output = new StringWriter();

        WorkerLoop.Run(
            new StringReader(
                ProtocolJson.SerializeCancelLine("nobody")
                    + "\n{\"id\":\"1\",\"method\":\"ping\"}\n"
            ),
            output,
            new WorkerDispatcher(new NoPortals())
        );

        var lines = output.ToString().Split('\n', StringSplitOptions.RemoveEmptyEntries);
        Assert.Single(lines);
        Assert.Equal("1", ProtocolJson.ParseResponse(lines[0]).Id);
    }

    [Fact]
    public void WorkFolderAcceptsOnlyAnExistingEmptyAbsoluteFolder()
    {
        var folder = Directory.CreateTempSubdirectory("deifinu-workfolder-").FullName;
        try
        {
            Assert.Equal(folder, WorkFolder.Require(folder));

            File.WriteAllText(Path.Combine(folder, "x"), "x");
            Assert.Contains("not empty", Invalid(folder));
            Assert.Contains("does not exist", Invalid(Path.Combine(folder, "missing")));
            Assert.Contains("absolute", Invalid("relative\\folder"));
            Assert.Contains("absolute", Invalid(null));
        }
        finally
        {
            Directory.Delete(folder, recursive: true);
        }

        static string Invalid(string? path)
        {
            var exception = Assert.Throws<WorkerRequestException>(() => WorkFolder.Require(path));
            Assert.Equal(ErrorCodes.InvalidRequest, exception.Code);
            return exception.Message;
        }
    }

    private sealed class NeedsNumber
    {
        public int N { get; set; }
    }

    private sealed class NoPortals : IPortalLister
    {
        public Deifinu.Contracts.Worker.ListPortalsResult ListPortals() => new();
    }

    private sealed class SynchronizedLines : TextWriter
    {
        private readonly List<string> _lines = new();
        private readonly StringBuilder _current = new();

        public override Encoding Encoding => Encoding.UTF8;

        public IReadOnlyList<string> Lines
        {
            get
            {
                lock (_lines)
                {
                    return _lines.ToArray();
                }
            }
        }

        public override void Write(char value)
        {
            lock (_lines)
            {
                if (value == '\n')
                {
                    _lines.Add(_current.ToString().TrimEnd('\r'));
                    _current.Clear();
                }
                else
                {
                    _current.Append(value);
                }
            }
        }
    }
}
