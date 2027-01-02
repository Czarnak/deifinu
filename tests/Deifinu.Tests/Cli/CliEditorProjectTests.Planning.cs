using System.Text.Json;
using Deifinu.Core.Editor;
using Xunit;

namespace Deifinu.Tests.Cli;

public sealed partial class CliEditorProjectTests
{
    [Theory]
    [Trait("CliContract", "Process")]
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
}
