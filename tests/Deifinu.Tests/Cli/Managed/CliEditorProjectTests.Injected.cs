using System.Text;
using System.Text.Json;
using Deifinu.Cli;
using Deifinu.Core.Editor;
using Deifinu.Core.Hosting;
using Deifinu.Tests.Core;
using Xunit;

namespace Deifinu.Tests.Cli;

// Inject at the read/write boundary to reproduce races and failed report channels.
public sealed partial class CliEditorProjectTests
{
    [Fact]
    public async Task ValidationDoesNotReopenAnUnchangedScreenCompanion()
    {
        var (project, _, ops, _) = await CreateProject();
        var member = AddCompanion(project, ScreenFileCommands.TriggerSuffix, "// Trigger");
        File.WriteAllText(ops, """
            {"screen":"Test","operations":[{"op":"setEvent","item":"Start","event":"Tapped",
              "action":{"kind":"setTag","tag":"Uncaptured","value":4}}]}
            """);
        using var output = new StringWriter();
        FileStream? held = null;
        var commands = new EditorProjectCommands(
            output,
            new TemporaryWorkspaceStore(Path.Combine(_root.FullName, "workspaces")),
            request =>
            {
                var result = ScreenFileCommands.Edit(request);
                held = File.Open(member, FileMode.Open, FileAccess.Read, FileShare.None);
                return result;
            }
        );
        try
        {
            var exit = commands.Run(CliCommandKind.ProjectApply, new(project, Batch: ops, DryRun: true));
            Assert.NotNull(held);
            Assert.Equal(1, exit);
            using var report = JsonDocument.Parse(output.ToString());
            Assert.Equal("tag_not_found", ErrorCode(report));
        }
        finally
        {
            held?.Dispose();
        }
    }

    [Theory]
    [InlineData(".screen.VirtualEventModule.hmi.js")]
    [InlineData(".screen.VirtualTriggerModule.hmi.js")]
    [InlineData(".screen.VirtualTriggerModule.HMI.JS")]
    public async Task RewrittenImportsCannotOverwriteConcurrentCompanionChanges(string suffix)
    {
        var (project, ops, member) = await CreateImportProject(suffix);
        var external = File.ReadAllText(member) + "// external change\r\n";
        var before = Snapshot();
        using var output = new StringWriter();
        var commands = new EditorProjectCommands(
            output,
            new TemporaryWorkspaceStore(Path.Combine(_root.FullName, "workspaces")),
            request =>
            {
                var result = ScreenFileCommands.Edit(request);
                Assert.Contains("Left: 40", result.Source);
                File.WriteAllText(member, external);
                return result;
            }
        );
        var exit = commands.Run(CliCommandKind.ProjectApply, new(project, Batch: ops));
        using var report = JsonDocument.Parse(output.ToString());
        Assert.Equal(1, exit);
        Assert.Equal("file_error", ErrorCode(report));
        var issue = Assert.Single(report.RootElement.GetProperty("diagnostics").EnumerateArray());
        Assert.Contains("changed while preparing the save", issue.GetProperty("message").GetString());
        Assert.Empty(report.RootElement.GetProperty("changed").EnumerateArray());
        Assert.Equal(Encoding.UTF8.GetBytes(external), File.ReadAllBytes(member));
        var after = Snapshot();
        Assert.Equal(before.Keys.Order(), after.Keys.Order());
        foreach (var (path, bytes) in before)
            Assert.Equal(bytes, after[path]);

        Dictionary<string, byte[]> Snapshot() =>
            Directory.EnumerateFiles(project, "*", SearchOption.AllDirectories)
                .Where(path => path != Path.GetFullPath(member))
                .ToDictionary(path => path, File.ReadAllBytes);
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
    [InlineData(true)]
    [InlineData(false)]
    public async Task LosingBothReportChannelsStillReturnsFailureAfterOneWrite(bool shared)
    {
        var (project, _, ops, _) = await CreateProject();
        using var output = new InterruptedOutput();
        using var error = new InterruptedOutput();
        using var workers = new ScriptedWorkerFactory(FakeWorkerBehavior.Real);
        var cli = new CliApp(() => throw new InvalidOperationException(), workers, output, shared ? output : error);
        Assert.Equal(1, await cli.RunAsync(["edit", "apply", project, "--ops", ops]));
        Assert.Equal(0, workers.Starts);
        Assert.Equal(1, output.Attempts);
        Assert.Equal(shared ? 0 : 1, error.Attempts);
        using var history = JsonDocument.Parse(File.ReadAllBytes(Path.Combine(project, EditorProjectHistory.RelativePath)));
        Assert.Single(history.RootElement.GetProperty("steps").EnumerateArray());
    }

    private async Task<string> InterruptReport(params string[] args)
    {
        using var output = new InterruptedOutput();
        using var error = new StringWriter();
        using var workers = new ScriptedWorkerFactory(FakeWorkerBehavior.Real);
        var cli = new CliApp(() => throw new InvalidOperationException(), workers, output, error);
        Assert.Equal(1, await cli.RunAsync(args));
        Assert.Equal(0, workers.Starts);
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
