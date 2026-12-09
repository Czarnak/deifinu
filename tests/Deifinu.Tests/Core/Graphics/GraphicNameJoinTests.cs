using Deifinu.Core.Graphics;
using Deifinu.Core.Vci;
using Xunit;
using YamlDotNet.RepresentationModel;

namespace Deifinu.Tests.Core.Graphics;

public sealed class GraphicNameJoinTests
{
    [Fact]
    public async Task JoinsStaticAndConverterSlotsByScreenItemAndProperty()
    {
        using var tool = new FakeRdfTool();
        var device = CreateDevice(tool, (11, "Overview"), (22, "Detail"));
        WriteScreen(
            device,
            11,
            Item("Logo", 10, Property("Graphic", 20) + Property("AlternateGraphic", 21))
                + "<screenItemPart>"
                + Item("Lamp", 33, "", "itemDescription")
                + "</screenItemPart>"
                + Dynamic(33, "Graphic", 45)
                + Converter(45, 50, [0, 51, 52])
                + Item("Expression item", 34, "")
                + Dynamic(34, "Graphic", 46, "ExpressionDynamic,7")
                + Converter(46, 53, [54])
        );
        WriteScreen(device, 22, Item("Logo", 10, Property("Graphic", 60)));
        var workspace = new[]
        {
            Screen(
                "Overview",
                """
                ValueConverters:
                  State:
                    Default AS Ref: GraphicCollection.Neutral lamp
                    Entries:
                      Entry_0: {Value AS Ref: ''}
                      Entry_1: {Value AS Ref: GraphicCollection.Green lamp}
                      Entry_2: {Value AS Ref: GraphicCollection.Red lamp}
                  Expression:
                    Default AS Ref: GraphicCollection.Expression default
                    Entries:
                      Entry_0: {Value AS Ref: GraphicCollection.Expression value}
                Layers:
                  Main:
                    Items:
                      Logo:
                        Graphic: GraphicCollection.Brand.svg
                        AlternateGraphic: GraphicCollection.Brand reversed
                      Cabinet:
                        Items:
                          Lamp:
                            Dynamics:
                              Binding:
                                ObjectType: HmiTagDynamic
                                Property: .Graphic
                                ValueConverter: State
                      Expression item:
                        Dynamics:
                          Graphic:
                            ObjectType: HmiExpressionDynamic
                            ValueConverter: Expression
                """
            ),
            Screen(
                "Detail",
                """
                Layers:
                  Main:
                    Items:
                      Logo:
                        Graphic: GraphicCollection.Detail brand
                """
            ),
        };

        var result = await new GraphicNameJoin(tool.CreateDecoder()).JoinAsync(
            device,
            workspace,
            new HashSet<int> { 20, 21, 50, 51, 52, 53, 54, 60, 99 }
        );

        Assert.Equal("Brand.svg", result.Names[20]);
        Assert.Equal("Brand reversed", result.Names[21]);
        Assert.Equal("Neutral lamp", result.Names[50]);
        Assert.Equal("Green lamp", result.Names[51]);
        Assert.Equal("Red lamp", result.Names[52]);
        Assert.Equal("Expression default", result.Names[53]);
        Assert.Equal("Expression value", result.Names[54]);
        Assert.Equal("Detail brand", result.Names[60]);
        Assert.Equal(8, result.Names.Count);
        Assert.Empty(result.Diagnostics);
    }

    [Fact]
    public async Task JoinsReferencesToTheDevicesOwnGraphicCollection()
    {
        // A TH panel compile referenced its collection as system 1, object 1289 (2026-12-10).
        using var tool = new FakeRdfTool();
        var device = CreateDevice(tool, (11, "Panel")) with { GraphicCollectionId = 1289 };
        WriteScreen(
            device,
            11,
            Item(
                "Logo",
                10,
                $"<property><id>Graphic, 242</id>{Reference("value", 20, 1, 1289)}</property>"
            ) + Item("Foreign", 11, Property("Graphic", 21))
        );
        var workspace = new[]
        {
            Screen(
                "Panel",
                """
                Layers:
                  Main:
                    Items:
                      Logo: {Graphic: GraphicCollection.Panel brand}
                      Foreign: {Graphic: GraphicCollection.Foreign}
                """
            ),
        };

        var result = await new GraphicNameJoin(tool.CreateDecoder()).JoinAsync(
            device,
            workspace,
            new HashSet<int> { 20, 21 }
        );

        Assert.Equal(new KeyValuePair<int, string>(20, "Panel brand"), Assert.Single(result.Names));
        Assert.Contains(result.Diagnostics, diagnostic =>
            diagnostic is { Code: "graphic-reference-unjoined", GraphicName: "Foreign" }
        );
    }

    [Fact]
    public async Task LeavesBothKindsOfNameConflictUnnamedAndReportsUnjoinedAndUnavailableReferences()
    {
        using var tool = new FakeRdfTool();
        var device = CreateDevice(tool, (7, "Conflicts"));
        WriteScreen(
            device,
            7,
            Item("A", 10, Property("Graphic", 20))
                + Item("B", 11, Property("Graphic", 20))
                + Item("C", 12, Property("Graphic", 21))
                + Item("D", 13, Property("Graphic", 22))
                + Item("E", 14, Property("Graphic", 23))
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

        var result = await new GraphicNameJoin(tool.CreateDecoder()).JoinAsync(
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
        using var tool = new FakeRdfTool();
        var device = CreateDevice(tool, (11, "Names")) with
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
        WriteScreen(
            device,
            11,
            Item("Logo", 10, Property("Graphic", 20))
                + Item("Stale", 11, Property("Graphic", 50))
                + Item("Fallback", 12, Property("Graphic", 51))
                + Item("Ambiguous", 13, Property("Graphic", 22))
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

        var result = await new GraphicNameJoin(tool.CreateDecoder()).JoinAsync(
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
        using var tool = new FakeRdfTool();
        var device = CreateDevice(tool, (13, "Evolved"), (14, "Broken"));
        WriteScreen(
            device,
            13,
            Item("Lamp", 10, "") + Dynamic(10, "AlternateGraphic", 60) + Converter(60, 20, [21, 22])
        );
        File.WriteAllText(device.ScreenPath(14), "<Unclosed");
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

        var result = await new GraphicNameJoin(tool.CreateDecoder()).JoinAsync(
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

    [Fact]
    public async Task ForeignXmlElementsDoNotSupplyACompiledGraphicReference()
    {
        using var tool = new FakeRdfTool();
        var device = CreateDevice(tool, (11, "Namespace"));
        WriteScreen(
            device,
            11,
            Item(
                "Logo",
                10,
                """<property xmlns="urn:example:foreign"><id>Graphic, 242</id>"""
                    + Reference("value", 20)
                    + "</property>"
                    + Property("AlternateGraphic", 21)
            )
        );
        var workspace = new[]
        {
            Screen(
                "Namespace",
                """
                Layers:
                  Main:
                    Items:
                      Logo:
                        Graphic: GraphicCollection.Foreign
                        AlternateGraphic: GraphicCollection.Compiled
                """
            ),
        };

        var result = await new GraphicNameJoin(tool.CreateDecoder()).JoinAsync(
            device,
            workspace,
            new HashSet<int> { 20, 21 }
        );

        Assert.Equal(new KeyValuePair<int, string>(21, "Compiled"), Assert.Single(result.Names));
        Assert.Contains(result.Diagnostics, diagnostic =>
            diagnostic is { Code: "graphic-reference-unjoined", GraphicName: "Foreign" }
        );
    }

    [Fact]
    public async Task ReusesAnUnchangedCompiledScreenAcrossJoinsAndDecodesChangedBytes()
    {
        using var tool = new FakeRdfTool();
        var device = CreateDevice(tool, (41, "Cached"));
        WriteScreen(device, 41, Item("CacheIcon", 42, Property("Graphic", 43)));
        var workspace = new[]
        {
            Screen(
                "Cached",
                """
                Layers:
                  Main:
                    Items:
                      CacheIcon: {Graphic: GraphicCollection.Cache}
                """
            ),
        };
        var library = new HashSet<int> { 43, 44 };

        var first = await new GraphicNameJoin(tool.CreateDecoder()).JoinAsync(
            device,
            workspace,
            library
        );
        var second = await new GraphicNameJoin(tool.CreateDecoder()).JoinAsync(
            device,
            workspace,
            library
        );
        WriteScreen(device, 41, Item("CacheIcon", 42, Property("Graphic", 44)));
        var third = await new GraphicNameJoin(tool.CreateDecoder()).JoinAsync(
            device,
            workspace,
            library
        );

        Assert.Equal("Cache", first.Names[43]);
        Assert.Equal("Cache", second.Names[43]);
        Assert.Equal("Cache", third.Names[44]);
        Assert.Equal(["screen_41.rdf", "screen_41.rdf"], tool.Invocations());
    }

    private static CompiledHmiDevice CreateDevice(
        FakeRdfTool tool,
        params (int Id, string Name)[] screens
    )
    {
        var saved = Path.Combine(tool.Root, "Saved");
        Directory.CreateDirectory(Path.Combine(saved, "screens"));
        return new CompiledHmiDevice(
            saved,
            "I/0",
            null,
            screens.ToDictionary(screen => screen.Id, screen => screen.Name)
        );
    }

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

    private static void WriteScreen(CompiledHmiDevice device, int id, string body) =>
        File.WriteAllText(
            device.ScreenPath(id),
            $"""<RDF xmlns="http://www.siemens.com/rdf"><globalCatalog><subcatalog>{body}</subcatalog></globalCatalog></RDF>"""
        );

    private static string Item(
        string name,
        int id,
        string properties,
        string element = "screenItem"
    ) =>
        $"<{element}><elementId>{id}</elementId><property><id>Name, 2</id><value>{name}</value></property>"
        + $"{properties}</{element}>";

    private static string Property(string property, int id) =>
        $"<property><id>{property}, 242</id>{Reference("value", id)}</property>";

    private static string Dynamic(
        int itemId,
        string property,
        int converterId,
        string type = "TagDynamic,1"
    ) => $"""
        <dynamic>
          <screenItemElementId>{itemId}</screenItemElementId><propertyId>{property}, 242</propertyId>
          <dynamicType>{type}</dynamicType>
          <valueConverter><systemId>4294967295</systemId><objectId>{converterId}</objectId></valueConverter>
        </dynamic>
        """;

    private static string Converter(int converterId, int defaultId, IReadOnlyList<int> entries) =>
        $"<valueConverter><objectId>{converterId}</objectId><mappingTable>{Reference("defaultValue", defaultId)}"
        + string.Concat(
            entries.Select(id => $"<mappingEntry>{Reference("value", id)}</mappingEntry>")
        )
        + "</mappingTable></valueConverter>";

    private static string Reference(string tag, int id, int systemId = 3, int objectId = 257) =>
        $"<{tag}><systemId>{systemId}</systemId><objectId>{objectId}</objectId><elementId>{id}</elementId></{tag}>";
}
