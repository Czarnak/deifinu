using Deifinu.Contracts.Worker;
using Deifinu.Worker.Dispatch;
using Xunit;

namespace Deifinu.Tests.Worker;

public sealed class DirectImportBatchTests : IDisposable
{
    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("deifinu-batch-");
    private readonly Guid _id = Guid.NewGuid();
    private readonly DirectImportBatch _batch;
    private readonly DirectImportItemParams[] _items;
    private readonly List<string> _writes = [];

    public DirectImportBatchTests()
    {
        _items = [Create("First"), Create("Second")];
        _batch = new(_id, _root.FullName, _items.Select(item => new DirectImportTarget
        {
            Name = item.Name, Kind = item.Kind, Replace = item.Replace,
        }).ToArray());
    }

    private DirectImportItemParams Create(string name)
    {
        var source = _root.CreateSubdirectory("source-" + name).FullName;
        var work = _root.CreateSubdirectory("read-" + name).FullName;
        File.WriteAllText(Path.Combine(source, name + ".screen.hmi.yml"),
            $"#Version: 2.0\nScreens:\n  {name}:\n    ObjectType: HmiScreen\n");
        return new()
        {
            Kind = "screen", Name = name, Replace = true, ImportId = _id,
            SourceFolder = source, WorkFolder = work, Files = WorkFolderManifest.Describe(source).Files.ToArray(),
        };
    }

    private void Capture()
    {
        _batch.StartCapture(_root.CreateSubdirectory("capture").FullName);
        _batch.ConfirmCapture();
    }

    private void Prepare()
    {
        var tickets = _batch.Preflight(new() { ImportId = _id, Items = _items });
        for (var index = 0; index < _items.Length; index++) _items[index].Receipt = tickets[index].Receipt;
    }

    private void Apply(int index) => _batch.Apply(_items[index], (target, _, _, confirmFiles) =>
    {
        confirmFiles();
        _writes.Add(target.Name);
        return new object();
    });

    [Theory]
    [InlineData("before capture")]
    [InlineData("before preflight")]
    [InlineData("wrong session")]
    [InlineData("wrong item session")]
    [InlineData("changed replacement")]
    [InlineData("changed order")]
    [InlineData("swapped receipts")]
    [InlineData("skipped item")]
    [InlineData("overlap")]
    [InlineData("trailing separator")]
    [InlineData("outside")]
    [InlineData("invalid second source")]
    [InlineData("wrong digest")]
    public void InvalidBatchNeverReachesMutation(string scenario)
    {
        if (scenario != "before capture") Capture();
        var first = _items[0];
        var second = _items[1];
        Assert.Throws<WorkerRequestException>(() =>
        {
            switch (scenario)
            {
                case "before preflight": Apply(0); return;
                case "wrong session": _batch.Preflight(new() { ImportId = Guid.NewGuid(), Items = _items }); return;
                case "changed replacement": second.Replace = false; break;
                case "changed order": Array.Reverse(_items); break;
                case "overlap": second.WorkFolder = first.WorkFolder; break;
                case "trailing separator": second.SourceFolder += Path.DirectorySeparatorChar; break;
                case "outside": second.SourceFolder = _root.Parent!.FullName; break;
                case "wrong digest": second.Files[0].Sha256 = new string('0', 64); break;
                case "invalid second source":
                    File.WriteAllText(Path.Combine(second.SourceFolder, second.MainFile), "Screens:\n  Wrong:\n");
                    second.Files = WorkFolderManifest.Describe(second.SourceFolder).Files.ToArray();
                    break;
            }
            Prepare();
            if (scenario == "swapped receipts") first.Receipt = second.Receipt;
            if (scenario == "wrong item session") first.ImportId = Guid.NewGuid();
            Apply(scenario == "skipped item" ? 1 : 0);
        });
        Assert.Empty(_writes);
    }

    [Fact]
    public void CompanionAddedWhileResolvingTheTargetBlocksNativeUse()
    {
        Capture();
        Prepare();
        Assert.Throws<WorkerRequestException>(() => _batch.Apply(_items[0], (target, source, _, confirmFiles) =>
        {
            File.WriteAllText(Path.Combine(source, target.Name + ".screen.VirtualEventModule.hmi.js"), "");
            confirmFiles();
            _writes.Add(target.Name);
            return new object();
        }));
        Assert.Empty(_writes);
    }

    [Fact]
    public void FailedExclusiveReleaseStillStopsTheBatch()
    {
        Capture();
        Prepare();
        Assert.Throws<IOException>(() => _batch.Release(() => throw new IOException("Access still held.")));
        Assert.Throws<WorkerRequestException>(() => Apply(0));
        Assert.Empty(_writes);
    }

    [Fact]
    public void CompleteCaptureAndPreflightAllowEachItemOnlyOnce()
    {
        Capture();
        Prepare();
        Apply(0);
        Apply(1);
        Assert.Throws<WorkerRequestException>(() => Apply(1));
        Assert.Equal(["First", "Second"], _writes);
    }

    [Fact]
    public void RecheckStopsAChangedSecondItemBeforeInvokingTheWrite()
    {
        Capture();
        Prepare();
        Apply(0);
        var item = _items[1];
        var path = Path.Combine(item.SourceFolder, item.MainFile);
        File.WriteAllText(path, File.ReadAllText(path).Replace("2.0", "2.1", StringComparison.Ordinal));
        Assert.Throws<WorkerRequestException>(() => Apply(1));
        Assert.Equal(["First"], _writes);
    }

    public void Dispose() => _root.Delete(recursive: true);
}
