using System.Text;
using System.Text.Json.Nodes;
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

    [Theory]
    [InlineData("Graphic", "unsupported-image-locale", 7)]
    [InlineData("AlternateGraphic", "invalid-graphic", 7)]
    [InlineData("Converter", "unsupported-graphic", 7)]
    [InlineData("Graphic", "graphic-reference-unreadable", 7)]
    [InlineData("Graphic", "graphic-name-conflict", 7)]
    [InlineData("Graphic", "unsupported-image-locale", 8)]
    public void ExcludedNameCannotBeSatisfiedByAnAlias(string target, string code, int unnamedId)
    {
        var screen = target == "Converter"
            ? Screen(
                "View",
                """
                Picture:
                  ObjectType: HmiGraphicView
                  Dynamics:
                    Graphic:
                      ObjectType: HmiTagDynamic
                      ValueConverter: GraphicChoice
                """,
                """
                ValueConverters:
                  GraphicChoice:
                    ConditionType: Range
                    Default AS Ref: GraphicCollection.Control
                    Entries:
                      One:
                        Value AS Ref: GraphicCollection.graphic-7
                """
            )
            : Screen("View", $"Picture:\n  ObjectType: HmiGraphicView\n  {target}: GraphicCollection.graphic-7");
        var unnamed = Image(unnamedId, null);
        var control = Image(11, "Control");
        foreach (var images in new[] { Images(unnamed, control), Images(control, unnamed) })
        {
            var graphics = images with { Diagnostics = [new(code, "Unavailable.", 9, "graphic-7")] };
            var issue = Assert.Single(NativeRdfDependencies.Resolve([screen], [screen], graphics, Lists()));
            Assert.Equal("required-graphic", issue.Code);
            Assert.Contains("GraphicCollection.graphic-7", issue.Message, StringComparison.Ordinal);
        }
    }

    [Theory]
    [InlineData(null, 7, null)]
    [InlineData("graphic-reference-unjoined", 7, null)]
    [InlineData("invalid-graphic", 7, null)]
    [InlineData("graphic-name-conflict", 9, "graphic-7")]
    public void UnrelatedWarningsAndStaleJoinsDoNotHideUniqueImages(string? code, int id, string? name)
    {
        var screen = Screen("View", "Picture:\n  ObjectType: HmiGraphicView\n  Graphic: GraphicCollection.graphic-7");
        var graphics = Images(Image(id, name)) with
        {
            Diagnostics = code is null ? [] :
                [new(code, "Warning.", 12, code == "invalid-graphic" ? "Other" : "graphic-7")],
        };
        Assert.Empty(NativeRdfDependencies.Resolve([screen], [screen], graphics, Lists()));
    }

    [Fact]
    public void CompiledAmbiguityAndUnavailableNamesOverrideWarningsInEitherOrder()
    {
        var image = Image(9, "graphic-7");
        var warning = new GraphicsIndexDiagnostic("graphic-reference-unjoined", "Unjoined.", Name: image.Name);
        foreach (var blocker in new GraphicsIndexDiagnostic[]
        {
            new("graphic-name-conflict", "Collision.", Name: image.Name),
            new("graphic-name-conflict", "Conflicting names.", image.Id, image.Name),
            new("invalid-graphic", "Excluded.", 13, image.Name),
        })
        {
            var graphics = Images(image) with { Diagnostics = [warning, blocker] };
            Assert.Empty(graphics.ResolveKeys());
            Assert.Empty((graphics with { Diagnostics = [blocker, warning] }).ResolveKeys());
        }
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void AliasAvailabilityAgreesAcrossProofsAndResourceInventory(bool excluded)
    {
        var image = Image(7, null) with { Sha256 = new string('a', 64) };
        var control = Image(11, "Control") with { Sha256 = new string('b', 64) };
        var graphics = Images(image, control) with
        {
            Diagnostics = [new("invalid-graphic", "Excluded.", 9, excluded ? "graphic-7" : "Other")],
        };
        var catalog = new FaceplateDependencyCatalog(
            "synthetic",
            graphics: graphics,
            completeKinds: new HashSet<FaceplateDependencyKind> { FaceplateDependencyKind.Graphic }
        );
        var controlProof = catalog.Resolve(new(FaceplateDependencyKind.Graphic, "Control"));
        Assert.NotNull(controlProof);
        var equivalent = catalog.FindEquivalent(FaceplateDependencyKind.Graphic, controlProof.Sha256);
        Assert.Equal(excluded, equivalent is null);
        var proof = catalog.Resolve(new(FaceplateDependencyKind.Graphic, "graphic-7"));
        Assert.Equal(excluded, proof is null);

        var screen = Screen(
            "View",
            """
            Picture:
              ObjectType: HmiGraphicView
              Graphic: GraphicCollection.graphic-7
              AlternateGraphic: GraphicCollection.Control
            """
        );
        var workspace = new VciWorkspace(null, ["Device"], [screen], [], [], [screen.Screen], []);
        var resources = VciDeviceResources.Collect(workspace, ["Device"], [screen], null, graphics);
        if (excluded)
            Assert.Equal(
                new VciResourceReference("Project graphic", "unresolved", "GraphicCollection.graphic-7", 1),
                Assert.Single(resources.Report.ReferenceIssues)
            );
        else
            Assert.Empty(resources.Report.ReferenceIssues);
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
    public void NestedContainerAcceptsNamedPropertyLinksAndResolvedLocalTagAliases()
    {
        Assert.Empty(CheckNestedInterfaces());
    }

    [Theory]
    [InlineData("wrong-source-owner")]
    [InlineData("missing-source")]
    [InlineData("missing-target")]
    [InlineData("duplicate-target")]
    [InlineData("wrong-scalar-type")]
    [InlineData("converted")]
    [InlineData("other-part")]
    [InlineData("nested-event")]
    [InlineData("missing-tag")]
    [InlineData("wrong-tag-type")]
    [InlineData("external-tag")]
    [InlineData("array-tag")]
    public void NestedContainerRequiresExactInterfacesAndReplayableParts(string defect)
    {
        Assert.Contains(CheckNestedInterfaces(defect), issue => issue.Code == "required-faceplate-part");
    }

    private static IReadOnlyList<VciDiagnostic> CheckNestedInterfaces(string? defect = null)
    {
        var parent = JsonNode.Parse(
            """
            {
              "type":"Outer","version":"1.0","compiledName":"Outer_V_1_0",
              "interface":[{"$type":"VCS20FaceplateProperty","name":"PanelColor","typeSpecifier":"Color, 0x502","isArray":false}],
              "localTags":[{"$type":"VCS20LocalSimpleTag","name":"Running","objectId":7,"dataType":"ChromDataType_Bool"}],
              "faceplate":{"parts":[{"type":"HmiDynamicPropertyPart","property":52,"elementId":11}]},
              "screenItems":[{
                "type":"HmiFaceplateContainer","elementId":12,
                "properties":{"ContainedType":"Inner_V_1_0",".CustomProperties":{".State":{"Tag":"Running"}}},
                "parts":[{
                  "type":"HmiDynamicPropertyPart","property":52,"elementId":13,
                  "dynamics":{"Fill":{
                    "dynamicType":"PropertyLinkDynamic","flags":1,"optionalName":{"name":"Fill"},
                    "propertyLinkDynamic":{"sourceScreenItemElemtId":11,"sourcePropertyId":"_NAMED_PROPERTY_",
                      "flags":1,"optionalName":{"name":"PanelColor"}},
                    "valueConverter":null
                  }},
                  "parts":[{"type":"HmiTagInterfacePart","property":0,"propertyName":"State",
                    "properties":{"Tag":{"$type":"ChromID","flags":7,"systemId":4294967295,"objectId":7,"elementId":1}}}]
                }]
              }]
            }
            """
        )!;
        var child = JsonNode.Parse(
            """
            {
              "type":"Inner","version":"1.0","compiledName":"Inner_V_1_0",
              "interface":[
                {"$type":"VCS20FaceplateProperty","name":"Fill","typeSpecifier":"Color, 0x502","isArray":false},
                {"$type":"VCS20FaceplateTagProperty","name":"State","tagPropertyType":"SimpleTag","tagType":"ChromDataType_Bool","localTagName":"Enabled","localTag":1}
              ],
              "localTags":[{"$type":"VCS20LocalSimpleTag","name":"Enabled","objectId":1,"dataType":"ChromDataType_Bool"}],
              "screenItems":[]
            }
            """
        )!;
        var part = parent["screenItems"]![0]!["parts"]![0]!;
        var binding = part["dynamics"]!["Fill"]!;
        var targets = child["interface"]!.AsArray();
        switch (defect)
        {
            case "wrong-source-owner": binding["propertyLinkDynamic"]!["sourceScreenItemElemtId"] = 12; break;
            case "missing-source": parent["interface"]!.AsArray().Clear(); break;
            case "missing-target": targets.RemoveAt(0); break;
            case "duplicate-target": targets.Add(targets[0]!.DeepClone()); break;
            case "wrong-scalar-type": targets[0]!["typeSpecifier"] = "DInt, 0x4"; break;
            case "converted": binding["valueConverter"] = new JsonObject(); break;
            case "other-part": part["property"] = 53; break;
            case "nested-event": part["parts"]![0]!["events"] = new JsonObject(); break;
            case "missing-tag": targets.RemoveAt(1); break;
            case "wrong-tag-type": targets[1]!["tagType"] = "ChromDataType_Int"; break;
            case "external-tag":
                part.AsObject().Remove("dynamics");
                part["parts"]![0]!["properties"]!["Tag"]!["systemId"] = 1;
                break;
            case "array-tag":
                parent["localTags"]![0]!["dataType"] = "ChromDataType_BoolArray";
                child["localTags"]![0]!["dataType"] = "ChromDataType_BoolArray";
                targets[1]!["tagType"] = "ChromDataType_BoolArray";
                break;
        }
        static FaceplateEntry Entry(string name, JsonNode definition) =>
            Faceplate(name, "") with
            {
                Files = [new(FaceplateEntry.DefinitionPath, Encoding.UTF8.GetBytes(definition.ToJsonString()))],
            };
        var outer = Entry("Outer", parent);
        var inner = Entry("Inner", child);
        var export = new CompiledGraphicsExport(
            Images(), [], new(0, 0, 0, 0, 0) { SavedContentId = "synthetic" }
        ) { Lists = Lists() };
        return NativeRdfDependencies.CheckCapture(outer, export, null, [outer, inner], out _, out _);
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
