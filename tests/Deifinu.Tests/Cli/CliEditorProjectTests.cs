using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Deifinu.Cli;
using Deifinu.Core.Editor;
using Deifinu.Core.Faceplates;
using Deifinu.Core.Hosting;
using Deifinu.Core.Rdf;
using Deifinu.Core.Vci;
using Deifinu.Core.Vci.ImportPlanning;
using Deifinu.Tests.Core;
using Xunit;
using YamlDotNet.RepresentationModel;

namespace Deifinu.Tests.Cli;

public sealed partial class CliEditorProjectTests : IDisposable
{
    private const string SourcePath = "Station/Panel/Screens/Test.screen.hmi.yml";
    private const string Source = """
        #Version: 2.0
        Screens:
          Test:
            ObjectType: HmiScreen
            Width: 320
            Height: 240
            Layers:
              Layer_0:
                ObjectType: HmiLayerPart
                Layer: 0
                Items:
                  Start:
                    ObjectType: HmiButton
                    Left: 12 # Original position
                    Top: 20
                    Width: 100
                    Height: 40
                    Text: Start
        """;
    private const string Operations = """
        {"screen":"Test","operations":[{"op":"moveItem","item":"Start","left":40}]}
        """;
    private const string PropertyScript = """
        {"screen":"Test","operations":[{"op":"setPropertyScript","item":"Start","property":"BackColor",
          "script":"return 0xFFAABBCC;"}]}
        """;

    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory(
        "deifinu-editor-project-"
    );
    private readonly ScriptedWorkerFactory _workers = new(FakeWorkerBehavior.Real);

    private async Task<string> InspectHash(string project, string screen = "Test")
    {
        using var inspected = await Run(0, "project inspect", "project", "inspect", project, "--screen", screen);
        return Assert.Single(inspected.RootElement.GetProperty("data").GetProperty("screens").EnumerateArray())
            .GetProperty("hash").GetString()!;
    }

    private static string AddCompanion(string project, string suffix, string text, string source = SourcePath)
    {
        var path = "source/" + source[..^".screen.hmi.yml".Length] + suffix;
        var file = Path.Combine(project, path);
        File.WriteAllText(file, text, new UTF8Encoding(true));
        var manifest = Path.Combine(project, "bundle.json");
        var document = JsonNode.Parse(File.ReadAllBytes(manifest))!;
        document["contents"]!["sources"]!.AsArray().Add(path);
        File.WriteAllText(manifest, document.ToJsonString());
        return file;
    }

    [Theory]
    [InlineData(".screen.VirtualTriggerModule.hmi.js")]
    [InlineData(".screen.Other.hmi.yml")]
    public async Task UndeclaredSiblingPreventsInspectionAndApply(string suffix)
    {
        var (project, _, ops, _) = await CreateProject();
        var source = Path.Combine(project, "source", SourcePath);
        var member = source[..^".screen.hmi.yml".Length] + suffix;
        File.WriteAllText(member, "// External");
        using var inspected = await Run(1, "project inspect", "project", "inspect", project, "--screen", "Test");
        Assert.Equal("untracked_screen_companion", ErrorCode(inspected));
        using var rejected = await Run(1, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.Equal("untracked_screen_companion", ErrorCode(rejected));
        Assert.Equal(Source, File.ReadAllText(source));
        Assert.Equal("// External", File.ReadAllText(member));
        Assert.False(File.Exists(Path.Combine(project, EditorProjectHistory.RelativePath)));
    }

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
            var exit = await commands.RunAsync(CliCommandKind.ProjectApply, new(project, Batch: ops, DryRun: true));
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

    [Fact]
    public async Task CopyCannotCreateAScreenBesideAnUnknownDestinationCompanion()
    {
        var (project, _, ops, _) = await CreateProject();
        const string target = "Station/Panel/Screens/Other.screen.hmi.yml";
        var member = AddCompanion(project, ".screen.Other.hmi.yml", "external", target);
        var manifest = File.ReadAllBytes(Path.Combine(project, "bundle.json"));
        File.WriteAllText(ops, """{"operations":[{"op":"copyScreen","screen":"Test","name":"Other"}]}""");
        using var rejected = await Run(1, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.Equal("screen_path_exists", ErrorCode(rejected));
        Assert.False(File.Exists(Path.Combine(project, "source", target)));
        Assert.False(File.Exists(Path.Combine(project, EditorProjectHistory.RelativePath)));
        Assert.Equal(manifest, File.ReadAllBytes(Path.Combine(project, "bundle.json")));
        Assert.Equal("external", File.ReadAllText(member));
    }

    [Theory]
    [InlineData(".screen.TextLibrary.hmi.yml", "TextLibraries: {}\r\n")]
    [InlineData(".screen.fontlibrary.hmi.yml", "FontLibraries: {}\r\n")]
    [InlineData(".screen.VirtualEventModule.hmi.js", "// Event\r\n")]
    [InlineData(".screen.VirtualTriggerModule.hmi.js", "// Trigger\r\n")]
    public async Task ChangedCompanionPreventsEditAndDraftDeletion(string suffix, string value)
    {
        var (project, _, ops, view) = await CreateProject();
        var originalView = File.ReadAllBytes(view);
        var member = AddCompanion(project, suffix, value);
        var expected = await InspectHash(project);
        File.AppendAllText(member, "\n");
        File.WriteAllText(ops, Operations.Replace("\"operations\"", $"\"expectHash\":\"{expected}\",\"operations\"", StringComparison.Ordinal));
        using var stale = await Run(1, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.Equal("stale_hash", ErrorCode(stale));
        Assert.Equal(Source, File.ReadAllText(Path.Combine(project, "source", SourcePath)));
        Assert.Equal(originalView, File.ReadAllBytes(view));
        var history = Path.Combine(project, EditorProjectHistory.RelativePath);
        Assert.False(File.Exists(history));

        var current = await InspectHash(project);
        File.WriteAllText(ops, $$"""
            {"expectHash":"{{current}}","operations":[{"op":"copyScreen","screen":"Test","name":"Copied"}]}
            """);
        using var copy = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops);
        var copied = await InspectHash(project, "Copied");
        Assert.Equal(copied, copy.RootElement.GetProperty("hash").GetString());
        var source = Path.Combine(project, "source", copy.RootElement.GetProperty("data").GetProperty("sourcePath").GetString()!);
        var companion = source[..^".screen.hmi.yml".Length]
            + (suffix == ".screen.fontlibrary.hmi.yml" ? ScreenFileCommands.FontSuffix : suffix);
        Assert.Equal(File.ReadAllBytes(member), File.ReadAllBytes(companion));
        var savedHistory = File.ReadAllBytes(history);
        File.AppendAllText(companion, "\n");
        File.WriteAllText(ops, $$"""
            {"expectHash":"{{copied}}","operations":[{"op":"deleteScreen","screen":"Copied"}]}
            """);
        using var rejected = await Run(1, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.Equal("stale_hash", ErrorCode(rejected));
        Assert.Equal(await InspectHash(project, "Copied"), rejected.RootElement.GetProperty("hash").GetString());
        Assert.True(File.Exists(source));
        Assert.True(File.Exists(companion));
        Assert.Equal(savedHistory, File.ReadAllBytes(history));
    }

    private const string MoveAndRename = """
        {"screen":"Test","operations":[
          {"op":"moveItem","item":"Start","left":40},
          {"op":"renameGlobalScript","path":"source/Station/Panel/Scripts/Probe.hmi.yml","name":"Renamed"}
        ]}
        """;

    private async Task<(string Project, string Ops, string Member)> CreateImportProject(string suffix)
    {
        var (project, _, ops, _) = await CreateProject();
        var member = AddCompanion(project, suffix,
            "import * as probe from \"Probe\";\r\nexport function read() { return probe.value(); }\r\n");
        File.WriteAllText(ops, """
            {"operations":[{"op":"createGlobalScript","directory":"source/Station/Panel/Scripts","name":"Probe",
              "source":"export function value() { return 7; }"}]}
            """);
        using var setup = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops);
        File.WriteAllText(ops, MoveAndRename);
        return (project, ops, member);
    }

    [Theory]
    [InlineData(".screen.virtualeventmodule.hmi.js")]
    [InlineData(".screen.VirtualTriggerModule.hmi.js")]
    [InlineData(".screen.VirtualTriggerModule.HMI.JS")]
    public async Task HashIncludesFinalRewrittenImports(string suffix)
    {
        var (project, ops, member) = await CreateImportProject(suffix);
        using var preview = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops, "--dry-run");
        Assert.Contains("from \"Probe\"", File.ReadAllText(member));
        using var applied = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.Contains("from \"Renamed\"", File.ReadAllText(member));
        var current = await InspectHash(project);
        Assert.Equal(current, preview.RootElement.GetProperty("hash").GetString());
        Assert.Equal(current, applied.RootElement.GetProperty("hash").GetString());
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
        var exit = await commands.RunAsync(CliCommandKind.ProjectApply, new(project, Batch: ops));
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
    [InlineData(true, "file_error")]
    [InlineData(false, "invalid_encoding")]
    public async Task InvalidCompanionsRetainTheirOwnDiagnostic(bool missing, string code)
    {
        var (project, _, ops, _) = await CreateProject();
        var member = AddCompanion(project, ScreenFileCommands.TriggerSuffix, "// Trigger");
        if (missing)
            File.Delete(member);
        else
            File.WriteAllBytes(member, [0xff]);
        using var rejected = await Run(1, "edit apply", "edit", "apply", project, "--ops", ops, "--dry-run");
        Assert.Equal(code, ErrorCode(rejected));
    }

    [Fact]
    public async Task ReinspectAndReconsiderASavedEditAfterAStaleExpectation()
    {
        var (project, _, ops, _) = await CreateProject();
        var member = AddCompanion(project, ScreenFileCommands.TriggerSuffix, "// Trigger");
        var source = Path.Combine(project, "source", SourcePath);
        var hash = await InspectHash(project);
        File.AppendAllText(member, "\n");

        void WriteBatch(string expectation, int left) =>
            File.WriteAllText(ops, $$"""
                {"screen":"Test","expectHash":"{{expectation}}","operations":[
                    {"op":"moveItem","item":"Start","left":{{left}}}
                ]}
                """);

        WriteBatch(new string('g', 64), 40);
        using var malformed = await Run(1, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.Equal("invalid_batch", ErrorCode(malformed));
        WriteBatch(hash, 40);
        using var stale = await Run(1, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.Equal("stale_hash", ErrorCode(stale));
        Assert.Equal(Source, File.ReadAllText(source));
        WriteBatch((await InspectHash(project)).ToUpperInvariant(), 52);
        using var applied = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.Contains("Left: 52", File.ReadAllText(source));
        Assert.Equal(await InspectHash(project), applied.RootElement.GetProperty("hash").GetString());
    }

    [Fact]
    public async Task LiveApplyUsesTheOpenEditorAndNeverFallsBackToDisk()
    {
        if (!OperatingSystem.IsWindows())
            return;

        var (project, _, ops, view) = await CreateProject();
        var source = Path.Combine(project, "source", SourcePath);
        var originalSource = File.ReadAllText(source);
        var originalView = File.ReadAllText(view);

        using (
            var offline = await Run(
                1,
                "edit apply",
                "edit",
                "apply",
                project,
                "--ops",
                ops,
                "--live"
            )
        )
        {
            Assert.Equal("live_link_unavailable", ErrorCode(offline));
        }

        var received = new List<(string Batch, bool DryRun)>();
        await using var server = EditorLiveLinkServer.Start(project, (request, _) =>
        {
            received.Add((request.Batch.GetRawText(), request.DryRun));
            return Task.FromResult(
                received.Count <= 2
                    ? new EditorLiveLinkResult(true, ["source/" + SourcePath], "example-hash", [],
                        JsonSerializer.SerializeToElement(new { dryRun = request.DryRun }))
                    : EditorLiveLinkResult.Failure("live_link_paused", "Pause is enabled.")
            );
        });
        using var transaction = EditorProjectTransaction.Open(project);
        using var accepted = await Run(
            0,
            "edit apply",
            "edit",
            "apply",
            project,
            "--ops",
            ops,
            "--live",
            "--dry-run"
        );
        Assert.Equal(
            "source/" + SourcePath,
            Assert.Single(accepted.RootElement.GetProperty("changed").EnumerateArray()).GetString()
        );
        Assert.Equal("example-hash", accepted.RootElement.GetProperty("hash").GetString());

        using var edited = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops, "--live");
        foreach (var key in new[] { "ok", "changed", "hash", "diagnostics" })
            Assert.True(JsonElement.DeepEquals(accepted.RootElement.GetProperty(key), edited.RootElement.GetProperty(key)));

        using var paused = await Run(
            1,
            "edit apply",
            "edit",
            "apply",
            project,
            "--ops",
            ops,
            "--live"
        );
        Assert.Equal("live_link_paused", ErrorCode(paused));
        Assert.Collection(
            received,
            first => Assert.True(first.DryRun),
            second => Assert.False(second.DryRun),
            third => Assert.False(third.DryRun)
        );
        using var expected = JsonDocument.Parse(Operations);
        Assert.All(received, request =>
        {
            using var batch = JsonDocument.Parse(request.Batch);
            Assert.True(JsonElement.DeepEquals(expected.RootElement, batch.RootElement));
        });
        Assert.True(accepted.RootElement.GetProperty("data").GetProperty("dryRun").GetBoolean());
        Assert.False(edited.RootElement.GetProperty("data").GetProperty("dryRun").GetBoolean());
        Assert.False(File.Exists(Path.Combine(project, EditorProjectHistory.RelativePath)));
        Assert.Equal(originalSource, File.ReadAllText(source));
        Assert.Equal(originalView, File.ReadAllText(view));
    }

    [Fact]
    public async Task EditPersistsSourceAndViewerProjectionAndKeepsTheOriginal()
    {
        var (project, input, ops, view) = await CreateProject();
        var source = Path.Combine(project, "source", SourcePath);
        var baseline = Path.Combine(project, ".editor", "baseline", "source", SourcePath);
        var originalView = File.ReadAllText(view);
        var originalManifest = File.ReadAllBytes(Path.Combine(project, "bundle.json"));

        using var inspected = await Run(
            0,
            "project inspect",
            "project",
            "inspect",
            project,
            "--screen",
            "Test"
        );
        var screen = Assert.Single(
            inspected.RootElement.GetProperty("data").GetProperty("screens").EnumerateArray()
        );
        var startingHash = screen.GetProperty("hash").GetString();
        using var preview = await Run(
            0,
            "edit apply",
            "edit",
            "apply",
            project,
            "--ops",
            ops,
            "--dry-run"
        );
        Assert.Equal(Source, File.ReadAllText(source));
        Assert.Equal(originalView, File.ReadAllText(view));

        File.WriteAllText(
            ops,
            Operations.Replace(
                "\"operations\":",
                $"\"expectHash\":\"{startingHash}\",\"operations\":",
                StringComparison.Ordinal
            )
        );
        using var applied = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.Equal(
            preview.RootElement.GetProperty("hash").GetString(),
            applied.RootElement.GetProperty("hash").GetString()
        );
        Assert.Equal(
            Source.Replace("Left: 12", "Left: 40", StringComparison.Ordinal),
            File.ReadAllText(source)
        );
        Assert.Equal(Source, File.ReadAllText(input));
        Assert.Equal(Source, File.ReadAllText(baseline));
        Assert.Equal(originalManifest, File.ReadAllBytes(Path.Combine(project, "bundle.json")));
        using var updatedView = JsonDocument.Parse(File.ReadAllText(view));
        var layer = Assert.Single(
            updatedView.RootElement.GetProperty("root").GetProperty("children").EnumerateArray()
        );
        var button = Assert.Single(layer.GetProperty("children").EnumerateArray());
        Assert.Equal(40, button.GetProperty("geometry").GetProperty("x").GetDouble());

        using var difference = await Run(0, "diff", "diff", project, "--screen", SourcePath);
        var changed = Assert.Single(difference.RootElement.GetProperty("changed").EnumerateArray());
        Assert.Equal("source/" + SourcePath, changed.GetString());
        var change = Assert.Single(
            difference.RootElement.GetProperty("data").GetProperty("files").EnumerateArray()
        );
        var newLine = Assert.Single(
            change.GetProperty("lines").GetProperty("after").EnumerateArray()
        );
        Assert.Contains("Left: 40", newLine.GetString());
        using var check = await Run(0, "check", "check", project);
        Assert.Empty(check.RootElement.GetProperty("diagnostics").EnumerateArray());

        using var stale = await Run(1, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.Equal("stale_hash", ErrorCode(stale));
    }

    [Fact]
    public async Task ScriptAndButtonBatchCommitTogetherAndUndoRestoresTheProject()
    {
        var (project, _, ops, view) = await CreateProject();
        const string scriptPath = "source/Station/Panel/Scripts/RenamedProbe.hmi.js";
        const string metadataPath = "source/Station/Panel/Scripts/RenamedProbe.hmi.yml";
        const string eventPath = "source/Station/Panel/Screens/Test.screen.VirtualEventModule.hmi.js";
        const string batch = """
            {"screen":"Test","operations":[
              {"op":"createGlobalScript","directory":"source/Station/Panel/Scripts","name":"Probe",
               "source":"export function readProbe() { return 19; }"},
              {"op":"setEvent","item":"Start","event":"Tapped",
               "action":{"kind":"script","script":"return probe.readProbe();",
                         "imports":[{"module":"Probe","alias":"probe"}]}},
              {"op":"renameGlobalScript","path":"source/Station/Panel/Scripts/Probe.hmi.yml",
               "name":"RenamedProbe"}
            ]}
            """;
        var manifest = Path.Combine(project, "bundle.json");
        var originalManifest = File.ReadAllBytes(manifest);
        var originalView = File.ReadAllBytes(view);

        File.WriteAllText(ops, batch.Replace("export function readProbe()", "export function readProbe(", StringComparison.Ordinal));
        using var rejected = await Run(1, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.False(File.Exists(Path.Combine(project, eventPath)));
        Assert.Equal(originalManifest, File.ReadAllBytes(manifest));

        File.WriteAllText(ops, batch);
        using var preview = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops, "--dry-run");
        Assert.False(File.Exists(Path.Combine(project, scriptPath)));
        Assert.Equal(originalManifest, File.ReadAllBytes(manifest));

        using var applied = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.Contains("export function readProbe()", File.ReadAllText(Path.Combine(project, scriptPath)));
        Assert.Contains("RenamedProbe.hmi.js", File.ReadAllText(Path.Combine(project, metadataPath)));
        Assert.Contains("import * as probe from \"RenamedProbe\";", File.ReadAllText(Path.Combine(project, eventPath)));
        Assert.Contains("probe.readProbe()", File.ReadAllText(Path.Combine(project, eventPath)));
        Assert.Contains(scriptPath, File.ReadAllText(manifest));
        Assert.Contains(metadataPath, File.ReadAllText(manifest));

        using var undone = await Run(0, "edit undo", "edit", "undo", project);
        Assert.False(File.Exists(Path.Combine(project, scriptPath)));
        Assert.False(File.Exists(Path.Combine(project, metadataPath)));
        Assert.False(File.Exists(Path.Combine(project, eventPath)));
        Assert.Equal(originalManifest, File.ReadAllBytes(manifest));
        Assert.Equal(originalView, File.ReadAllBytes(view));
    }

    [Fact]
    public async Task InternalTagCanBeCreatedAndBoundInOneAtomicBatch()
    {
        var (project, _, ops, view) = await CreateProject();
        const string relativeTable = "source/Station/Panel/HMI tags/TestTags.hmi.yml";
        const string batch = """
            {"screen":"Test","operations":[
              {"op":"createTagTable","path":"source/Station/Panel/HMI tags/TestTags.hmi.yml"},
              {"op":"upsertInternalTags","path":"source/Station/Panel/HMI tags/TestTags.hmi.yml",
               "rows":[{"name":"TestCount","dataType":"DInt","initialValue":"301"}]},
              {"op":"addItem","type":"HmiIOField","name":"Indicator","set":{"IOFieldType":"Output"}},
              {"op":"setItemBinding","item":"Indicator","property":"ProcessValue",
               "binding":{"kind":"tag","tag":"TestCount"}}
            ]}
            """;
        var table = Path.Combine(project, relativeTable);
        var originalView = File.ReadAllText(view);
        File.WriteAllText(ops, batch.Replace("\"301\"", "\"not-an-integer\"", StringComparison.Ordinal));
        using var rejected = await Run(1, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.False(File.Exists(table));
        Assert.Equal(originalView, File.ReadAllText(view));

        File.WriteAllText(ops, batch);
        using var applied = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.Contains("TestCount", File.ReadAllText(table));
        Assert.Contains("301", File.ReadAllText(table));
        Assert.Contains("TestCount", File.ReadAllText(Path.Combine(project, "source", SourcePath)));
        Assert.Contains(relativeTable, File.ReadAllText(Path.Combine(project, "bundle.json")));

        using var undone = await Run(0, "edit undo", "edit", "undo", project);
        Assert.False(File.Exists(table));
        Assert.Equal(originalView, File.ReadAllText(view));
    }

    [Theory]
    [InlineData("""{"op":"moveItem","item":"Start","left":40}""")]
    [InlineData("""{"op":"moveItemBy","item":"Start","dx":28,"dy":0}""")]
    [InlineData("""{"op":"setProperty","item":"Start","property":"Left","value":40}""")]
    public async Task GeometrySurvivesReopeningAndUndoRestoresSourceAndView(string operation)
    {
        var (project, _, ops, view) = await CreateProject();
        var source = Path.Combine(project, "source", SourcePath);
        var originalSource = File.ReadAllBytes(source);
        var originalView = File.ReadAllBytes(view);
        File.WriteAllText(ops, $$"""{"screen":"Test","operations":[{{operation}}]}""");
        using var edited = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.Contains("Left: 40 # Original position", File.ReadAllText(source));
        using var saved = JsonDocument.Parse(File.ReadAllBytes(view));
        var layer = Assert.Single(saved.RootElement.GetProperty("root").GetProperty("children").EnumerateArray());
        var button = Assert.Single(layer.GetProperty("children").EnumerateArray());
        Assert.Equal(40, button.GetProperty("geometry").GetProperty("x").GetDouble());

        using var undone = await Run(0, "edit undo", "edit", "undo", project);
        Assert.Equal(originalSource, File.ReadAllBytes(source));
        Assert.Equal(originalView, File.ReadAllBytes(view));
    }

    [Fact]
    public async Task CapturedScreenIdentityIsProtectedButItsObjectsCanChangeAndBeUndone()
    {
        var (project, _, ops, view) = await CreateProject();
        var originalView = File.ReadAllBytes(view);
        using var rejected = await Apply(
            1,
            """
            {"operations":[{"op":"renameScreen","screen":"Test","name":"Replacement"}]}
            """
        );
        Assert.Equal("protected_screen", ErrorCode(rejected));

        using var edited = await Apply(
            0,
            """
            {"screen":"Test","operations":[
              {"op":"renameItem","item":"Start","name":"Renamed"},
              {"op":"moveItem","item":"Renamed","left":75},
              {"op":"deleteItem","item":"Renamed"}]}
            """
        );
        Assert.DoesNotContain(
            "Start:",
            File.ReadAllText(Path.Combine(project, "source", SourcePath))
        );
        Assert.True(File.Exists(Path.Combine(project, ".editor", "history.json")));
        using var undone = await Run(0, "edit undo", "edit", "undo", project);
        Assert.Equal(Source, File.ReadAllText(Path.Combine(project, "source", SourcePath)));
        Assert.Equal(originalView, File.ReadAllBytes(view));

        async Task<JsonDocument> Apply(int exit, string batch)
        {
            File.WriteAllText(ops, batch);
            return await Run(exit, "edit apply", "edit", "apply", project, "--ops", ops);
        }
    }

    [Fact]
    public async Task PastingAnItemCommitsAndUndoesItsNewFontCompanion()
    {
        var (project, _, ops, view) = await CreateProject();
        const string clipboardSource = """
            #Version: 2.0
            Screens:
              Clipboard:
                ObjectType: HmiScreen
                Layers:
                  Layer_0:
                    ObjectType: HmiLayerPart
                    Layer: 0
                    Items:
                      Label:
                        ObjectType: HmiTextItem
                        Left: 15
                        Top: 20
                        Width: 120
                        Height: 25
                        Text: Label
                        Font:
                          ObjectType: HmiFontPart
                          Description: FontLibrary.LabelFont
            """;
        const string clipboardFonts = """
            #Version: 2.0
            FontDescLibraries:
              FontLibrary:
                DefaultLanguage: en-US
                Languages: [en-US]
                Entries:
                  LabelFont:
                    ObjectType: HmiFont
                    FontDescription: ["Siemens Sans, 15, 0, 0, 0, 0"]
            """;
        var source = Path.Combine(project, "source", SourcePath);
        var relativeFontPath =
            "source/" + SourcePath[..^".hmi.yml".Length] + ".FontLibrary.hmi.yml";
        var fontPath = Path.Combine(project, relativeFontPath);
        var manifest = Path.Combine(project, "bundle.json");
        var originalManifest = File.ReadAllBytes(manifest);
        var originalView = File.ReadAllBytes(view);
        File.WriteAllText(
            ops,
            JsonSerializer.Serialize(
                new
                {
                    screen = "Test",
                    operations = new[]
                    {
                        new
                        {
                            op = "pasteItems",
                            layer = "Layer_0",
                            clipboard = new
                            {
                                screen = "Clipboard",
                                source = clipboardSource,
                                fontLibrary = clipboardFonts,
                                items = new[] { new { layer = "Layer_0", item = "Label" } },
                            },
                        },
                    },
                }
            )
        );

        using var preview = await Run(
            0,
            "edit apply",
            "edit",
            "apply",
            project,
            "--ops",
            ops,
            "--dry-run"
        );
        Assert.False(File.Exists(fontPath));
        Assert.Equal(originalManifest, File.ReadAllBytes(manifest));

        using var applied = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.Contains(applied.RootElement.GetProperty("changed").EnumerateArray(), path =>
            path.GetString() == relativeFontPath
        );
        Assert.Contains(relativeFontPath, File.ReadAllText(manifest));
        Assert.Contains("Siemens Sans, 15, 0, 0, 0, 0", File.ReadAllText(fontPath));
        Assert.Contains("FontLibrary.", File.ReadAllText(source));
        Assert.Contains("FontLibrary.", File.ReadAllText(view));

        using var undone = await Run(0, "edit undo", "edit", "undo", project);
        Assert.False(File.Exists(fontPath));
        Assert.Equal(originalManifest, File.ReadAllBytes(manifest));
        Assert.Equal(originalView, File.ReadAllBytes(view));
        Assert.Equal(Source, File.ReadAllText(source));
    }

    [Theory]
    [InlineData("CapturedTag", 0)]
    [InlineData("OtherDeviceTag", 1)]
    public async Task PastedTagBindingsRequireACaptureForTheDestinationDevice(
        string tag,
        int exitCode
    )
    {
        var export = _root.CreateSubdirectory("capture").FullName;
        Write(SourcePath, Source);
        Write(
            "Station/OtherPanel/Screens/Other.screen.hmi.yml",
            Source.Replace("  Test:", "  Other:", StringComparison.Ordinal)
        );
        Write("Station/Panel/HMI tags/Values.hmi.yml", TagTable("CapturedTag"));
        Write("Station/OtherPanel/HMI tags/Values.hmi.yml", TagTable("OtherDeviceTag"));
        var project = Path.Combine(_root.FullName, "Tags.deifinu");
        using var created = await Run(
            0,
            "project create",
            "project",
            "create",
            project,
            "--from",
            export
        );
        var otherDeviceTable = Path.Combine(
            project,
            "source/Station/OtherPanel/HMI tags/Values.hmi.yml"
        );
        Assert.True(File.Exists(otherDeviceTable));

        var clipboardSource = $$"""
            #Version: 2.0
            Screens:
              Clipboard:
                ObjectType: HmiScreen
                Layers:
                  Layer_0:
                    ObjectType: HmiLayerPart
                    Layer: 0
                    Items:
                      Label:
                        ObjectType: HmiTextItem
                        Text: Label
                        Dynamics:
                          Text:
                            ObjectType: HmiTagDynamic
                            Tag: {{tag}}
                            Direction: Read
                            Property: Text
                      NotSelected:
                        ObjectType: HmiTextItem
                        Text: Ignored
                        Dynamics:
                          Text:
                            ObjectType: HmiTagDynamic
                            Tag: UncapturedTag
                            Direction: Read
                            Property: Text
            """;
        var batch = Path.Combine(_root.FullName, "paste.json");
        File.WriteAllText(
            batch,
            $$$"""
            {"screen":"Test","operations":[{"op":"pasteItems","layer":"Layer_0","clipboard":{
              "screen":"Clipboard","source":{{{JsonSerializer.Serialize(clipboardSource)}}},
              "items":[{"layer":"Layer_0","item":"Label"}]}}]}
            """
        );
        var target = Path.Combine(project, "source", SourcePath);
        using var preview = await Run(
            exitCode,
            "edit apply",
            "edit",
            "apply",
            project,
            "--ops",
            batch,
            "--dry-run"
        );
        Assert.Equal(Source, File.ReadAllText(target));

        using var applied = await Run(
            exitCode,
            "edit apply",
            "edit",
            "apply",
            project,
            "--ops",
            batch
        );
        if (exitCode == 0)
        {
            Assert.Contains("Tag: CapturedTag", File.ReadAllText(target));
            Assert.DoesNotContain("UncapturedTag", File.ReadAllText(target));
        }
        else
        {
            Assert.Equal("tag_not_found", ErrorCode(preview));
            Assert.Equal("tag_not_found", ErrorCode(applied));
            var diagnostic = Assert.Single(
                applied.RootElement.GetProperty("diagnostics").EnumerateArray()
            );
            Assert.Equal(tag, diagnostic.GetProperty("value").GetString());
            Assert.Equal("Label_Copy", diagnostic.GetProperty("item").GetString());
            Assert.Equal(Source, File.ReadAllText(target));
        }

        void Write(string relative, string data)
        {
            var path = Path.Combine(export, relative);
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            File.WriteAllText(path, data);
        }

        static string TagTable(string name) => $$"""
            #Version: 2.0
            TagTables:
              Values:
                ObjectType: HmiTagTable
                SimpleTags:
                  {{name}}:
                    ObjectType: HmiSimpleTag
                    DataType: WString
            """;
    }

    [Theory]
    [InlineData("Motor{n}", null)]
    [InlineData("motor{n}", "tag_not_found")]
    [InlineData("Remote{n}", "tag_not_found")]
    [InlineData("Duplicate{n}", "tag_not_found")]
    [InlineData("Counter{n}", "tag_type_incompatible")]
    public async Task SeriesRequiresExactUnambiguousCompatibleTagsOnTheScreenDevice(
        string pattern,
        string? expectedDiagnostic
    )
    {
        const string binding = """
                        Dynamics:
                          Visible:
                            ObjectType: HmiTagDynamic
                            Tag: OriginalMotor
                            Direction: Read
                            Property: Visible
            """;
        var boundSource = Source + "\n" + binding;
        var export = _root.CreateSubdirectory("series-export").FullName;
        Write(SourcePath, boundSource);
        Write(
            "Station/Panel/HMI tags/Captured.hmi.yml",
            TagTable(
                "Captured",
                ("Motor01", "Bool"),
                ("Motor02", "Bool"),
                ("Counter01", "Int"),
                ("Duplicate01", "Bool")
            )
        );
        Write(
            "Station/Panel/HMI tags/Ambiguous.hmi.yml",
            TagTable("Ambiguous", ("Duplicate01", "Bool"))
        );
        Write(
            "Station/OtherPanel/Screens/Other.screen.hmi.yml",
            Source.Replace("  Test:", "  Other:", StringComparison.Ordinal)
        );
        Write(
            "Station/OtherPanel/HMI tags/Remote.hmi.yml",
            TagTable("Remote", ("Remote01", "Bool"))
        );
        var project = Path.Combine(_root.FullName, "Series.deifinu");
        using var created = await Run(
            0,
            "project create",
            "project",
            "create",
            project,
            "--from",
            export
        );
        var ops = Path.Combine(_root.FullName, "series.json");
        var count = expectedDiagnostic is null ? 2 : 1;
        File.WriteAllText(
            ops,
            $$"""
            {"screen":"Test","operations":[{"op":"duplicateSeries","item":"Start","layer":"Layer_0",
              "namePattern":"Start{n}","start":1,"count":{{count}},"padding":2,"dx":120,"dy":0,
              "tagRules":[{"from":"OriginalMotor","pattern":{{JsonSerializer.Serialize(
                pattern
            )}}}]}]}
            """
        );
        var source = Path.Combine(project, "source", SourcePath);
        var expectedExit = expectedDiagnostic is null ? 0 : 1;
        using var preview = await Run(
            expectedExit,
            "edit apply",
            "edit",
            "apply",
            project,
            "--ops",
            ops,
            "--dry-run"
        );
        Assert.Equal(boundSource, File.ReadAllText(source));
        using var applied = await Run(
            expectedExit,
            "edit apply",
            "edit",
            "apply",
            project,
            "--ops",
            ops
        );
        if (expectedDiagnostic is not null)
        {
            Assert.Equal(expectedDiagnostic, ErrorCode(preview));
            Assert.Equal(expectedDiagnostic, ErrorCode(applied));
            Assert.Equal(boundSource, File.ReadAllText(source));
            return;
        }

        var rows = preview
            .RootElement.GetProperty("data")
            .GetProperty("seriesPreview")
            .EnumerateArray();
        Assert.Collection(
            rows,
            first => AssertRow(first, "Start01", "Motor01"),
            second => AssertRow(second, "Start02", "Motor02")
        );
        var edited = File.ReadAllText(source);
        Assert.Contains("Tag: OriginalMotor", edited);
        Assert.Contains("Tag: Motor01", edited);
        Assert.Contains("Tag: Motor02", edited);

        void Write(string relative, string data)
        {
            var path = Path.Combine(export, relative);
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            File.WriteAllText(path, data);
        }

        static string TagTable(string name, params (string Name, string Type)[] tags) =>
            $"#Version: 2.0\nTagTables:\n  {name}:\n    ObjectType: HmiTagTable\n    SimpleTags:\n"
            + string.Concat(
                tags.Select(tag =>
                    $"      {tag.Name}:\n        ObjectType: HmiSimpleTag\n        DataType: {tag.Type}\n"
                )
            );

        static void AssertRow(JsonElement row, string itemName, string tagName)
        {
            Assert.Equal(itemName, row.GetProperty("name").GetString());
            var tag = Assert.Single(row.GetProperty("tags").EnumerateArray());
            Assert.Equal("OriginalMotor", tag.GetProperty("from").GetString());
            Assert.Equal(tagName, tag.GetProperty("to").GetString());
        }
    }

    [Fact]
    public async Task LocalizedEditSeedsAnEmptyProjectManifestAndUndoRestoresIt()
    {
        var (project, _, ops, _) = await CreateProject();
        var manifest = Path.Combine(project, "bundle.json");
        var initialManifest = File.ReadAllBytes(manifest);
        var companionPath = "source/" + SourcePath[..^".hmi.yml".Length] + ".TextLibrary.hmi.yml";
        File.WriteAllText(
            ops,
            """
            {"screen":"Test","operations":[{"op":"setItemTexts","item":"Start",
              "languages":["pl-PL","en-US"],"defaultLanguage":"pl-PL",
              "values":{"pl-PL":"Rozruch","en-US":"Start"}}]}
            """
        );
        using var preview = await Run(
            0,
            "edit apply",
            "edit",
            "apply",
            project,
            "--ops",
            ops,
            "--dry-run"
        );
        Assert.Equal(initialManifest, File.ReadAllBytes(manifest));
        Assert.False(File.Exists(Path.Combine(project, companionPath)));

        using var applied = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops);
        using var saved = JsonDocument.Parse(File.ReadAllBytes(manifest));
        Assert.Equal(
            new[] { "pl-PL", "en-US" },
            saved
                .RootElement.GetProperty("languages")
                .EnumerateArray()
                .Select(value => value.GetString())
        );
        Assert.Contains(
            saved.RootElement.GetProperty("contents").GetProperty("sources").EnumerateArray(),
            value => value.GetString() == companionPath
        );
        Assert.Contains("Rozruch", File.ReadAllText(Path.Combine(project, companionPath)));

        using var undone = await Run(0, "edit undo", "edit", "undo", project);
        Assert.Equal(initialManifest, File.ReadAllBytes(manifest));
        Assert.False(File.Exists(Path.Combine(project, companionPath)));
    }

    [Fact]
    public async Task NewScreenSingleLanguageItemsMatchMultilingualReadback()
    {
        var (project, ops, source, companion) = await CreateMultilingualDraft("en-US", "pl-PL");
        File.WriteAllText(
            ops,
            """
            {"screen":"Overview","operations":[
              {"op":"addItem","type":"HmiTextItem","name":"Title","text":{"en-US":"Pump station"}},
              {"op":"addItem","type":"HmiTextItem","name":"State","text":{"en-US":"Ready"}},
              {"op":"addItem","type":"HmiButton","name":"Start","text":{"en-US":"Start pump"}}]}
            """
        );
        using var applied = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops);
        var screen = File.ReadAllText(source);
        var textLibrary = File.ReadAllText(companion);
        var items = ParseYaml(screen)["Screens"]["Overview"]["Layers"]["Layer_0"]["Items"];
        string Entry(string item) => items[item]["Text"].ToString()["TextLibrary.".Length..];

        // A fresh export contains every project language, even for untranslated labels.
        var readback = $$"""
            #Version: 2.0
            TextLibraries:
              TextLibrary:
                ObjectType: HmiTextLibrary
                Type: Text
                Languages: [en-US, pl-PL]
                DefaultLanguage: en-US
                Entries:
                  {{Entry("Title")}}: { ObjectType: HmiText, Text: ["Pump station", ""] }
                  {{Entry("State")}}: { ObjectType: HmiText, Text: ["Ready", ""] }
                  {{Entry("Start")}}: { ObjectType: HmiText, Text: ["Start pump", ""] }
            """;
        using var comparison = Compare(readback);
        Assert.Empty(comparison.RootElement.GetProperty("differences").EnumerateArray());
        Assert.True(comparison.RootElement.GetProperty("equal").GetBoolean());
        AssertProjectLanguages(project, textLibrary, "en-US", "pl-PL");

        using var translated = Compare(
            readback.Replace("\"Start pump\", \"\"", "\"Start pump\", \"Uruchom pompę\"", StringComparison.Ordinal)
        );
        var difference = Assert.Single(translated.RootElement.GetProperty("differences").EnumerateArray());
        Assert.Equal("text_changed", difference.GetProperty("code").GetString());
        Assert.Equal("Start", difference.GetProperty("item").GetString());
        Assert.Equal("pl-PL", difference.GetProperty("language").GetString());

        JsonDocument Compare(string actual) =>
            JsonDocument.Parse(
                EditorScriptHost.VerifyScreen(
                    JsonSerializer.Serialize(new
                    {
                        expected = new { source = screen, textLibrary },
                        actual = new { source = screen, textLibrary = actual },
                    })
                )
            );
    }

    [Fact]
    public async Task NewScreenButtonKeepsExplicitTranslationsInProjectLanguageOrder()
    {
        var (project, ops, source, companion) = await CreateMultilingualDraft("pl-PL", "en-US");
        File.WriteAllText(
            ops,
            """
            {"screen":"Overview","operations":[{"op":"addItem","type":"HmiButton","name":"Pump",
              "text":{"en-US":"Start pump","pl-PL":"Uruchom pompę"}}]}
            """
        );
        using var applied = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops);
        var textLibrary = File.ReadAllText(companion);
        AssertProjectLanguages(project, textLibrary, "pl-PL", "en-US");
        var library = ParseYaml(textLibrary)["TextLibraries"]["TextLibrary"];
        var items = ParseYaml(File.ReadAllText(source))["Screens"]["Overview"]["Layers"]["Layer_0"]["Items"];
        var key = items["Pump"]["Text"].ToString()["TextLibrary.".Length..];
        var labels = (YamlSequenceNode)library["Entries"][key]["Text"];
        Assert.Equal(new[] { "Uruchom pompę", "Start pump" }, labels.Children.Select(value => value.ToString()));
    }

    private async Task<(string Project, string Ops, string Source, string Companion)> CreateMultilingualDraft(
        string first,
        string second
    )
    {
        var bundle = CreateFixtureBundle();
        var manifest = Path.Combine(bundle, "bundle.json");
        var contents = JsonNode.Parse(File.ReadAllText(manifest))!.AsObject();
        contents["languages"] = new JsonArray(first, second);
        File.WriteAllText(manifest, contents.ToJsonString());
        var project = Path.Combine(_root.FullName, "Bilingual.deifinu");
        using var created = await Run(0, "project create", "project", "create", project, "--from", bundle);
        var ops = Path.Combine(_root.FullName, "create.json");
        File.WriteAllText(
            ops,
            """
            {"operations":[{"op":"createScreen","name":"Overview","width":320,"height":240}]}
            """
        );
        using var added = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops);
        var path = added.RootElement.GetProperty("data").GetProperty("sourcePath").GetString()!;
        var source = Path.Combine(project, "source", path);
        var companion = source[..^".hmi.yml".Length] + ".TextLibrary.hmi.yml";
        Assert.False(File.Exists(companion));
        return (project, ops, source, companion);
    }

    private static void AssertProjectLanguages(string project, string textLibrary, string first, string second)
    {
        using var manifest = JsonDocument.Parse(File.ReadAllBytes(Path.Combine(project, "bundle.json")));
        var languages = manifest.RootElement.GetProperty("languages").EnumerateArray();
        Assert.Equal(new[] { first, second }, languages.Select(language => language.GetString()));
        var library = ParseYaml(textLibrary)["TextLibraries"]["TextLibrary"];
        var slots = (YamlSequenceNode)library["Languages"];
        Assert.Equal(new[] { first, second }, slots.Children.Select(language => language.ToString()));
        Assert.Equal(first, library["DefaultLanguage"].ToString());
    }

    private static YamlNode ParseYaml(string content)
    {
        using var reader = new StringReader(content);
        var stream = new YamlStream();
        stream.Load(reader);
        return Assert.Single(stream.Documents).RootNode;
    }

    [Fact]
    public async Task FirstCheckboxCompanionUsesEveryCapturedProjectLanguage()
    {
        var bundle = CreateFixtureBundle();
        var manifest = Path.Combine(bundle, "bundle.json");
        var contents = JsonNode.Parse(File.ReadAllText(manifest))!.AsObject();
        contents["languages"] = new JsonArray("en-US", "pl-PL");
        File.WriteAllText(manifest, contents.ToJsonString());

        var project = Path.Combine(_root.FullName, "BilingualControls.deifinu");
        using var created = await Run(
            0,
            "project create",
            "project",
            "create",
            project,
            "--from",
            bundle
        );
        var batch = Path.Combine(_root.FullName, "create-checkbox.json");
        File.WriteAllText(
            batch,
            """
            {"screen":"Test","operations":[{"op":"addItem","type":"HmiCheckBoxGroup","name":"Choices"}]}
            """
        );
        using var applied = await Run(0, "edit apply", "edit", "apply", project, "--ops", batch);
        var companion = File.ReadAllText(
            Path.Combine(
                project,
                "source",
                SourcePath[..^".hmi.yml".Length] + ".TextLibrary.hmi.yml"
            )
        );
        Assert.Contains("pl-PL", companion);
        Assert.Contains("Tekst 1", companion);
        Assert.Contains("Tekst 2", companion);
        Assert.Contains("Tekst 3", companion);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task FirstLocalizedCompanionRejectsAnUncapturedProjectLanguage(bool seedLanguages)
    {
        var bundle = CreateFixtureBundle();
        var manifest = Path.Combine(bundle, "bundle.json");
        var contents = JsonNode.Parse(File.ReadAllText(manifest))!.AsObject();
        contents["languages"] = new JsonArray("en-US", "pl-PL");
        File.WriteAllText(manifest, contents.ToJsonString());

        var project = Path.Combine(_root.FullName, "Bilingual.deifinu");
        using var created = await Run(
            0,
            "project create",
            "project",
            "create",
            project,
            "--from",
            bundle
        );
        var projectManifest = Path.Combine(project, "bundle.json");
        var initialManifest = File.ReadAllBytes(projectManifest);
        var operations = new Dictionary<string, object>
        {
            ["op"] = "setItemTexts",
            ["item"] = "Start",
            ["values"] = new Dictionary<string, string>
            {
                ["en-US"] = "Start",
                ["de-DE"] = "Starten",
            },
        };
        if (seedLanguages)
        {
            operations["languages"] = new[] { "en-US", "de-DE" };
            operations["defaultLanguage"] = "en-US";
        }

        var batch = Path.Combine(_root.FullName, "uncaptured-language.json");
        File.WriteAllText(
            batch,
            JsonSerializer.Serialize(new { screen = "Test", operations = new[] { operations } })
        );
        using var rejected = await Run(1, "edit apply", "edit", "apply", project, "--ops", batch);
        Assert.Equal("unknown_localized_language", ErrorCode(rejected));
        Assert.Equal(initialManifest, File.ReadAllBytes(projectManifest));
        Assert.Equal(Source, File.ReadAllText(Path.Combine(project, "source", SourcePath)));
        var companionPath = "source/" + SourcePath[..^".hmi.yml".Length] + ".TextLibrary.hmi.yml";
        Assert.False(File.Exists(Path.Combine(project, companionPath)));
    }

    [Theory]
    [InlineData("Graphic")]
    [InlineData("AlternateGraphic")]
    public async Task TypedGraphicsRequireOneRetainedPathForTheCapturedName(string property)
    {
        var bundle = CreateFixtureBundle();
        var graphics = Directory.CreateDirectory(Path.Combine(bundle, "graphics"));
        File.WriteAllText(
            Path.Combine(graphics.FullName, "index.json"),
            """{"graphics":[{"name":"Pump","file":"graphics/pump.svg"}]}"""
        );
        File.WriteAllText(
            Path.Combine(graphics.FullName, "pump.svg"),
            """<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>"""
        );
        var manifest = Path.Combine(bundle, "bundle.json");
        var contents = JsonNode.Parse(File.ReadAllText(manifest))!.AsObject();
        contents["schemaVersion"] = "0.3";
        contents["contents"]!["graphics"] = "graphics/index.json";
        File.WriteAllText(manifest, contents.ToJsonString());

        var project = Path.Combine(_root.FullName, "Graphics.deifinu");
        using var created = await Run(
            0,
            "project create",
            "project",
            "create",
            project,
            "--from",
            bundle
        );
        var ops = Path.Combine(_root.FullName, "graphics.json");
        var source = Path.Combine(project, "source", SourcePath);
        WriteBatch("Missing");
        using var missing = await Run(1, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.Equal("graphic_not_found", ErrorCode(missing));
        Assert.Equal(Source, File.ReadAllText(source));

        WriteBatch("Pump");
        var index = Path.Combine(project, "graphics/index.json");
        var asset = Path.Combine(project, "graphics/pump.svg");
        var image = File.ReadAllText(asset);
        File.Delete(asset);
        using var removed = await Run(1, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.Equal("graphic_not_found", ErrorCode(removed));
        Assert.Equal(Source, File.ReadAllText(source));

        File.WriteAllText(asset, image);
        File.WriteAllText(
            index,
            """
            {"graphics":[{"name":"Pump","file":"graphics/pump.svg"},
            {"name":"Pump","file":"graphics/another.svg"}]}
            """
        );
        using var ambiguous = await Run(1, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.Equal("graphic_not_found", ErrorCode(ambiguous));
        Assert.Equal(Source, File.ReadAllText(source));

        File.WriteAllText(
            index,
            """
            {"graphics":[{"name":"Pump","file":"graphics/pump.svg"},
            {"name":"Pump","file":"graphics/pump.svg"}]}
            """
        );
        using var applied = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.Contains("GraphicCollection.Pump", File.ReadAllText(source));

        void WriteBatch(string name) =>
            File.WriteAllText(
                ops,
                $$"""
                {"screen":"Test","operations":[{"op":"setTypedProperty","item":"Start",
                  "path":["{{property}}"],"value":"GraphicCollection.{{name}}"}]}
                """
            );
    }

    [Fact]
    public async Task SingleBitBindingUsesTheCapturedTagWidth()
    {
        var (project, ops, _) = await CreateBindingProject(Source);
        var source = Path.Combine(project, "source", SourcePath);
        WriteBatch(16);
        using var rejected = await Run(1, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.Equal("tag_type_incompatible", ErrorCode(rejected));
        Assert.Equal(Source, File.ReadAllText(source));

        WriteBatch(15);
        using var applied = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.Contains("ConditionType: SingleBit", File.ReadAllText(source));

        void WriteBatch(int bit) =>
            File.WriteAllText(
                ops,
                $$$"""
                {"screen":"Test","operations":[{"op":"setItemBinding","item":"Start","property":"Visible",
                  "binding":{"kind":"bit","tag":"Flags","bit":{{{bit}}},"off":false,"on":true,"fallback":false}}]}
                """
            );
    }

    [Theory]
    [InlineData("Unsigned32", "DInt", 1)]
    [InlineData("Unsigned32", "LReal", 0)]
    [InlineData("Signed64", "LReal", 1)]
    public async Task RangeBindingChecksTheCapturedTagDomain(
        string tag,
        string inputType,
        int exitCode
    )
    {
        var (project, ops, _) = await CreateBindingProject(Source);
        File.WriteAllText(
            ops,
            $$$"""
            {"screen":"Test","operations":[{"op":"setItemBinding","item":"Start","property":"BackColor",
              "binding":{"kind":"range","tag":"{{{tag}}}","inputType":"{{{inputType}}}",
              "rows":[{"from":1,"to":5,"value":"0xFF00AA00"}],"fallback":"0xFF808080"}}]}
            """
        );
        using var result = await Run(
            exitCode,
            "edit apply",
            "edit",
            "apply",
            project,
            "--ops",
            ops
        );
        var source = File.ReadAllText(Path.Combine(project, "source", SourcePath));
        if (exitCode == 0)
        {
            Assert.Contains("ConditionType: Range", source);
            Assert.Contains("From AS LReal", source);
        }
        else
        {
            Assert.Equal("tag_type_incompatible", ErrorCode(result));
            Assert.Equal(Source, source);
        }
    }

    [Fact]
    public async Task ToggleStateBindingRequiresACapturedBool()
    {
        var toggleSource = Source
            .Replace("HmiButton", "HmiToggleSwitch", StringComparison.Ordinal)
            .Replace("Text: Start", "IsAlternateState: False", StringComparison.Ordinal);
        var (project, ops, _) = await CreateBindingProject(toggleSource);
        var source = Path.Combine(project, "source", SourcePath);
        WriteBatch("Counter");
        using var rejected = await Run(1, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.Equal("tag_type_incompatible", ErrorCode(rejected));
        Assert.Equal(toggleSource, File.ReadAllText(source));

        WriteBatch("SwitchState");
        using var applied = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.Contains("Tag: SwitchState", File.ReadAllText(source));

        void WriteBatch(string name) =>
            File.WriteAllText(
                ops,
                $$$"""
                {"screen":"Test","operations":[{"op":"setItemBinding","item":"Start","property":"IsAlternateState",
                  "binding":{"kind":"tag","tag":"{{{name}}}"}}]}
                """
            );
    }

    [Fact]
    public async Task RetargetingAnExistingToggleStateBindingAlsoRequiresACapturedBool()
    {
        const string existing =
            "IsAlternateState: False\n"
            + "            Dynamics:\n"
            + "              IsAlternateState:\n"
            + "                ObjectType: HmiTagDynamic\n"
            + "                Tag: InitialSwitchState\n"
            + "                Direction: biDirectional\n"
            + "                Property: IsAlternateState";
        var toggleSource = Source
            .Replace("HmiButton", "HmiToggleSwitch", StringComparison.Ordinal)
            .Replace("Text: Start", existing, StringComparison.Ordinal);
        var (project, ops, _) = await CreateBindingProject(toggleSource);
        var source = Path.Combine(project, "source", SourcePath);
        WriteBatch("Counter");
        using var rejected = await Run(1, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.Equal("tag_type_incompatible", ErrorCode(rejected));
        Assert.Equal(toggleSource, File.ReadAllText(source));

        WriteBatch("SwitchState");
        using var applied = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.Contains("Tag: SwitchState", File.ReadAllText(source));
        Assert.DoesNotContain("InitialSwitchState", File.ReadAllText(source));

        void WriteBatch(string name) =>
            File.WriteAllText(
                ops,
                $$"""
                {"screen":"Test","operations":[{"op":"bindTag","item":"Start",
                  "property":"IsAlternateState","tag":"{{name}}"}]}
                """
            );
    }

    [Fact]
    public async Task GraphicListBindingRequiresACapturedEngineeringNameOfTheRightKind()
    {
        var graphicSource = Source
            .Replace(
                "ObjectType: HmiButton",
                "ObjectType: HmiGraphicView",
                StringComparison.Ordinal
            )
            .Replace("Text: Start", "Graphic: GraphicCollection.Initial", StringComparison.Ordinal);
        var (project, ops, _) = await CreateBindingProject(graphicSource);
        var source = Path.Combine(project, "source", SourcePath);
        foreach (var name in new[] { "Messages", "list-27", "list-5-27" })
        {
            WriteBatch(name);
            using var rejected = await Run(1, "edit apply", "edit", "apply", project, "--ops", ops);
            Assert.Equal("list_not_found", ErrorCode(rejected));
            Assert.Equal(graphicSource, File.ReadAllText(source));
        }

        WriteBatch("Icons");
        using var applied = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.Contains("@Default.Icons", File.ReadAllText(source));

        void WriteBatch(string name) =>
            File.WriteAllText(
                ops,
                $$$"""
                {"screen":"Test","operations":[{"op":"setItemBinding","item":"Start","property":"Graphic",
                  "binding":{"kind":"graphicList","tag":"Flags","list":"@Default.{{{name}}}"}}]}
                """
            );
    }

    [Fact]
    public async Task NewFaceplateBindingUsesTheActualDefinitionAndTheExactCapturedTagType()
    {
        var (project, ops, view) = await CreateBindingProject(Source);
        var source = Path.Combine(project, "source", SourcePath);
        WriteBatch("Speed", "Flags");
        using var wrongType = await Run(1, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.Equal("tag_type_incompatible", ErrorCode(wrongType));
        Assert.Equal(Source, File.ReadAllText(source));

        WriteBatch("Absent", "Counter");
        using var wrongPort = await Run(1, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.Equal("faceplate_interface_not_found", ErrorCode(wrongPort));
        Assert.Equal(Source, File.ReadAllText(source));

        WriteBatch("Speed", "Counter");
        using var applied = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.Contains("Tag: Counter", File.ReadAllText(source));
        Assert.Contains("faceplates/Motor/definition.json", File.ReadAllText(view));

        void WriteBatch(string port, string tag) =>
            File.WriteAllText(
                ops,
                $$$"""
                {"screen":"Test","operations":[
                  {"op":"addItem","type":"HmiFaceplateContainer","name":"Placed",
                    "set":{"ContainedType":"Motor_V_1_0","Width":160,"Height":100}},
                  {"op":"setFaceplateInterface","item":"Placed","interfaceName":"{{{port}}}",
                    "assignment":{"kind":"simple","dataType":"Int","value":2,"tag":"{{{tag}}}"}}]}
                """
            );
    }

    [Fact]
    public async Task CapturedFaceplateEventUsesItsOrderedParametersAndRejectsAnUndeclaredEvent()
    {
        var (project, ops, _) = await CreateBindingProject(Source);
        var source = Path.Combine(project, "source", SourcePath);
        var companion = Path.Combine(Path.GetDirectoryName(source)!, "Test.screen.VirtualEventModule.hmi.js");
        const string batch = """
            {"screen":"Test","operations":[
              {"op":"addItem","type":"HmiFaceplateContainer","name":"Placed",
                "set":{"ContainedType":"Motor_V_1_0","Width":160,"Height":100}},
              {"op":"setEvent","item":"Placed","event":"Pulse",
                "action":{"kind":"script","script":"HMIRuntime.Trace(Code);"}}]}
            """;
        File.WriteAllText(ops, batch.Replace("Pulse", "Unknown", StringComparison.Ordinal));
        using var rejected = await Run(1, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.Equal("unsupported_event", ErrorCode(rejected));
        Assert.Equal(Source, File.ReadAllText(source));
        File.WriteAllText(ops, batch);
        using var preview = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops, "--dry-run");
        Assert.False(File.Exists(companion));
        using var applied = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.Contains("EventName: Pulse", File.ReadAllText(source));
        Assert.Contains("Deifinu_Pulse_1(item, Code)", File.ReadAllText(companion));
        File.WriteAllText(
            ops,
            """
            {"screen":"Test","operations":[{"op":"setEvent","item":"Placed","event":"Pulse","action":null}]}
            """
        );
        using var removed = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.DoesNotContain("EventName: Pulse", File.ReadAllText(source));
        using var restore = await Run(0, "edit undo", "edit", "undo", project);
        Assert.Contains("EventName: Pulse", File.ReadAllText(source));
        using var undo = await Run(0, "edit undo", "edit", "undo", project);
        Assert.Equal(Source, File.ReadAllText(source));
        Assert.False(File.Exists(companion));

        var definition = Path.Combine(project, "faceplates", "Motor", "definition.json");
        File.WriteAllText(
            definition,
            File.ReadAllText(definition).Replace("Int, 0x3", "String, 0xE", StringComparison.Ordinal)
        );
        File.WriteAllText(ops, batch);
        using var stale = await Run(1, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.Equal("stale_faceplate", ErrorCode(stale));
        Assert.Equal(Source, File.ReadAllText(source));
        Assert.False(File.Exists(companion));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task FaceplateEventFollowsRenameAndCopyInOneBatch(bool alreadyPlaced)
    {
        var (project, ops, _) = await CreateBindingProject(Source);
        const string add = """
            {"op":"addItem","type":"HmiFaceplateContainer","name":"Placed",
             "set":{"ContainedType":"Motor_V_1_0","Width":160,"Height":100}}
            """;
        if (alreadyPlaced)
        {
            File.WriteAllText(ops, $$"""{"screen":"Test","operations":[{{add}}]}""");
            using var placed = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops);
        }
        File.WriteAllText(
            ops,
            $$$"""
            {"screen":"Test","operations":[
              {{{(alreadyPlaced ? "" : add + ",")}}}
              {"op":"renameItem","item":"Placed","name":"Renamed"},
              {"op":"copyItem","item":"Renamed","name":"Copied"},
              {"op":"setEvent","item":"Copied","event":"Pulse",
                "action":{"kind":"script","script":"HMIRuntime.Trace(Code);"}}]}
            """
        );
        using var applied = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops);
        var source = Path.Combine(project, "source", SourcePath);
        var companion = Path.Combine(Path.GetDirectoryName(source)!, "Test.screen.VirtualEventModule.hmi.js");
        var text = File.ReadAllText(source);
        Assert.Contains("Renamed:", text);
        Assert.Contains("EventName: Pulse", text[text.IndexOf("Copied:", StringComparison.Ordinal)..]);
        Assert.Contains("Deifinu_Pulse_1(item, Code)", File.ReadAllText(companion));
    }

    [Fact]
    public async Task TriggerReferencesProtectSavedProjectsAndStandaloneCopies()
    {
        var (project, _, ops, view) = await CreateProject();
        var input = Path.Combine(project, "source", SourcePath);
        var output = Path.Combine(_root.FullName, "copy");
        File.WriteAllText(ops, """
            {"screen":"Test","operations":[
              {"op":"addItem","type":"HmiRectangle","name":"Reader","layer":"Layer_0"},
              {"op":"setPropertyScript","item":"Reader","property":"BackColor",
               "script":"return Screen.Items('Start').BackColor;"}
            ]}
            """);
        using var applied = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops);
        var hash = await InspectHash(project);
        var before = Snapshot();
        Assert.Contains(Path.GetFullPath(Path.Combine(project, EditorProjectHistory.RelativePath)), before.Keys);
        Assert.Contains(Path.GetFullPath(view), before.Keys);
        File.WriteAllText(ops, """
            {"screen":"Test","operations":[
              {"op":"moveItem","item":"Start","left":44},
              {"op":"deleteItem","item":"Start"}
            ]}
            """);
        using var standalone = await Run(
            1, "edit screen-file", "edit", "screen-file", input, "--ops", ops, "--out", output
        );
        using var saved = await Run(1, "edit apply", "edit", "apply", project, "--ops", ops);
        foreach (var report in new[] { standalone, saved })
        {
            Assert.Equal("item_reference_found", ErrorCode(report));
            Assert.Empty(report.RootElement.GetProperty("changed").EnumerateArray());
        }
        Assert.False(Directory.Exists(output));
        Assert.Equal(hash, await InspectHash(project));
        var after = Snapshot();
        Assert.Equal(before.Keys.Order(), after.Keys.Order());
        foreach (var (path, bytes) in before)
            Assert.Equal(bytes, after[path]);

        File.WriteAllText(ops, """
            {"screen":"Test","operations":[{"op":"renameItem","item":"Reader","name":"Indicator"}]}
            """);
        using var renamed = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.NotEqual(hash, await InspectHash(project));
        Assert.Contains("Indicator", File.ReadAllText(view));
        Assert.Contains("Start:", File.ReadAllText(input));
        using var undone = await Run(0, "edit undo", "edit", "undo", project);
        Assert.Equal(hash, await InspectHash(project));

        Dictionary<string, byte[]> Snapshot() =>
            Directory.EnumerateFiles(project, "*", SearchOption.AllDirectories)
                .ToDictionary(path => path, File.ReadAllBytes);
    }

    [Fact]
    public async Task PropertyScriptCompanionIsPublishedWithTheViewAndRemovedByUndo()
    {
        var rectangle = Source
            .Replace("HmiButton", "HmiRectangle", StringComparison.Ordinal)
            .Replace("Text: Start", "BackColor: Gray", StringComparison.Ordinal);
        var (project, _, ops, view) = await CreateProject(rectangle);
        var manifest = Path.Combine(project, "bundle.json");
        var source = Path.Combine(project, "source", SourcePath);
        var module = "source/" + SourcePath[..^".hmi.yml".Length] + ".VirtualTriggerModule.hmi.js";
        var originalManifest = File.ReadAllBytes(manifest);
        var originalView = File.ReadAllBytes(view);
        File.WriteAllText(ops, PropertyScript);

        using var preview = await Run(
            0,
            "edit apply",
            "edit",
            "apply",
            project,
            "--ops",
            ops,
            "--dry-run"
        );
        Assert.False(File.Exists(Path.Combine(project, module)));
        Assert.Equal(originalManifest, File.ReadAllBytes(manifest));

        using var applied = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.Contains(applied.RootElement.GetProperty("changed").EnumerateArray(), path =>
            path.GetString() == module
        );
        Assert.Contains(module, File.ReadAllText(manifest));
        Assert.Contains("return 0xFFAABBCC;", File.ReadAllText(Path.Combine(project, module)));
        Assert.Contains("Test.screen.VirtualTriggerModule.hmi.js", File.ReadAllText(source));
        Assert.Contains("HmiScriptDynamic", File.ReadAllText(view));

        using var undone = await Run(0, "edit undo", "edit", "undo", project);
        Assert.False(File.Exists(Path.Combine(project, module)));
        Assert.Equal(originalManifest, File.ReadAllBytes(manifest));
        Assert.Equal(originalView, File.ReadAllBytes(view));
        Assert.Equal(rectangle, File.ReadAllText(source));
    }

    [Fact]
    public async Task StandalonePropertyScriptKeepsTheCapturedTriggerBomAndExistingExports()
    {
        var source = Path.Combine(_root.FullName, "Captured.screen.hmi.yml");
        const string moduleName = "Captured.screen.VirtualTriggerModule.hmi.js";
        var module = Path.Combine(_root.FullName, moduleName);
        var output = Path.Combine(_root.FullName, "out");
        var ops = Path.Combine(_root.FullName, "property.json");
        const string declaration =
            "    ScriptModules:\n"
            + "      VirtualTriggerModule:\n"
            + "        ObjectType: HmiScriptModule\n"
            + "        ScriptFile: "
            + moduleName
            + "\n";
        File.WriteAllText(
            source,
            Source
                .Replace("HmiButton", "HmiRectangle", StringComparison.Ordinal)
                .Replace("Text: Start", "BackColor: Gray", StringComparison.Ordinal)
                .Replace("    Layers:", declaration + "    Layers:", StringComparison.Ordinal)
        );
        byte[] existingModule =
        [
            .. Encoding.UTF8.Preamble,
            .. Encoding.UTF8.GetBytes(
                "export function Existing(item, triggerDataSet) { return true; }\r\n"
            ),
        ];
        File.WriteAllBytes(module, existingModule);
        File.WriteAllText(ops, PropertyScript);

        using var applied = await Run(
            0,
            "edit screen-file",
            "edit",
            "screen-file",
            source,
            "--ops",
            ops,
            "--out",
            output
        );
        Assert.Equal(existingModule, File.ReadAllBytes(module));
        var authored = File.ReadAllBytes(Path.Combine(output, moduleName));
        Assert.True(authored.AsSpan().StartsWith(existingModule));
        Assert.Contains("return 0xFFAABBCC;", Encoding.UTF8.GetString(authored));
        Assert.Contains(
            "Captured.screen.VirtualTriggerModule.hmi.js",
            File.ReadAllText(Path.Combine(output, Path.GetFileName(source)))
        );
    }

    [Fact]
    public async Task ReadyTagActionRequiresAnUnambiguousCapturedTagOnTheScreenDevice()
    {
        var (project, ops, _) = await CreateBindingProject(Source);
        var source = Path.Combine(project, "source", SourcePath);
        var module = source[..^".hmi.yml".Length] + ".VirtualEventModule.hmi.js";
        WriteBatch("Uncaptured");
        using var rejected = await Run(1, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.Equal("tag_not_found", ErrorCode(rejected));
        Assert.False(File.Exists(module));
        Assert.Equal(Source, File.ReadAllText(source));

        WriteBatch("Counter");
        using var applied = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops);
        Assert.Contains(
            """HMIRuntime.Tags.SysFct.SetTagValue("Counter", 4);""",
            File.ReadAllText(module)
        );

        void WriteBatch(string name) =>
            File.WriteAllText(
                ops,
                $$$"""
                {"screen":"Test","operations":[{"op":"setEvent","item":"Start","event":"Tapped",
                  "action":{"kind":"setTag","tag":"{{{name}}}","value":4}}]}
                """
            );
    }

    [Fact]
    public async Task DraftPackageRenameAndDeleteKeepTheViewIdentityAndUndoCleanly()
    {
        var (project, _, ops, originalView) = await CreateProject();
        const string create = """
            {"operations":[{"op":"createScreen","name":"New Screen","width":320,"height":240}]}
            """;
        File.WriteAllText(ops, create);
        using var preview = await Run(
            0,
            "edit apply",
            "edit",
            "apply",
            project,
            "--ops",
            ops,
            "--dry-run"
        );
        Assert.Single(Directory.EnumerateFiles(Path.Combine(project, "screens")));
        using var added = await Apply(create);
        Assert.Equal(await InspectHash(project, "New Screen"), added.RootElement.GetProperty("hash").GetString());
        var draftView = Assert.Single(
            Directory.EnumerateFiles(Path.Combine(project, "screens")),
            path => path != originalView
        );
        var addedSource = ScreenSource(added);

        using var edited = await Apply(
            """
            {"screen":"New Screen","operations":[
              {"op":"addItem","type":"HmiButton","name":"Home","set":{"Left":5,"Top":10},"text":{"en-US":"Home"}},
              {"op":"setEvent","item":"Home","event":"Tapped","action":{"kind":"changeScreen","screen":"Test"}}]}
            """
        );
        var oldStem = addedSource[..^".screen.hmi.yml".Length];
        Assert.True(File.Exists(oldStem + ".screen.TextLibrary.hmi.yml"));
        Assert.Contains("Test", File.ReadAllText(oldStem + ".screen.VirtualEventModule.hmi.js"));

        using var renamed = await Apply(
            """
            {"operations":[{"op":"renameScreen","screen":"New Screen","name":"Draft"}]}
            """
        );
        var newSource = ScreenSource(renamed);
        Assert.Equal(await InspectHash(project, "Draft"), renamed.RootElement.GetProperty("hash").GetString());
        Assert.False(File.Exists(addedSource));
        Assert.Contains("Draft.screen.VirtualEventModule.hmi.js", File.ReadAllText(newSource));
        Assert.Contains("Draft.screen.hmi.yml", File.ReadAllText(draftView));

        using var removed = await Apply(
            """
            {"operations":[{"op":"deleteScreen","screen":"Draft"}]}
            """
        );
        Assert.False(File.Exists(newSource));
        Assert.Equal(JsonValueKind.Null, removed.RootElement.GetProperty("hash").ValueKind);
        Assert.False(File.Exists(draftView));
        using var undoRemove = await Run(0, "edit undo", "edit", "undo", project);
        Assert.True(File.Exists(newSource));
        Assert.True(File.Exists(draftView));
        using var undoRename = await Run(0, "edit undo", "edit", "undo", project);
        Assert.False(File.Exists(newSource));
        Assert.True(File.Exists(addedSource));
        using var checkedProject = await Run(0, "check", "check", project);

        string ScreenSource(JsonDocument report) =>
            Path.Combine(
                project,
                "source",
                report.RootElement.GetProperty("data").GetProperty("sourcePath").GetString()!
            );

        async Task<JsonDocument> Apply(string batch)
        {
            File.WriteAllText(ops, batch);
            return await Run(0, "edit apply", "edit", "apply", project, "--ops", ops);
        }
    }

    [Fact]
    public async Task CheckIncludesCapturedResourcesWhoseSectionsBecameInvalid()
    {
        var export = _root.CreateSubdirectory("capture").FullName;
        const string script = "Station/Panel/Scripts/Actions.hmi.yml";
        const string tags = "Station/Panel/HMI tags/Values.hmi.yml";
        Write(export, SourcePath, Source);
        Write(
            export,
            script,
            """
            #Version: 2.0
            ScriptModules:
              Actions:
                ObjectType: HmiScriptModule
                ScriptFile: Actions.hmi.js
            """
        );
        Write(export, "Station/Panel/Scripts/Actions.hmi.js", "export function Test() {}\n");
        Write(
            export,
            tags,
            """
            #Version: 2.0
            TagTables:
              Values:
                ObjectType: HmiTagTable
                SimpleTags:
                  Flag:
                    ObjectType: HmiSimpleTag
                    DataType: Bool
            """
        );
        var project = Path.Combine(_root.FullName, "Resources.deifinu");
        using var created = await Run(
            0,
            "project create",
            "project",
            "create",
            project,
            "--from",
            export
        );
        var retained = Path.Combine(project, "source");
        Assert.True(File.Exists(Path.Combine(retained, script)));
        Assert.True(File.Exists(Path.Combine(retained, tags)));
        Write(retained, script, "#Version: 2.0\nScriptModules: []\n");
        Write(retained, tags, "#Version: 2.0\nTagTables: []\n");
        using var result = await Run(1, "check", "check", project);
        var codes = result
            .RootElement.GetProperty("diagnostics")
            .EnumerateArray()
            .Select(issue => issue.GetProperty("code").GetString())
            .ToArray();
        Assert.Contains("invalid_script_import_source", codes);
        Assert.Contains("invalid_tag_table_source", codes);

        static void Write(string directory, string relative, string data)
        {
            var path = Path.Combine(directory, relative);
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            File.WriteAllText(path, data);
        }
    }

    [Fact]
    public async Task ScreenFileEventPackageUsesTheActualFilenameStem()
    {
        var screen = Path.Combine(_root.FullName, "Copy.screen.hmi.yml");
        var batch = Path.Combine(_root.FullName, "event.json");
        var output = Path.Combine(_root.FullName, "out");
        File.WriteAllText(screen, Source);
        File.WriteAllText(
            batch,
            """
            {"screen":"Test","operations":[
              {"op":"setEvent","item":"Start","event":"Tapped","action":{"kind":"script","script":"return;"}}]}
            """
        );

        using var edited = await Run(
            0,
            "edit screen-file",
            "edit",
            "screen-file",
            screen,
            "--ops",
            batch,
            "--out",
            output
        );

        Assert.Contains(
            "Copy.screen.VirtualEventModule.hmi.js",
            File.ReadAllText(Path.Combine(output, "Copy.screen.hmi.yml"))
        );
        Assert.True(File.Exists(Path.Combine(output, "Copy.screen.VirtualEventModule.hmi.js")));
        using var checkedScreen = await Run(
            0,
            "check",
            "check",
            Path.Combine(output, "Copy.screen.hmi.yml")
        );
    }

    [Fact]
    public async Task ImportHandoffRequiresExactReplacementChoiceAndRechecksTheFreshExport()
    {
        var (project, targetScreen, ops, _) = await CreateProject();
        var target = Path.Combine(_root.FullName, "export");
        var planPath = Path.Combine(_root.FullName, "tia-plan.json");
        var destination = Path.Combine(_root.FullName, "handoff");
        using var edit = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops);
        using var planned = await Run(
            0,
            "tia plan",
            "tia",
            "plan",
            project,
            "--target-export",
            target,
            "--device",
            "Station/Panel",
            "--screen",
            "Test",
            "--out",
            planPath
        );
        Assert.Equal("screen_replace_required", ErrorCode(planned));
        Assert.False(Directory.Exists(destination));

        var review = EditorImportPlanSession
            .Refresh(EditorImportPlanSession.ReadDocument(planPath))
            .Document;
        Assert.Throws<InvalidDataException>(() =>
            EditorImportPlanSession.Approve(review, new HashSet<string>(), destination)
        );
        Assert.False(Directory.Exists(destination));

        var choices = new HashSet<string>(StringComparer.Ordinal) { SourcePath };
        File.AppendAllText(targetScreen, "\n# External TIA edit\n");
        Assert.Throws<InvalidDataException>(() =>
            EditorImportPlanSession.Approve(review, choices, destination)
        );
        Assert.False(Directory.Exists(destination));

        File.WriteAllText(targetScreen, Source);
        var receipt = EditorImportPlanSession.Approve(
            review,
            choices,
            destination,
            EditorProjectSnapshot.Open(project)
        );
        Assert.Equal(Source, File.ReadAllText(Path.Combine(destination, "backup", SourcePath)));
        Assert.Equal(
            Source.Replace("Left: 12", "Left: 40", StringComparison.Ordinal),
            File.ReadAllText(Path.Combine(destination, "approved", SourcePath))
        );
        Assert.Empty(Directory.EnumerateFileSystemEntries(Path.Combine(destination, "workspace")));
        Assert.True(File.Exists(Path.Combine(destination, "instructions.txt")));
        var planBytes = File.ReadAllBytes(Path.Combine(destination, "plan.json"));
        using var published = JsonDocument.Parse(planBytes);
        Assert.Equal(published.RootElement.GetProperty("planId").GetString(), receipt.PlanId);
        Assert.NotEqual(review.Review.PlanId, receipt.PlanId);
        Assert.Equal(VciImportFileHashes.Digest(planBytes), receipt.PlanDigest);
        Assert.Throws<IOException>(() =>
            EditorImportPlanSession.Approve(review, choices, destination)
        );
    }

    [Fact]
    public async Task BatchWithASecondInvalidEditDoesNotChangeTheProject()
    {
        var (project, _, ops, view) = await CreateProject();
        File.WriteAllText(
            ops,
            """
            {"screen":"Test","operations":[
              {"op":"moveItem","item":"Start","left":40},
              {"op":"moveItem","item":"Missing","left":15}]}
            """
        );
        var originalView = File.ReadAllText(view);

        using var result = await Run(1, "edit apply", "edit", "apply", project, "--ops", ops);

        Assert.Empty(result.RootElement.GetProperty("changed").EnumerateArray());
        Assert.Equal(Source, File.ReadAllText(Path.Combine(project, "source", SourcePath)));
        Assert.Equal(originalView, File.ReadAllText(view));
    }

    [Fact]
    public async Task FailedReplaceRollsBackAnEarlierSourceWrite()
    {
        var (project, _, ops, view) = await CreateProject();
        var originalView = File.ReadAllText(view);
        using (File.Open(view, FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            using var rejected = await Run(1, "edit apply", "edit", "apply", project, "--ops", ops);
            Assert.Empty(rejected.RootElement.GetProperty("changed").EnumerateArray());
        }

        Assert.Equal(Source, File.ReadAllText(Path.Combine(project, "source", SourcePath)));
        Assert.Equal(originalView, File.ReadAllText(view));
        using var reapplied = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops);
    }

    [Fact]
    public async Task ASecondProjectWriterCannotOpenTheProjectLock()
    {
        var (project, _, ops, _) = await CreateProject();
        using (
            File.Open(
                Path.Combine(project, ".editor", "write.lock"),
                FileMode.OpenOrCreate,
                FileAccess.ReadWrite,
                FileShare.None
            )
        )
        {
            using var rejected = await Run(1, "edit apply", "edit", "apply", project, "--ops", ops);
            Assert.Contains(
                "in use",
                rejected
                    .RootElement.GetProperty("diagnostics")[0]
                    .GetProperty("message")
                    .GetString(),
                StringComparison.OrdinalIgnoreCase
            );
        }

        Assert.Equal(Source, File.ReadAllText(Path.Combine(project, "source", SourcePath)));
    }

    [Fact]
    public async Task CreateAndInspectAnEmptyProject()
    {
        var project = Path.Combine(_root.FullName, "Empty.deifinu");
        using var created = await Run(0, "project create", "project", "create", project);
        using var inspected = await Run(0, "project inspect", "project", "inspect", project);
        Assert.Empty(
            inspected.RootElement.GetProperty("data").GetProperty("screens").EnumerateArray()
        );
        using var check = await Run(0, "check", "check", project);
        Assert.Empty(check.RootElement.GetProperty("diagnostics").EnumerateArray());
    }

    [Fact]
    public async Task CheckReportsDamagedRawScreen()
    {
        var (project, _, _, _) = await CreateProject();
        File.WriteAllText(Path.Combine(project, "source", SourcePath), "#Version: 2.0\nScreens: {");

        using var result = await Run(1, "check", "check", project, "--screen", "Test");

        Assert.Equal("invalid-yaml", ErrorCode(result));
    }

    private async Task<(string Bundle, string Screen, string Companion, string Fixture)> CreateNativeFaceplateBundle()
    {
        const string screen = "Demo/Panel/Screens/Overview.screen.hmi.yml";
        const string companion = "Overview.screen.VirtualEventModule.hmi.js";
        var fixture = Path.Combine(AppContext.BaseDirectory, "producer-rdf");
        var saved = Path.Combine(fixture, "project", "IM", "HMI", "I", "1", "Saved");
        var workspace = _root.CreateSubdirectory("workspace").FullName;
        var screens = Directory.CreateDirectory(Path.GetDirectoryName(Path.Combine(workspace, screen))!);
        File.Copy(Path.Combine(fixture, "faceplate-screen.hmi.yml"), Path.Combine(workspace, screen));
        File.Copy(Path.Combine(fixture, companion), Path.Combine(screens.FullName, companion));
        var staged = await NativeRdfFaceplateCapture.StageAsync(saved, CancellationToken.None, "Outer_V_1_0");
        var registry = FaceplateRegistry.Open(Path.Combine(_root.FullName, "registry"));
        var review = registry.Review(staged.Capture, staged.Dependencies);
        registry.Register(staged.Capture, review.Token, dependencies: staged.Dependencies);
        var bundle = Path.Combine(_root.FullName, "native.deifinu");
        var options = new VciCompiledGraphicsOptions(saved) { ConfirmUnverified = true };
        var document = VciSessionDocument.Read(workspace);
        Assert.False(document.Write(bundle, [screen], [], registry, options).Incomplete);
        return (bundle, screen, companion, fixture);
    }

    [Theory]
    [InlineData("missing")]
    [InlineData("hash")]
    [InlineData("cycle")]
    [InlineData("remapping")]
    public async Task CreateAndInspectRejectBrokenNativeFaceplateLinks(string problem)
    {
        var (bundle, _, _, _) = await CreateNativeFaceplateBundle();
        var project = Path.Combine(_root.FullName, "copy.deifinu");
        using var created = await Run(0, "project create", "project", "create", project, "--from", bundle);
        var manifest = JsonNode.Parse(File.ReadAllText(Path.Combine(bundle, "bundle.json")))!;
        var faceplates = manifest["contents"]!["faceplates"]!.AsArray();
        var parent = faceplates.Single(node => node!["children"] is JsonArray)!.AsObject();
        var child = parent["children"]![0]!.AsObject();
        switch (problem)
        {
            case "missing":
                parent.Remove("children");
                break;
            case "hash":
                child["contentHash"] = new string('0', 64);
                break;
            case "cycle":
                foreach (var key in new[] { "type", "version", "containedType", "path", "contentHash" })
                    child[key] = parent[key]!.DeepClone();
                var path = parent["path"]!.GetValue<string>();
                var definition = JsonNode.Parse(File.ReadAllText(Path.Combine(bundle, path)))!;
                var container = definition["screenItems"]!.AsArray()
                    .Single(item => item!["type"]?.GetValue<string>() == "HmiFaceplateContainer")!;
                container["properties"]!["ContainedType"] = parent["containedType"]!.DeepClone();
                foreach (var root in new[] { bundle, project })
                    File.WriteAllText(Path.Combine(root, path), definition.ToJsonString());
                break;
            case "remapping":
                var mapping = JsonNode.Parse(
                    """{"kind":"text","source":{"elementId":1},"target":{"elementId":2}}"""
                )!;
                parent["listRemappings"] = new JsonArray(mapping, mapping.DeepClone());
                break;
        }
        foreach (var root in new[] { bundle, project })
            File.WriteAllText(Path.Combine(root, "bundle.json"), manifest.ToJsonString());

        var destination = Path.Combine(_root.FullName, "rejected.deifinu");
        using var rejected = await Run(1, "project create", "project", "create", destination, "--from", bundle);
        Assert.Equal("file_error", ErrorCode(rejected));
        Assert.False(Directory.Exists(destination));
        using var inspected = await Run(1, "project inspect", "project", "inspect", project);
        Assert.Equal("file_error", ErrorCode(inspected));
    }

    [Fact]
    public async Task CreatePreservesNativeFaceplateEventsAndSchemaAcrossEdits()
    {
        var (bundle, screen, companion, fixture) = await CreateNativeFaceplateBundle();
        var manifest = JsonNode.Parse(File.ReadAllText(Path.Combine(bundle, "bundle.json")))!;
        Assert.Equal("0.6", manifest["schemaVersion"]!.GetValue<string>());

        var project = Path.Combine(_root.FullName, "copy.deifinu");
        using var created = await Run(0, "project create", "project", "create", project, "--from", bundle);
        var source = Path.Combine(project, "source", screen);
        var module = Path.Combine(Path.GetDirectoryName(source)!, companion);
        Assert.Equal(File.ReadAllBytes(Path.Combine(fixture, companion)), File.ReadAllBytes(module));
        var ops = Path.Combine(_root.FullName, "edit.json");
        File.WriteAllText(
            ops,
            """
            {"screen":"Overview","operations":[{"op":"setEvent","item":"Valve","event":"Pulse",
              "action":{"kind":"script","script":"HMIRuntime.Trace(Code + 1);"}}]}
            """
        );
        using var applied = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops);
        using var reopened = await Run(0, "project inspect", "project", "inspect", project);
        Assert.Contains("VirtualEventModule.Deifinu_Pulse_1", File.ReadAllText(source));
        Assert.Contains("VirtualEventModule.Pump_OnPulse", File.ReadAllText(source));
        Assert.Contains("Deifinu_Pulse_1(item, Code)", File.ReadAllText(module));
        Assert.Contains("HMIRuntime.Trace(Code + 1);", File.ReadAllText(module));
        var copy = JsonNode.Parse(File.ReadAllText(Path.Combine(project, "bundle.json")))!;
        Assert.Equal("0.6", copy["schemaVersion"]!.GetValue<string>());
        var faceplates = copy["contents"]!["faceplates"]!.AsArray();
        Assert.Equal(2, faceplates.Count);
        Assert.True(JsonNode.DeepEquals(manifest["contents"]!["faceplates"], faceplates));
        foreach (var faceplate in faceplates)
        {
            var path = faceplate!["path"]!.GetValue<string>();
            Assert.Equal(File.ReadAllBytes(Path.Combine(bundle, path)), File.ReadAllBytes(Path.Combine(project, path)));
        }

        using var undo = await Run(0, "edit undo", "edit", "undo", project);
        Assert.Equal(File.ReadAllBytes(Path.Combine(bundle, "source", screen)), File.ReadAllBytes(source));
        Assert.Equal(File.ReadAllBytes(Path.Combine(fixture, companion)), File.ReadAllBytes(module));
    }

    [Fact]
    public async Task CreateRejectsAnUnsupportedBundleVersion()
    {
        var bundle = CreateFixtureBundle();
        var manifestPath = Path.Combine(bundle, "bundle.json");
        var manifest = JsonNode.Parse(File.ReadAllText(manifestPath))!.AsObject();
        manifest["schemaVersion"] = "99.0";
        File.WriteAllText(manifestPath, manifest.ToJsonString());
        var project = Path.Combine(_root.FullName, "copy.deifinu");

        using var rejected = await Run(1, "project create", "project", "create", project, "--from", bundle);

        Assert.Equal("file_error", ErrorCode(rejected));
        Assert.False(Directory.Exists(project));
    }

    [Fact]
    public async Task CreateKeepsReferencedFilesOutsideTheProducersUsualDirectories()
    {
        var bundle = CreateFixtureBundle();
        var manifestPath = Path.Combine(bundle, "bundle.json");
        var manifest = JsonNode.Parse(File.ReadAllText(manifestPath))!.AsObject();
        var contents = manifest["contents"]!.AsObject();
        var oldView = contents["screens"]![0]!.GetValue<string>();
        const string view = "payload/display.json";
        const string inventory = "payload/metadata.json";
        const string scenario = "scenario-files/test.json";
        const string faceplate = "reusable/definition.json";
        const string companion = "companion-files/detail.hmi.yml";
        var references = new[] { view, inventory, scenario, faceplate, companion };
        foreach (var path in references)
        {
            Directory.CreateDirectory(Path.GetDirectoryName(Path.Combine(bundle, path))!);
        }

        File.Move(Path.Combine(bundle, oldView), Path.Combine(bundle, view));
        File.Move(
            Path.Combine(bundle, contents["inventory"]!.GetValue<string>()),
            Path.Combine(bundle, inventory)
        );
        File.WriteAllText(Path.Combine(bundle, scenario), """{"name":"Default", "values":{}}""");
        File.WriteAllText(Path.Combine(bundle, faceplate), """{"name":"Test definition"}""");
        File.WriteAllText(Path.Combine(bundle, companion), "#Version: 2.0");
        contents["screens"] = new JsonArray(JsonValue.Create(view));
        contents["inventory"] = inventory;
        contents["scenarios"] = new JsonArray(JsonValue.Create(scenario));
        contents["faceplates"] = JsonNode.Parse(
            $$"""[{"type":"Test","version":"1.0","path":"{{faceplate}}","files":["{{companion}}"]}]"""
        );
        File.WriteAllText(manifestPath, manifest.ToJsonString());

        var project = Path.Combine(_root.FullName, "copy.deifinu");
        using var created = await Run(
            0,
            "project create",
            "project",
            "create",
            project,
            "--from",
            bundle
        );
        foreach (var path in references)
        {
            Assert.Equal(
                File.ReadAllBytes(Path.Combine(bundle, path)),
                File.ReadAllBytes(Path.Combine(project, path))
            );
        }

        var batch = Path.Combine(_root.FullName, "move.json");
        File.WriteAllText(batch, Operations);
        using var edited = await Run(0, "edit apply", "edit", "apply", project, "--ops", batch);
        Assert.NotEqual(
            File.ReadAllText(Path.Combine(bundle, view)),
            File.ReadAllText(Path.Combine(project, view))
        );
    }

    [Theory]
    [InlineData("missing/inventory.json")]
    [InlineData("../inventory.json")]
    [InlineData(".editor/inventory.json")]
    public async Task CreateRejectsMissingOrUnsafeManifestReferences(string reference)
    {
        var bundle = CreateFixtureBundle();
        var manifestPath = Path.Combine(bundle, "bundle.json");
        var manifest = JsonNode.Parse(File.ReadAllText(manifestPath))!.AsObject();
        manifest["contents"]!["inventory"] = reference;
        File.WriteAllText(manifestPath, manifest.ToJsonString());
        var project = Path.Combine(_root.FullName, "copy.deifinu");

        using var result = await Run(
            1,
            "project create",
            "project",
            "create",
            project,
            "--from",
            bundle
        );

        Assert.False(Directory.Exists(project));
    }

    [Fact]
    public async Task UnlistedTagFileCannotSupplyATagToTheEditor()
    {
        var bound = Source.Replace(
            "Text: Start",
            """
            Text: Start
                        Dynamics:
                          Text:
                            ObjectType: HmiTagDynamic
                            Tag: ExistingTag
                            Direction: Read
                            Property: Text
            """,
            StringComparison.Ordinal
        );
        var bundle = CreateFixtureBundle(bound);
        var project = Path.Combine(_root.FullName, "copy.deifinu");
        using var created = await Run(
            0,
            "project create",
            "project",
            "create",
            project,
            "--from",
            bundle
        );
        var tags = Path.Combine(project, "source/Station/Panel/HMI tags");
        Directory.CreateDirectory(tags);
        File.WriteAllText(
            Path.Combine(tags, "unlisted.tagtable.hmi.yml"),
            """
            #Version: 2.0
            TagTables:
              Unlisted:
                ObjectType: HmiTagTable
                SimpleTags:
                  HiddenTag:
                    ObjectType: HmiSimpleTag
                    DataType: Bool
            """
        );
        using var inventory = await Run(
            0,
            "project inspect",
            "project",
            "inspect",
            project,
            "--kind",
            "tags"
        );
        Assert.Empty(
            inventory.RootElement.GetProperty("data").GetProperty("tagTables").EnumerateArray()
        );
        var batch = Path.Combine(_root.FullName, "bind.json");
        File.WriteAllText(
            batch,
            """
            {"screen":"Test","operations":[
              {"op":"bindTag","item":"Start","property":"Text","tag":"HiddenTag"}]}
            """
        );

        using var edited = await Run(1, "edit apply", "edit", "apply", project, "--ops", batch);

        Assert.Equal("tag_not_found", ErrorCode(edited));
        Assert.Equal(bound, File.ReadAllText(Path.Combine(project, "source", SourcePath)));
    }

    [Fact]
    public void StaleCompareOnlyInputPreventsAViewCommit()
    {
        const string guardPath = "source/Test.screen.TextLibrary.hmi.yml";
        const string viewPath = "screens/Test.json";
        byte[] external = Encoding.UTF8.GetBytes("external edit");
        byte[] previous = Encoding.UTF8.GetBytes("previous projection");
        byte[] next = Encoding.UTF8.GetBytes("new projection");
        Directory.CreateDirectory(Path.Combine(_root.FullName, "source"));
        Directory.CreateDirectory(Path.Combine(_root.FullName, "screens"));
        var source = Path.Combine(_root.FullName, guardPath);
        var view = Path.Combine(_root.FullName, viewPath);
        File.WriteAllBytes(source, external);
        File.WriteAllBytes(view, previous);

        using var transaction = EditorProjectTransaction.Open(_root.FullName);
        var change = new EditorProjectChange(viewPath, previous, next);
        var error = Assert.Throws<IOException>(() =>
            transaction.Commit([change], [new(guardPath, Encoding.UTF8.GetBytes("earlier read"))])
        );

        Assert.Contains("changed", error.Message);
        Assert.Equal(previous, File.ReadAllBytes(view));
        Assert.Equal(external, File.ReadAllBytes(source));
        transaction.Commit([change], [new(guardPath, external)]);
        Assert.Equal(next, File.ReadAllBytes(view));
        Assert.Equal(external, File.ReadAllBytes(source));
    }

    private string CreateFixtureBundle(string source = Source)
    {
        var workspace = _root.CreateSubdirectory("export");
        var input = Path.Combine(workspace.FullName, SourcePath);
        Directory.CreateDirectory(Path.GetDirectoryName(input)!);
        File.WriteAllText(input, source);
        var bundle = Path.Combine(_root.FullName, "input.deifinu");
        var document = VciSessionDocument.Read(workspace.FullName);
        document.Write(bundle, [SourcePath], []);
        return bundle;
    }

    private async Task<(string Project, string Ops, string View)> CreateBindingProject(
        string source
    )
    {
        var bundle = CreateFixtureBundle(source);
        const string tags = "source/Station/Panel/HMI tags/Captured.hmi.yml";
        const string faceplatePath = "faceplates/Motor/definition.json";
        Write(
            tags,
            """
            #Version: 2.0
            TagTables:
              Captured:
                ObjectType: HmiTagTable
                SimpleTags:
                  Flags:
                    ObjectType: HmiSimpleTag
                    DataType: Word
                  Counter:
                    ObjectType: HmiSimpleTag
                    DataType: Int
                  InitialSwitchState:
                    ObjectType: HmiSimpleTag
                    DataType: Bool
                  SwitchState:
                    ObjectType: HmiSimpleTag
                    DataType: Bool
                  Unsigned32:
                    ObjectType: HmiSimpleTag
                    DataType: UDInt
                  Signed64:
                    ObjectType: HmiSimpleTag
                    DataType: LInt
            """
        );
        Write(
            faceplatePath,
            """
            {"type":"Motor","version":"1.0","compiledName":"Motor_V_1_0",
            "interface":[{"$type":"VCS20FaceplateProperty","name":"Speed","dataType":"Int"}],
            "interfaceEvents":[{"name":"Pulse","params":[{"name":"Code","typeSpecifier":"Int, 0x3","isArray":false}]}]}
            """
        );
        Write("graphics/index.json", """{"graphics":[]}""");
        Write(
            "lists/index.json",
            """
            {"schemaVersion":"0.4","textLists":{"Messages":{"mode":"value","entries":[]}},
              "graphicLists":{"Icons":{"mode":"bit","entries":[]},
                "list-27":{"id":27,"mode":"bit","entries":[]},
                "list-5-27":{"id":27,"objectId":5,"mode":"bit","entries":[]}}}
            """
        );
        var definition = Path.Combine(bundle, faceplatePath);
        var digest = FaceplatePackage
            .Read(
                new FaceplateFileReader(),
                Path.GetDirectoryName(definition)!,
                File.ReadAllBytes(definition),
                null,
                null,
                requireViewerDefinition: true
            )
            .ContentHash;
        var manifestPath = Path.Combine(bundle, "bundle.json");
        var manifest = JsonNode.Parse(File.ReadAllText(manifestPath))!.AsObject();
        manifest["schemaVersion"] = "0.4";
        var contents = manifest["contents"]!.AsObject();
        contents["resources"] = new JsonArray(tags);
        contents["graphics"] = "graphics/index.json";
        contents["lists"] = "lists/index.json";
        contents["faceplates"] = new JsonArray(
            new JsonObject
            {
                ["type"] = "Motor",
                ["version"] = "1.0",
                ["containedType"] = "Motor_V_1_0",
                ["path"] = faceplatePath,
                ["contentHash"] = digest,
            }
        );
        File.WriteAllText(manifestPath, manifest.ToJsonString());

        var project = Path.Combine(_root.FullName, "Bindings.deifinu");
        using var created = await Run(
            0,
            "project create",
            "project",
            "create",
            project,
            "--from",
            bundle
        );
        return (
            project,
            Path.Combine(_root.FullName, "binding.json"),
            Assert.Single(Directory.EnumerateFiles(Path.Combine(project, "screens")))
        );

        void Write(string relative, string data)
        {
            var path = Path.Combine(bundle, relative);
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            File.WriteAllText(path, data);
        }
    }

    private async Task<(string Project, string Input, string Ops, string View)> CreateProject(
        string source = Source
    )
    {
        var workspace = _root.CreateSubdirectory("export");
        var input = Path.Combine(workspace.FullName, SourcePath);
        Directory.CreateDirectory(Path.GetDirectoryName(input)!);
        File.WriteAllText(input, source);
        var project = Path.Combine(_root.FullName, "Test.deifinu");
        var ops = Path.Combine(_root.FullName, "batch.json");
        File.WriteAllText(ops, Operations);
        using var result = await Run(
            0,
            "project create",
            "project",
            "create",
            project,
            "--from",
            workspace.FullName
        );
        return (
            project,
            input,
            ops,
            Assert.Single(Directory.EnumerateFiles(Path.Combine(project, "screens")))
        );
    }

    private async Task<JsonDocument> Run(
        int expectedExitCode,
        string command,
        params string[] arguments
    )
    {
        using var output = new StringWriter();
        using var error = new StringWriter();
        var cli = new CliApp(() => throw new InvalidOperationException(), _workers, output, error);
        var exitCode = await cli.RunAsync(arguments);
        Assert.True(
            exitCode == expectedExitCode,
            $"Unexpected exit code {exitCode}: {output} {error}"
        );
        Assert.Empty(error.ToString());
        Assert.Equal(0, _workers.Starts);
        var report = JsonDocument.Parse(output.ToString());
        Assert.Equal("1.0", report.RootElement.GetProperty("contract").GetString());
        Assert.Equal(command, report.RootElement.GetProperty("command").GetString());
        return report;
    }

    private static string? ErrorCode(JsonDocument report) =>
        Assert
            .Single(report.RootElement.GetProperty("diagnostics").EnumerateArray())
            .GetProperty("code")
            .GetString();

    public void Dispose()
    {
        _workers.Dispose();
        _root.Delete(recursive: true);
    }
}
