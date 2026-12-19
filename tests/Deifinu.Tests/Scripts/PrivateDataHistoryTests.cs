using System.Diagnostics;
using Xunit;

namespace Deifinu.Tests.Scripts;

/// <summary>Exercises the local history and remote coverage modes against disposable Git repositories.</summary>
public sealed class PrivateDataHistoryTests : IDisposable
{
    private const string Term = "Synthetic+History.Identifier";
    private const string Payload = "Lorem archival payload kept out of the report";

    private readonly string _sandbox = Directory.CreateTempSubdirectory("deifinu-history-").FullName;
    private readonly string _repository;

    public PrivateDataHistoryTests()
    {
        _repository = Path.Combine(_sandbox, "repository");
        Directory.CreateDirectory(_repository);
        Git("init", "--quiet", "--initial-branch", "main");
        Write(_repository, "baseline.txt", "clean synthetic example");
        Git("add", "--", "baseline.txt");
        Git("commit", "--quiet", "-m", "test: create synthetic baseline");
    }

    [Fact]
    public void AllRefsChecksEachHistoricalPathAndMessageAfterRenameAndDeletionOnAnotherBranch()
    {
        var denylist = WriteIgnoredDenylist(_repository);
        Git("switch", "--quiet", "-c", $"archival-{Term}");
        var original = $"original-{Term}.txt";
        var renamed = $"renamed-{Term}.txt";
        Write(_repository, original, $"{Term} {Payload}");
        Git("add", "--", original);
        Git("commit", "--quiet", "-m", $"test: synthetic off-branch commit\n\n{Term} {Payload}");
        Git("mv", "--", original, renamed);
        Git("commit", "--quiet", "-m", "test: rename historical file");
        Git("rm", "--quiet", "--", renamed);
        Git("commit", "--quiet", "-m", "test: remove historical file");
        Git("switch", "--quiet", "main");

        var ordinary = RunGuard(_repository, "-DenylistPath", denylist);
        Assert.True(ordinary.ExitCode == 0, ordinary.Output);

        var history = RunGuard(_repository, "-AllRefs", "-DenylistPath", denylist);
        Assert.True(history.ExitCode == 1, history.Output);
        Assert.Contains("Local history:", history.Output);
        Assert.Contains("history ref", history.Output, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("history commit", history.Output, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("history blob", history.Output, StringComparison.OrdinalIgnoreCase);
        Assert.True(
            history
                .Output.Split('\n')
                .Count(line =>
                    line.Contains("history path", StringComparison.OrdinalIgnoreCase)
                    && line.Contains("[private-term]", StringComparison.Ordinal)
                ) >= 2,
            history.Output
        );
        AssertRedacted(history);
    }

    [Fact]
    public void ADetachedLinkedWorktreeHeadCanRetainAnOrphanCommit()
    {
        var linked = Path.Combine(_sandbox, "linked");
        var orphan = CommitTree(_repository, BaselineTree(), $"{Term} {Payload}");
        Git("worktree", "add", "--quiet", "--detach", linked, orphan);

        var history = RunHistory();
        Assert.True(history.ExitCode == 1, history.Output);
        Assert.Contains("Local history:", history.Output);
        Assert.Contains("history commit", history.Output, StringComparison.OrdinalIgnoreCase);
        AssertRedacted(history);
    }

    [Fact]
    public void AnAnnotatedTagCanRetainAnOrphanCommit()
    {
        var orphan = CommitTree(_repository, BaselineTree(), $"{Term} {Payload}");
        Git("tag", "-a", "-m", $"{Term} {Payload}", $"retained-{Term}", orphan);

        var history = RunHistory();
        Assert.True(history.ExitCode == 1, history.Output);
        Assert.Contains("history tag", history.Output, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("history commit", history.Output, StringComparison.OrdinalIgnoreCase);
        AssertRedacted(history);
    }

    [Fact]
    public void TagsCanPointDirectlyToFilesAndSnapshots()
    {
        var directBlob = WriteBlob("direct.txt", $"{Term} {Payload} for the direct blob");
        Git("tag", "direct-blob", directBlob);
        var treeBlob = WriteBlob("tree.txt", $"{Term} {Payload} for the direct tree");
        var treePath = $"tagged-{Term}.txt";
        Git("update-index", "--add", "--cacheinfo", $"100644,{treeBlob},{treePath}");
        var tree = Git("write-tree").Trim();
        Git("reset", "--quiet", "HEAD", "--", treePath);
        Git("tag", "direct-tree", tree);

        var history = RunHistory();
        Assert.True(history.ExitCode == 1, history.Output);
        Assert.Contains("history path", history.Output, StringComparison.OrdinalIgnoreCase);
        Assert.True(
            history
                .Output.Split('\n')
                .Count(line =>
                    line.Contains("history blob", StringComparison.OrdinalIgnoreCase)
                    && line.Contains("[private-term]", StringComparison.Ordinal)
                ) >= 2,
            history.Output
        );
        AssertRedacted(history);
    }

    [Fact]
    public void DirectlyTaggedImagesAreInspectedWithoutFileNames()
    {
        // A synthetic 1x1 PNG with a valid compressed text chunk.
        const string png =
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAAMHpUWHREZXNjcmlwdGlvbgAAeJwLrswryUgtyUxW"
            + "KElM183Py6lUyE0tSUxJLEkEAJJrCmhdnItOAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
        var fixture = Path.Combine(_repository, "png-data");
        File.WriteAllBytes(fixture, Convert.FromBase64String(png));
        Git("tag", "image-bytes", Git("hash-object", "-w", "--", "png-data").Trim());
        File.Delete(fixture);
        var svg = WriteBlob("svg-data", """<svg xmlns="http://www.w3.org/2000/svg"><image href="file:///synthetic/local.svg"/></svg>""");
        Git("tag", "vector-bytes", svg);

        var history = RunHistory();
        Assert.True(history.ExitCode == 1, history.Output);
        Assert.Contains("[png-excluded-metadata] history blob", history.Output);
        Assert.Contains("[svg-external-path] history blob", history.Output);
        Assert.DoesNotContain("file:///", history.Output);
    }

    [Fact]
    public void AShallowCloneCannotEstablishFullHistoryCoverage()
    {
        Write(_repository, "baseline.txt", $"{Term} {Payload}");
        Git("commit", "--quiet", "-am", "test: add an old synthetic change");
        Write(_repository, "baseline.txt", "clean synthetic example");
        Git("commit", "--quiet", "-am", "test: restore the synthetic baseline");
        var shallow = Path.Combine(_sandbox, "shallow");
        Git("clone", "--quiet", "--depth", "1", new Uri(_repository).AbsoluteUri, shallow);

        var history = RunGuard(shallow, "-AllRefs", "-DenylistPath", WriteIgnoredDenylist(shallow));
        Assert.True(history.ExitCode == 2, history.Output);
        Assert.Contains("[scan-incomplete]", history.Output);
        Assert.Contains("shallow-history", history.Output);
        AssertRedacted(history);
    }

    [Fact]
    public void AMissingHistoricalBlobTakesPrecedenceOverAPathFinding()
    {
        var path = $"missing-{Term}.txt";
        Write(_repository, path, $"{Term} {Payload}");
        Git("add", "--", path);
        Git("commit", "--quiet", "-m", "test: add a synthetic archival file");
        var objectId = Git("rev-parse", $"HEAD:{path}").Trim();
        Git("rm", "--quiet", "--", path);
        Git("commit", "--quiet", "-m", "test: remove the synthetic archival file");

        var looseBlob = Path.Combine(_repository, ".git", "objects", objectId[..2], objectId[2..]);
        File.SetAttributes(looseBlob, FileAttributes.Normal);
        File.Delete(looseBlob);

        var history = RunHistory();
        Assert.True(history.ExitCode == 2, history.Output);
        Assert.Contains("[private-term] history path missing-<private>.txt:", history.StandardOutput);
        Assert.Contains("[scan-incomplete] History audit: history-blob-unreadable.", history.StandardError);
        AssertRedacted(history);
    }

    [Fact]
    public void AHistoricalGitlinkRemainsAnUnsupportedAuditTarget()
    {
        var objectId = Git("rev-parse", "HEAD").Trim();
        Git("update-index", "--add", "--cacheinfo", $"160000,{objectId},external-fixture");
        Git("commit", "--quiet", "-m", "test: record a synthetic external target");
        Git("update-index", "--force-remove", "--", "external-fixture");
        Git("commit", "--quiet", "-m", "test: remove the synthetic external target");

        var history = RunGuard(_repository, "-AllRefs");
        Assert.True(history.ExitCode == 2, history.Output);
        Assert.Contains("[scan-incomplete]", history.Output);
        Assert.Contains("gitlink-target-not-audited", history.Output);
    }

    [Fact]
    public void RemoteCoverageUsesAuditedIdsAndDistinguishesUnauditedLocalObjects()
    {
        var remote = Path.Combine(_sandbox, "remote");
        Git("clone", "--quiet", "--bare", new Uri(_repository).AbsoluteUri, remote);
        Git("remote", "add", "synthetic-remote", new Uri(remote).AbsoluteUri);
        var audited = Git("rev-parse", "HEAD").Trim();
        GitAt(remote, "update-ref", "refs/tags/equivalent-object", audited);
        GitAt(remote, "update-ref", "refs/pull/42/head", audited);
        var denylist = WriteIgnoredDenylist(_repository);

        var covered = RunGuard(_repository, "-AllRefs", "-CompareRemote", "synthetic-remote", "-DenylistPath", denylist);
        Assert.True(covered.ExitCode == 0, covered.Output);
        Assert.Contains("Remote coverage:", covered.Output);

        var tree = BaselineTree();
        var unaudited = CommitTree(_repository, tree, "test: present without a local ref");
        Assert.Equal(unaudited, CommitTree(remote, tree, "test: present without a local ref"));
        GitAt(remote, "update-ref", "refs/heads/present-but-unaudited", unaudited);
        var unfetched = CommitTree(remote, tree, "test: present only in the synthetic remote");
        GitAt(remote, "update-ref", $"refs/heads/unfetched-{Term}", unfetched);

        var uncovered = RunGuard(_repository, "-AllRefs", "-CompareRemote", "synthetic-remote", "-DenylistPath", denylist);
        Assert.True(uncovered.ExitCode == 2, uncovered.Output);
        Assert.Contains("Remote coverage:", uncovered.Output);
        Assert.Contains("2 uncovered", uncovered.Output, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("1 present locally", uncovered.Output, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("1 unverified locally", uncovered.Output, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("[private-term]", uncovered.Output);
        AssertRedacted(uncovered);
    }

    [Fact]
    public void RemoteReadErrorsDoNotPrintTheConfiguredLocation()
    {
        var missing = Path.Combine(_sandbox, $"missing-{Term}");
        Git("remote", "add", "synthetic-remote", new Uri(missing).AbsoluteUri);

        var history = RunGuard(
            _repository,
            "-AllRefs",
            "-CompareRemote",
            "synthetic-remote",
            "-DenylistPath",
            WriteIgnoredDenylist(_repository)
        );
        Assert.True(history.ExitCode == 2, history.Output);
        Assert.Contains("remote-refs-unreadable", history.Output);
        AssertRedacted(history);
    }

    public void Dispose()
    {
        foreach (var file in Directory.EnumerateFiles(_sandbox, "*", SearchOption.AllDirectories))
        {
            File.SetAttributes(file, FileAttributes.Normal);
        }

        Directory.Delete(_sandbox, recursive: true);
    }

    private string BaselineTree() => Git("rev-parse", "HEAD^{tree}").Trim();

    private string CommitTree(string repository, string tree, string message) =>
        GitAt(repository, "commit-tree", "-m", message, tree).Trim();

    private string WriteBlob(string path, string content)
    {
        Write(_repository, path, content);
        var objectId = Git("hash-object", "-w", "--", path).Trim();
        File.Delete(Path.Combine(_repository, path));
        return objectId;
    }

    private static void Write(string repository, string relativePath, string content)
    {
        var path = Path.Combine(repository, relativePath);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllText(path, content);
    }

    private static string WriteIgnoredDenylist(string repository)
    {
        const string path = "priv/synthetic-words.txt";
        Write(repository, ".git/info/exclude", "priv/\n");
        Write(repository, path, Term);
        return path;
    }

    private static void AssertRedacted(Result result)
    {
        foreach (var stream in new[] { result.StandardOutput, result.StandardError })
        {
            Assert.DoesNotContain(Term, stream, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain(Payload, stream, StringComparison.OrdinalIgnoreCase);
        }
    }

    private string Git(params string[] arguments) => GitAt(_repository, arguments);

    private string GitAt(string repository, params string[] arguments)
    {
        var result = Run("git", ["-C", repository, .. arguments]);
        Assert.True(result.ExitCode == 0, result.Output);
        return result.StandardOutput;
    }

    private Result RunHistory() =>
        RunGuard(_repository, "-AllRefs", "-DenylistPath", WriteIgnoredDenylist(_repository));

    private Result RunGuard(string repository, params string[] arguments) =>
        Run("pwsh", ["-NoProfile", "-File", FindGuard(), "-Root", repository, .. arguments]);

    private static string FindGuard()
    {
        for (var folder = new DirectoryInfo(AppContext.BaseDirectory); folder is not null; folder = folder.Parent)
        {
            var path = Path.Combine(folder.FullName, "scripts", "check-private-data.ps1");
            if (File.Exists(path)) { return path; }
        }

        throw new FileNotFoundException("scripts/check-private-data.ps1 was not found above the test output folder.");
    }

    private Result Run(string program, string[] arguments)
    {
        var start = new ProcessStartInfo(program)
        {
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true,
        };
        foreach (var argument in arguments)
        {
            start.ArgumentList.Add(argument);
        }
        foreach (var variable in new[]
        {
            "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_NAMESPACE",
            "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_TEMPLATE_DIR",
            "GIT_CONFIG", "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS",
        })
        {
            start.Environment.Remove(variable);
        }
        start.Environment["GIT_CONFIG_NOSYSTEM"] = "1";
        start.Environment["GIT_CONFIG_GLOBAL"] = Path.Combine(_sandbox, "isolated-git-config");
        start.Environment["GIT_ALLOW_PROTOCOL"] = "file";
        start.Environment["GIT_AUTHOR_NAME"] = "History Fixture";
        start.Environment["GIT_COMMITTER_NAME"] = "History Fixture";
        start.Environment["GIT_AUTHOR_EMAIL"] = "history@example.invalid";
        start.Environment["GIT_COMMITTER_EMAIL"] = "history@example.invalid";
        start.Environment["GIT_AUTHOR_DATE"] = "2000-01-01T00:00:00Z";
        start.Environment["GIT_COMMITTER_DATE"] = "2000-01-01T00:00:00Z";

        using var process = Process.Start(start)!;
        var output = process.StandardOutput.ReadToEndAsync();
        var error = process.StandardError.ReadToEndAsync();
        if (!process.WaitForExit(TimeSpan.FromSeconds(60)))
        {
            process.Kill(entireProcessTree: true);
            throw new TimeoutException($"{program} did not finish.");
        }
        return new Result(process.ExitCode, output.GetAwaiter().GetResult(), error.GetAwaiter().GetResult());
    }

    private sealed record Result(int ExitCode, string StandardOutput, string StandardError)
    {
        public string Output => StandardOutput + StandardError;
    }
}
