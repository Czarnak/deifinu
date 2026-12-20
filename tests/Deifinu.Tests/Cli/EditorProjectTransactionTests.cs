using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Deifinu.Core.Editor;
using Xunit;

namespace Deifinu.Tests.Cli;

public sealed class EditorProjectTransactionTests : IDisposable
{
    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("deifinu-journal-");
    private const string Journal = ".editor/transaction/";

    [Fact]
    public void CommitCreatesReplacesAndDeletesInOneSave()
    {
        Write("source/previous.hmi.yml", "previous");
        Write("screens/view.json", "old view");
        using var transaction = EditorProjectTransaction.Open(_root.FullName);

        transaction.Commit(
            [
                new("source/new-folder/new.hmi.yml", null, []),
                new("screens/view.json", Bytes("old view"), Bytes("new view")),
                new("source/previous.hmi.yml", Bytes("previous"), null),
                new(".editor/history.json", null, Bytes("history")),
            ],
            [new("source/unwritten.hmi.yml", null)]
        );

        Assert.Empty(File.ReadAllBytes(PathFor("source/new-folder/new.hmi.yml")));
        Assert.Equal("new view", Read("screens/view.json"));
        Assert.False(File.Exists(PathFor("source/previous.hmi.yml")));
        Assert.Equal("history", Read(".editor/history.json"));
        Assert.False(Directory.Exists(PathFor(Journal)));
    }

    [Fact]
    public void CommitRefusesToOverwriteANewPathOrIgnoreAStaleAbsenceGuard()
    {
        Write("source/previous.hmi.yml", "external");
        using var transaction = EditorProjectTransaction.Open(_root.FullName);

        Assert.Throws<IOException>(() =>
            transaction.Commit([new("source/previous.hmi.yml", null, Bytes("created"))])
        );
        Assert.Throws<IOException>(() =>
            transaction.Commit(
                [new("source/new.hmi.yml", null, Bytes("created"))],
                [new("source/previous.hmi.yml", null)]
            )
        );

        Assert.Equal("external", Read("source/previous.hmi.yml"));
        Assert.False(File.Exists(PathFor("source/new.hmi.yml")));
        Assert.False(Directory.Exists(PathFor(Journal)));
    }

    [Fact]
    public void CommitRollsBackAnEarlierCreationIfDeletionCannotRun()
    {
        Write("source/previous.hmi.yml", "previous");
        using var transaction = EditorProjectTransaction.Open(_root.FullName);
        using var held = File.Open(
            PathFor("source/previous.hmi.yml"),
            FileMode.Open,
            FileAccess.Read,
            FileShare.Read
        );

        Assert.Throws<IOException>(() =>
            transaction.Commit([
                new("source/new.hmi.yml", null, Bytes("created")),
                new("source/previous.hmi.yml", Bytes("previous"), null),
            ])
        );

        Assert.Equal("previous", Read("source/previous.hmi.yml"));
        Assert.False(File.Exists(PathFor("source/new.hmi.yml")));
        Assert.False(Directory.Exists(PathFor(Journal)));
    }

    [Fact]
    public void PendingSaveRollsBackMixedChangesAndClassicReplacementEntries()
    {
        Write("source/created.hmi.yml", "created");
        Write("screens/view.json", "new view");
        Write(Journal + "1.before", "old view");
        Write(Journal + "2.before", "deleted");
        WritePending(
            ("source/created.hmi.yml", null, "created"),
            ("screens/view.json", "old view", "new view"),
            ("source/deleted.hmi.yml", "deleted", null)
        );

        using var transaction = EditorProjectTransaction.Open(_root.FullName);

        Assert.False(File.Exists(PathFor("source/created.hmi.yml")));
        Assert.Equal("old view", Read("screens/view.json"));
        Assert.Equal("deleted", Read("source/deleted.hmi.yml"));
        Assert.False(Directory.Exists(PathFor(Journal)));
    }

    [Fact]
    public void PendingCreationDoesNotOverwriteAnExternallyCreatedFile()
    {
        Write("source/created.hmi.yml", "external");
        Write(Journal + "0.stage", "created");
        WritePending(("source/created.hmi.yml", null, "created"));

        using var transaction = EditorProjectTransaction.Open(_root.FullName);

        Assert.Equal("external", Read("source/created.hmi.yml"));
        Assert.False(Directory.Exists(PathFor(Journal)));
    }

    [Fact]
    public void RecoveryLeavesExternalChangesAndRestoresUnrelatedEntries()
    {
        Write("source/created.hmi.yml", "external");
        Write(Journal + "1.before", "deleted");
        WritePending(
            ("source/created.hmi.yml", null, "created"),
            ("source/deleted.hmi.yml", "deleted", null)
        );

        Assert.Throws<IOException>(() => EditorProjectTransaction.Open(_root.FullName));

        Assert.Equal("external", Read("source/created.hmi.yml"));
        Assert.Equal("deleted", Read("source/deleted.hmi.yml"));
        Assert.True(File.Exists(PathFor(Journal + "pending.json")));
    }

    [Fact]
    public void RetriedRollbackLeavesAnExternalDeletionOfARestoredFileInPlace()
    {
        Write("source/created.hmi.yml", "external");
        Write(Journal + "1.before", "deleted");
        WritePending(
            ("source/created.hmi.yml", null, "created"),
            ("source/deleted.hmi.yml", "deleted", null)
        );
        Assert.Throws<IOException>(() => EditorProjectTransaction.Open(_root.FullName));
        Assert.Equal("deleted", Read("source/deleted.hmi.yml"));
        File.Delete(PathFor("source/deleted.hmi.yml"));
        File.Delete(PathFor("source/created.hmi.yml"));

        using var transaction = EditorProjectTransaction.Open(_root.FullName);

        Assert.False(File.Exists(PathFor("source/deleted.hmi.yml")));
        Assert.False(Directory.Exists(PathFor(Journal)));
    }

    [Fact]
    public void RetriedRollbackLeavesAnExternalIdenticalReplacementInPlace()
    {
        Write("screens/view.json", "new view");
        Write(Journal + "0.before", "old view");
        Write(Journal + "0.displaced", "new view");
        WritePending(("screens/view.json", "old view", "new view"));

        using var transaction = EditorProjectTransaction.Open(_root.FullName);

        Assert.Equal("new view", Read("screens/view.json"));
        Assert.False(Directory.Exists(PathFor(Journal)));
    }

    [Fact]
    public void RetriedRollbackLeavesAnIdenticalButExternalCreationInPlace()
    {
        Write("source/created.hmi.yml", "created");
        Write(Journal + "0.displaced", "created");
        WritePending(("source/created.hmi.yml", null, "created"));

        using var transaction = EditorProjectTransaction.Open(_root.FullName);

        Assert.Equal("created", Read("source/created.hmi.yml"));
        Assert.False(Directory.Exists(PathFor(Journal)));
    }

    [Fact]
    public void ManifestAuthorizesRemovingOldAndCreatingNewCustomViews()
    {
        const string before = """{"contents":{"screens":["views/previous.json"]}}""";
        const string after = """{"contents":{"screens":["views/new.json"]}}""";
        Write("bundle.json", before);
        Write("views/previous.json", "old view");
        using var transaction = EditorProjectTransaction.Open(_root.FullName);

        transaction.Commit([
            new("views/previous.json", Bytes("old view"), null),
            new("views/new.json", null, Bytes("new view")),
            new("bundle.json", Bytes(before), Bytes(after)),
        ]);

        Assert.False(File.Exists(PathFor("views/previous.json")));
        Assert.Equal("new view", Read("views/new.json"));
        Assert.Equal(after, Read("bundle.json"));
    }

    [Fact]
    public void RecoveryRestoresAnOldViewNoLongerListedInTheCurrentManifest()
    {
        const string before = """{"contents":{"screens":["views/previous.json"]}}""";
        const string after = """{"contents":{"screens":["views/new.json"]}}""";
        Write("bundle.json", after);
        Write("views/new.json", "new view");
        Write(Journal + "0.before", "old view");
        Write(Journal + "2.before", before);
        Write(Journal + "manifest.before", before);
        Write(Journal + "manifest.after", after);
        WritePending(
            ("views/previous.json", "old view", null),
            ("views/new.json", null, "new view"),
            ("bundle.json", before, after)
        );

        using var transaction = EditorProjectTransaction.Open(_root.FullName);

        Assert.Equal("old view", Read("views/previous.json"));
        Assert.False(File.Exists(PathFor("views/new.json")));
        Assert.Equal(before, Read("bundle.json"));
        Assert.False(Directory.Exists(PathFor(Journal)));
    }

    [Fact]
    public void RecoveryOfACustomViewPreservesAnExternalManifestChange()
    {
        const string before = """{"contents":{"screens":["views/previous.json"]}}""";
        const string external = """{"contents":{"screens":[]}}""";
        Write("bundle.json", external);
        Write("views/previous.json", "new view");
        Write(Journal + "0.before", "old view");
        Write(Journal + "manifest.before", before);
        Write(
            Journal + "pending.json",
            JsonSerializer.Serialize(
                new[]
                {
                    new
                    {
                        Path = "views/previous.json",
                        BeforeHash = HexHash("old view"),
                        AfterHash = HexHash("new view"),
                        UnchangedManifestHash = HexHash(before),
                    },
                }
            )
        );

        using var transaction = EditorProjectTransaction.Open(_root.FullName);

        Assert.Equal("old view", Read("views/previous.json"));
        Assert.Equal(external, Read("bundle.json"));
        Assert.False(Directory.Exists(PathFor(Journal)));
    }

    [Fact]
    public void APreparedManifestCannotAuthorizeWritingOtherEditorMetadata()
    {
        const string before = """{"contents":{"screens":[]}}""";
        const string after = """{"contents":{"screens":[".editor/baseline/source/test"]}}""";
        Write("bundle.json", before);
        using var transaction = EditorProjectTransaction.Open(_root.FullName);

        Assert.Throws<InvalidDataException>(() =>
            transaction.Commit([
                new("bundle.json", Bytes(before), Bytes(after)),
                new(".editor/baseline/source/test", null, Bytes("new content")),
            ])
        );

        Assert.Equal(before, Read("bundle.json"));
        Assert.False(Directory.Exists(PathFor(Journal)));
    }

    private void WritePending(params (string Path, string? Before, string? After)[] entries) =>
        Write(
            Journal + "pending.json",
            JsonSerializer.Serialize(
                entries.Select(entry => new
                {
                    entry.Path,
                    BeforeHash = entry.Before is null ? null : HexHash(entry.Before),
                    AfterHash = entry.After is null ? null : HexHash(entry.After),
                })
            )
        );

    private static string HexHash(string text) => Convert.ToHexString(SHA256.HashData(Bytes(text)));

    private static byte[] Bytes(string text) => Encoding.UTF8.GetBytes(text);

    private string PathFor(string relative) => Path.Combine(_root.FullName, relative);

    private string Read(string relative) => File.ReadAllText(PathFor(relative));

    private void Write(string relative, string text)
    {
        var path = PathFor(relative);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllBytes(path, Bytes(text));
    }

    public void Dispose() => _root.Delete(recursive: true);
}
