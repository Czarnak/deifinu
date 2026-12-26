using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Deifinu.Core.Editor;
using Xunit;

namespace Deifinu.Tests.Cli;

public sealed partial class CliEditorProjectTests(Xunit.Abstractions.ITestOutputHelper log)
{
    [Theory]
    [InlineData(true, "\r\n")]
    [InlineData(false, "\n")]
    public async Task EveryPrefixRestoresItsBytesReferencesAndView(bool bom, string newline)
    {
        const string extra = """
                      Light:
                        ObjectType: HmiRectangle
                        Left: 200
                        Top: 10
                        Width: 12
                        Height: 12
                      Outer:
                        ObjectType: HmiGroup
                        Left: 8
                        Top: 10
                        Width: 120
                        Height: 80
                        Items:
                          Inner:
                            ObjectType: HmiGroup
                            Left: 5
                            Top: 4
                            Width: 100
                            Height: 50
                            Items:
                              Lamp:
                                ObjectType: HmiRectangle
                                Left: 3 # Łódź – 灯
                                Top: 7
                                Width: 20
                                Height: 20
            """;
        const string custom = "views/Łódź/Panel.json";
        var source = (bom ? "\uFEFF" : "") + (Source + "\n" + extra + "\n").ReplaceLineEndings(newline);
        var bundle = CreateFixtureBundle(source);
        var manifest = Path.Combine(bundle, "bundle.json");
        var json = JsonNode.Parse(File.ReadAllBytes(manifest))!;
        var views = json["contents"]!["screens"]!.AsArray();
        Directory.CreateDirectory(Path.GetDirectoryName(Path.Combine(bundle, custom))!);
        File.Move(Path.Combine(bundle, views[0]!.GetValue<string>()), Path.Combine(bundle, custom));
        views[0] = custom;
        File.WriteAllText(manifest, json.ToJsonString());

        var project = Path.Combine(_root.FullName, "reversible.deifinu");
        var ops = Path.Combine(_root.FullName, "ops.json");
        using var created = await Run(0, "project create", "project", "create", project, "--from", bundle);
        var batches = new[]
        {
            """{"screen":"Test","operations":[{"op":"moveItemBy","item":"Start","dx":2,"dy":0}]}""",
            """
            {"screen":"Test","operations":[
              {"op":"setItemTexts","item":"Start","languages":["pl-PL","en-US"],"defaultLanguage":"pl-PL",
               "values":{"pl-PL":"Włącz","en-US":"Run"}},
              {"op":"setItemFonts","item":"Start","values":{"pl-PL":{"family":"Arial","size":20},
                "en-US":{"family":"Arial","size":16}}}]}
            """,
            """
            {"screen":"Test","operations":[
              {"op":"setEvent","item":"Start","event":"Tapped","action":{"kind":"script","script":"return;"}},
              {"op":"setPropertyScript","item":"Light","property":"BackColor","script":"return 0xFFAABBCC;"}]}
            """,
            """{"operations":[{"op":"copyScreen","screen":"Test","name":"Kopia"}]}""",
            """{"operations":[{"op":"renameScreen","screen":"Kopia","name":"Zapas"}]}""",
            """{"operations":[{"op":"deleteScreen","screen":"Zapas"}]}""",
        };
        var states = new List<Dictionary<string, byte[]>> { Snapshot() };
        AssertReferences(states[0], 0);
        for (var index = 0; index < batches.Length; index++)
        {
            log.WriteLine($"Apply prefix {index + 1}: {batches[index]}");
            File.WriteAllText(ops, batches[index]);
            using var applied = await Run(0, "edit apply", "edit", "apply", project, "--ops", ops);
            var state = Snapshot();
            states.Add(state);
            AssertReferences(state, index + 1);

            // A valid first operation cannot leak into the saved project if a later one fails.
            File.WriteAllText(ops, """
                {"screen":"Test","operations":[{"op":"moveItem","item":"Start","left":76},
                  {"op":"moveItemBy","item":"Lamp","dx":2,"dy":0}]}
                """);
            using var refused = await Run(1, "edit apply", "edit", "apply", project, "--ops", ops);
            Assert.Equal("locked_item", ErrorCode(refused));
            Assert.Empty(refused.RootElement.GetProperty("changed").EnumerateArray());
            AssertBytes(state, Snapshot(), $"rejection following {index + 1}");
        }
        for (var index = batches.Length - 1; index >= 0; index--)
        {
            log.WriteLine($"Undo to prefix {index}.");
            using var undo = await Run(0, "edit undo", "edit", "undo", project);
            var actual = Snapshot();
            AssertBytes(states[index], actual, $"undo to prefix {index}");
            AssertReferences(actual, index);
        }

        Dictionary<string, byte[]> Snapshot() =>
            Directory.EnumerateFiles(project, "*", SearchOption.AllDirectories)
                .ToDictionary(file => Path.GetRelativePath(project, file).Replace('\\', '/'), File.ReadAllBytes)
                .Where(entry => entry.Key != ".editor/write.lock")
                .ToDictionary();

        static void AssertBytes(Dictionary<string, byte[]> expected, Dictionary<string, byte[]> actual, string step)
        {
            Assert.True(expected.Keys.Order().SequenceEqual(actual.Keys.Order()), $"File list differs after {step}.");
            foreach (var (path, bytes) in expected)
                Assert.True(bytes.SequenceEqual(actual[path]), $"{path} differs after {step}.");
        }

        void AssertReferences(Dictionary<string, byte[]> state, int prefix)
        {
            // The six small batches fit below the 50-step and 64 MiB history retention limits.
            if (prefix == 0)
                Assert.False(state.ContainsKey(EditorProjectHistory.RelativePath));
            else
            {
                using var history = JsonDocument.Parse(state[EditorProjectHistory.RelativePath]);
                Assert.Equal(prefix, history.RootElement.GetProperty("steps").GetArrayLength());
            }
            Assert.Equal(Encoding.UTF8.GetBytes(source), state[".editor/baseline/source/" + SourcePath]);
            var expectedNames = prefix switch
            {
                4 => new[] { "Test", "Kopia" },
                5 => ["Test", "Zapas"],
                _ => ["Test"],
            };
            var contents = JsonNode.Parse(state["bundle.json"])!["contents"]!;
            var paths = contents["screens"]!.Deserialize<string[]>()!;
            Assert.Equal(custom, paths[0]);
            Assert.Equal(expectedNames.Length, paths.Length);
            var expectedSources = new List<string>();
            for (var index = 0; index < paths.Length; index++)
            {
                var name = expectedNames[index];
                var stem = $"Station/Panel/Screens/{name}.screen";
                var view = JsonNode.Parse(state[paths[index]])!;
                Assert.Equal(name, view["name"]!.GetValue<string>());
                Assert.Equal(stem + ".hmi.yml", view["sourcePath"]!.GetValue<string>());
                var node = view["root"]!;
                foreach (var child in new[] { "Layer_0", "Outer", "Inner", "Lamp" })
                    node = node["children"]!.AsArray().Single(item => item!["name"]!.GetValue<string>() == child)!;
                Assert.Equal(8 + 5 + 3, node["geometry"]!["x"]!.GetValue<double>());
                var button = view["root"]!["children"]![0]!["children"]!.AsArray()
                    .Single(item => item!["name"]!.GetValue<string>() == "Start")!;
                Assert.Equal(prefix == 0 ? 12 : 14, button["geometry"]!["x"]!.GetValue<double>());

                var path = "source/" + stem + ".hmi.yml";
                expectedSources.Add(path);
                Assert.Equal(bom, state[path].AsSpan().StartsWith(Encoding.UTF8.Preamble));
                var text = Encoding.UTF8.GetString(state[path]);
                Assert.Contains($"Left: 3 # Łódź – 灯{newline}", text);
                Assert.Contains($"Left: {(prefix == 0 ? 12 : 14)} # Original position{newline}", text);
                if (prefix >= 2)
                {
                    expectedSources.Add("source/" + stem + ".TextLibrary.hmi.yml");
                    expectedSources.Add("source/" + stem + ".FontLibrary.hmi.yml");
                    Assert.Contains("Włącz", Encoding.UTF8.GetString(state["source/" + stem + ".TextLibrary.hmi.yml"]));
                }
                if (prefix >= 3)
                {
                    foreach (var module in new[] { "VirtualEventModule", "VirtualTriggerModule" })
                    {
                        expectedSources.Add("source/" + stem + $".{module}.hmi.js");
                        Assert.Contains($"{name}.screen.{module}.hmi.js", text);
                    }
                }
            }
            Assert.Equal(expectedSources.Order(), contents["sources"]!.Deserialize<string[]>()!.Order());
            Assert.Equal(expectedSources.Order(), state.Keys.Where(path => path.StartsWith("source/", StringComparison.Ordinal)).Order());
        }
    }
}
