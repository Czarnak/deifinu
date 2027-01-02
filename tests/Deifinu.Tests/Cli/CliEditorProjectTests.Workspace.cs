using System.Text;
using Deifinu.Core.Editor;
using Deifinu.Core.Vci;
using Xunit;

namespace Deifinu.Tests.Cli;

public sealed partial class CliEditorProjectTests
{
    [Theory]
    [Trait("CliContract", "Process")]
    [InlineData(true, "\r\n")]
    [InlineData(false, "\n")]
    public async Task WorkspaceIntakePreservesOriginalsAndReportsOnlyAdjustedScreens(
        bool fromBundle,
        string newline
    )
    {
        var export = _root.CreateSubdirectory("export").FullName;
        var input = Path.Combine(export, SourcePath);
        Directory.CreateDirectory(Path.GetDirectoryName(input)!);
        var source = (fromBundle ? "\uFEFF" : "") + Source.ReplaceLineEndings(newline)
            .Replace("Width: 320", "Width: 300")
            .Replace("Width: 100", "Width: 294")
            .Replace("Left: 12", "Left: 700");
        File.WriteAllText(input, source);
        var scriptPath = SourcePath.Replace(".hmi.yml", ".VirtualEventModule.hmi.js");
        const string script = "throw new Error('Project code must not execute during intake');\r\n";
        File.WriteAllText(Path.Combine(export, scriptPath), script);
        var other = SourcePath.Replace("Test.screen", "Desk.screen");
        var unchanged = Source.Replace("Test:", "Desk:").Replace("Left: 12", "Left: -320");
        File.WriteAllText(Path.Combine(export, other), unchanged);
        var origin = export;
        if (fromBundle)
        {
            origin = Path.Combine(_root.FullName, "input.deifinu");
            VciSessionDocument.Read(export).Write(origin, [SourcePath, other], []);
        }

        var project = Path.Combine(_root.FullName, "Draft.deifinu");
        using var created = await Run(0, "project create", "project", "create", project, "--from", origin);
        var data = created.RootElement.GetProperty("data");
        Assert.Equal(project, data.GetProperty("path").GetString());
        Assert.Equal(2, data.GetProperty("screens").GetInt32());
        Assert.Empty(created.RootElement.GetProperty("diagnostics").EnumerateArray());
        var adjustment = Assert.Single(data.GetProperty("workspaceAdjustments").EnumerateArray());
        Assert.Equal(SourcePath, adjustment.GetProperty("sourcePath").GetString());
        Assert.Equal("Test", adjustment.GetProperty("screen").GetString());
        Assert.Equal("Layer_0", adjustment.GetProperty("layer").GetString());
        Assert.Equal("Start", adjustment.GetProperty("item").GetString());
        Assert.Equal("right", Assert.Single(adjustment.GetProperty("sides").EnumerateArray()).GetString());
        Assert.Equal(700, adjustment.GetProperty("before").GetProperty("x").GetDouble());
        Assert.Equal(306, adjustment.GetProperty("after").GetProperty("x").GetDouble());
        Assert.False(adjustment.GetProperty("becameVisible").GetBoolean());
        Assert.Empty(adjustment.GetProperty("overlaps").EnumerateArray());

        var original = Encoding.UTF8.GetBytes(source);
        Assert.Equal(original, File.ReadAllBytes(input));
        if (fromBundle)
            Assert.Equal(original, File.ReadAllBytes(Path.Combine(origin, "source", SourcePath)));
        Assert.Equal(original, File.ReadAllBytes(Path.Combine(project, ".editor", "baseline", "source", SourcePath)));
        Assert.Equal(Encoding.UTF8.GetBytes(source.Replace("Left: 700", "Left: 306")),
            File.ReadAllBytes(Path.Combine(project, "source", SourcePath)));
        Assert.Equal(Encoding.UTF8.GetBytes(unchanged), File.ReadAllBytes(Path.Combine(project, "source", other)));
        Assert.Equal(Encoding.UTF8.GetBytes(script), File.ReadAllBytes(Path.Combine(project, "source", scriptPath)));
        Assert.False(File.Exists(Path.Combine(project, EditorProjectHistory.RelativePath)));
        var reopened = EditorProject.Open(project);
        var layer = Assert.Single(reopened.FindScreen(SourcePath).View.Root.Children);
        Assert.Equal(306, Assert.Single(layer.Children).Geometry!.X);
        using var diff = await Run(0, "diff", "diff", project);
        Assert.Equal("source/" + SourcePath, Assert.Single(diff.RootElement.GetProperty("changed").EnumerateArray()).GetString());
    }

    [Fact]
    [Trait("CliContract", "Process")]
    public async Task WorkspaceIntakeRejectsALaterImpossibleScreenBeforePublication()
    {
        var export = _root.CreateSubdirectory("export").FullName;
        var input = Path.Combine(export, SourcePath);
        Directory.CreateDirectory(Path.GetDirectoryName(input)!);
        var correctable = Source.Replace("Left: 12", "Left: -800");
        File.WriteAllText(input, correctable);
        var oversized = Source.Replace("Test:", "Wide:").Replace("Width: 100", "Width: 961");
        File.WriteAllText(Path.Combine(export, SourcePath.Replace("Test.screen", "Wide.screen")), oversized);
        var project = Path.Combine(_root.FullName, "Failed.deifinu");

        using var rejected = await Run(1, "project create", "project", "create", project, "--from", export);
        Assert.Equal("workspace_intake_failed", ErrorCode(rejected));
        var issue = Assert.Single(rejected.RootElement.GetProperty("diagnostics").EnumerateArray());
        Assert.Contains("Wide", issue.GetProperty("message").GetString());
        Assert.Contains("Start", issue.GetProperty("message").GetString());
        Assert.Empty(rejected.RootElement.GetProperty("changed").EnumerateArray());
        Assert.False(Directory.Exists(project));
        Assert.Empty(Directory.EnumerateDirectories(_root.FullName, ".deifinu-project-*"));
        Assert.Equal(correctable, File.ReadAllText(input));
    }

    [Theory]
    [Trait("CliContract", "Process")]
    [InlineData(true)]
    [InlineData(false)]
    public async Task WorkspaceIntakeKeepsCreationReportCompatibleWithoutAdjustments(bool empty)
    {
        var project = Path.Combine(_root.FullName, "Draft.deifinu");
        using var created = empty
            ? await Run(0, "project create", "project", "create", project)
            : await Run(0, "project create", "project", "create", project, "--from", CreateFixtureBundle());
        var data = created.RootElement.GetProperty("data");
        Assert.Equal(project, data.GetProperty("path").GetString());
        Assert.Equal(empty ? 0 : 1, data.GetProperty("screens").GetInt32());
        Assert.False(data.TryGetProperty("workspaceAdjustments", out _));
    }
}
