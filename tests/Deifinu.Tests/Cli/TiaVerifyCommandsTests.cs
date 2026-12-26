using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Deifinu.Cli;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Editor;
using Deifinu.Core.Vci.ImportPlanning;
using Xunit;

namespace Deifinu.Tests.Cli;

public sealed class TiaVerifyCommandsTests : IDisposable
{
    private const string SourcePath = "PC station/DF_RT/Screens/Test.screen.hmi.yml";
    private const string Device = "PC station/DF_RT";
    private const string Screen = """
        #Version: 2.0
        Screens:
          Test:
            ObjectType: HmiScreen
            Width: 320
            Height: 240
            Layers:
              Layer_0:
                ObjectType: HmiLayerPart
                Items:
                  Button:
                    ObjectType: HmiButton
                    Width: 90
                    Height: 30
        """;

    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("deifinu-tia-verify-");

    [Fact]
    public void ApprovedPackageAcceptsASeparateIdenticalFreshExport()
    {
        var (handoff, fresh) = CreatePlan();
        Write(fresh, SourcePath, Screen);

        using var report = Run(new(handoff, TargetExport: fresh), expectedExit: 0);

        Assert.True(
            report
                .RootElement.GetProperty("data")
                .GetProperty("screens")[0]
                .GetProperty("equal")
                .GetBoolean()
        );
    }

    [Fact]
    public void ACompanionAddedToAnApprovedPackageInvalidatesTheComparison()
    {
        var (handoff, fresh) = CreatePlan();
        Write(fresh, SourcePath, Screen);
        var extra =
            SourcePath[..^VciImportScreenStamp.ScreenSuffix.Length]
            + VciImportScreenStamp.EventSuffix;
        Write(Path.Combine(handoff, "approved"), extra, "export function Handler() {}\n");

        using var report = Run(new(handoff, TargetExport: fresh), expectedExit: 1);

        var diagnostic = Assert.Single(
            report.RootElement.GetProperty("diagnostics").EnumerateArray()
        );
        Assert.Equal("tia_verify_failed", diagnostic.GetProperty("code").GetString());
        Assert.Contains(extra, diagnostic.GetProperty("message").GetString());
    }

    [Theory]
    [InlineData("screens")]
    [InlineData("assets")]
    public void NullHandoffRowReportsStructuredFailure(string collection)
    {
        var (handoff, fresh) = CreatePlan();
        Write(fresh, SourcePath, Screen);
        var path = Path.Combine(handoff, "plan.json");
        var plan = JsonNode.Parse(File.ReadAllText(path))!;
        plan[collection] ??= new JsonArray();
        plan[collection]!.AsArray().Add((JsonNode?)null);
        File.WriteAllText(path, plan.ToJsonString());

        using var report = Run(new(handoff, TargetExport: fresh), expectedExit: 1);

        var diagnostic = Assert.Single(report.RootElement.GetProperty("diagnostics").EnumerateArray());
        Assert.Equal("tia_verify_failed", diagnostic.GetProperty("code").GetString());
    }

    [Fact]
    public void DuplicateFreshScreenNamesCannotSatisfyAnExactPath()
    {
        var (handoff, fresh) = CreatePlan();
        Write(fresh, SourcePath, Screen);
        Write(fresh, Device + "/Screens/Other/Test.screen.hmi.yml", Screen);

        using var report = Run(new(handoff, TargetExport: fresh), expectedExit: 1);

        var diagnostic = Assert.Single(
            report.RootElement.GetProperty("diagnostics").EnumerateArray()
        );
        Assert.Equal("fresh_screen_ambiguous", diagnostic.GetProperty("code").GetString());
        Assert.Equal(SourcePath, diagnostic.GetProperty("sourcePath").GetString());
    }

    [Theory]
    [InlineData("empty")]
    [InlineData("null collection")]
    [InlineData("duplicate")]
    [InlineData("missing stamp")]
    [InlineData("missing hashes")]
    [InlineData("missing source path")]
    [InlineData("unexported content")]
    [InlineData("nested groups")]
    [InlineData("invalid digest")]
    [InlineData("invalid action")]
    [InlineData("missing changes")]
    [InlineData("unresolved changes")]
    [InlineData("null diagnostics")]
    [InlineData("missing target")]
    public void InvalidHandoffFailsBeforeReadingPackagesAndLeavesFilesUntouched(string mutation)
    {
        var (handoff, fresh) = CreatePlan();
        Write(fresh, SourcePath, Screen);
        var path = Path.Combine(handoff, "plan.json");
        var plan = JsonNode.Parse(File.ReadAllText(path))!;
        var screens = plan["screens"]!.AsArray();
        var row = screens[0]!;
        switch (mutation)
        {
            case "empty": screens.Clear(); break;
            case "null collection": plan["screens"] = null; break;
            case "duplicate": screens.Add(row.DeepClone()); break;
            case "missing stamp": row["edited"] = null; break;
            case "missing hashes": row["edited"]!["files"] = null; break;
            case "missing source path": row["edited"]!["sourcePath"] = null; break;
            case "unexported content": row["edited"]!["hasKnownUnexportedContent"] = true; break;
            case "nested groups": row["edited"]!["hasNestedGroups"] = true; break;
            case "invalid digest": row["edited"]!["files"]!["screen"] = "bad"; break;
            case "invalid action": row["action"] = "replace"; break;
            case "missing changes": row["changedTargetFiles"] = null; break;
            case "unresolved changes": row["changedTargetFiles"] = new JsonArray(SourcePath); break;
            case "null diagnostics": row["diagnostics"] = null; break;
            case "missing target": plan["targetIdentity"] = ""; break;
            default: throw new ArgumentOutOfRangeException(nameof(mutation));
        }
        File.WriteAllText(path, plan.ToJsonString());
        var before = Snapshot();

        using var report = Run(new(handoff, TargetExport: fresh), expectedExit: 1);

        var diagnostic = Assert.Single(report.RootElement.GetProperty("diagnostics").EnumerateArray());
        Assert.Equal("tia_verify_failed", diagnostic.GetProperty("code").GetString());
        Assert.Equal(before, Snapshot());

        string[] Snapshot() => Directory.EnumerateFiles(_root.FullName, "*", SearchOption.AllDirectories)
            .Order().Select(file => file + VciImportFileHashes.Digest(File.ReadAllBytes(file))).ToArray();
    }

    [Fact]
    public void DirectVerificationReportsDifferencesFromAReadOnlyPair()
    {
        var expected = Write(_root.FullName, "expected/Test.screen.hmi.yml", Screen);
        var changed = Screen.Replace("Width: 90", "Width: 95", StringComparison.Ordinal);
        var actual = Write(_root.FullName, "actual/Test.screen.hmi.yml", changed);

        using var report = Run(new(expected, Actual: actual), expectedExit: 1);

        Assert.NotEmpty(report.RootElement.GetProperty("diagnostics").EnumerateArray());
        Assert.Equal(Screen, File.ReadAllText(expected));
        Assert.Equal(changed, File.ReadAllText(actual));
    }

    [Fact]
    public void RepeatedJsonPropertyCannotConcealAnInvalidCollection()
    {
        var (handoff, fresh) = CreatePlan();
        Write(fresh, SourcePath, Screen);
        var path = Path.Combine(handoff, "plan.json");
        var json = File.ReadAllText(path);
        File.WriteAllText(path, json.Insert(1, "\"screens\":[null],"));

        using var report = Run(new(handoff, TargetExport: fresh), expectedExit: 1);
        var diagnostic = Assert.Single(report.RootElement.GetProperty("diagnostics").EnumerateArray());
        Assert.Equal("tia_verify_failed", diagnostic.GetProperty("code").GetString());
    }

    [Fact]
    public void PreparedComparisonDistinguishesAMissingScreenAndScopesReadsToApprovedRows()
    {
        var (handoff, fresh) = CreatePlan();
        const string otherPath = Device + "/Screens/Other.screen.hmi.yml";
        Write(fresh, otherPath, Screen.Replace("  Test:", "  Other:", StringComparison.Ordinal));

        var comparison = EditorImportComparison.ReadHandoff(handoff, fresh);

        Assert.Equal(SourcePath, Assert.Single(comparison.Screens).SourcePath);
        Assert.Throws<InvalidDataException>(() => comparison.ReadScreen(otherPath));
        var pair = comparison.ReadScreen(SourcePath);
        Assert.True(pair.CanCompare);
        Assert.Equal(Screen, pair.Expected?.Source);
        Assert.Null(pair.Actual);
        Assert.Empty(pair.Diagnostics);
    }

    [Fact]
    public void CachedComparisonRejectsReplacedPlanAndPackageEvenWithTheSameDeclaredId()
    {
        var (handoff, fresh) = CreatePlan();
        Write(fresh, SourcePath, Screen);
        var path = Path.Combine(handoff, "plan.json");
        var bytes = File.ReadAllBytes(path);
        var originalDigest = VciImportFileHashes.Digest(bytes);
        var original = EditorImportComparison.ReadHandoff(handoff, fresh, originalDigest);
        Assert.Equal(Screen, original.ReadScreen(SourcePath).Expected?.Source);

        var replacement = Screen.Replace("Width: 90", "Width: 95", StringComparison.Ordinal);
        var plan = JsonNode.Parse(bytes)!;
        plan["screens"]![0]!["edited"]!["files"]!["screen"] = VciImportFileHashes.Digest(
            Encoding.UTF8.GetBytes(replacement)
        );
        File.WriteAllText(path, plan.ToJsonString());
        Write(Path.Combine(handoff, "approved"), SourcePath, replacement);

        var error = Assert.Throws<InvalidDataException>(() =>
            EditorImportComparison.ReadHandoff(handoff, fresh, originalDigest)
        );
        Assert.Contains("The selected approved import plan has changed", error.Message);

        var manuallySelected = EditorImportComparison.ReadHandoff(handoff, fresh);
        Assert.Equal(original.PlanId, manuallySelected.PlanId);
        Assert.Equal(replacement, manuallySelected.ReadScreen(SourcePath).Expected?.Source);
    }

    [Fact]
    public void PreparedComparisonRejectsAChangedPackageWhenReadingASelectedScreen()
    {
        var (handoff, fresh) = CreatePlan();
        Write(fresh, SourcePath, Screen);
        var comparison = EditorImportComparison.ReadHandoff(handoff, fresh);
        Write(Path.Combine(handoff, "approved"), SourcePath, Screen + "\n# changed");

        var error = Assert.Throws<InvalidDataException>(() => comparison.ReadScreen(SourcePath));
        Assert.Contains("The approved package changed", error.Message);
    }

    private (string Handoff, string Fresh) CreatePlan()
    {
        var handoff = _root.CreateSubdirectory("handoff").FullName;
        var fresh = _root.CreateSubdirectory("fresh").FullName;
        var stamp = new VciImportScreenStamp(
            "Test",
            SourcePath,
            new(VciImportFileHashes.Digest(Encoding.UTF8.GetBytes(Screen)))
        );
        var plan = VciImportPlanner.Plan(
            "test-project",
            [new(stamp)],
            new("test-target", Device, [])
        );
        Assert.True(plan.CanApprove);
        Write(handoff, "plan.json", ProtocolJson.Serialize(plan));
        Write(Path.Combine(handoff, "approved"), SourcePath, Screen);
        return (handoff, fresh);
    }

    private static string Write(string root, string relative, string data)
    {
        var path = Path.Combine(root, relative);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllText(path, data);
        return path;
    }

    private static JsonDocument Run(TiaVerifyOptions options, int expectedExit)
    {
        using var output = new StringWriter();
        var exit = new TiaVerifyCommands(output).Run(options);
        Assert.True(exit == expectedExit, output.ToString());
        return JsonDocument.Parse(output.ToString());
    }

    public void Dispose() => _root.Delete(recursive: true);
}
