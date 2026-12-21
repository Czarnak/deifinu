using System.Text.Json;
using Deifinu.Core.Rdf;
using Deifinu.Rdf;
using Xunit;

namespace Deifinu.Tests.Core.Rdf;

public sealed class RdfFaceplateMapperTests
{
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
