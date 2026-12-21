using Deifinu.Core.Editor;
using Deifinu.Core.Vci.ImportPlanning;
using Deifinu.Worker.Dispatch;
using Xunit;

namespace Deifinu.Tests.Core;

public sealed class EditorDirectImportTests
{
    [Fact]
    public void DirectRoutesUseExactGroupAndOrder()
    {
        const string device = "PC station/DF_RT";
        var rootScript = Asset("script", "Logic", $"{device}/Scripts/Logic.hmi.yml", replace: true);
        var groupedTags = Asset("tags", "Local", $"{device}/HMI tags/Group/Local.hmi.yml");
        var edited = new VciImportScreenStamp(
            "Home", $"{device}/Screens/New/Home.screen.hmi.yml", new("edited")
        );
        var screen = new VciImportScreenPlan(edited, null, null, false, VciImportScreenAction.Create, [], []);
        var plan = new VciImportPlan(1, "id", "project", "target", device, [screen], [], [rootScript, groupedTags]);

        var items = EditorDirectImport.Items(plan);

        Assert.Equal(["tagTable", "script", "screen"], items.Select(item => item.Kind));
        Assert.Equal(["Group"], items[0].Group);
        Assert.True(items[1].Replace);
        Assert.Equal(["New"], items[2].Group);
        EditorDirectImport.ValidateRoutes(items);

        Assert.Throws<InvalidDataException>(() =>
            EditorDirectImport.ValidateRoutes([items[2] with { Replace = true }]));
        Assert.Throws<InvalidDataException>(() =>
            EditorDirectImport.ValidateRoutes([items[0] with { Group = ["Group", "Nested"] }]));
    }

    [Fact]
    public void TagStagingUnwrapsOnlyTheApprovedRows()
    {
        const string path = "PC station/DF_RT/HMI tags/Local.hmi.yml";
        const string package = """
            #Version: 2.0
            TagTables:
              Local:
                ObjectType: TagTable
                SimpleTags:
                  Start:
                    ObjectType: HmiSimpleTag
                    DataType: Bool
                    StartValue: True
            """;
        var root = Path.Combine(Path.GetTempPath(), $"deifinu-direct-test-{Guid.NewGuid():N}");
        Directory.CreateDirectory(root);
        try
        {
            var approved = Path.Combine(root, "approved", path);
            Directory.CreateDirectory(Path.GetDirectoryName(approved)!);
            File.WriteAllText(approved, package);
            var input = Directory.CreateDirectory(Path.Combine(root, "input")).FullName;
            var digest = VciImportFileHashes.Digest(File.ReadAllBytes(approved));
            var item = new EditorDirectImportItem("tagTable", "Local", [], false, path, [new(path, digest)]);

            EditorDirectImport.StageInput(root, item, input);

            var file = Assert.Single(Directory.GetFiles(input));
            Assert.Equal("Local.hmi.yml", Path.GetFileName(file));
            var staged = File.ReadAllText(file);
            Assert.StartsWith("#Version: 2.0\n#DirectExport\n\nSimpleTags:", staged, StringComparison.Ordinal);
            Assert.Contains("StartValue: True", staged, StringComparison.Ordinal);
            Assert.DoesNotContain("TagTables:", staged, StringComparison.Ordinal);
            DirectImportRequest.CheckSource(new DirectImportTarget { Kind = "tagTable", Name = "Local" }, input);

            File.AppendAllText(approved, "\n# A change after approval");
            Assert.Throws<InvalidDataException>(() => EditorDirectImport.StageInput(root, item, input));
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    private static VciImportAssetPlan Asset(string kind, string name, string path, bool replace = false)
    {
        var stamp = new VciImportAssetStamp(kind, name, path, [new(path, "hash")]);
        return new(stamp, null, replace ? stamp : null, false, VciImportScreenAction.Create, [], []);
    }
}
