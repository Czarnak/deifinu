using System.Text.Json;
using System.Text.Json.Nodes;
using Deifinu.Cli;
using Deifinu.Core.Editor;
using Deifinu.Core.Vci.ImportPlanning;
using Deifinu.Worker.Dispatch;
using Deifinu.Worker.Export;
using Xunit;

namespace Deifinu.Tests.Cli;

public sealed class TiaTagHandoffTests : IDisposable
{
    private const string Device = "PC station/DF_RT";
    private const string TablePath = Device + "/HMI tags/Probe.hmi.yml";
    private const string ScreenPath = Device + "/Screens/Test.screen.hmi.yml";
    private const string Screen = """
        #Version: 2.0
        Screens:
          Test:
            ObjectType: HmiScreen
            Width: 320
            Height: 240
        """;
    private const string Table = """
        #Version: 2.0
        #DirectExport

        TagTables:
          Probe:
            ObjectType: TagTable
            SimpleTags:
              Keep:
                ObjectType: HmiSimpleTag
                DataType: DInt
                InitialValue: 17
              Omit:
                ObjectType: HmiSimpleTag
                DataType: Bool
                InitialValue: True
        """;
    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("deifinu-tia-tags-");

    [Fact]
    public void HandoffMergesOnlyChangedInternalRowsAndVerifiesOmittedRows()
    {
        var export = _root.CreateSubdirectory("export").FullName;
        var readback = _root.CreateSubdirectory("readback").FullName;
        Write(export, TablePath, Table);
        var project = CreateProject(export);
        var edited = Table.Replace("InitialValue: 17", "InitialValue: 23");
        Write(Path.Combine(project, "source"), TablePath, edited);

        // An unrelated TIA edit is preserved by the partial-row import.
        var fresh = Table.Replace("InitialValue: True", "InitialValue: False");
        Write(export, TablePath, fresh);
        var proposal = EditorImportPlanSession.Read(new(project, export, Device, []));
        var reviewPath = Path.Combine(_root.FullName, "review.json");
        proposal.WritePlanFile(reviewPath);
        var review = EditorImportPlanSession.Refresh(EditorImportPlanSession.ReadDocument(reviewPath)).Document;
        var tag = Assert.Single(review.Review.Assets!);
        Assert.False(review.Review.CanApprove);
        Assert.Equal("asset_replace_required", Assert.Single(tag.Diagnostics).Code);
        Assert.Equal("Update Keep", Assert.Single(tag.Changes));
        var handoff = Path.Combine(_root.FullName, "handoff");
        Assert.Throws<InvalidDataException>(() =>
            EditorImportPlanSession.Approve(review, new HashSet<string>(), handoff));
        Assert.False(Directory.Exists(handoff));
        EditorImportPlanSession.Approve(review, new HashSet<string> { TablePath }, handoff);

        var payload = File.ReadAllText(Path.Combine(handoff, "approved", TablePath));
        Assert.Contains("Keep:", payload);
        Assert.DoesNotContain("Omit:", payload);
        Assert.Equal(fresh, File.ReadAllText(Path.Combine(handoff, "backup", TablePath)));
        Write(readback, TablePath, edited.Replace("InitialValue: True", "InitialValue: False"));
        using var success = RunVerify(handoff, readback, 0);
        Assert.True(success.RootElement.GetProperty("data").GetProperty("assets")[0].GetProperty("equal").GetBoolean());
        Write(readback, TablePath, edited);
        using var failure = RunVerify(handoff, readback, 1);
        Assert.Equal("fresh_omitted_tag_changed",
            Assert.Single(failure.RootElement.GetProperty("diagnostics").EnumerateArray()).GetProperty("code").GetString());
    }

    [Fact]
    public void ExistingTagChangeMustAgreeWithFreshTargetAndCannotClearAnInitialValue()
    {
        var export = _root.CreateSubdirectory("export").FullName;
        Write(export, TablePath, Table);
        var project = CreateProject(export);
        var source = Path.Combine(project, "source");
        Write(source, TablePath, Table.Replace("InitialValue: 17", "InitialValue: 23"));
        Write(export, TablePath, Table.Replace("InitialValue: 17", "InitialValue: 21"));
        var stale = EditorImportPlanSession.Read(new(project, export, Device, [])).Document;
        Assert.Equal("target_tag_changed", Assert.Single(Assert.Single(stale.Review.Assets!).Diagnostics).Code);

        Write(source, TablePath, Table.Replace("        InitialValue: 17", ""));
        var clear = EditorImportPlanSession.Read(new(project, export, Device, [])).Document;
        Assert.Equal("unsupported_tag_change", Assert.Single(Assert.Single(clear.Review.Assets!).Diagnostics).Code);
    }

    [Fact]
    public void NewTableHandoffContainsAllAuthoredRows()
    {
        var export = _root.CreateSubdirectory("export").FullName;
        var project = CreateProject(export);
        Write(Path.Combine(project, "source"), TablePath, Table);
        var path = Path.Combine(project, "bundle.json");
        var manifest = JsonNode.Parse(File.ReadAllText(path))!.AsObject();
        ((JsonArray)manifest["contents"]!["resources"]!).Add("source/" + TablePath);
        File.WriteAllText(path, manifest.ToJsonString());

        var review = EditorImportPlanSession.Read(new(project, export, Device, [])).Document;
        Assert.True(review.Review.CanApprove);
        Assert.Equal(VciImportScreenAction.Create, Assert.Single(review.Review.Assets!).Action);
        var handoff = Path.Combine(_root.FullName, "handoff");
        EditorImportPlanSession.Approve(review, new HashSet<string>(), handoff);
        var payload = File.ReadAllText(Path.Combine(handoff, "approved", TablePath));
        Assert.Contains("Keep:", payload);
        Assert.Contains("Omit:", payload);
        Assert.False(Directory.Exists(Path.Combine(handoff, "backup")));
    }

    [Theory]
    [InlineData("Connection", true)]
    [InlineData("Connection", false)]
    [InlineData("Address", true)]
    [InlineData("Address", false)]
    [InlineData("SymbolicAddress", true)]
    [InlineData("SymbolicAddress", false)]
    [InlineData("PlcTag", true)]
    [InlineData("PlcTag", false)]
    public void InternalTagBindingEmptinessSurvivesApprovalStagingAndReadback(string binding, bool expectedEmpty)
    {
        var export = _root.CreateSubdirectory("export").FullName;
        var fresh = _root.CreateSubdirectory("fresh").FullName;
        var original = Table.Replace("Keep:", "Connection:", StringComparison.Ordinal);
        string WithField(string value) => original.Replace("        DataType:", $"        {binding}: {value}\n        DataType:", StringComparison.Ordinal);
        var captured = expectedEmpty ? WithField("''") : original;
        Write(export, TablePath, captured);
        var project = CreateProject(export);
        string Edit(string source) => source.Replace("InitialValue: 17", "InitialValue: 23", StringComparison.Ordinal);
        Write(Path.Combine(project, "source"), TablePath, Edit(captured));
        var review = EditorImportPlanSession.Read(new(project, export, Device, [])).Document;
        var handoff = Path.Combine(_root.FullName, "handoff");
        EditorImportPlanSession.Approve(review, new HashSet<string> { TablePath }, handoff);
        var approved = Path.Combine(handoff, "approved", TablePath);
        var bytes = File.ReadAllBytes(approved);
        var stamp = Assert.Single(review.Review.Assets!).Edited;
        Assert.Equal(Assert.Single(stamp.Files).Sha256, VciImportFileHashes.Digest(bytes));
        var stage = _root.CreateSubdirectory("stage").FullName;
        EditorDirectImport.StageInput(handoff, Assert.Single(EditorDirectImport.Items(review.Review)), stage);
        DirectImportRequest.CheckSource(new DirectImportTarget { Kind = "tagTable", Name = "Probe" }, stage);
        Write(fresh, TablePath, Edit(expectedEmpty ? original : WithField("''")));
        using var success = RunVerify(handoff, fresh, 0);
        var native = "#Version: 2.0\n#DirectExport\nSimpleTags:\n  Connection:\n    ObjectType: HmiSimpleTag\n"
            + "    DataType: DInt\n    InitialValue: 23\n  Omit:\n    ObjectType: HmiSimpleTag\n"
            + "    DataType: Bool\n    InitialValue: True\n";
        foreach (var bad in new[]
        {
            Edit(WithField("PLC")), Edit(WithField("{}")),
            VciTagTableText.ToVciForm(native + binding + ": PLC\n", "Probe"),
            Edit(original) + "\nSimpleTags: {}\n",
            Edit(original).Replace("        DataType: DInt", "        DataType: DInt\n        Other: ''", StringComparison.Ordinal),
        })
        {
            Write(fresh, TablePath, bad);
            using var failure = RunVerify(handoff, fresh, 1);
        }
        Assert.Equal(bytes, File.ReadAllBytes(approved));
        Assert.Equal(captured, File.ReadAllText(Path.Combine(handoff, "backup", TablePath)));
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
