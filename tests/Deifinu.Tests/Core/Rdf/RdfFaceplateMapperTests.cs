using System.Text.Json;
using Deifinu.Core.Graphics;
using Deifinu.Core.Rdf;
using Deifinu.Rdf;
using Xunit;

namespace Deifinu.Tests.Core.Rdf;

public sealed class RdfFaceplateMapperTests
{
    [Fact]
    public void ProjectsNestedTagAliasesByParentLocalIdAndKeepsSourceReferences()
    {
        var faceplate = WithNestedTags();
        var mapped = RdfFaceplateMapper.Map(
            faceplate,
            CancellationToken.None,
            resolveReference: _ => throw new InvalidOperationException(),
            addDiagnostic: message => throw new InvalidDataException(message),
            resolveFaceplate: _ => "Child_V_1_0_0"
        );

        var container = mapped.GetProperty("screenItems")[0];
        var aliases = container.GetProperty("properties").GetProperty(".CustomProperties");
        Assert.Equal("Running", aliases.GetProperty(".Status").GetProperty("Tag").GetString());
        Assert.Equal("Cycles", aliases.GetProperty(".Total").GetProperty("Tag").GetString());
        var nested = container.GetProperty("parts")[0].GetProperty("parts")[0];
        Assert.Equal("Status", nested.GetProperty("propertyName").GetString());
        var tag = nested.GetProperty("properties").GetProperty("Tag");
        using var expected = JsonDocument.Parse(
            """{"$type":"ChromID","flags":7,"systemId":4294967295,"objectId":51,"elementId":1}"""
        );
        Assert.True(JsonElement.DeepEquals(expected.RootElement, tag));
    }

    [Theory]
    [InlineData("foreign-system")]
    [InlineData("missing-tag")]
    [InlineData("unsupported-member")]
    [InlineData("wrong-owner")]
    [InlineData("wrong-parent-property")]
    [InlineData("unexpected-label")]
    [InlineData("duplicate-alias")]
    [InlineData("missing-alias")]
    [InlineData("reserved-property")]
    public void RejectsUnprovenOrAmbiguousNestedTagAliases(string defect)
    {
        Assert.Throws<InvalidDataException>(() =>
            RdfFaceplateMapper.Map(
                WithNestedTags(defect),
                CancellationToken.None,
                resolveFaceplate: _ => "Child_V_1_0_0"
            )
        );
    }

    private static RdfFaceplate WithNestedTags(string? defect = null)
    {
        var reference = new RdfCompiledId(
            7, defect == "foreign-system" ? 3u : uint.MaxValue,
            defect == "missing-tag" ? 99u : 51u, defect == "unsupported-member" ? 2u : 1u, null
        );
        var properties = new List<RdfCompiledScreenProperty>
        {
            new(7049, new(26, new RdfFaceplateValue.Reference(new(3, 1, 21, null, null))), null),
        };
        if (defect == "reserved-property")
            properties.Add(new(0, new(14, new RdfFaceplateValue.Text("invalid")), ".CustomProperties"));
        return new("Wrapper", "1.0.0")
        {
            InterfaceData = new([], [], [
                new(51, "Running", 1, true, 0, null),
                new(52, "Cycles", 1, true, 0, null),
            ]),
            Visual = new(
                [new(20001, 0, 0, []), new(100004, 0, 2, properties)],
                [
                    new(3, 0, defect == "missing-alias" ? null : "Status",
                        new(4710, 0, 4, [
                            new(76, new(26, new RdfFaceplateValue.Reference(reference)),
                                defect == "unexpected-label" ? "Other" : null),
                        ])),
                    new(3, 0, defect == "duplicate-alias" ? "Status" : "Total",
                        new(4710, 0, 5, [
                            new(76, new(26, new RdfFaceplateValue.Reference(new(7, uint.MaxValue, 52, 1, null))), null),
                        ])),
                    new(defect == "wrong-owner" ? 0u : 2u, defect == "wrong-parent-property" ? 1u : 52u,
                        null, new(900, 0, 3, [])),
                ]
            ),
        };
    }

    [Fact]
    public void PreservesAuthorizationWithoutResolvingItAsGraphicsOrText()
    {
        var resources = EmptyResources();
        var issues = new HashSet<string>();
        var faceplate = WithProperty(100, new(7, 3, 5, 23, null));
        var warnings = new List<string>();
        var entry = resources.Map(
            faceplate, issues, _ => null, CancellationToken.None, (code, _) => warnings.Add(code)
        );

        using var definition = JsonDocument.Parse(Assert.Single(entry.Files).Content);
        var authorization = definition.RootElement.GetProperty("screenItems")[0]
            .GetProperty("properties").GetProperty("Authorization");
        using var expected = JsonDocument.Parse(
            """{"$type":"ChromID","flags":7,"systemId":3,"objectId":5,"elementId":23}"""
        );
        Assert.True(JsonElement.DeepEquals(expected.RootElement, authorization));
        Assert.Empty(issues);
        Assert.Equal("rdf-authorization-restricted", Assert.Single(warnings));
    }

    [Theory]
    [InlineData(3, 3)]
    [InlineData(7, 1)]
    public void UnsupportedAuthorizationIdentifiersStayBlocking(int flags, int systemId)
    {
        var issues = new HashSet<string>();
        var reference = new RdfCompiledId((byte)flags, (uint)systemId, 5, flags == 7 ? 23u : null, null);
        EmptyResources().Map(
            WithProperty(100, reference), issues, _ => null, CancellationToken.None,
            (_, _) => throw new InvalidOperationException()
        );

        Assert.Contains("authorization", Assert.Single(issues), StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public void RejectsAuthorizationDisguisedAsAnotherProperty()
    {
        var faceplate = WithProperty(100, new(7, 3, 5, 23, null), "Graphic");

        Assert.Throws<InvalidDataException>(() =>
            EmptyResources().Map(faceplate, [], _ => null, CancellationToken.None)
        );
    }

    [Fact]
    public void UnassignedAuthorizationRemainsNull()
    {
        var issues = new HashSet<string>();
        var entry = EmptyResources().Map(WithProperty(100, default), issues, _ => null, CancellationToken.None);

        using var definition = JsonDocument.Parse(Assert.Single(entry.Files).Content);
        var authorization = definition.RootElement.GetProperty("screenItems")[0]
            .GetProperty("properties").GetProperty("Authorization");
        Assert.Equal(JsonValueKind.Null, authorization.ValueKind);
        Assert.Empty(issues);
    }

    [Theory]
    [InlineData(242, 5)]
    [InlineData(205, 6)]
    public void MissingGraphicsAndLocalizedTextStillBlockCapture(int propertyId, int collectionId)
    {
        var issues = new HashSet<string>();
        var faceplate = WithProperty((uint)propertyId, new(7, 3, (uint)collectionId, 23, null));
        EmptyResources().Map(
            faceplate, issues, _ => null, CancellationToken.None,
            (_, _) => throw new InvalidOperationException()
        );

        Assert.Contains("graphic or localized text", Assert.Single(issues), StringComparison.Ordinal);
    }

    [Fact]
    public void QualifiedImageIdsCannotBeReplacedByAliases()
    {
        var image = new GraphicsIndexEntry(null, 7, "graphics/graphic-7.svg", "svg", 1, 1, 1, "digest");
        var index = new GraphicsIndex(
            new("compiled", null, null, null),
            [image],
            [new("unsupported-image-locale", "Excluded.", 9, "graphic-7")]
        );
        var resources = new NativeRdfFaceplateResources(
            new(index, [(image, new byte[] { 7 })], new(1, 0, 1, 1, 1)),
            new("Synthetic", null, null, GraphicCollectionId: 5)
        );
        var issues = new HashSet<string>();
        resources.Map(WithProperty(242, new(7, 3, 5, 9, null)), issues, _ => null, default);
        Assert.Contains("graphic or localized text", Assert.Single(issues), StringComparison.Ordinal);
        issues.Clear();
        var correct = resources.Map(WithProperty(242, new(7, 3, 5, 7, null)), issues, _ => null, default);
        Assert.Empty(issues);
        Assert.Contains(correct.Files, file => file.RelativePath == "graphics/graphic_7.svg");
    }

    [Theory]
    [InlineData(1)]
    [InlineData(2)]
    public void PanelResourcesFollowTheSelectedSystemAndRejectForeignIds(int system)
    {
        var resources = EmptyResources((uint)system);
        var issues = new HashSet<string>();
        var warnings = new List<string>();
        resources.Map(
            WithProperty(100, new(7, (uint)system, 5, 23, null)), issues, _ => null,
            default, (code, _) => warnings.Add(code)
        );
        Assert.Empty(issues);
        Assert.Equal("rdf-authorization-restricted", Assert.Single(warnings));

        resources.Map(WithProperty(242, new(7, (uint)system, 5, 23, null)), issues, _ => null, default);
        Assert.Contains("graphic or localized text", Assert.Single(issues), StringComparison.Ordinal);
        issues.Clear();
        resources.Map(WithProperty(242, new(7, 3, 5, 23, null)), issues, _ => null, default);
        Assert.Contains("Unsupported compiled reference", Assert.Single(issues), StringComparison.Ordinal);
    }

    private static NativeRdfFaceplateResources EmptyResources(uint system = 3) => new(
        new(new(new("compiled", null, null, null), []), [], new(0, 0, 0, 0, 0)),
        new("Synthetic", null, null, GraphicCollectionId: 5) { ResourceSystemId = system }
    );

    private static RdfFaceplate WithProperty(uint id, RdfCompiledId reference, string? name = null) =>
        new("DemoValve", "1.0.0")
        {
            Visual = new(
                [
                    new(20001, 0, 0, []),
                    new(10012, 0, 2, [new(id, new(26, new RdfFaceplateValue.Reference(reference)), name)]),
                ],
                []
            ),
        };

    [Fact]
    public void MapsDefinitionWithoutFillingMissingValues()
    {
        var faceplate = new RdfFaceplate(
            "DemoValve",
            "01.0.2",
            Faceplate: new RdfFaceplateElement(
                Type: "Screen",
                Properties: new Dictionary<string, RdfFaceplateValue?>
                {
                    ["Enabled"] = new RdfFaceplateValue.Boolean(false),
                    ["Caption"] = new RdfFaceplateValue.Text(""),
                    ["Unassigned"] = null,
                    ["Stops"] = new RdfFaceplateValue.Array([
                        new RdfFaceplateValue.Integer(2),
                        new RdfFaceplateValue.Number(0.5),
                    ]),
                    ["Fill"] = new RdfFaceplateValue.Object(
                        new Dictionary<string, RdfFaceplateValue?>
                        {
                            ["Color"] = new RdfFaceplateValue.Integer(0),
                        }
                    ),
                }
            ),
            ScreenItems:
            [
                new RdfFaceplateElement(ElementId: 7),
                new RdfFaceplateElement(
                    ElementId: 0,
                    Properties: new Dictionary<string, RdfFaceplateValue?>()
                ),
            ],
            Interface: [],
            LocalTags: [new RdfFaceplateNamedEntry("Value", "Int32")]
        );

        var result = RdfFaceplateMapper.Map(faceplate, CancellationToken.None);
        using var expected = JsonDocument.Parse(
            """
            {
              "type": "DemoValve",
              "version": "01.0.2",
              "compiledName": "DemoValve_V_01_0_2",
              "faceplate": {
                "type": "Screen",
                "properties": {
                  "Enabled": false,
                  "Caption": "",
                  "Unassigned": null,
                  "Stops": [2, 0.5],
                  "Fill": {"Color": 0}
                }
              },
              "screenItems": [{"elementId": 7}, {"elementId": 0, "properties": {}}],
              "interface": [],
              "localTags": [{"name": "Value", "dataType": "Int32"}]
            }
            """
        );
        Assert.True(JsonElement.DeepEquals(expected.RootElement, result), result.GetRawText());

        var identityOnly = RdfFaceplateMapper.Map(
            new("DemoValve", "01.0.2"),
            CancellationToken.None
        );
        Assert.False(identityOnly.TryGetProperty("interface", out _));
        Assert.False(identityOnly.TryGetProperty("screenItems", out _));
    }

    [Theory]
    [InlineData(" ", "1.0")]
    [InlineData("DemoValve", "1.0-beta")]
    public void RejectsInvalidDefinitionIdentity(string type, string version)
    {
        Assert.Throws<IOException>(() =>
            RdfFaceplateMapper.Map(new(type, version), CancellationToken.None)
        );
    }

    [Fact]
    public void CancelsBeforeMapping()
    {
        Assert.Throws<OperationCanceledException>(() =>
            RdfFaceplateMapper.Map(new("DemoValve", "1.0"), new CancellationToken(canceled: true))
        );
    }
}
