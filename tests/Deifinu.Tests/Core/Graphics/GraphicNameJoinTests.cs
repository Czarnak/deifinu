using Deifinu.Core.Graphics;
using Deifinu.Core.Vci;
using Xunit;
using YamlDotNet.RepresentationModel;

namespace Deifinu.Tests.Core.Graphics;

public sealed class GraphicNameJoinTests
{
    [Fact]
    public async Task LeavesBothKindsOfNameConflictUnnamedAndReportsUnjoinedAndUnavailableReferences()
    {
        var device = CreateDevice((7, "Conflicts"));
        var references = new CompiledGraphicReferences(
            [
                new(new("A", "Graphic"), 20),
                new(new("B", "Graphic"), 20),
                new(new("C", "Graphic"), 21),
                new(new("D", "Graphic"), 22),
                new(new("E", "Graphic"), 23),
            ],
            []
        );
        var workspace = new[]
        {
            Screen(
                "Conflicts",
                """
                Layers:
                  Main:
                    Items:
                      A: {Graphic: GraphicCollection.One}
                      B: {Graphic: GraphicCollection.Two}
                      C: {Graphic: GraphicCollection.Two}
                      D: {Graphic: GraphicCollection.Unreadable}
                      E: {Graphic: GraphicCollection.Good}
                      F: {Graphic: GraphicCollection.Unjoined}
                """
            ),
        };

        var join = new GraphicNameJoin((_, _, _) => Task.FromResult(references), progress: null);
        var result = await join.JoinAsync(
            device,
            workspace,
            new HashSet<int> { 20, 21, 23 }
        );

        Assert.Equal(new KeyValuePair<int, string>(23, "Good"), Assert.Single(result.Names));
        Assert.Equal(
            3,
            result.Diagnostics.Count(diagnostic => diagnostic.Code == "graphic-name-conflict")
        );
        Assert.Contains(result.Diagnostics, diagnostic =>
            diagnostic
                is { Code: "graphic-reference-unreadable", Id: 22, GraphicName: "Unreadable" }
        );
        Assert.Contains(result.Diagnostics, diagnostic =>
            diagnostic is { Code: "graphic-reference-unjoined", GraphicName: "Unjoined" }
        );
    }

    [Fact]
    public async Task UsesCompiledNamesForUnusedImagesAndPreservesThemWhenVciAssociationsDisagree()
    {
        var device = CreateDevice((11, "Names")) with
        {
            GraphicNames =
            [
                new(20, "Compiled brand"),
                new(21, "Library only"),
                new(22, "Ambiguous name"),
                new(23, "Ambiguous name"),
                new(24, "Unreadable map entry"),
            ],
        };
        var references = new CompiledGraphicReferences(
            [
                new(new("Logo", "Graphic"), 20),
                new(new("Stale", "Graphic"), 50),
                new(new("Fallback", "Graphic"), 51),
                new(new("Ambiguous", "Graphic"), 22),
            ],
            []
        );
        var workspace = new[]
        {
            Screen(
                "Names",
                """
                Layers:
                  Main:
                    Items:
                      Logo: {Graphic: GraphicCollection.Previous brand}
                      Stale: {Graphic: GraphicCollection.Compiled brand}
                      Fallback: {Graphic: GraphicCollection.Recovered}
                      Ambiguous: {Graphic: GraphicCollection.Cannot guess}
                """
            ),
        };

        var join = new GraphicNameJoin((_, _, _) => Task.FromResult(references), progress: null);
        var result = await join.JoinAsync(
            device,
            workspace,
            new HashSet<int> { 20, 21, 22, 23, 50, 51 }
        );

        Assert.Equal("Compiled brand", result.Names[20]);
        Assert.Equal("Library only", result.Names[21]);
        Assert.Equal("Recovered", result.Names[51]);
        Assert.Equal(3, result.Names.Count);
        Assert.Equal(
            5,
            result.Diagnostics.Count(diagnostic => diagnostic.Code == "graphic-name-conflict")
        );
        Assert.Contains(result.Diagnostics, diagnostic =>
            diagnostic
                is {
                    Code: "graphic-reference-unreadable",
                    Id: 24,
                    GraphicName: "Unreadable map entry"
                }
        );
    }

    [Fact]
    public async Task ReportsAnUnavailableScreenAndIgnoresUnalignedConverterEntries()
    {
        var device = CreateDevice((13, "Evolved"), (14, "Broken"));
        var references = new CompiledGraphicReferences(
            [],
            [new(new("Lamp", "AlternateGraphic"), GraphicConverterKind.Tag, 20, [21, 22])]
        );
        var workspace = new[]
        {
            Screen(
                "Evolved",
                """
                ValueConverters:
                  State:
                    Default AS Ref: GraphicCollection.Default
                    Entries:
                      Entry_0: {Value AS Ref: GraphicCollection.Stale}
                Layers:
                  Main:
                    Items:
                      Lamp:
                        Dynamics:
                          AlternateGraphic:
                            ObjectType: HmiTagDynamic
                            ValueConverter: State
                """
            ),
            Screen(
                "Broken",
                """
                Layers:
                  Main:
                    Items:
                      Lamp: {Graphic: GraphicCollection.Inaccessible}
                """
            ),
            Screen(
                "NotCompiled",
                """
                Layers:
                  Main:
                    Items:
                      Lamp: {Graphic: GraphicCollection.New}
                """
            ),
        };

        var join = new GraphicNameJoin(
            (path, _, _) => path == device.ScreenPath(14)
                ? Task.FromException<CompiledGraphicReferences>(new InvalidDataException("Malformed screen"))
                : Task.FromResult(references),
            progress: null
        );
        var result = await join.JoinAsync(
            device,
            workspace,
            new HashSet<int> { 20, 21, 22 }
        );

        Assert.Equal(new KeyValuePair<int, string>(20, "Default"), Assert.Single(result.Names));
        Assert.Contains(result.Diagnostics, diagnostic =>
            diagnostic.GraphicName == "Stale" && diagnostic.Message.Contains("entry counts differ")
        );
        Assert.Contains(result.Diagnostics, diagnostic =>
            diagnostic.GraphicName == "Inaccessible"
            && diagnostic.Message.Contains("could not be decoded")
        );
        Assert.Contains(result.Diagnostics, diagnostic =>
            diagnostic.GraphicName == "New"
            && diagnostic.Message.Contains("absent from the compiled device")
        );
    }

    private static CompiledHmiDevice CreateDevice(params (int Id, string Name)[] screens) =>
        new("Saved", "I/0", null, screens.ToDictionary(screen => screen.Id, screen => screen.Name));

    private static VciScreenPackage Screen(string name, string body)
    {
        var yaml = new YamlStream();
        using var reader = new StringReader(
            $"Screens:\n  {name}:\n"
                + string.Join('\n', body.Split('\n').Select(line => $"    {line}"))
        );
        yaml.Load(reader);
        var source = new VciSource(
            $"Screens/{name}.screen.hmi.yml",
            ReadOnlyMemory<byte>.Empty,
            "2.0",
            false,
            (YamlMappingNode)yaml.Documents[0].RootNode
        );
        return new VciScreenPackage("Demo", source, null, null, null, null);
    }
}
