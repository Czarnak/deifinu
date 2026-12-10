using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Xunit;

namespace Deifinu.Tests.Contracts;

public class ProtocolProgressAndCancelTests
{
    [Fact]
    public void ProgressLineRoundTripsAndIsNotAResponse()
    {
        var line = ProtocolJson.SerializeProgressLine(
            "7",
            new WorkerProgress
            {
                Done = 3,
                Total = 10,
                Message = "Cnt_Main",
            }
        );

        var parsed = ProtocolJson.ParseWorkerLine(line);

        Assert.Equal(
            "{\"id\":\"7\",\"progress\":{\"done\":3,\"total\":10,\"message\":\"Cnt_Main\"}}",
            line
        );
        Assert.Equal("7", parsed.Id);
        Assert.Null(parsed.Response);
        Assert.Equal(3, parsed.Progress!.Done);
        Assert.Equal(10, parsed.Progress.Total);
        Assert.Equal("Cnt_Main", parsed.Progress.Message);
    }

    [Fact]
    public void WorkerLineReadsAResponseToo()
    {
        var parsed = ProtocolJson.ParseWorkerLine(
            ProtocolJson.SerializeLine(RpcResponse.Failure("8", ErrorCodes.Cancelled, "stop"))
        );

        Assert.Equal("8", parsed.Id);
        Assert.Null(parsed.Progress);
        Assert.Equal(ErrorCodes.Cancelled, parsed.Response!.Error!.Code);
    }

    [Theory]
    [InlineData("{\"progress\":{\"done\":1}}")]
    [InlineData("{\"id\":\"1\",\"progress\":3}")]
    [InlineData("{\"id\":\"1\",\"progress\":{\"done\":\"many\"}}")]
    [InlineData("{\"id\":\"1\"}")]
    public void MalformedWorkerLinesAreProtocolErrors(string line)
    {
        var exception = Assert.Throws<ProtocolException>(() => ProtocolJson.ParseWorkerLine(line));

        Assert.Equal(ErrorCodes.InvalidRequest, exception.Code);
    }

    [Fact]
    public void CancelLineRoundTrips()
    {
        var line = ProtocolJson.SerializeCancelLine("12");

        Assert.Equal("{\"method\":\"cancel\",\"params\":{\"id\":\"12\"}}", line);
        Assert.True(ProtocolJson.TryParseCancel(line, out var id));
        Assert.Equal("12", id);
    }

    [Theory]
    // A request with its own id is a request, even when it is called "cancel".
    [InlineData("{\"id\":\"1\",\"method\":\"cancel\",\"params\":{\"id\":\"2\"}}")]
    [InlineData("{\"method\":\"ping\",\"params\":{\"id\":\"2\"}}")]
    [InlineData("{\"method\":\"cancel\"}")]
    [InlineData("{\"method\":\"cancel\",\"params\":{\"id\":\"\"}}")]
    [InlineData("{\"method\":\"cancel\",\"params\":{\"id\":2}}")]
    [InlineData("not json")]
    public void OtherLinesAreNotCancels(string line)
    {
        Assert.False(ProtocolJson.TryParseCancel(line, out _));
    }

    [Fact]
    public void ReadParamsReadsTypedParametersAndDefaultsWhenMissing()
    {
        var withParams = ProtocolJson.ParseRequest(
            "{\"id\":\"1\",\"method\":\"x\",\"params\":{\"processId\":42,\"projectPath\":\"C:\\\\P.ap21\"}}"
        );
        var without = ProtocolJson.ParseRequest("{\"id\":\"2\",\"method\":\"x\"}");

        var read = ProtocolJson.ReadParams<SampleParams>(withParams);

        Assert.Equal(42, read.ProcessId);
        Assert.Equal(@"C:\P.ap21", read.ProjectPath);
        Assert.Equal(0, ProtocolJson.ReadParams<SampleParams>(without).ProcessId);
    }

    [Fact]
    public void ReadParamsRejectsTheWrongShape()
    {
        var request = ProtocolJson.ParseRequest(
            "{\"id\":\"1\",\"method\":\"x\",\"params\":{\"processId\":\"many\"}}"
        );

        var exception = Assert.Throws<ProtocolException>(() =>
            ProtocolJson.ReadParams<SampleParams>(request)
        );

        Assert.Equal(ErrorCodes.InvalidRequest, exception.Code);
        Assert.Contains("\"x\"", exception.Message);
    }

    private sealed class SampleParams
    {
        public int ProcessId { get; set; }

        public string? ProjectPath { get; set; }
    }
}

public sealed class WorkFolderManifestTests : IDisposable
{
    private readonly string _folder = Directory
        .CreateTempSubdirectory("deifinu-workfolder-")
        .FullName;

    public void Dispose() => Directory.Delete(_folder, recursive: true);

    [Fact]
    public void DescribeListsEveryFileWithSizeAndHashInPathOrder()
    {
        Directory.CreateDirectory(Path.Combine(_folder, "Screens"));
        File.WriteAllText(Path.Combine(_folder, "Screens", "Main.yml"), "a");
        File.WriteAllText(Path.Combine(_folder, "index.json"), "{}");

        var manifest = WorkFolderManifest.Describe(_folder);

        Assert.Equal(["Screens/Main.yml", "index.json"], manifest.Files.Select(f => f.Path));
        Assert.Equal(1, manifest.Files[0].Bytes);
        // SHA-256 of "a".
        Assert.Equal(
            "ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb",
            manifest.Files[0].Sha256
        );
        Assert.Empty(manifest.Check(_folder));
    }

    [Fact]
    public void CheckFindsChangedMissingAndUnlistedFiles()
    {
        File.WriteAllText(Path.Combine(_folder, "kept.txt"), "kept");
        File.WriteAllText(Path.Combine(_folder, "changed.txt"), "one");
        File.WriteAllText(Path.Combine(_folder, "gone.txt"), "gone");
        var manifest = WorkFolderManifest.Describe(_folder);

        File.WriteAllText(Path.Combine(_folder, "changed.txt"), "two");
        File.Delete(Path.Combine(_folder, "gone.txt"));
        File.WriteAllText(Path.Combine(_folder, "extra.txt"), "x");

        var problems = manifest.Check(_folder);

        Assert.Equal(
            [
                "changed.txt: the content differs from the manifest.",
                "gone.txt: the file is missing.",
                "extra.txt: the file is not in the manifest.",
            ],
            problems
        );
    }

    [Theory]
    [InlineData("../outside.txt")]
    [InlineData("C:/outside.txt")]
    [InlineData("")]
    public void CheckRejectsPathsThatLeaveTheFolder(string path)
    {
        var manifest = new WorkFolderManifest { Files = { new WorkFolderFile { Path = path } } };

        Assert.Contains("the path leaves the work folder", manifest.Check(_folder).Single());
    }
}
