using Deifinu.Core.Vci;
using Deifinu.Core.Vci.ImportPlanning;
using Xunit;

namespace Deifinu.Tests.Core;

public sealed class VciImportPlannerTests
{
    private const string Device = "Station/Panel";
    private const string TargetIdentity = "TIA project or fresh device export";
    private const string ProjectIdentity = "Editable project";
    private static readonly string FirstHash = VciImportFileHashes.Digest([1]);
    private static readonly string SecondHash = VciImportFileHashes.Digest([2]);
    private static readonly string ThirdHash = VciImportFileHashes.Digest([3]);

    [Fact]
    public void NewScreenInACompleteEmptyTargetCanBeCreated()
    {
        var edited = Screen("Home", FirstHash);
        var plan = Plan([new(edited)], []);

        Assert.True(plan.CanApprove);
        var row = Assert.Single(plan.Screens);
        Assert.Equal(VciImportScreenAction.Create, row.Action);
        Assert.Null(row.Baseline);
        Assert.Null(row.Target);
        Assert.Equal(4, row.Edited.PackageFiles().Count(file => file.Sha256 is null));
    }

    [Fact]
    public void BlocksNestedGroupsEvenForANewScreen()
    {
        var edited = Screen("Home", FirstHash) with { HasNestedGroups = true };
        var plan = Plan([new(edited)], []);

        Assert.False(plan.CanApprove);
        Assert.Equal("screen_nested_groups", Code(plan));
    }

    [Fact]
    public void ExistingScreenRequiresAnExactPerScreenReplacementChoice()
    {
        var baseline = Screen("Home", FirstHash);
        var other = Screen("Overview", FirstHash);
        var edited = baseline with { Files = new(SecondHash) };
        var editedOther = other with { Files = new(ThirdHash) };
        VciImportCandidate[] candidates = [new(edited, baseline), new(editedOther, other)];

        var noSelection = Plan(candidates, [baseline, other]);
        var partial = Plan(candidates, [baseline, other], [baseline.SourcePath]);
        var complete = Plan(candidates, [baseline, other], [baseline.SourcePath, other.SourcePath]);

        Assert.False(noSelection.CanApprove);
        Assert.All(noSelection.Screens, row =>
            Assert.Equal("screen_replace_required", Assert.Single(row.Diagnostics).Code)
        );
        Assert.False(partial.CanApprove);
        Assert.Equal(VciImportScreenAction.Replace, partial.Screens[0].Action);
        Assert.Equal(VciImportScreenAction.Blocked, partial.Screens[1].Action);
        Assert.True(complete.CanApprove);
        Assert.NotEqual(noSelection.PlanId, complete.PlanId);
        Assert.NotEqual(partial.PlanId, complete.PlanId);
        Assert.All(complete.Screens, row =>
            Assert.Equal(VciImportScreenAction.Replace, row.Action)
        );
    }

    [Fact]
    public void DetectsCompanionPresenceAndContentDriftBeforeReplacing()
    {
        var baseline = Screen("Home", FirstHash) with
        {
            Files = new(FirstHash, TextLibrary: SecondHash),
        };
        var edited = baseline with { Files = baseline.Files with { Screen = SecondHash } };
        var target = baseline with { Files = new(FirstHash, EventModule: ThirdHash) };

        var current = Plan([new(edited, baseline)], [baseline], [edited.SourcePath]);
        var stale = Plan([new(edited, baseline)], [target], [edited.SourcePath]);

        Assert.True(current.CanApprove);
        Assert.False(stale.CanApprove);
        Assert.NotEqual(current.PlanId, stale.PlanId);
        var row = Assert.Single(stale.Screens);
        Assert.Equal("target_screen_changed", Assert.Single(row.Diagnostics).Code);
        Assert.Equal(
            [
                "Station/Panel/Screens/Home.screen.TextLibrary.hmi.yml",
                "Station/Panel/Screens/Home.screen.VirtualEventModule.hmi.js",
            ],
            row.ChangedTargetFiles
        );
    }

    [Fact]
    public void ReplacementRequestCannotAdoptAnotherScreenWithoutBaseline()
    {
        var edited = Screen("Home", SecondHash);
        var target = Screen("Home", FirstHash);
        var plan = Plan([new(edited)], [target], [edited.SourcePath]);

        Assert.False(plan.CanApprove);
        Assert.Equal("target_missing_baseline", Code(plan));
    }

    [Fact]
    public void MovingOrDeletingACapturedScreenAtTheTargetBlocksReplacement()
    {
        var baseline = Screen("Home", FirstHash);
        var edited = baseline with { Files = new(SecondHash) };
        var moved = Screen("Home", FirstHash, group: "Area2");

        Assert.Equal(
            "target_screen_collision",
            Code(Plan([new(edited, baseline)], [moved], [edited.SourcePath]))
        );
        Assert.Equal(
            "target_screen_missing",
            Code(Plan([new(edited, baseline)], [], [edited.SourcePath]))
        );
        Assert.Equal(
            "screen_identity_changed",
            Code(Plan([new(moved, baseline)], [moved], [moved.SourcePath]))
        );
    }

    [Fact]
    public void DuplicateTargetNamesInDifferentGroupsBlockEvenWhenOnePathMatches()
    {
        var baseline = Screen("Home", FirstHash);
        var edited = baseline with { Files = new(SecondHash) };
        var other = Screen("home", ThirdHash, group: "Other");

        Assert.Equal(
            "target_name_ambiguous",
            Code(Plan([new(edited, baseline)], [baseline, other], [edited.SourcePath]))
        );
    }

    [Fact]
    public void KnownContentMissingFromVciBlocksEvenAnExplicitReplacement()
    {
        var baseline = Screen("Home", FirstHash);
        var edited = baseline with { Files = new(SecondHash) };
        var target = baseline with { HasKnownUnexportedContent = true };
        var plan = Plan([new(edited, baseline)], [target], [edited.SourcePath]);

        Assert.False(plan.CanApprove);
        Assert.Equal("screen_content_not_exported", Code(plan));
    }

    [Fact]
    public void IdentityIgnoresListOrderAndHexCaseButBindsOtherTargetVersions()
    {
        var edited = Screen("Home", FirstHash);
        var another = Screen("Setup", FirstHash);
        var target = Screen("Status", SecondHash);
        var otherTarget = Screen("Alerts", ThirdHash);
        var expected = Plan([new(edited), new(another)], [target, otherTarget]);
        var reversed = Plan(
            [new(another), new(edited with { Files = new(FirstHash.ToUpperInvariant()) })],
            [otherTarget with { Files = new(ThirdHash.ToUpperInvariant()) }, target]
        );
        var changed = Plan(
            [new(edited), new(another)],
            [otherTarget, target with { Files = new(ThirdHash) }]
        );

        Assert.True(expected.CanApprove);
        Assert.Equal(expected.PlanId, reversed.PlanId);
        Assert.NotEqual(expected.PlanId, changed.PlanId);
    }

    [Theory]
    [InlineData("Station/Panel/Screens/../Home.screen.hmi.yml")]
    [InlineData("Station/Panel/Screens/CON/Home.screen.hmi.yml")]
    [InlineData("Station/Other/Screens/Home.screen.hmi.yml")]
    [InlineData("Station/Panel/Screens/copy.screen.hmi.yml")]
    public void InvalidTargetPathsMakeTheCompleteSnapshotUntrustworthy(string path)
    {
        var plan = Plan(
            [new(Screen("Overview", FirstHash))],
            [Screen("Home", SecondHash) with { SourcePath = path }]
        );

        Assert.False(plan.CanApprove);
        Assert.Equal("invalid_target_snapshot", Assert.Single(plan.Diagnostics).Code);
    }

    [Fact]
    public void TrailingSpaceIsNotAValidScreenFileStem()
    {
        var plan = Plan([new(Screen("Home ", FirstHash))], []);

        Assert.False(plan.CanApprove);
        Assert.Equal("invalid_candidate_package", Code(plan));
    }

    [Fact]
    public void RootWorkspaceScreensAreSupportedAndCaseChangedSelectionsAreNot()
    {
        var baseline = Screen("Home", FirstHash) with
        {
            SourcePath = "Screens/Home.screen.hmi.yml",
        };
        var edited = baseline with { Files = new(SecondHash) };
        var target = new VciImportTarget(TargetIdentity, ".", [baseline]);
        var wrong = VciImportPlanner.Plan(
            ProjectIdentity,
            [new(edited, baseline)],
            target,
            ["Screens/home.screen.hmi.yml"]
        );
        var right = VciImportPlanner.Plan(
            ProjectIdentity,
            [new(edited, baseline)],
            target,
            [edited.SourcePath]
        );

        Assert.False(wrong.CanApprove);
        Assert.Equal("invalid_replace_selection", Assert.Single(wrong.Diagnostics).Code);
        Assert.True(right.CanApprove);
    }

    [Fact]
    public void ExportStampsUseExactPackageBytesAndPreserveCompanionAbsence()
    {
        using var root = new ExportDirectory();
        root.Write(
            Device + "/Screens/Home.screen.hmi.yml",
            "#Version: 2.0\nScreens:\n  Home:\n    ObjectType: HmiScreen\n"
        );
        root.Write(
            Device + "/Screens/Home.screen.VirtualEventModule.hmi.js",
            "export function Go() {}\n"
        );
        var export = VciWorkspaceReader.Read(root.Path);
        var package = Assert.Single(export.Screens);
        var stamp = VciImportScreenStamp.FromExport(package);

        Assert.Equal("Home", stamp.Name);
        Assert.Equal(package.Screen.Path, stamp.SourcePath);
        Assert.Equal(VciImportFileHashes.Digest(package.Screen.Content.Span), stamp.Files.Screen);
        Assert.NotNull(package.EventModule);
        Assert.Equal(
            VciImportFileHashes.Digest(package.EventModule.Content.Span),
            stamp.Files.EventModule
        );
        Assert.Null(stamp.Files.TextLibrary);
        Assert.Null(stamp.Files.FontLibrary);
        Assert.Null(stamp.Files.TriggerModule);
    }

    [Fact]
    public void DetectsTheResponsiveGridEvenInANestedGroup()
    {
        using var root = new ExportDirectory();
        root.Write(
            Device + "/Screens/Home.screen.hmi.yml",
            """
            #Version: 2.0
            Screens:
              Home:
                ObjectType: HmiScreen
                Layers:
                  Layer_0:
                    ObjectType: HmiLayerPart
                    Items:
                      Parent:
                        ObjectType: HmiGroup
                        Items:
                          Responsive:
                            ObjectType: HmiGridContainer
                            Width: 320
                            Height: 240
            """
        );

        var package = Assert.Single(VciWorkspaceReader.Read(root.Path).Screens);
        Assert.True(VciImportScreenStamp.FromExport(package).HasKnownUnexportedContent);
    }

    private static VciImportScreenStamp Screen(string name, string hash, string? group = null) =>
        new(
            name,
            $"{Device}/Screens/{(group is null ? "" : group + "/")}{name}.screen.hmi.yml",
            new(hash)
        );

    private static VciImportPlan Plan(
        IReadOnlyList<VciImportCandidate> candidates,
        IReadOnlyList<VciImportScreenStamp> target,
        IReadOnlyCollection<string>? replacePaths = null
    ) =>
        VciImportPlanner.Plan(
            ProjectIdentity,
            candidates,
            new(TargetIdentity, Device, target),
            replacePaths
        );

    private static string Code(VciImportPlan plan) =>
        Assert.Single(Assert.Single(plan.Screens).Diagnostics).Code;

    private sealed class ExportDirectory : IDisposable
    {
        private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory(
            "deifinu-import-plan-"
        );

        public string Path => _root.FullName;

        public void Write(string relative, string data)
        {
            var path = System.IO.Path.Combine(Path, relative);
            Directory.CreateDirectory(System.IO.Path.GetDirectoryName(path)!);
            File.WriteAllText(path, data);
        }

        public void Dispose() => _root.Delete(recursive: true);
    }
}
