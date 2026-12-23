using System.Text;
using Deifinu.Core.Faceplates;
using Deifinu.Core.Graphics;
using Deifinu.Core.Vci;
using Xunit;

namespace Deifinu.Tests.Core.Rdf;

public sealed class NativeRdfDependenciesTests
{
    [Fact]
    public void TextOnlySelectionIgnoresUnrelatedImageDefects()
    {
        var selected = Screen(
            "Selected",
            """
                    Field:
                      ObjectType: HmiSymbolicIOField
                      ResourceList: '@Default.State'
            """
        );
        var unrelated = Screen(
            "Unrelated",
            """
                    Picture:
                      ObjectType: HmiGraphicView
                      Graphic: {graphic: GraphicCollection.missing}
            """
        );
        var graphics = new GraphicsIndex(
            new("compiled", null, null, null),
            [],
            [new("invalid-graphic", "Bad asset", 12, "missing")]
        );

        Assert.Empty(
            NativeRdfDependencies.Resolve([selected, unrelated], [selected], graphics, Lists())
        );
        Assert.Contains(
            NativeRdfDependencies.Resolve(
                [selected, unrelated],
                [selected, unrelated],
                graphics,
                Lists()
            ),
            issue => issue.Code == "required-graphic" && issue.Path == unrelated.Screen.Path
        );
    }

    [Theory]
    [InlineData("list-8")]
    [InlineData("'@Default.Pictures'")]
    [InlineData("{objectId: 514, elementId: 8}")]
    public void WalksAllRowsAndDefaultsForGraphicListBinding(string reference)
    {
        var screen = Screen(
            "View",
            $$"""
                    Picture:
                      ObjectType: HmiGraphicView
                      Dynamics:
                        Graphic:
                          ObjectType: HmiResourceListDynamic
                          ResourceList: {{reference}}
            """
        );
        var lists = Lists();
        var result = NativeRdfDependencies.Resolve(
            [screen],
            [screen],
            Images(Image(6, "first")),
            lists
        );
        Assert.Equal(2, result.Count);
        Assert.All(result, issue => Assert.Equal("required-graphic", issue.Code));
        Assert.Contains(result, issue =>
            issue.Message.Contains("'inactive'", StringComparison.Ordinal)
        );
        Assert.Contains(result, issue =>
            issue.Message.Contains("'graphic-7'", StringComparison.Ordinal)
        );
        Assert.Empty(
            NativeRdfDependencies.Resolve(
                [screen],
                [screen],
                Images(Image(6, "first"), Image(10, "inactive"), Image(7, null)),
                lists
            )
        );
        Assert.Contains(
            NativeRdfDependencies.Resolve(
                [screen],
                [screen],
                Images(
                    Image(6, "first"),
                    Image(10, "inactive"),
                    Image(7, null),
                    Image(20, "graphic-7")
                ),
                lists
            ),
            issue =>
                issue.Code == "required-graphic"
                && issue.Message.Contains("'graphic-7'", StringComparison.Ordinal)
        );
    }

    [Fact]
    public void ATextListDoesNotSatisfyAGraphicBinding()
    {
        var screen = Screen(
            "View",
            """
                    Picture:
                      ObjectType: HmiGraphicView
                      Dynamics:
                        Graphic:
                          ObjectType: HmiResourceListDynamic
                          ResourceList: State
            """
        );
        Assert.Equal(
            "required-graphic-list",
            Assert.Single(NativeRdfDependencies.Resolve([screen], [screen], Images(), Lists())).Code
        );
    }

    [Fact]
    public void WalksEveryConverterOutputIncludingAlternateAndDefault()
    {
        var screen = Screen(
            "View",
            """
                    Picture:
                      ObjectType: HmiGraphicView
                      Graphic: GraphicCollection.static
                      Dynamics:
                        Graphic:
                          ObjectType: HmiTagDynamic
                          ValueConverter: GraphicChoice
            """,
            """
                ValueConverters:
                  GraphicChoice:
                    ConditionType: Range
                    Default AS Ref: GraphicCollection.default
                    Entries:
                      One:
                        Value AS Ref: {graphic: GraphicCollection.row}
                        AlternateValue AS Ref: GraphicCollection.alternate
            """
        );
        var issues = NativeRdfDependencies.Resolve(
            [screen],
            [screen],
            Images(Image(9, "static")),
            Lists()
        );
        Assert.Equal(3, issues.Count);
        Assert.All(issues, issue => Assert.Equal("required-graphic", issue.Code));
        Assert.Contains(issues, issue =>
            issue.Message.Contains(".alternate'", StringComparison.Ordinal)
        );
        Assert.Contains(issues, issue =>
            issue.Message.Contains(".default'", StringComparison.Ordinal)
        );
        Assert.Contains(issues, issue => issue.Message.Contains(".row'", StringComparison.Ordinal));
    }

    [Fact]
    public void SelectedWindowMustIncludeItsTargetAndUnboundedGraphicScriptIsAGap()
    {
        var entry = Screen(
            "View",
            """
                    Window:
                      ObjectType: HmiScreenWindow
                      Screen: Target
                    Picture:
                      ObjectType: HmiGraphicView
                      Dynamics:
                        Graphic:
                          ObjectType: HmiScriptDynamic
            """
        );
        var target = Screen("Target", "");

        Assert.Contains(
            NativeRdfDependencies.Resolve([entry, target], [entry], Images(), Lists()),
            issue => issue.Code == "required-screen"
        );
        Assert.Equal(
            "unverified-dependency",
            Assert
                .Single(
                    NativeRdfDependencies.Resolve(
                        [entry, target],
                        [entry, target],
                        Images(),
                        Lists()
                    )
                )
                .Code
        );
    }

    [Fact]
    public void CompiledListMustBelongToTheSelectedDeviceNamespace()
    {
        var entry = Faceplate(
            "PanelText",
            """
            {"type": "HmiText", "dynamics": {"Text": {
                "dynamicType": "ResourceListDynamic", "resourceListDynamic": {
                    "resourceList": {"flags": 7, "systemId": 2, "objectId": 521, "elementId": 8}
                }
            }}}
            """
        );
        var legacy = new CompiledGraphicsExport(
            Images(), [], new(0, 0, 0, 0, 0) { SavedContentId = "synthetic" }
        ) { Lists = Lists() };
        Assert.NotEmpty(NativeRdfDependencies.CheckCapture(entry, legacy, null, [entry], out _, out _));
        var panel = legacy with { ResourceSystemId = 2 };
        Assert.Empty(NativeRdfDependencies.CheckCapture(entry, panel, null, [entry], out var targets, out _));
        Assert.Equal(FaceplateDependencyKind.TextList, Assert.Single(targets).Kind);
    }

    [Fact]
    public void WalksNestedFaceplatesAndRequiresProvenanceForExternalLists()
    {
        var screen = Screen(
            "View",
            """
                    Control:
                      ObjectType: HmiFaceplateContainer
                      ContainedType: Outer_V_1_0
            """
        );
        var outer = Faceplate(
            "Outer",
            """
            {"type": "HmiFaceplateContainer", "properties": {"ContainedType": "Inner_V_1_0"}}
            """
        );
        var inner = Faceplate(
            "Inner",
            """
            {"type": "HmiGraphicView", "dynamics": {"Graphic": {
                "dynamicType": "ResourceListDynamic", "resourceListDynamic": {
                    "resourceList": {"objectId": 514, "elementId": 8}
                }
            }}}
            """
        );
        var result = NativeRdfDependencies.Resolve([screen], [screen], Images(), Lists(), token =>
            new[] { outer, inner }.SingleOrDefault(entry => entry.ContainedType == token)
        );
        Assert.Contains(result, issue => issue.Code == "required-faceplate-link");
        Assert.Contains(result, issue =>
            issue.Code == "faceplate-dependency-recapture"
            && issue.Message.Contains("/Inner_V_1_0", StringComparison.Ordinal)
        );
    }

    [Fact]
    public void SelfContainedFaceplateKeepsItsOwnAsset()
    {
        var screen = Screen(
            "View",
            """
                    Control:
                      ObjectType: HmiFaceplateContainer
                      ContainedType: Outer_V_1_0
            """
        );
        var entry = Faceplate(
            "Outer",
            """
            {"type": "HmiGraphicView", "properties": {"Graphic": {"graphic": "graphics/fixture.png"}}}
            """,
            new FaceplateFile("graphics/fixture.png", new byte[] { 1, 2, 3 })
        );
        Assert.Empty(
            NativeRdfDependencies.Resolve([screen], [screen], Images(), Lists(), token =>
                token == entry.ContainedType ? entry : null
            )
        );
    }

    private static VciScreenPackage Screen(
        string name,
        string items,
        string additionalScreenYaml = ""
    )
    {
        var yaml = $"""
            #Version: 2.0
            Screens:
              {name}:
                Layers:
                  Layer:
                    Items:
            {Indent(items, 10)}
            {Indent(additionalScreenYaml, 4)}
            """;
        var path = $"Device/Screens/{name}.screen.hmi.yml";
        var source = new VciSourceReader().Read(Encoding.UTF8.GetBytes(yaml), path, []);
        Assert.NotNull(source.Document);
        return new("Device", source, null, null, null, null);
    }

    private static string Indent(string value, int width)
    {
        var lines = value.Split('\n');
        var common = lines
            .Where(line => line.Length > 0)
            .Select(line => line.Length - line.TrimStart(' ').Length)
            .DefaultIfEmpty(0)
            .Min();
        return string.Join(
            '\n',
            lines.Select(line => line.Length == 0 ? "" : new string(' ', width) + line[common..])
        );
    }

    private static FaceplateEntry Faceplate(string type, string item, params FaceplateFile[] assets)
    {
        var token = type + "_V_1_0";
        var json = $$"""
            {"type":"{{type}}","version":"1.0","compiledName":"{{token}}","screenItems":[{{item}}]}
            """;
        return new(
            type,
            "1.0",
            token,
            type,
            null,
            [new(FaceplateEntry.DefinitionPath, Encoding.UTF8.GetBytes(json)), .. assets],
            []
        );
    }

    private static GraphicsIndex Images(params GraphicsIndexEntry[] entries) =>
        new(new("compiled", null, null, null), entries);

    private static GraphicsIndexEntry Image(int id, string? name) =>
        new(name, id, $"graphics/{id}.png", "png", 1, 1, 1, "digest");

    private static CompiledListIndex Lists() =>
        new(
            new Dictionary<string, CompiledListDefinition>
            {
                ["State"] = new(
                    521,
                    8,
                    [],
                    new(null, null, null, new Dictionary<string, string> { ["en-US"] = "" }, null),
                    "value"
                ),
            },
            new Dictionary<string, CompiledListDefinition>
            {
                ["Pictures"] = new(
                    514,
                    8,
                    [new(0, null, null, null, "first"), new(99, null, null, null, "inactive")],
                    new(null, null, null, null, "graphic-7"),
                    "value"
                ),
            }
        );
}
