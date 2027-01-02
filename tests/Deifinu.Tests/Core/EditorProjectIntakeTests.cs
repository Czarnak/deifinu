using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Deifinu.Core.Editor;
using Deifinu.Core.Vci;
using Xunit;

namespace Deifinu.Tests.Core;

public sealed class EditorProjectIntakeTests : IDisposable
{
    private const string ScreenPath = "Station/Panel/Screens/Bench.screen.hmi.yml";
    private const string Source = "source/" + ScreenPath;
    private const string Companion = "Station/Panel/Screens/Bench.screen.VirtualEventModule.hmi.js";
    private const string Screen = """
        #Version: 2.0
        Screens:
          Bench:
            ObjectType: HmiScreen
            Width: 100
            Height: 100
            Layers:
              Layer_0:
                ObjectType: HmiLayerPart
                Items:
                  Valve:
                    ObjectType: HmiFaceplateContainer
                    ContainedType: DemoValve_V_1_0
                    Left: 210 # Keep this comment.
                    Top: 10
                    Width: 20
                    Height: 20
        """;
    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("deifinu-intake-");
    private string Destination => Path.Combine(_root.FullName, "Draft.deifinu");
    private string Export => Path.Combine(_root.FullName, "export");

    private static byte[] Encode(string value) =>
        [.. Encoding.UTF8.GetPreamble(), .. Encoding.UTF8.GetBytes(value)];

    private static byte[] Adjusted() => Encode(Screen.Replace("Left: 210", "Left: 180"));

    public EditorProjectIntakeTests()
    {
        Directory.CreateDirectory(Path.GetDirectoryName(Path.Combine(Export, ScreenPath))!);
        File.WriteAllBytes(Path.Combine(Export, ScreenPath), Encode(Screen));
        File.WriteAllText(Path.Combine(Export, Companion), "// Preserve this companion.\r\n");
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void PublishesAdjustedWorkingCopyWithOriginalBaselineAndRegeneratedView(bool bundle)
    {
        var input = Export;
        if (bundle)
        {
            input = Path.Combine(_root.FullName, "Input.deifinu");
            VciSessionDocument.Read(Export).Write(input, [ScreenPath], []);
        }
        var original = Path.Combine(input, bundle ? Source : ScreenPath);
        using var intake = EditorProject.PrepareIntake(Destination, input);
        Assert.False(Path.Exists(Destination));
        var entry = Assert.Single(intake.Screens);
        Assert.Equal("Bench", entry.Name);
        Assert.Equal(Source, entry.SourcePath);
        Assert.Equal(Encode(Screen).LongLength, entry.Size);
        Assert.Equal(Convert.ToHexString(SHA256.HashData(Encode(Screen))), entry.Version);
        Assert.Equal(Encode(Screen), intake.Read(entry.SourcePath, entry.Version));

        var project = intake.Publish(new Dictionary<string, byte[]> { [Source] = Adjusted() });

        Assert.Equal(Destination, project.Root);
        Assert.Equal(Encode(Screen), File.ReadAllBytes(original));
        Assert.Equal(Encode(Screen), File.ReadAllBytes(project.ResolveBaseline(Source)));
        Assert.Equal(Adjusted(), File.ReadAllBytes(project.Resolve(Source)));
        Assert.Equal(
            File.ReadAllBytes(Path.Combine(Export, Companion)),
            File.ReadAllBytes(project.Resolve("source/" + Companion))
        );
        Assert.All(project.Baseline, entry =>
            Assert.Equal(entry.Hash, EditorProject.HashFile(project.ResolveBaseline(entry.Path))));
        Assert.False(File.Exists(project.Resolve(EditorProjectHistory.RelativePath)));
        var reopened = EditorProject.Open(Destination);
        var screen = reopened.FindScreen("Bench");
        var valve = Assert.Single(Assert.Single(screen.View.Root.Children).Children);
        Assert.Equal(180d, valve.Geometry!.X);
        Assert.Equal("missing", valve.Faceplate?.Status);
        Assert.Equal(screen.ViewHash, project.FindScreen("Bench").ViewHash);
        Assert.Throws<ObjectDisposedException>(() => intake.Publish(new Dictionary<string, byte[]>()));
        Assert.Throws<ObjectDisposedException>(() => intake.Read(entry.SourcePath, entry.Version));
    }

    [Fact]
    public void EmptyPlanPreservesExistingViewAndSourceBytes()
    {
        var bundle = Path.Combine(_root.FullName, "Input.deifinu");
        VciSessionDocument.Read(Export).Write(bundle, [ScreenPath], []);
        using var intake = EditorProject.PrepareIntake(Destination, bundle);
        var project = intake.Publish(new Dictionary<string, byte[]>());
        foreach (var path in EditorProject.ReferencedEntries(project).Append(EditorProject.ManifestFile))
        {
            Assert.Equal(File.ReadAllBytes(Path.Combine(bundle, path)), File.ReadAllBytes(project.Resolve(path)));
        }
        Assert.Throws<IOException>(() => EditorProject.PrepareIntake(
            Path.Combine(_root.FullName, "Duplicate.deifinu"), Destination));
    }

    [Fact]
    public void RestrictsReadsToTheBoundScreenVersionAndCleansUpCancelledStages()
    {
        using (var intake = EditorProject.PrepareIntake(Destination, Export))
        {
            var screen = Assert.Single(intake.Screens);
            foreach (var (path, version) in new[]
            {
                (Source, "stale"),
                ("source/" + Companion, screen.Version),
                ("../" + Source, screen.Version),
                (EditorProject.MetadataFile, screen.Version),
            })
            {
                var error = Assert.Throws<EditorProjectException>(() => intake.Read(path, version));
                Assert.Equal("editor_file_unavailable", error.Code);
            }
        }
        Assert.False(Path.Exists(Destination));
        Assert.Empty(_root.GetDirectories(".deifinu-project-*"));
        Assert.Equal(Encode(Screen), File.ReadAllBytes(Path.Combine(Export, ScreenPath)));
    }

    [Theory]
    [InlineData("source/" + Companion)]
    [InlineData(EditorProject.MetadataFile)]
    [InlineData(".editor/baseline/" + Source)]
    [InlineData("../outside.screen.hmi.yml")]
    public void RejectsUnlistedReplacementsEvenAfterAValidOne(string path)
    {
        using var intake = EditorProject.PrepareIntake(Destination, Export);
        var edits = new Dictionary<string, byte[]> { [Source] = Adjusted(), [path] = Adjusted() };
        Assert.Throws<InvalidDataException>(() => intake.Publish(edits));
        Assert.False(Path.Exists(Destination));
        Assert.Equal(Encode(Screen), File.ReadAllBytes(Path.Combine(Export, ScreenPath)));
    }

    [Theory]
    [InlineData("broken")]
    [InlineData("rename")]
    [InlineData("resize")]
    [InlineData("script")]
    [InlineData("comment")]
    [InlineData("axis")]
    [InlineData("formatting")]
    [InlineData("order")]
    public void RejectsUnreadableOrNonPositionEdits(string problem)
    {
        using var intake = EditorProject.PrepareIntake(Destination, Export);
        var after = problem switch
        {
            "rename" => Encode(Screen.Replace("Bench:", "Other:")),
            "resize" => Encode(Screen.Replace("Width: 20", "Width: 42")),
            "script" => Encode(Screen + "\n            EventHandlers: []"),
            "comment" => Encode(Screen.Replace(" # Keep this comment.", "")),
            "axis" => Encode(Screen + "\n            CenterX: 100"),
            "formatting" => Encode(Screen.Replace("Left: 210", "Left: 180").Replace("Top: 10", "Top:    10")),
            "order" => Encode(Screen.Replace("Left: 210", "X: 180").Replace("Top: 10", "Left: 180").Replace("X: 180", "Top: 10")),
            _ => "invalid"u8.ToArray(),
        };
        Assert.Throws<InvalidDataException>(() =>
            intake.Publish(new Dictionary<string, byte[]> { [Source] = after }));
        Assert.False(Path.Exists(Destination));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void AllowsThePlannerToSupplyMissingPositionFields(bool flow)
    {
        var source = flow
            ? Screen[..Screen.IndexOf("ObjectType: HmiFaceplateContainer", StringComparison.Ordinal)]
                + "{ ObjectType: HmiRectangle, Top: 10, Width: 20, Height: 20 }"
            : Screen.Replace("Left: 210 # Keep this comment.", "# Keep this comment.");
        source = source.ReplaceLineEndings("\r\n");
        var adjusted = flow
            ? source.Replace("{ ObjectType", "{ Left: 180, ObjectType")
            : source + "\r\n            Left: 180\r\n";
        File.WriteAllBytes(Path.Combine(Export, ScreenPath), Encode(source));
        using var intake = EditorProject.PrepareIntake(Destination, Export);
        var project = intake.Publish(new Dictionary<string, byte[]> { [Source] = Encode(adjusted) });
        Assert.Equal(Encode(adjusted), File.ReadAllBytes(project.Resolve(Source)));
        Assert.Equal(Encode(source), File.ReadAllBytes(project.ResolveBaseline(Source)));
    }

    [Fact]
    public void EarlierInsertionAndFinalScalarReplacementKeepTheOriginalUnterminatedLine()
    {
        var source = """
            #Version: 2.0
            Screens:
              Bench:
                ObjectType: HmiScreen
                Width: 100
                Height: 100
                Layers:
                  Layer_0:
                    ObjectType: HmiLayerPart
                    Items:
                      Line:
                        ObjectType: HmiLine
                        X1: 210
                        X2: 220
                      Valve:
                        ObjectType: HmiRectangle
                        Width: 20
                        Height: 20
                        Left: 210
            """.ReplaceLineEndings("\r\n");
        var adjusted = source.Replace("X2: 220", "X2: 220\r\n            Left: -20")
            .Replace("Left: 210", "Left: 180");
        File.WriteAllBytes(Path.Combine(Export, ScreenPath), Encode(source));
        using var intake = EditorProject.PrepareIntake(Destination, Export);
        var project = intake.Publish(new Dictionary<string, byte[]> { [Source] = Encode(adjusted) });
        Assert.Equal(Encode(adjusted), File.ReadAllBytes(project.Resolve(Source)));
        Assert.Equal(Encode(source), File.ReadAllBytes(project.ResolveBaseline(Source)));
    }

    [Fact]
    public void AdjustedProjectionSharesTheBundleBudgetWithRetainedDefinitions()
    {
        var bundle = Path.Combine(_root.FullName, "Input.deifinu");
        VciSessionDocument.Read(Export).Write(bundle, [ScreenPath], []);
        var path = Path.Combine(bundle, EditorProject.ManifestFile);
        var manifest = EditorProject.ReadJson<JsonObject>(path);
        manifest["schemaVersion"] = "0.5";
        var definitions = new JsonArray();
        manifest["contents"]!["faceplates"] = definitions;
        var padding = new string(' ', 64 * 1024);
        for (var index = 0; index < 4; index++)
        {
            var file = $"faceplates/Valve{index}/definition.json";
            definitions.Add(new JsonObject { ["path"] = file });
            var full = Path.Combine(bundle, file);
            Directory.CreateDirectory(Path.GetDirectoryName(full)!);
            using var writer = File.CreateText(full);
            writer.Write("{}");
            writer.Write(padding.AsSpan(2));
            for (var page = 1; page < 256; page++)
                writer.Write(padding);
        }
        File.WriteAllText(path, manifest.ToJsonString());

        using var intake = EditorProject.PrepareIntake(Destination, bundle);
        var error = Assert.Throws<IOException>(() =>
            intake.Publish(new Dictionary<string, byte[]> { [Source] = Adjusted() }));
        Assert.Contains("64 MiB projection limit", error.Message, StringComparison.Ordinal);
        Assert.False(Path.Exists(Destination));
    }

    [Fact]
    public void RejectsUtf16EvenWhenTheInputHadNoUtf8Preamble()
    {
        File.WriteAllText(Path.Combine(Export, ScreenPath), Screen);
        using var intake = EditorProject.PrepareIntake(Destination, Export);
        var after = Screen.Replace("Left: 210", "Left: 180");
        byte[] bytes = [.. Encoding.Unicode.GetPreamble(), .. Encoding.Unicode.GetBytes(after)];
        Assert.Throws<InvalidDataException>(() =>
            intake.Publish(new Dictionary<string, byte[]> { [Source] = bytes }));
        Assert.False(Path.Exists(Destination));
    }

    [Fact]
    public void RejectsOversizedSourceBeforeProjection()
    {
        using var intake = EditorProject.PrepareIntake(Destination, Export);
        var edits = new Dictionary<string, byte[]> { [Source] = new byte[EditorProjectSnapshot.MaximumFileSize + 1] };
        var error = Assert.Throws<EditorProjectException>(() => intake.Publish(edits));
        Assert.Equal("editor_file_too_large", error.Code);
        Assert.False(Path.Exists(Destination));
    }

    [Theory]
    [InlineData(Source)]
    [InlineData("source/" + Companion)]
    [InlineData(".editor/baseline/" + Source)]
    [InlineData(EditorProject.ManifestFile)]
    [InlineData(EditorProject.MetadataFile)]
    [InlineData(EditorProjectHistory.RelativePath)]
    [InlineData("extra.txt")]
    [InlineData("view")]
    public void RechecksStagedVersionsBeforePublication(string path)
    {
        using var intake = EditorProject.PrepareIntake(Destination, Export);
        var stage = Assert.Single(_root.GetDirectories(".deifinu-project-*"));
        var project = EditorProject.Open(Path.Combine(stage.FullName, "project.deifinu"));
        File.AppendAllText(project.Resolve(path == "view" ? project.FindScreen("Bench").ViewPath : path), "\n");
        var error = Assert.Throws<EditorProjectException>(() => intake.Publish(new Dictionary<string, byte[]>()));
        Assert.Equal("project_changed", error.Code);
        Assert.False(Path.Exists(Destination));
    }

    [Fact]
    public void RejectsExternalInputDriftWithoutRevertingIt()
    {
        using var intake = EditorProject.PrepareIntake(Destination, Export);
        var original = Path.Combine(Export, ScreenPath);
        File.AppendAllText(original, "\n# Independent edit");
        var bytes = File.ReadAllBytes(original);
        var error = Assert.Throws<EditorProjectException>(() =>
            intake.Publish(new Dictionary<string, byte[]> { [Source] = Adjusted() }));
        Assert.Equal("project_changed", error.Code);
        Assert.Equal(bytes, File.ReadAllBytes(original));
        Assert.False(Path.Exists(Destination));
    }

    [Theory]
    [InlineData("Station/Panel/Screens/Desk.screen.hmi.yml", false)]
    [InlineData("Station/Panel/Screens/Bench.screen.VirtualTriggerModule.hmi.js", false)]
    [InlineData("scenarios/extra.json", true)]
    public void RejectsNewEligibleFilesInTheInputDuringPlanning(string path, bool bundle)
    {
        var input = Export;
        if (bundle)
        {
            input = Path.Combine(_root.FullName, "Input.deifinu");
            VciSessionDocument.Read(Export).Write(input, [ScreenPath], []);
        }
        using var intake = EditorProject.PrepareIntake(Destination, input);
        var added = Path.Combine(input, path);
        Directory.CreateDirectory(Path.GetDirectoryName(added)!);
        File.WriteAllText(added, path.EndsWith(".yml", StringComparison.Ordinal)
            ? Screen.Replace("Bench:", "Desk:") : bundle ? "{}" : "// New trigger module");
        var error = Assert.Throws<EditorProjectException>(() => intake.Publish(new Dictionary<string, byte[]>()));
        Assert.Equal("project_changed", error.Code);
        Assert.True(File.Exists(added));
        Assert.False(Path.Exists(Destination));
    }

    [Fact]
    public void CannotOverwriteADestinationCreatedWhilePlanning()
    {
        using var intake = EditorProject.PrepareIntake(Destination, Export);
        Directory.CreateDirectory(Destination);
        var other = Path.Combine(Destination, "other.txt");
        File.WriteAllText(other, "unrelated");
        Assert.ThrowsAny<IOException>(() => intake.Publish(new Dictionary<string, byte[]>()));
        Assert.Equal(other, Assert.Single(Directory.GetFiles(Destination)));
        Assert.Equal("unrelated", File.ReadAllText(other));
    }

    public void Dispose() => _root.Delete(recursive: true);
}
