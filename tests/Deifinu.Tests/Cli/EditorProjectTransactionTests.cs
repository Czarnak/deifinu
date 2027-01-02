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
    private const string Created = "source/new.hmi.yml";
    private const string Replaced = "screens/view.json";
    private const string Deleted = "source/old.hmi.yml";

    public EditorProjectTransactionTests() =>
        Write(EditorProject.MetadataFile, """{"version":1,"baseline":[]}""");

    // Outside the file-error filter so the interrupted commit leaves its own journal for Open.
    private sealed class Interrupted : Exception { }

    private EditorProjectChange[] MixedSave()
    {
        Write(Replaced, "old view");
        Write(Deleted, "old source");
        return [
            new(Created, null, Bytes("new source")),
            new(Replaced, Bytes("old view"), Bytes("new view")),
            new(Deleted, Bytes("old source"), null),
        ];
    }

    private void InterruptAt(string marker, int count)
    {
        using var transaction = EditorProjectTransaction.Open(_root.FullName);
        Assert.Throws<Interrupted>(() => transaction.Commit(MixedSave(), checkpoint: (file, applied) =>
        {
            if (file == marker && applied == count)
                throw new Interrupted();
        }));
        using var journal = JsonDocument.Parse(File.ReadAllBytes(PathFor(Journal + marker)));
        Assert.Equal(new[] { Created, Replaced, Deleted },
            journal.RootElement.EnumerateArray().Select(entry => entry.GetProperty("Path").GetString()));
        Assert.Equal(count >= 1, File.Exists(PathFor(Created)));
        Assert.Equal(count >= 2 ? "new view" : "old view", Read(Replaced));
        Assert.Equal(count < 3, File.Exists(PathFor(Deleted)));
    }

    private void ReopenTwice(bool committed)
    {
        for (var attempt = 0; attempt < 2; attempt++)
        {
            using var transaction = EditorProjectTransaction.Open(_root.FullName);
            Assert.False(Directory.Exists(PathFor(Journal)));
            Assert.Equal(committed, File.Exists(PathFor(Created)));
            Assert.Equal(!committed, File.Exists(PathFor(Deleted)));
            Assert.Equal(Bytes(committed ? "new source" : "old source"),
                File.ReadAllBytes(PathFor(committed ? Created : Deleted)));
            Assert.Equal(Bytes(committed ? "new view" : "old view"), File.ReadAllBytes(PathFor(Replaced)));
        }
    }

    [Theory]
    [InlineData("preparing.json", 0)]
    [InlineData("pending.json", 0)]
    [InlineData("pending.json", 1)]
    [InlineData("pending.json", 2)]
    [InlineData("pending.json", 3)]
    [InlineData("committed.json", 3)]
    public void ReopensEveryDurableWritePrefix(string marker, int count)
    {
        InterruptAt(marker, count);
        ReopenTwice(marker == "committed.json");
    }

    private EditorProject InterruptMetadataReplacement(bool rollback, string? fault = null)
    {
        var project = EditorProject.Create(PathFor("Recovery.deifinu"), null);
        var metadata = project.Resolve(EditorProject.MetadataFile);
        var before = fault switch
        {
            "invalid-json" => Bytes("{"),
            "invalid-draft" => Bytes("""{"version":2,"baseline":[],"drafts":[null]}"""),
            "missing-path" => Bytes("""{"version":2,"baseline":[],"drafts":[{}]}"""),
            _ => project.MetadataBytes,
        };
        File.WriteAllBytes(metadata, before);
        var source = fault == "replace" ? Bytes("old source") : null;
        if (source is not null)
        {
            Directory.CreateDirectory(project.Resolve("source"));
            File.WriteAllBytes(project.Resolve(Created), source);
        }
        using var transaction = EditorProjectTransaction.Open(project.Root);
        Assert.Throws<Interrupted>(() =>
            transaction.Commit(
                [
                    new(Created, source, Bytes("new source")),
                    new(EditorProject.MetadataFile, before, project.SerializeDrafts([])),
                ],
                checkpoint: (file, applied) =>
                {
                    if (file == "pending.json" && applied == (rollback ? 2 : 1))
                        throw new Interrupted();
                }
            )
        );

        // Stop between the two moves of a replacement or its rollback.
        if (rollback)
        {
            File.Move(metadata, project.Resolve(Journal + "1.displaced"));
            File.Copy(
                project.Resolve(Journal + "1.before"),
                project.Resolve(Journal + "1.restore")
            );
        }
        else
        {
            File.Move(metadata, project.Resolve(Journal + "1.before"));
        }
        Assert.Equal(!rollback, File.Exists(project.Resolve(Journal + "1.stage")));
        Assert.True(File.Exists(project.Resolve(".editor/write.lock")));
        return project;
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void RequireProjectRootRecoversMissingMetadataUnderTheWriterLock(bool rollback)
    {
        var project = InterruptMetadataReplacement(rollback);
        Assert.False(File.Exists(project.Resolve(EditorProject.MetadataFile)));
        var root = EditorProject.RequireProjectRoot(project.Root);
        Assert.Equal(project.Root, root);
        Assert.Equal(
            project.MetadataBytes,
            File.ReadAllBytes(project.Resolve(EditorProject.MetadataFile))
        );
        Assert.False(File.Exists(project.Resolve(Created)));
        Assert.False(Directory.Exists(project.Resolve(".editor/transaction")));
        Assert.True(File.Exists(project.Resolve(".editor/write.lock")));
        using var transaction = EditorProjectTransaction.Open(root);
        Assert.Equal(project.MetadataBytes, EditorProject.Open(root).MetadataBytes);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void MissingMetadataRecoveryCanRetryAfterALockedBackup(bool replacement)
    {
        var project = InterruptMetadataReplacement(false, replacement ? "replace" : null);
        if (replacement)
            File.WriteAllText(project.Resolve(Created), "old source");
        else
            File.Delete(project.Resolve(Created));
        using (File.OpenRead(project.Resolve(Journal + "1.before")))
        {
            Assert.Throws<IOException>(() => EditorProject.RequireProjectRoot(project.Root));
        }
        Assert.Equal(
            replacement ? "old source" : "",
            File.ReadAllText(project.Resolve(Journal + "0.stage"))
        );
        File.WriteAllText(project.Resolve(Created), "new external file");

        var root = EditorProject.RequireProjectRoot(project.Root);

        Assert.Equal(project.MetadataBytes, EditorProject.Open(root).MetadataBytes);
        Assert.Equal("new external file", File.ReadAllText(project.Resolve(Created)));
        Assert.False(Directory.Exists(project.Resolve(".editor/transaction")));
    }

    [Theory]
    [InlineData(false, "1.before")]
    [InlineData(false, "1.stage")]
    [InlineData(true, "1.restore")]
    [InlineData(true, "1.displaced")]
    [InlineData(false, "missing-before")]
    [InlineData(false, "missing-stage")]
    [InlineData(true, "missing-restore")]
    [InlineData(true, "missing-displaced")]
    [InlineData(false, "missing-lock")]
    [InlineData(false, "competing-marker")]
    [InlineData(false, "invalid-json")]
    [InlineData(true, "invalid-draft")]
    [InlineData(false, "missing-path")]
    [InlineData(false, "0.before")]
    [InlineData(true, "99.before")]
    [InlineData(false, "unrelated.txt")]
    public void RequireProjectRootRejectsInvalidMetadataRecoveryWithoutWriting(
        bool rollback,
        string fault
    )
    {
        var project = InterruptMetadataReplacement(rollback, fault);
        switch (fault)
        {
            case "missing-lock":
                File.Delete(project.Resolve(".editor/write.lock"));
                break;
            case "competing-marker":
                File.Copy(
                    project.Resolve(Journal + "pending.json"),
                    project.Resolve(Journal + "committed.json")
                );
                break;
            case "invalid-json":
            case "invalid-draft":
            case "missing-path":
                break; // The journal hash matches the malformed preimage.
            default:
                if (fault.StartsWith("missing-", StringComparison.Ordinal))
                    File.Delete(project.Resolve(Journal + "1." + fault["missing-".Length..]));
                else
                    File.WriteAllText(project.Resolve(Journal + fault), "wrong hash");
                break;
        }

        (string, string)[] Snapshot() =>
            Directory
                .EnumerateFiles(project.Root, "*", SearchOption.AllDirectories)
                .Order(StringComparer.Ordinal)
                .Select(path => (path, EditorProject.HashFile(path)))
                .ToArray();

        var before = Snapshot();
        Assert.Throws<InvalidDataException>(() => EditorProject.RequireProjectRoot(project.Root));
        Assert.Equal(before, Snapshot());
        Assert.Throws<InvalidDataException>(() =>
        {
            using var transaction = EditorProjectTransaction.Open(project.Root);
        });
        Assert.Equal(before, Snapshot());
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void RechecksGuardAfterAllWritesBeforeCommit(bool present)
    {
        const string guard = "source/guard.hmi.yml";
        var changes = MixedSave();
        if (present)
            Write(guard, "expected");
        using (var transaction = EditorProjectTransaction.Open(_root.FullName))
        {
            var failure = Assert.Throws<IOException>(() => transaction.Commit(
                changes,
                [new(guard, present ? Bytes("expected") : null)],
                checkpoint: (marker, count) =>
                {
                    if (marker == "pending.json" && count == changes.Length)
                        Write(guard, "external");
                }
            ));
            Assert.Contains(guard, failure.Message);
        }
        ReopenTwice(committed: false);
        Assert.Equal("external", Read(guard));
    }

    [Fact]
    public void LockedTargetAndExternalChangeLeaveTheRealRollbackRetryable()
    {
        InterruptAt("pending.json", 3);
        Write(Deleted, "external source");
        using (File.Open(PathFor(Created), FileMode.Open, FileAccess.Read, FileShare.None))
        {
            var blocked = Assert.Throws<IOException>(() => EditorProjectTransaction.Open(_root.FullName));
            Assert.Contains(Created, blocked.Message);
            Assert.Contains(Deleted, blocked.Message);
            Assert.Equal("old view", Read(Replaced));
            Assert.Equal("new view", Read(Journal + "1.displaced"));
            Assert.Equal("external source", Read(Deleted));
            Assert.True(File.Exists(PathFor(Journal + "pending.json")));
        }
        var conflict = Assert.Throws<IOException>(() => EditorProjectTransaction.Open(_root.FullName));
        Assert.Contains(Deleted, conflict.Message);
        Assert.DoesNotContain(Created, conflict.Message);
        Assert.False(File.Exists(PathFor(Created)));
        Assert.Equal("external source", Read(Deleted));
        Assert.True(File.Exists(PathFor(Journal + "pending.json")));
        File.Move(PathFor(Deleted), PathFor("external.keep"));
        ReopenTwice(committed: false);
        Assert.Equal("external source", Read("external.keep"));
    }

    [Fact]
    public void RetryDoesNotUndoFreshExternalWritesAtAlreadyRestoredPaths()
    {
        InterruptAt("pending.json", 3);
        Write(Deleted, "external source");
        File.Delete(PathFor(Created));
        Write(Replaced, "old view");
        var conflict = Assert.Throws<IOException>(() => EditorProjectTransaction.Open(_root.FullName));
        Assert.Contains(Deleted, conflict.Message);
        Assert.DoesNotContain(Created, conflict.Message);
        Assert.DoesNotContain(Replaced, conflict.Message);

        // A new writer chose exactly the interrupted save's bytes after those paths had recovered.
        Write(Created, "new source");
        Write(Replaced, "new view");
        File.Move(PathFor(Deleted), PathFor("external.keep"));
        for (var attempt = 0; attempt < 2; attempt++)
        {
            using var transaction = EditorProjectTransaction.Open(_root.FullName);
            Assert.Equal("new view", Read(Replaced));
            Assert.Equal("new source", Read(Created));
            Assert.Equal("old source", Read(Deleted));
            Assert.Equal("external source", Read("external.keep"));
            Assert.False(Directory.Exists(PathFor(Journal)));
        }
    }

    [Fact]
    public void RecoveryConsumesTheBackupWhenAReplacementStopsBeforePublishingItsStage()
    {
        InterruptAt("pending.json", 1);
        File.Move(PathFor(Replaced), PathFor(Journal + "1.before"));
        Write(Created, "external");
        var conflict = Assert.Throws<IOException>(() => EditorProjectTransaction.Open(_root.FullName));
        Assert.Contains(Created, conflict.Message);
        Assert.Equal("old view", Read(Replaced));
        Assert.False(File.Exists(PathFor(Journal + "1.before")));
        Assert.True(File.Exists(PathFor(Journal + "1.stage")));

        File.Delete(PathFor(Replaced));
        File.Move(PathFor(Created), PathFor("external.keep"));
        for (var attempt = 0; attempt < 2; attempt++)
        {
            using var transaction = EditorProjectTransaction.Open(_root.FullName);
            Assert.False(File.Exists(PathFor(Replaced)));
            Assert.Equal("external", Read("external.keep"));
            Assert.False(Directory.Exists(PathFor(Journal)));
        }
    }

    [Fact]
    public void RecoveryPreservesTheInterruptedRollbackCopyUntilItCanBeConsumed()
    {
        InterruptAt("pending.json", 2);
        File.Move(PathFor(Replaced), PathFor(Journal + "1.displaced"));
        Write(Journal + "1.restore", "wrong preimage");
        var corrupt = Assert.Throws<IOException>(() => EditorProjectTransaction.Open(_root.FullName));
        Assert.Contains(Replaced, corrupt.Message);
        Assert.Equal("wrong preimage", Read(Journal + "1.restore"));
        Assert.Equal("old view", Read(Journal + "1.before"));
        Assert.False(File.Exists(PathFor(Replaced)));
        Assert.False(File.Exists(PathFor(Created)));

        File.Move(PathFor(Journal + "1.restore"), PathFor("external.keep"));
        File.Copy(PathFor(Journal + "1.before"), PathFor(Journal + "1.restore"));
        Write(Replaced, "new view");
        var external = Assert.Throws<IOException>(() => EditorProjectTransaction.Open(_root.FullName));
        Assert.Contains(Replaced, external.Message);
        Assert.Equal("new view", Read(Replaced));
        Assert.Equal("old view", Read(Journal + "1.restore"));
        File.Move(PathFor(Replaced), PathFor("external.view"));
        ReopenTwice(false);
    }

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
