using System.Text.Json;
using System.Text.Json.Nodes;
using Deifinu.Cli;
using Deifinu.Core.Editor;
using Deifinu.Core.Vci.ImportPlanning;
using Xunit;

namespace Deifinu.Tests.Cli;

public sealed class TiaScriptHandoffTests : IDisposable
{
    private const string Device = "PC station/DF_RT";
    private const string MetadataPath = Device + "/Scripts/Probe.hmi.yml";
    private const string ModulePath = Device + "/Scripts/Probe.hmi.js";
    private const string Metadata = """
        #Version: 2.0
        #DirectExport
        ScriptModules:
          Probe:
            ObjectType: HmiScriptModule
            ScriptFile: Probe.hmi.js
        """;
    private const string ScreenPath = Device + "/Screens/Test.screen.hmi.yml";
    private const string Screen = """
        #Version: 2.0
        Screens:
          Test:
            ObjectType: HmiScreen
            Width: 320
            Height: 240
        """;
    private const string Original = "export function read() {\n  return 17;\n}\n";
    private const string Edited = "export function read() {\n  return 23;\n}\n";
    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("deifinu-tia-scripts-");

    [Fact]
    public void NewScriptHandoffIncludesBothFilesAndVerifiesReadback()
    {
        var export = _root.CreateSubdirectory("export").FullName;
        var fresh = _root.CreateSubdirectory("fresh").FullName;
        var project = CreateProject(export);
        Write(Path.Combine(project, "source"), MetadataPath, Metadata);
        Write(Path.Combine(project, "source"), ModulePath, Edited);
        var path = Path.Combine(project, "bundle.json");
        var manifest = JsonNode.Parse(File.ReadAllText(path))!.AsObject();
        var resources = (JsonArray)manifest["contents"]!["resources"]!;
        resources.Add("source/" + MetadataPath);
        resources.Add("source/" + ModulePath);
        File.WriteAllText(path, manifest.ToJsonString());

        var review = EditorImportPlanSession.Read(new(project, export, Device, [])).Document;
        Assert.Empty(review.Review.Screens);
        Assert.Equal(VciImportScreenAction.Create, Assert.Single(review.Review.Assets!).Action);
        var handoff = Path.Combine(_root.FullName, "handoff");
        EditorImportPlanSession.Approve(review, new HashSet<string>(), handoff);
        Assert.Equal(Metadata, File.ReadAllText(Path.Combine(handoff, "approved", MetadataPath)));
        Assert.Equal(Edited, File.ReadAllText(Path.Combine(handoff, "approved", ModulePath)));
        Assert.Empty(Directory.GetFileSystemEntries(Path.Combine(handoff, "workspace")));

        Write(fresh, MetadataPath, Metadata.Replace("#DirectExport", "# workspace export"));
        Write(fresh, ModulePath, Edited.Replace("\n", "\r\n"));
        using var success = RunVerify(handoff, fresh, 0);
        Assert.True(success.RootElement.GetProperty("data").GetProperty("assets")[0].GetProperty("equal").GetBoolean());
        Write(fresh, ModulePath, Original);
        using var failure = RunVerify(handoff, fresh, 1);
        Assert.Equal("fresh_script_source_changed",
            Assert.Single(failure.RootElement.GetProperty("diagnostics").EnumerateArray()).GetProperty("code").GetString());
    }

    [Fact]
    public void ExistingScriptRequiresApprovalAndIncludesTheFreshTargetBackup()
    {
        var export = _root.CreateSubdirectory("export").FullName;
        Write(export, MetadataPath, Metadata);
        Write(export, ModulePath, Original);
        var project = CreateProject(export);
        Write(Path.Combine(project, "source"), ModulePath, Edited);

        var review = EditorImportPlanSession.Read(new(project, export, Device, [])).Document;
        var row = Assert.Single(review.Review.Assets!);
        Assert.False(review.Review.CanApprove);
        Assert.Equal("asset_replace_required", Assert.Single(row.Diagnostics).Code);
        Assert.Contains("-   return 17;", row.Changes);
        Assert.Contains("+   return 23;", row.Changes);
        var handoff = Path.Combine(_root.FullName, "handoff");
        Assert.Throws<InvalidDataException>(() =>
            EditorImportPlanSession.Approve(review, new HashSet<string>(), handoff));
        EditorImportPlanSession.Approve(review, new HashSet<string> { MetadataPath }, handoff);
        Assert.Equal(Original, File.ReadAllText(Path.Combine(handoff, "backup", ModulePath)));

        Write(export, ModulePath, Original + "// target changed\n");
        Assert.Throws<InvalidDataException>(() =>
            EditorImportPlanSession.Approve(review, new HashSet<string> { MetadataPath }, handoff + "-changed"));
    }

    private string CreateProject(string export)
    {
        Write(export, ScreenPath, Screen);
        var project = Path.Combine(_root.FullName, "editor.deifinu");
        _ = EditorProject.Create(project, export);
        return project;
    }

    private static void Write(string root, string relative, string data)
    {
        var path = Path.Combine(root, relative);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllText(path, data);
    }

    private static JsonDocument RunVerify(string handoff, string fresh, int exitCode)
    {
        using var output = new StringWriter();
        Assert.True(new TiaVerifyCommands(output).Run(new(handoff, TargetExport: fresh)) == exitCode, output.ToString());
        return JsonDocument.Parse(output.ToString());
    }

    public void Dispose() => _root.Delete(recursive: true);
}
