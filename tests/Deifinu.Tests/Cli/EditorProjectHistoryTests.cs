using System.Globalization;
using System.Text;
using System.Text.Json;
using Deifinu.Core.Editor;
using Xunit;

namespace Deifinu.Tests.Cli;

public sealed class EditorProjectHistoryTests : IDisposable
{
    private const string Source = "source/Screen.screen.hmi.yml";
    private const string Prior = "source/Previous.screen.hmi.yml";
    private const string Draft = "source/Draft.screen.hmi.yml";
    private const string Companion = "source/Screen.textlibrary.yml";

    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("deifinu-undo-");

    [Fact]
    public void UndoRestoresCreatedDeletedAndReplacedFilesAfterReopeningTheProject()
    {
        var project = CreateProject();
        Write(project, Source, "before");
        Write(project, Prior, "prior");
        Commit(
            project,
            [
                new(Source, Bytes("before"), Bytes("after")),
                new(Prior, Bytes("prior"), null),
                new(Draft, null, Bytes("draft")),
            ]
        );
        Assert.Equal("after", Read(project, Source));
        Assert.False(File.Exists(project.Resolve(Prior)));
        Assert.Equal("draft", Read(project, Draft));

        Undo(project.Root);

        Assert.Equal("before", Read(project, Source));
        Assert.Equal("prior", Read(project, Prior));
        Assert.False(File.Exists(project.Resolve(Draft)));
        Assert.False(File.Exists(project.Resolve(EditorProjectHistory.RelativePath)));
        Assert.Equal(
            "nothing_to_undo",
            Assert.Throws<EditorProjectException>(() => Undo(project.Root)).Code
        );
    }

    [Fact]
    public void UndoRestoresSeveralBatchesInReverseOrder()
    {
        var project = CreateProject();
        Commit(project, [new(Source, null, Bytes("first"))]);
        Commit(project, [new(Source, Bytes("first"), Bytes("second"))]);
        Undo(project.Root);
        Assert.Equal("first", Read(project, Source));
        Undo(project.Root);
        Assert.False(File.Exists(project.Resolve(Source)));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void UndoRejectsAnExternalChangeToAnUnchangedCompanion(bool existedBefore)
    {
        var project = CreateProject();
        Write(project, Source, "before");
        if (existedBefore)
        {
            Write(project, Companion, "before");
        }

        Commit(
            project,
            [new(Source, Bytes("before"), Bytes("after"))],
            [new(Companion, existedBefore ? Bytes("before") : null)]
        );
        var history = Read(project, EditorProjectHistory.RelativePath);
        Write(project, Companion, "change");

        var problem = Assert.Throws<EditorProjectException>(() => Undo(project.Root));
        Assert.Equal("undo_conflict", problem.Code);
        Assert.Contains(Companion, problem.Message);
        Assert.Equal("after", Read(project, Source));
        Assert.Equal("change", Read(project, Companion));
        Assert.Equal(history, Read(project, EditorProjectHistory.RelativePath));
    }

    [Fact]
    public void UndoNeverOverwritesAnExternalFileCreatedAtADeletedPath()
    {
        var project = CreateProject();
        Write(project, Prior, "prior");
        Commit(project, [new(Prior, Bytes("prior"), null)]);
        Write(project, Prior, "external");

        Assert.Equal(
            "undo_conflict",
            Assert.Throws<EditorProjectException>(() => Undo(project.Root)).Code
        );
        Assert.Equal("external", Read(project, Prior));
    }

    [Fact]
    public void InvalidHistoryFailsBeforeAnyFileIsChanged()
    {
        var project = CreateProject();
        Write(project, Source, "before");
        Write(project, EditorProjectHistory.RelativePath, "{\"version\":3,\"steps\":[]}");

        var problem = Assert.Throws<EditorProjectException>(() =>
            Commit(project, [new(Source, Bytes("before"), Bytes("after"))])
        );
        Assert.Equal("undo_history_invalid", problem.Code);
        Assert.Equal("before", Read(project, Source));
    }

    [Fact]
    public void RecordingFiftyOneBatchesEvictsOnlyTheOldestBatch()
    {
        var project = CreateProject();
        using (var transaction = EditorProjectTransaction.Open(project.Root))
        {
            byte[]? before = null;
            for (var index = 1; index <= 51; index++)
            {
                var after = Bytes(index.ToString(CultureInfo.InvariantCulture));
                var change = new EditorProjectChange(Source, before, after);
                var history = EditorProjectHistory.Record(project, [change]);
                transaction.Commit([change, history]);
                before = after;
            }
        }

        using var saved = JsonDocument.Parse(Read(project, EditorProjectHistory.RelativePath));
        var steps = saved.RootElement.GetProperty("steps");
        Assert.Equal(50, steps.GetArrayLength());
        Assert.Equal(
            Bytes("1"),
            steps[0].GetProperty("changes")[0].GetProperty("before").GetBytesFromBase64()
        );
        Undo(project.Root);
        Assert.Equal("50", Read(project, Source));
    }

    private EditorProject CreateProject()
    {
        var project = EditorProject.Create(Path.Combine(_root.FullName, "History.deifinu"), null);
        Directory.CreateDirectory(project.Resolve("source"));
        return project;
    }

    private static void Commit(
        EditorProject project,
        IReadOnlyList<EditorProjectChange> changes,
        IReadOnlyList<EditorProjectGuard>? guards = null
    )
    {
        using var transaction = EditorProjectTransaction.Open(project.Root);
        var history = EditorProjectHistory.Record(project, changes, guards);
        transaction.Commit([.. changes, history], guards);
    }

    private static void Undo(string root)
    {
        using var transaction = EditorProjectTransaction.Open(root);
        var undo = EditorProjectHistory.PrepareUndo(EditorProject.Open(root));
        transaction.Commit(undo.Changes, undo.Guards);
    }

    private static string Read(EditorProject project, string path) =>
        File.ReadAllText(project.Resolve(path));

    private static void Write(EditorProject project, string path, string value) =>
        File.WriteAllBytes(project.Resolve(path), Bytes(value));

    private static byte[] Bytes(string value) => Encoding.UTF8.GetBytes(value);

    public void Dispose() => _root.Delete(recursive: true);
}
