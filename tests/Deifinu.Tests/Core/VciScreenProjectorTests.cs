using System.Text.Json;
using Deifinu.Core.Vci;
using Xunit;
using YamlDotNet.RepresentationModel;

namespace Deifinu.Tests.Core;

public sealed class VciScreenProjectorTests
{
    [Fact]
    public void ProjectPreservesLayersAndOverlappingItemsInExportOrder()
    {
        var view = Project(
            """
            Screens:
              Example:
                ObjectType: HmiScreen
                Width: 320
                Height: 240
                Layers:
                  Layer_4:
                    ObjectType: HmiLayerPart
                    Items:
                      Back:
                        ObjectType: HmiRectangle
                        Left: 5
                        Width: 30
                        Height: 20
                      Front:
                        ObjectType: HmiRectangle
                        Left: 5
                        Width: 30
                        Height: 20
                  Layer_2:
                    ObjectType: HmiLayerPart
            """
        );

        Assert.Equal("Example", view.Name);
        Assert.Equal(320d, view.Width);
        Assert.Equal(240d, view.Height);
        Assert.Equal(["Layer_4", "Layer_2"], view.Root.Children.Select(layer => layer.Name));
        var items = view.Root.Children[0].Children;
        Assert.Equal(["Back", "Front"], items.Select(item => item.Name));
        Assert.NotEqual(items[0].Id, items[1].Id);
        Assert.Equal(items[0].Geometry, items[1].Geometry);
        Assert.Equal(new VciScreenGeometry("box", 5, 0, 30, 20, null), items[0].Geometry);
        Assert.DoesNotContain("Top", items[0].Properties.Keys);
        Assert.Empty(view.Diagnostics);
    }

    [Fact]
    public void ProjectRecognizesTheFiveControlsAsBoxesAndRetainsCheckboxSelections()
    {
        var view = Project(
            """
            Screens:
              Controls:
                ObjectType: HmiScreen
                Width: 700
                Height: 580
                Layers:
                  Layer_0:
                    ObjectType: HmiLayerPart
                    Items:
                      Switch:
                        ObjectType: HmiToggleSwitch
                        Left: 32
                        Top: 32
                        Width: 80
                        Height: 40
                      Bar:
                        ObjectType: HmiBar
                        Left: 252
                        Top: 32
                        Width: 80
                        Height: 320
                      Slider:
                        ObjectType: HmiSlider
                        Left: 472
                        Top: 32
                        Width: 120
                        Height: 320
                      Checkbox:
                        ObjectType: HmiCheckBoxGroup
                        Left: 32
                        Top: 242
                        Width: 160
                        Height: 150
                        SelectionItems:
                          SelectionItems_0:
                            ObjectType: HmiSelectionItemPart
                            IsSelected: True
                            Text: TextLibrary.Text_1
                      Clock:
                        ObjectType: HmiClock
                        Left: 252
                        Top: 242
                        Width: 320
                        Height: 320
            """
        );

        var items = Assert.Single(view.Root.Children).Children;
        Assert.Equal(
            ["HmiToggleSwitch", "HmiBar", "HmiSlider", "HmiCheckBoxGroup", "HmiClock"],
            items.Select(item => item.ObjectType)
        );
        Assert.All(items, item => Assert.Equal("box", item.Geometry?.Kind));
        Assert.Equal(new VciScreenGeometry("box", 32, 32, 80, 40, null), items[0].Geometry);
        Assert.Equal(new VciScreenGeometry("box", 252, 32, 80, 320, null), items[1].Geometry);
        var row = Map(Map(items[3].Properties["SelectionItems"])["SelectionItems_0"]);
        Assert.Equal(true, row["IsSelected"]);
        Assert.Equal("TextLibrary.Text_1", row["Text"]);
        Assert.Empty(view.Diagnostics);
    }

    [Fact]
    public void ProjectKeepsHiddenGroupAndAppliesParentOffsetsToFaceplate()
    {
        var view = Project(
            """
            Screens:
              Example:
                ObjectType: HmiScreen
                Width: 320
                Height: 240
                Layers:
                  Layer_0:
                    Items:
                      Group:
                        ObjectType: HmiGroup
                        Left: 10
                        Top: 20
                        Width: 100
                        Height: 80
                        Visible: false
                        Items:
                          Instance:
                            ObjectType: HmiFaceplateContainer
                            ContainedType: Sample of version 2
                            Left: 3
                            Top: -4
                            Width: 30
                            Height: 20
                            Visible: true
                            ExtraValues:
                              Empty: ''
                              Null: null
            """
        );

        var group = Assert.Single(Assert.Single(view.Root.Children).Children);
        var instance = Assert.Single(group.Children);
        Assert.Equal("group", group.Kind);
        Assert.False(group.Visible);
        Assert.False(instance.Visible);
        Assert.Equal("Sample of version 2", instance.FaceplateType);
        Assert.Equal(new VciScreenGeometry("box", 13, 16, 30, 20, null), instance.Geometry);
        Assert.Equal(true, instance.Properties["Visible"]);
        var values = Assert.IsAssignableFrom<IReadOnlyDictionary<string, object?>>(
            instance.Properties["ExtraValues"]
        );
        Assert.Equal(string.Empty, values["Empty"]);
        Assert.Null(values["Null"]);
        Assert.DoesNotContain("Items", group.Properties.Keys);
    }

    [Fact]
    public void ProjectBuildsLinePolylineAndArcFromTheirOwnCoordinateFields()
    {
        var view = Project(
            """
            Screens:
              Example:
                ObjectType: HmiScreen
                Width: 320
                Height: 240
                Layers:
                  Layer_0:
                    Items:
                      Line:
                        ObjectType: HmiLine
                        Left: 10
                        Top: 20
                        X1: 0
                        Y1: 5
                        X2: 10
                        Y2: 0
                      Track:
                        ObjectType: HmiPolyline
                        Left: 20
                        Top: 25
                        Points:
                          - '0,0'
                          - '15,30'
                      Arc:
                        ObjectType: HmiEllipticalArc
                        CenterX: 100
                        CenterY: 50
                        RadiusX: 20
                        RadiusY: 10
                        StartAngle: 0
                        AngleRange: 90
                        RotationAngle: 90
                      DefaultArc:
                        ObjectType: HmiEllipticalArc
                        CenterX: 100
                        CenterY: 50
                        RadiusX: 20
                        RadiusY: 10
            """
        );

        var items = Assert.Single(view.Root.Children).Children;
        var line = Assert.IsType<VciScreenGeometry>(items[0].Geometry);
        Assert.Equal("line", line.Kind);
        Assert.Equal([new(10, 25), new VciScreenPoint(20, 20)], line.Points);
        var polyline = Assert.IsType<VciScreenGeometry>(items[1].Geometry);
        Assert.Equal("polyline", polyline.Kind);
        Assert.Equal([new(20, 25), new VciScreenPoint(35, 55)], polyline.Points);
        var arc = Assert.IsType<VciScreenGeometry>(items[2].Geometry);
        Assert.Equal("arc", arc.Kind);
        var arcPoints = Assert.IsAssignableFrom<IReadOnlyList<VciScreenPoint>>(arc.Points);
        Assert.Equal(100d, arcPoints[0].X, 6);
        Assert.Equal(70d, arcPoints[0].Y, 6);
        Assert.Equal(90d, arcPoints[^1].X, 6);
        Assert.Equal(50d, arcPoints[^1].Y, 6);
        var defaultArc = Assert.IsType<VciScreenGeometry>(items[3].Geometry);
        var defaultPoints = Assert.IsAssignableFrom<IReadOnlyList<VciScreenPoint>>(defaultArc.Points);
        Assert.Equal(100d, defaultPoints[0].X, 6);
        Assert.Equal(40d, defaultPoints[0].Y, 6);
        Assert.Empty(view.Diagnostics);
    }

    [Fact]
    public void ProjectDefaultsOmittedLineCoordinatesButRejectsMalformedCoordinates()
    {
        var view = Project(
            """
            Screens:
              Example:
                Width: 320
                Height: 240
                Layers:
                  Layer_0:
                    Items:
                      Horizontal:
                        ObjectType: HmiLine
                        Left: 10
                        Top: 20
                        X2: 15
                      Vertical:
                        ObjectType: HmiLine
                        Left: 30
                        Top: 40
                        Y2: 20
                      Malformed:
                        ObjectType: HmiLine
                        X1: invalid
                        Y2: 5
            """
        );

        var items = Assert.Single(view.Root.Children).Children;
        Assert.Equal([new(10, 20), new VciScreenPoint(25, 20)], items[0].Geometry?.Points);
        Assert.Equal([new(30, 40), new VciScreenPoint(30, 60)], items[1].Geometry?.Points);
        Assert.DoesNotContain("X1", items[0].Properties.Keys);
        Assert.Null(items[2].Geometry);
        Assert.Contains(
            "Malformed (HmiLine)",
            Assert.Single(view.Diagnostics),
            StringComparison.Ordinal
        );
    }

    [Fact]
    public void ProjectKeepsUnknownItemWithItsPropertiesAndReportsMissingGeometry()
    {
        var view = Project(
            """
            Screens:
              Example:
                ObjectType: HmiScreen
                Width: 320
                Height: 240
                Layers:
                  Layer_0:
                    Items:
                      Future:
                        ObjectType: FutureWidget
                        ExampleProperty: retained
            """
        );

        var item = Assert.Single(Assert.Single(view.Root.Children).Children);
        Assert.Equal("FutureWidget", item.ObjectType);
        Assert.Equal("retained", item.Properties["ExampleProperty"]);
        Assert.Null(item.Geometry);
        Assert.Contains(view.Diagnostics, message =>
            message.Contains("FutureWidget", StringComparison.Ordinal)
        );
        Assert.Contains(view.Diagnostics, message =>
            message.Contains("geometry", StringComparison.Ordinal)
        );
    }

    [Fact]
    public void ProjectKeepsTagAndResourceListNamesThatLookLikeOtherScalarsAsText()
    {
        // Catches tag names such as True, 1 or null being turned into JSON booleans, numbers or null.
        var view = Project(
            """
            Screens:
              Example:
                ObjectType: HmiScreen
                Width: 320
                Height: 240
                Layers:
                  Layer_0:
                    Items:
                      Instance:
                        ObjectType: HmiFaceplateContainer
                        Width: 30
                        Height: 20
                        Visible: true
                        .CustomProperties:
                          .State:
                            ObjectType: HmiFaceplateTagProperty
                            Tag: True
                          .Count:
                            ObjectType: HmiFaceplateTagProperty
                            Tag: 1
                          .Unset:
                            ObjectType: HmiFaceplateTagProperty
                            Tag:
                        Dynamics:
                          Visible:
                            ObjectType: HmiTagDynamic
                            Tag: null
                          Graphic:
                            ObjectType: HmiResourceListDynamic
                            ResourceList: False
                            Tag: 007
            """
        );

        var instance = Assert.Single(Assert.Single(view.Root.Children).Children);
        Assert.Equal(true, instance.Properties["Visible"]);
        var custom = Map(instance.Properties[".CustomProperties"]);
        Assert.Equal("True", Map(custom[".State"])["Tag"]);
        Assert.Equal("1", Map(custom[".Count"])["Tag"]);
        Assert.Null(Map(custom[".Unset"])["Tag"]);
        var dynamics = Map(instance.Properties["Dynamics"]);
        Assert.Equal("null", Map(dynamics["Visible"])["Tag"]);
        Assert.Equal("False", Map(dynamics["Graphic"])["ResourceList"]);
        Assert.Equal("007", Map(dynamics["Graphic"])["Tag"]);
    }

    [Fact]
    public void WideRangeBoundsSurviveProjectionJsonAsDistinctStrings()
    {
        var view = Project(
            """
            Screens:
              Example:
                Width: 320
                Height: 240
                ValueConverters:
                  CounterRange:
                    ConditionType: Range
                    Entries:
                      Safe:
                        RangeType: To
                        To AS LInt: 9007199254740991
                      First:
                        RangeType: Range
                        From AS LInt: 9007199254740992
                        To AS LInt: 9007199254740992
                      Second:
                        RangeType: Range
                        From AS LInt: 9007199254740993
                        To AS LInt: 9007199254740993
                      Limits:
                        RangeType: Range
                        From AS LInt: -9223372036854775808
                        To AS ULInt: 18446744073709551615
            """
        );

        var json = JsonSerializer.Serialize(view, JsonSerializerOptions.Web);
        using var reopened = JsonDocument.Parse(json);
        var entries = reopened
            .RootElement.GetProperty("root")
            .GetProperty("properties")
            .GetProperty("ValueConverters")
            .GetProperty("CounterRange")
            .GetProperty("Entries");

        Assert.Equal(
            9_007_199_254_740_991,
            entries.GetProperty("Safe").GetProperty("To AS LInt").GetInt64()
        );
        Assert.Equal(
            "9007199254740992",
            entries.GetProperty("First").GetProperty("From AS LInt").GetString()
        );
        Assert.Equal(
            "9007199254740993",
            entries.GetProperty("Second").GetProperty("From AS LInt").GetString()
        );
        Assert.Equal(
            "-9223372036854775808",
            entries.GetProperty("Limits").GetProperty("From AS LInt").GetString()
        );
        Assert.Equal(
            "18446744073709551615",
            entries.GetProperty("Limits").GetProperty("To AS ULInt").GetString()
        );
    }

    private static IReadOnlyDictionary<string, object?> Map(object? value) =>
        Assert.IsAssignableFrom<IReadOnlyDictionary<string, object?>>(value);

    private static VciScreenView Project(string yaml)
    {
        using var reader = new StringReader(yaml);
        var stream = new YamlStream();
        stream.Load(reader);
        var source = new VciSource(
            "Station/Panel/Screens/Example.screen.hmi.yml",
            ReadOnlyMemory<byte>.Empty,
            "2.0",
            true,
            (YamlMappingNode)stream.Documents[0].RootNode
        );
        return VciScreenProjector.Project(
            new VciScreenPackage("Station/Panel", source, null, null, null, null)
        );
    }
}
