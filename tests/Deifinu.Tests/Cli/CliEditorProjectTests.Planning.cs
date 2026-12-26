using System.Text.Json;
using Deifinu.Cli;
using Deifinu.Core.Editor;
using Xunit;

namespace Deifinu.Tests.Cli;

public sealed partial class CliEditorProjectTests
{
    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task ScreenAndProjectPlansAgreeBeforeTheirSeparatePublicationSteps(bool addCompanions)
    {
        var (project, input, ops, view) = await CreateProject();
        var directory = Path.Combine(_root.FullName, "copy");
        var source = Path.Combine(project, "source", SourcePath);
        var history = Path.Combine(project, EditorProjectHistory.RelativePath);
        var original = File.ReadAllBytes(input);
        var originalView = File.ReadAllBytes(view);
        var originalHash = await InspectHash(project);
        if (addCompanions)
        {
            File.WriteAllText(ops, """
                {"screen":"Test","operations":[
                  {"op":"moveItem","item":"Start","left":40},
                  {"op":"setItemTexts","item":"Start","languages":["pl-PL","en-US"],"defaultLanguage":"pl-PL",
                   "values":{"pl-PL":"Włącz","en-US":"Run"}},
                  {"op":"setItemFonts","item":"Start","values":{"pl-PL":{"family":"Arial","size":20},
                   "en-US":{"family":"Arial","size":16}}},
                  {"op":"setEvent","item":"Start","event":"Tapped","action":{"kind":"script","script":"return;"}},
                  {"op":"addItem","name":"Indicator","type":"HmiRectangle","layer":"Layer_0"},
                  {"op":"setPropertyScript","item":"Indicator","property":"Visible","script":"return true;"}
                ]}
                """);
        }
        string[] screenArgs = ["edit", "screen-file", input, "--ops", ops];
        string[] projectArgs = ["edit", "apply", project, "--ops", ops];
        using var dryFile = await Run(0, "edit screen-file", [.. screenArgs, "--dry-run"]);
        using var dryProject = await Run(0, "edit apply", [.. projectArgs, "--dry-run"]);
        Assert.False(File.Exists(history));
        Assert.False(Directory.Exists(directory));
        Assert.Equal(original, File.ReadAllBytes(source));
        Assert.Equal(originalView, File.ReadAllBytes(view));
        Assert.Equal(originalHash, await InspectHash(project));

        using var copy = await Run(0, "edit screen-file", [.. screenArgs, "--out", directory]);
        using var applied = await Run(0, "edit apply", projectArgs);
        var hash = await InspectHash(project);
        Assert.NotEqual(originalHash, hash);
        var names = addCompanions
            ? new[]
            {
                "Test.screen.hmi.yml",
                "Test.screen.TextLibrary.hmi.yml",
                "Test.screen.VirtualEventModule.hmi.js",
                "Test.screen.FontLibrary.hmi.yml",
                "Test.screen.VirtualTriggerModule.hmi.js",
            }
            : new[] { "Test.screen.hmi.yml" };
        foreach (var report in new[] { dryFile, dryProject, copy, applied })
        {
            var json = report.RootElement;
            Assert.True(json.GetProperty("ok").GetBoolean());
            Assert.Equal(hash, json.GetProperty("hash").GetString());
            Assert.Empty(json.GetProperty("diagnostics").EnumerateArray());
            var offline = json.GetProperty("command").GetString() == "edit apply";
            var prefix = offline ? "source/Station/Panel/Screens/" : "";
            Assert.Equal(names.Select(name => prefix + name),
                json.GetProperty("changed").EnumerateArray().Select(path => path.GetString()));
            if (offline)
            {
                var data = json.GetProperty("data");
                Assert.Equal(report == dryProject, data.GetProperty("dryRun").GetBoolean());
                Assert.True(data.GetProperty("requiresScreenReplacement").GetBoolean());
            }
            else
                Assert.False(json.TryGetProperty("data", out _));
        }
        foreach (var name in names)
            Assert.Equal(File.ReadAllBytes(Path.Combine(directory, name)),
                File.ReadAllBytes(Path.Combine(Path.GetDirectoryName(source)!, name)));
        Assert.Equal(original, File.ReadAllBytes(input));
        var committedHistory = File.ReadAllBytes(history);
        using var steps = JsonDocument.Parse(committedHistory);
        Assert.Single(steps.RootElement.GetProperty("steps").EnumerateArray());
        File.WriteAllText(ops, Operations);
        using var noop = await Run(0, "edit apply", projectArgs);
        Assert.Empty(noop.RootElement.GetProperty("changed").EnumerateArray());
        Assert.Equal(committedHistory, File.ReadAllBytes(history));
        using var undone = await Run(0, "edit undo", "edit", "undo", project);
        Assert.Equal(originalHash, await InspectHash(project));
        Assert.Equal(original, File.ReadAllBytes(source));
        Assert.Equal(originalView, File.ReadAllBytes(view));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task ReportingFailureIdentifiesPublishedEdits(bool file)
    {
        var (project, input, ops, _) = await CreateProject();
        File.WriteAllText(ops, """
            {"screen":"Test","operations":[{"op":"moveItemBy","item":"Start","dx":28,"dy":0}]}
            """);
        var directory = Path.Combine(_root.FullName, "copy");
        var warning = file
            ? await InterruptReport("edit", "screen-file", input, "--ops", ops, "--out", directory)
            : await InterruptReport("edit", "apply", project, "--ops", ops);
        var path = file
            ? Path.Combine(directory, Path.GetFileName(input))
            : Path.Combine(project, "source", SourcePath);
        Assert.Contains("Left: 40", File.ReadAllText(path));
        Assert.Contains(file ? "copy was published" : "project was updated", warning);
        Assert.Contains("before retrying", warning);
    }

    [Fact]
    public async Task ReportingFailureNeverReplaysUndoOrClaimsAnUnwrittenEdit()
    {
        var (project, _, ops, _) = await CreateProject();
        var source = Path.Combine(project, "source", SourcePath);
        var history = Path.Combine(project, EditorProjectHistory.RelativePath);
        var dry = await InterruptReport("edit", "apply", project, "--ops", ops, "--dry-run");
        Assert.DoesNotContain("project was updated", dry);
        Assert.False(File.Exists(history));

        using var first = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops);
        var bytes = File.ReadAllBytes(history);
        var noop = await InterruptReport("edit", "apply", project, "--ops", ops);
        Assert.DoesNotContain("project was updated", noop);
        Assert.Equal(bytes, File.ReadAllBytes(history));
        File.WriteAllText(ops, Operations.Replace("40", "65"));
        using var second = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops);

        var warning = await InterruptReport("edit", "undo", project);
        Assert.Contains("project was updated", warning);
        Assert.Contains("Left: 40", File.ReadAllText(source));
        using var remaining = JsonDocument.Parse(File.ReadAllBytes(history));
        Assert.Single(remaining.RootElement.GetProperty("steps").EnumerateArray());
    }

    [Theory]
    [InlineData(null, "editor accepted")]
    [InlineData("live_link_result_unknown", "unknown")]
    [InlineData("live_link_paused", "failed")]
    public async Task InterruptedLiveReportDirectsTheCallerToTheApp(string? code, string outcome)
    {
        if (!OperatingSystem.IsWindows())
            return;

        var (project, _, ops, _) = await CreateProject();
        var calls = 0;
        await using var server = EditorLiveLinkServer.Start(project, (_, _) =>
        {
            calls++;
            return Task.FromResult(code switch
            {
                null => new EditorLiveLinkResult(true, ["source/" + SourcePath], "draft", []),
                "live_link_result_unknown" => new EditorLiveLinkResult(
                    false, [], null, [null!, new("error", code, "Check the app.")]
                ),
                _ => EditorLiveLinkResult.Failure(code, "Request declined."),
            });
        });
        using var transaction = EditorProjectTransaction.Open(project);
        var warning = await InterruptReport("edit", "apply", project, "--ops", ops, "--live");
        Assert.Contains(outcome, warning);
        Assert.DoesNotContain("project was updated", warning);
        Assert.Contains("before retrying", warning);
        Assert.Equal(1, calls);
        Assert.Equal(Source, File.ReadAllText(Path.Combine(project, "source", SourcePath)));
        Assert.False(File.Exists(Path.Combine(project, EditorProjectHistory.RelativePath)));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task LosingBothReportChannelsStillReturnsFailureAfterOneWrite(bool shared)
    {
        var (project, _, ops, _) = await CreateProject();
        using var output = new InterruptedOutput();
        using var error = new InterruptedOutput();
        var cli = new CliApp(() => throw new InvalidOperationException(), _workers, output, shared ? output : error);
        Assert.Equal(1, await cli.RunAsync(["edit", "apply", project, "--ops", ops]));
        Assert.Equal(1, output.Attempts);
        Assert.Equal(shared ? 0 : 1, error.Attempts);
        using var history = JsonDocument.Parse(File.ReadAllBytes(Path.Combine(project, EditorProjectHistory.RelativePath)));
        Assert.Single(history.RootElement.GetProperty("steps").EnumerateArray());
    }

    private async Task<string> InterruptReport(params string[] args)
    {
        using var output = new InterruptedOutput();
        using var error = new StringWriter();
        var cli = new CliApp(() => throw new InvalidOperationException(), _workers, output, error);
        Assert.Equal(1, await cli.RunAsync(args));
        Assert.Equal(1, output.Attempts);
        Assert.Equal("{", output.ToString());
        Assert.Contains("could not write", error.ToString());
        return error.ToString();
    }

    private sealed class InterruptedOutput : StringWriter
    {
        public int Attempts { get; private set; }

        public override void WriteLine(string? value)
        {
            Attempts++;
            Write(value![0]);
            throw new IOException("Report interrupted.");
        }
    }
}
