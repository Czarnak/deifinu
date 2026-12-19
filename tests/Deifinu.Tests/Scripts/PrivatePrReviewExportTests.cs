using System.Diagnostics;
using System.Text;
using System.Text.Json;
using Xunit;

namespace Deifinu.Tests.Scripts;

public sealed class PrivatePrReviewExportTests : IDisposable
{
    private const string PrivateTitle = "Synthetic internal review subject";
    private const string PrivateBody = "2026-01-02T03:04:05Z";
    private const string PrivateReply = "Synthetic reply with a private link";
    private const string SyntheticTerm = "synthetic-scan-match";
    private const string RepoPath = "/repos/synthetic/repository";
    private readonly string _checkout = Directory.CreateTempSubdirectory("deifinu-pr-review-").FullName;

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void ExportsPagedContentAndReportsOnlySafeCountsAndGaps(bool partial)
    {
        InitializeCheckout();
        var fixture = Path.Combine(_checkout, "fixture.json");
        File.WriteAllText(fixture, JsonSerializer.Serialize(ReviewPages(partial)));

        var command = """
            . $env:DEIFINU_PR_REVIEW_SCRIPT
            $fixtures = ConvertFrom-Json -AsHashtable -InputObject ([IO.File]::ReadAllText($env:DEIFINU_PR_REVIEW_FIXTURES))
            $get = {
                param($path, $page)
                if (-not $fixtures.ContainsKey($path)) { throw 'Unexpected synthetic request.' }
                $entry = $fixtures[$path]
                if ($entry.Status -ne 200) { return @{ problem = 'http-error'; httpStatus = $entry.Status } }
                return @{
                    bytes = [Text.Encoding]::UTF8.GetBytes($entry.Body)
                    more = $entry.More
                    problem = $null
                    httpStatus = $entry.Status
                }
            }
            $export = Get-PrReviewExport $get 'synthetic/repository'
            $output = New-PrReviewOutput $env:DEIFINU_PR_REVIEW_CHECKOUT (New-PrReviewFileName)
            Write-PrReviewExport $output $export
            Write-PrReviewSummary $output.relative $export
            if (-not $export.complete) { exit 2 }
            """;
        var (code, stdout, stderr) = Run(
            "pwsh",
            ["-NoProfile", "-NonInteractive", "-EncodedCommand", Convert.ToBase64String(Encoding.Unicode.GetBytes(command))],
            new Dictionary<string, string>
            {
                ["DEIFINU_PR_REVIEW_SCRIPT"] = FindScript(),
                ["DEIFINU_PR_REVIEW_CHECKOUT"] = _checkout,
                ["DEIFINU_PR_REVIEW_FIXTURES"] = fixture,
            }
        );
        Assert.DoesNotContain(PrivateTitle, stdout + stderr);
        Assert.DoesNotContain(PrivateBody, stdout + stderr);
        Assert.DoesNotContain(PrivateReply, stdout + stderr);
        Assert.True(code == (partial ? 2 : 0), stdout + stderr);
        Assert.Equal(string.Empty, stderr);

        using var summary = JsonDocument.Parse(stdout);
        var summaryRoot = summary.RootElement;
        Assert.Equal(!partial, summaryRoot.GetProperty("complete").GetBoolean());
        var exportPath = summaryRoot.GetProperty("export").GetString();
        Assert.NotNull(exportPath);
        Assert.Matches(@"\Apriv/github-review/pull-requests-\d{8}-\d{6}-[a-f0-9]{32}\.json\z", exportPath);
        Assert.Equal(2, summaryRoot.GetProperty("pages").GetProperty("pullRequests").GetInt32());
        var counts = summaryRoot.GetProperty("counts");
        foreach (var state in new[] { "open", "closed", "merged" })
        {
            Assert.Equal(1, counts.GetProperty(state).GetInt32());
        }
        Assert.Equal(partial ? 1 : 2, counts.GetProperty("discussionComments").GetInt32());
        Assert.Equal(1, counts.GetProperty("reviews").GetInt32());
        Assert.Equal(2, counts.GetProperty("inlineComments").GetInt32());
        Assert.Equal(1, counts.GetProperty("replies").GetInt32());

        var gaps = summaryRoot.GetProperty("gaps");
        if (partial)
        {
            var gap = Assert.Single(gaps.EnumerateArray());
            Assert.Equal("discussionComments", gap.GetProperty("resource").GetString());
            Assert.Equal(7, gap.GetProperty("pullNumber").GetInt32());
            Assert.Equal(2, gap.GetProperty("page").GetInt32());
            Assert.Equal(403, gap.GetProperty("httpStatus").GetInt32());
        }
        else
        {
            Assert.Empty(gaps.EnumerateArray());
        }

        var location = Path.Combine(_checkout, exportPath);
        using var exported = JsonDocument.Parse(File.ReadAllText(location));
        var pull = exported.RootElement.GetProperty("pullRequests")[0];
        Assert.Equal(PrivateTitle, pull.GetProperty("title").GetString());
        Assert.Equal(PrivateBody, pull.GetProperty("body").GetString());
        var reply = pull.GetProperty("inlineComments")[1];
        Assert.Equal(PrivateReply, reply.GetProperty("body").GetString());
        Assert.Equal(65, reply.GetProperty("inReplyTo").GetInt32());
        Assert.Equal(41, reply.GetProperty("reviewId").GetInt32());
    }

    [Theory]
    [InlineData("complete", 1)]
    [InlineData("partial", 2)]
    [InlineData("malformed", 2)]
    [InlineData("count mismatch", 2)]
    public void GuardScansDecodedReviewTextAndFailsClosedForIncompleteEvidence(string state, int expectedCode)
    {
        InitializeCheckout();
        const string reviewName = "synthetic-private-review.json";
        const string complete = """
            {
              "schemaVersion": 1,
              "repository": "synthetic/repository",
              "startedAt": "2026-01-02T03:04:05Z",
              "finishedAt": "2026-01-02T03:04:05Z",
              "complete": true, "gaps": [],
              "counts": {"open":1,"closed":0,"merged":0,"discussionComments":0,"reviews":0,"inlineComments":1,"replies":0},
              "pages": {"pullRequests":1,"discussionComments":1,"reviews":1,"inlineComments":1},
              "pullRequests": [
                {
                  "id": 107, "number": 7, "title": "synthetic-scan-m\u0061tch", "body": null, "author": null,
                  "mergedAt": null, "updatedAt": "2026-01-02T03:04:05Z", "state": "open",
                  "discussionComments": [], "reviews": [],
                  "inlineComments": [
                    {
                      "id": 11, "body": "Review note", "author": null, "path": "src/synthetic-scan-m\u0061tch.cs",
                      "diffHunk": null, "line": 2, "originalLine": 2, "reviewId": null, "inReplyTo": null
                    }
                  ]
                }
              ]
            }
            """;
        var export = state switch
        {
            "partial" => complete.Replace(
                "\"complete\": true, \"gaps\": []",
                """
                "complete": false, "gaps": [{"resource":"discussionComments","pullNumber":7,"page":2,"reason":"http-error","httpStatus":403}]
                """,
                StringComparison.Ordinal
            ),
            "malformed" => """{"schemaVersion": 1, "unexpected": "synthetic-scan-match"}""",
            "count mismatch" => complete.Replace("\"inlineComments\":1,\"replies\"", "\"inlineComments\":2,\"replies\"", StringComparison.Ordinal),
            _ => complete,
        };
        var privateDirectory = Directory.CreateDirectory(Path.Combine(_checkout, "priv"));
        File.WriteAllText(Path.Combine(privateDirectory.FullName, "terms.txt"), SyntheticTerm);
        File.WriteAllText(Path.Combine(privateDirectory.FullName, reviewName), export);

        var (code, stdout, stderr) = Run(
            "pwsh",
            [
                "-NoProfile", "-NonInteractive", "-File", FindScript("check-private-data.ps1"),
                "-Root", _checkout, "-DenylistPath", "priv/terms.txt", "-PrReviewExportPath", $"priv/{reviewName}",
            ]
        );
        var output = stdout + stderr;
        Assert.True(code == expectedCode, output);
        Assert.DoesNotContain(SyntheticTerm, output);
        Assert.DoesNotContain(@"synthetic-scan-m\u0061tch", output);
        Assert.DoesNotContain(reviewName, output);
        if (state != "malformed")
        {
            Assert.Contains("[private-term] GitHub PR #7 title:1", output);
            Assert.Contains("[private-term] GitHub PR #7 inline comment #11 path:1", output);
        }
        if (state == "partial")
        {
            Assert.Contains("PR #7 discussion comment list page 2 incomplete", output);
        }
        if (state == "count mismatch")
        {
            Assert.Contains("exported records do not agree with the declared counts", output);
        }
    }

    private static Dictionary<string, Page> ReviewPages(bool partial)
    {
        var fixtures = new Dictionary<string, Page>
        {
            [$"{RepoPath}/pulls?state=all&sort=created&direction=asc&per_page=100&page=1"] =
                Page.Success(true, Pull(7, "open"), Pull(8, "closed")),
            [$"{RepoPath}/pulls?state=all&sort=created&direction=asc&per_page=100&page=2"] =
                Page.Success(false, Pull(9, "closed", "2026-01-05T00:00:00Z")),
        };
        foreach (var number in new[] { 7, 8, 9 })
        {
            fixtures[$"{RepoPath}/issues/{number}/comments?per_page=100&page=1"] = Page.Success(false);
            fixtures[$"{RepoPath}/pulls/{number}/reviews?per_page=100&page=1"] = Page.Success(false);
            fixtures[$"{RepoPath}/pulls/{number}/comments?per_page=100&page=1"] = Page.Success(false);
        }
        fixtures[$"{RepoPath}/issues/7/comments?per_page=100&page=1"] = Page.Success(true, Discussion(33));
        fixtures[$"{RepoPath}/issues/7/comments?per_page=100&page=2"] = partial
            ? new Page(PrivateReply, false, 403)
            : Page.Success(false, Discussion(34));
        fixtures[$"{RepoPath}/pulls/7/reviews?per_page=100&page=1"] = Page.Success(
            false,
            new { id = 41, user = new { login = "reviewer" }, body = "Synthetic review", state = "COMMENTED" }
        );
        fixtures[$"{RepoPath}/pulls/7/comments?per_page=100&page=1"] = Page.Success(
            false,
            Inline(65, "Synthetic inline comment", null),
            Inline(66, PrivateReply, 65)
        );
        return fixtures;
    }

    private static object Pull(int number, string state, string? mergedAt = null) => new
    {
        id = 100 + number, number, state, title = PrivateTitle, body = PrivateBody,
        user = new { login = "developer" }, merged_at = mergedAt, updated_at = PrivateBody,
    };

    private static object Discussion(int id) => new
    {
        id, user = new { login = "reviewer" }, body = "Synthetic discussion",
        created_at = PrivateBody, updated_at = PrivateBody,
    };

    private static object Inline(int id, string body, int? parent) => new
    {
        id, body, user = new { login = "reviewer" }, path = "src/Example.cs", diff_hunk = "@@ synthetic @@",
        line = 2, original_line = 2, pull_request_review_id = 41, in_reply_to_id = parent,
    };

    private void InitializeCheckout()
    {
        var (code, stdout, stderr) = Run("git", ["-C", _checkout, "init", "--quiet"]);
        Assert.True(code == 0, stdout + stderr);
        File.WriteAllText(Path.Combine(_checkout, ".gitignore"), "priv/**\n");
    }

    private static string FindScript(string filename = "export-private-pr-review.ps1")
    {
        for (var directory = new DirectoryInfo(AppContext.BaseDirectory); directory is not null; directory = directory.Parent)
        {
            var script = Path.Combine(directory.FullName, "scripts", filename);
            if (File.Exists(script))
            {
                return script;
            }
        }

        throw new FileNotFoundException($"{filename} was not found above the test output folder.");
    }

    private static (int Code, string Stdout, string Stderr) Run(
        string program,
        string[] arguments,
        Dictionary<string, string>? environment = null
    )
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
        foreach (var (name, value) in environment ?? [])
        {
            start.Environment[name] = value;
        }

        using var process = Process.Start(start)!;
        var stderr = process.StandardError.ReadToEndAsync();
        var stdout = process.StandardOutput.ReadToEnd();
        Assert.True(process.WaitForExit(TimeSpan.FromSeconds(60)), $"{program} did not finish.");
        return (process.ExitCode, stdout, stderr.Result);
    }

    public void Dispose() => Directory.Delete(_checkout, recursive: true);

    private sealed record Page(string Body, bool More, int Status)
    {
        public static Page Success(bool more, params object[] entries) =>
            new(JsonSerializer.Serialize(entries), more, 200);
    }
}
