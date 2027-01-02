using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Editor;
using Deifinu.Core.Vci.ImportPlanning;
using Xunit;

namespace Deifinu.Tests.Cli;

public sealed partial class TiaVerifyCommandsTests : IDisposable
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
    [Trait("CliContract", "Process")]
    public void ApprovedPackageAcceptsASeparateIdenticalFreshExport()
    {
        var (handoff, fresh) = CreatePlan();
        Write(fresh, SourcePath, Screen);

        // Content and paths establish equality. Project identity is verified by the live session.
        using var report = TiaVerifyProcess.Handoff(handoff, fresh, expectedExit: 0);

        Assert.True(
            report
                .RootElement.GetProperty("data")
                .GetProperty("screens")[0]
                .GetProperty("equal")
                .GetBoolean()
        );
    }

    [Fact]
    public void DesktopComparisonReadsTheApprovedPlanAndFreshExportOnce()
    {
        var (handoff, fresh) = CreatePlan();
        Write(fresh, SourcePath, Screen);

        using var activity = new Activity("Desktop verification").Start();
        var comparison = EditorImportComparison.ReadHandoff(handoff, fresh);
        var pair = comparison.ReadScreen(SourcePath);
        Assert.Equal(Screen, pair.Expected?.Source);
        Assert.Equal(Screen, pair.Actual?.Source);
        Assert.Equal(
            ["deifinu.import.plan.read", "deifinu.import.plan.parse", "deifinu.import.plan.index", "deifinu.import.fresh.read"],
            activity.Events.Select(e => e.Name).Where(name => name.StartsWith("deifinu.import.", StringComparison.Ordinal))
        );
    }

    [Fact]
    [Trait("CliContract", "Process")]
    public void ACompanionAddedToAnApprovedPackageInvalidatesTheComparison()
    {
        var (handoff, fresh) = CreatePlan();
        Write(fresh, SourcePath, Screen);
        var extra =
            SourcePath[..^VciImportScreenStamp.ScreenSuffix.Length]
            + VciImportScreenStamp.EventSuffix;
        Write(Path.Combine(handoff, "approved"), extra, "export function Handler() {}\n");

        using var report = TiaVerifyProcess.Handoff(handoff, fresh, expectedExit: 1);

        var diagnostic = Assert.Single(
            report.RootElement.GetProperty("diagnostics").EnumerateArray()
        );
        Assert.Equal("tia_verify_failed", diagnostic.GetProperty("code").GetString());
        Assert.Contains(extra, diagnostic.GetProperty("message").GetString());
    }

    [Theory]
    [Trait("CliContract", "Process")]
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

        using var report = TiaVerifyProcess.Handoff(handoff, fresh, expectedExit: 1);

        var diagnostic = Assert.Single(report.RootElement.GetProperty("diagnostics").EnumerateArray());
        Assert.Equal("tia_verify_failed", diagnostic.GetProperty("code").GetString());
    }

    [Fact]
    [Trait("CliContract", "Process")]
    public void DuplicateFreshScreenNamesCannotSatisfyAnExactPath()
    {
        var (handoff, fresh) = CreatePlan();
        Write(fresh, SourcePath, Screen);
        Write(fresh, Device + "/Screens/Other/Test.screen.hmi.yml", Screen);

        using var report = TiaVerifyProcess.Handoff(handoff, fresh, expectedExit: 1);

        var diagnostic = Assert.Single(
            report.RootElement.GetProperty("diagnostics").EnumerateArray()
        );
        Assert.Equal("fresh_screen_ambiguous", diagnostic.GetProperty("code").GetString());
        Assert.Equal(SourcePath, diagnostic.GetProperty("sourcePath").GetString());
    }

    [Theory]
    [Trait("CliContract", "Process")]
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

        using var report = TiaVerifyProcess.Handoff(handoff, fresh, expectedExit: 1);

        var diagnostic = Assert.Single(report.RootElement.GetProperty("diagnostics").EnumerateArray());
        Assert.Equal("tia_verify_failed", diagnostic.GetProperty("code").GetString());
        Assert.Equal(before, Snapshot());

        string[] Snapshot() => Directory.EnumerateFiles(_root.FullName, "*", SearchOption.AllDirectories)
            .Order().Select(file => file + VciImportFileHashes.Digest(File.ReadAllBytes(file))).ToArray();
    }

    [Fact]
    [Trait("CliContract", "Process")]
    public void DirectVerificationReportsDifferencesFromAReadOnlyPair()
    {
        var expected = Write(_root.FullName, "expected/Test.screen.hmi.yml", Screen);
        var changed = Screen.Replace("Width: 90", "Width: 95", StringComparison.Ordinal);
        var actual = Write(_root.FullName, "actual/Test.screen.hmi.yml", changed);

        using var report = TiaVerifyProcess.Screens(expected, actual, expectedExit: 1);

        Assert.NotEmpty(report.RootElement.GetProperty("diagnostics").EnumerateArray());
        Assert.Equal(Screen, File.ReadAllText(expected));
        Assert.Equal(changed, File.ReadAllText(actual));
    }

    [Fact]
    [Trait("CliContract", "Process")]
    public void RepeatedJsonPropertyCannotConcealAnInvalidCollection()
    {
        var (handoff, fresh) = CreatePlan();
        Write(fresh, SourcePath, Screen);
        var path = Path.Combine(handoff, "plan.json");
        var json = File.ReadAllText(path);
        File.WriteAllText(path, json.Insert(1, "\"screens\":[null],"));

        using var report = TiaVerifyProcess.Handoff(handoff, fresh, expectedExit: 1);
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
    [Trait("CliContract", "Process")]
    public async Task CachedComparisonRejectsReplacedPlanAndPackageEvenWithTheSameDeclaredId()
    {
        var (handoff, fresh) = CreatePlan();
        Write(fresh, SourcePath, Screen);
        var path = Path.Combine(handoff, "plan.json");
        var bytes = File.ReadAllBytes(path);
        var originalDigest = VciImportFileHashes.Digest(bytes);
        var original = EditorImportComparison.ReadHandoff(handoff, fresh, originalDigest);
        Assert.Equal(Screen, original.ReadScreen(SourcePath).Expected?.Source);
        var receipt = new EditorImportApprovalReceipt(original.PlanId, originalDigest);
        var wrongId = receipt with { PlanId = new string('0', 64) };
        var mismatch = await Assert.ThrowsAsync<InvalidDataException>(() =>
            EditorImportComparison.DirectHandoff.PreflightAsync(handoff, wrongId,
                (_, _) => throw new InvalidOperationException("The comparator must not run for a different plan.")));
        Assert.Equal("The selected handoff is not the approved import plan.", mismatch.Message);
        var direct = await EditorImportComparison.DirectHandoff.PreflightAsync(handoff, receipt, CheckScreen);
        Assert.Equal(Screen, direct.ReadExport(fresh).ReadScreen(SourcePath).Actual?.Source);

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
        Assert.Equal(error.Message, Assert.Throws<InvalidDataException>(() => direct.ReadExport(fresh)).Message);
        var stale = await Assert.ThrowsAsync<InvalidDataException>(() => direct.RecheckAsync(handoff, SourcePath));
        Assert.Equal(error.Message, stale.Message);

        var manuallySelected = EditorImportComparison.ReadHandoff(handoff, fresh);
        Assert.Equal(original.PlanId, manuallySelected.PlanId);
        Assert.Equal(replacement, manuallySelected.ReadScreen(SourcePath).Expected?.Source);
        Write(fresh, SourcePath, replacement);
        var updated = receipt with { PlanDigest = VciImportFileHashes.Digest(File.ReadAllBytes(path)) };
        var next = await EditorImportComparison.DirectHandoff.PreflightAsync(handoff, updated, CheckScreen);
        var pair = next.ReadExport(fresh).ReadScreen(SourcePath);
        Assert.Equal(replacement, pair.Expected?.Source);
        Assert.Equal(replacement, pair.Actual?.Source);
        using var verified = TiaVerifyProcess.Handoff(handoff, fresh, expectedExit: 0);
        Assert.Equal(original.PlanId, verified.RootElement.GetProperty("hash").GetString());

        static Task CheckScreen(string name, EditorImportVerificationFiles files)
        {
            Assert.Equal("Test", name);
            Assert.Equal("Test", files.SourceStem);
            return Task.CompletedTask;
        }
    }

    [Fact]
    public async Task ADirectRunRereadsFreshFilesAndReleasesHandlesEvenOnFailure()
    {
        var (handoff, fresh) = CreatePlan();
        var planPath = Path.Combine(handoff, "plan.json");
        var bytes = File.ReadAllBytes(planPath);
        using var plan = JsonDocument.Parse(bytes);
        var receipt = new EditorImportApprovalReceipt(
            plan.RootElement.GetProperty("planId").GetString()!, VciImportFileHashes.Digest(bytes)
        );
        var direct = await EditorImportComparison.DirectHandoff.PreflightAsync(handoff, receipt, (_, _) => Task.CompletedTask);
        await Assert.ThrowsAsync<InvalidDataException>(() => direct.RecheckAsync(handoff, SourcePath.ToLowerInvariant()));
        Assert.Throws<InvalidDataException>(() => direct.ReadExport(Path.Combine(handoff, "approved")));

        var file = Write(fresh, SourcePath, Screen);
        var other = Write(fresh, Device + "/Screens/Other/Test.screen.hmi.yml", Screen);
        var ambiguous = direct.ReadExport(fresh).ReadScreen(SourcePath);
        Assert.Equal("fresh_screen_ambiguous", Assert.Single(ambiguous.Diagnostics).Code);
        File.Delete(other);
        var first = direct.ReadExport(fresh);
        var changed = Screen.Replace("Width: 90", "Width: 95", StringComparison.Ordinal);
        File.WriteAllText(file, changed);
        var second = direct.ReadExport(fresh);
        Assert.Equal(Screen, first.ReadScreen(SourcePath).Actual?.Source);
        var latest = second.ReadScreen(SourcePath);
        Assert.Equal(changed, latest.Actual?.Source);
        Assert.Empty(latest.Diagnostics);
        Assert.Single(ambiguous.Diagnostics);

        var approved = Path.Combine(handoff, "approved", SourcePath);
        File.AppendAllText(approved, "\n# changed");
        await Assert.ThrowsAsync<InvalidDataException>(() => direct.RecheckAsync(handoff, SourcePath));
        foreach (var path in new[] { file, approved, planPath })
        {
            using var exclusive = File.Open(path, FileMode.Open, FileAccess.ReadWrite, FileShare.None);
        }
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

    public void Dispose() => _root.Delete(recursive: true);
}

internal static class TiaVerifyProcess
{
    internal static JsonDocument Handoff(string handoff, string fresh, int expectedExit) =>
        Run(handoff, "--target-export", fresh, expectedExit);

    internal static JsonDocument Screens(string expected, string actual, int expectedExit) =>
        Run(expected, "--actual", actual, expectedExit);

    private static JsonDocument Run(string source, string option, string comparison, int expectedExit)
    {
        var result = CliProcess.Run("tia", "verify", source, option, comparison);
        Assert.True(
            result.ExitCode == expectedExit,
            $"Expected exit {expectedExit}, got {result.ExitCode}.\n{result.Output}\n{result.Error}"
        );
        Assert.Empty(result.Error);
        return JsonDocument.Parse(result.Output);
    }
}
