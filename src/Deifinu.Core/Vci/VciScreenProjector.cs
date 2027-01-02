using System.Globalization;
using System.Text.Json.Serialization;
using YamlDotNet.Core;
using YamlDotNet.RepresentationModel;

namespace Deifinu.Core.Vci;

public sealed record VciScreenView(
    string Name,
    string SourcePath,
    double Width,
    double Height,
    VciScreenNode Root,
    IReadOnlyList<string> Diagnostics
);

public sealed record VciScreenNode(
    string Id,
    string Name,
    string ObjectType,
    string Kind,
    bool Visible,
    string? FaceplateType,
    IReadOnlyDictionary<string, object?> Properties,
    VciScreenGeometry? Geometry,
    IReadOnlyList<VciScreenNode> Children
)
{
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public VciFaceplateLink? Faceplate { get; init; }
}

public sealed record VciFaceplateLink(string Status, string? Path, string? ContentHash);

public sealed record VciScreenPoint(double X, double Y);

public sealed record VciScreenGeometry(
    string Kind,
    double X,
    double Y,
    double Width,
    double Height,
    IReadOnlyList<VciScreenPoint>? Points
);

/// <summary>Builds the tree and screen-coordinate wireframe from the same VCI nodes.</summary>
public static class VciScreenProjector
{
    private static readonly HashSet<string> BoxTypes = new(StringComparer.Ordinal)
    {
        "HmiAlarmControl",
        "HmiBar",
        "HmiButton",
        "HmiCheckBox",
        "HmiCheckBoxGroup",
        "HmiClock",
        "HmiFaceplateContainer",
        "HmiGraphicView",
        "HmiGroup",
        "HmiIOField",
        "HmiListBox",
        "HmiRadioButtonGroup",
        "HmiRectangle",
        "HmiRoundedRectangle",
        "HmiScreenWindow",
        "HmiSlider",
        "HmiSymbolicIOField",
        "HmiSwitch",
        "HmiTextBox",
        "HmiTextItem",
        "HmiToggleSwitch",
        "HmiTrendControl",
    };

    public static VciScreenView Project(VciScreenPackage package)
    {
        var screens = VciSourceReader.Mapping(package.Screen.Document, "Screens");
        if (
            screens?.Children is not { Count: 1 } screen
            || screen.First()
                is not {
                    Key: YamlScalarNode { Value: { Length: > 0 } name },
                    Value: YamlMappingNode data
                }
        )
        {
            throw new InvalidDataException($"Expected one named screen in {package.Screen.Path}.");
        }

        var projection = new Projection();
        var root = projection.Node(name, data, "screen", true, Transform.Identity);
        return new VciScreenView(
            name,
            package.Screen.Path,
            projection.Dimension(data, root, "Width", geometry => geometry.X + geometry.Width),
            projection.Dimension(data, root, "Height", geometry => geometry.Y + geometry.Height),
            root,
            projection.Diagnostics.AsReadOnly()
        );
    }

    private sealed class Projection
    {
        private readonly HashSet<string> _unknownTypes = new(StringComparer.Ordinal);
        private int _nextId;

        public List<string> Diagnostics { get; } = [];

        public VciScreenNode Node(
            string name,
            YamlMappingNode data,
            string kind,
            bool parentVisible,
            Transform parentTransform
        )
        {
            var id = (++_nextId).ToString(CultureInfo.InvariantCulture);
            var fallbackType = kind switch
            {
                "screen" => "HmiScreen",
                "layer" => "HmiLayerPart",
                _ => "Unknown",
            };
            var type = Scalar(data, "ObjectType") ?? fallbackType;
            var visible =
                parentVisible
                && !string.Equals(
                    Scalar(data, "Visible"),
                    "false",
                    StringComparison.OrdinalIgnoreCase
                );
            var transform = parentTransform;
            VciScreenGeometry? geometry = null;
            if (kind is "item" or "group")
            {
                var local = LocalGeometry(data, type);
                if (local is not null)
                {
                    transform = WithRotation(parentTransform, data, local);
                    geometry = ScreenGeometry(local, transform);
                }

                if (!BoxTypes.Contains(type) && !IsShape(type) && _unknownTypes.Add(type))
                {
                    Diagnostics.Add(
                        $"Object type {type} has no dedicated wireframe. Available bounds are used."
                    );
                }
                if (geometry is null)
                {
                    Diagnostics.Add($"{name} ({type}) has no usable wireframe geometry.");
                }
            }

            var collection = kind == "screen" ? "Layers" : "Items";
            var children = new List<VciScreenNode>();
            if (VciSourceReader.Property(data, collection) is YamlMappingNode mapping)
            {
                var childTransform = kind is "screen" or "layer"
                    ? transform
                    : transform.Translate(Number(data, "Left") ?? 0, Number(data, "Top") ?? 0);
                foreach (var (key, value) in mapping.Children)
                {
                    if (
                        key is not YamlScalarNode { Value: { Length: > 0 } childName }
                        || value is not YamlMappingNode child
                    )
                    {
                        Diagnostics.Add($"{name} contains a malformed {collection} entry.");
                        continue;
                    }

                    var childKind =
                        kind == "screen" ? "layer"
                        : Scalar(child, "ObjectType") == "HmiGroup" ? "group"
                        : "item";
                    children.Add(Node(childName, child, childKind, visible, childTransform));
                }
            }

            return new VciScreenNode(
                id,
                name,
                type,
                kind,
                visible,
                type == "HmiFaceplateContainer" ? Scalar(data, "ContainedType") : null,
                Properties(data, collection),
                geometry,
                children.AsReadOnly()
            );
        }

        public double Dimension(
            YamlMappingNode screen,
            VciScreenNode root,
            string property,
            Func<VciScreenGeometry, double> maximum
        )
        {
            if (Number(screen, property) is { } value && value > 0)
            {
                return value;
            }

            Diagnostics.Add(
                $"Screen {property.ToLowerInvariant()} is missing or invalid. The wireframe uses object bounds."
            );
            return MaximumExtent(root, maximum);
        }
    }

    private static double MaximumExtent(
        VciScreenNode node,
        Func<VciScreenGeometry, double> coordinate
    )
    {
        var extent = node.Geometry is { } geometry ? coordinate(geometry) : 1;
        if (!double.IsFinite(extent) || extent < 1)
        {
            extent = 1;
        }
        foreach (var child in node.Children)
        {
            extent = Math.Max(extent, MaximumExtent(child, coordinate));
        }
        return extent;
    }

    private static bool IsShape(string type) =>
        type
            is "HmiLine"
                or "HmiPolyline"
                or "HmiPolygon"
                or "HmiCircle"
                or "HmiEllipse"
                or "HmiCircularArc"
                or "HmiEllipticalArc"
                or "HmiCircleSegment"
                or "HmiEllipseSegment";

    private static VciScreenGeometry? LocalGeometry(YamlMappingNode data, string type) =>
        type switch
        {
            "HmiLine" => Line(data),
            "HmiPolyline" => Polyline(data, "polyline", 2),
            "HmiPolygon" => Polyline(data, "polygon", 3),
            "HmiCircle" or "HmiEllipse" => Ellipse(data, "ellipse"),
            "HmiCircularArc" or "HmiEllipticalArc" => Ellipse(data, "arc"),
            "HmiCircleSegment" or "HmiEllipseSegment" => Ellipse(data, "polygon"),
            _ => Box(data, "box"),
        };

    private static VciScreenGeometry? Box(YamlMappingNode data, string kind)
    {
        var x = Coordinate(data, "Left");
        var y = Coordinate(data, "Top");
        return
            x is { } left
            && y is { } top
            && Number(data, "Width") is { } width
            && width >= 0
            && Number(data, "Height") is { } height
            && height >= 0
            ? new VciScreenGeometry(kind, left, top, width, height, null)
            : null;
    }

    private static VciScreenGeometry? Line(YamlMappingNode data)
    {
        if (
            Coordinate(data, "Left") is not { } left
            || Coordinate(data, "Top") is not { } top
            || Coordinate(data, "X1") is not { } x1
            || Coordinate(data, "Y1") is not { } y1
            || Coordinate(data, "X2") is not { } x2
            || Coordinate(data, "Y2") is not { } y2
        )
        {
            return null;
        }
        return FromPoints("line", [new(left + x1, top + y1), new(left + x2, top + y2)]);
    }

    private static VciScreenGeometry? Polyline(YamlMappingNode data, string kind, int minimumPoints)
    {
        if (
            Coordinate(data, "Left") is not { } left
            || Coordinate(data, "Top") is not { } top
            || VciSourceReader.Property(data, "Points") is not YamlSequenceNode sequence
            || sequence.Children.Count < minimumPoints
        )
        {
            return null;
        }

        var points = new List<VciScreenPoint>(sequence.Children.Count);
        foreach (var child in sequence.Children)
        {
            if (
                child is not YamlScalarNode { Value: { } point }
                || point.Split(',') is not [var x, var y]
                || ParseNumber(x) is not { } pointX
                || ParseNumber(y) is not { } pointY
            )
            {
                return null;
            }
            points.Add(new(left + pointX, top + pointY));
        }
        return FromPoints(kind, points.AsReadOnly());
    }

    private static VciScreenGeometry? Ellipse(YamlMappingNode data, string kind)
    {
        var radius = Number(data, "Radius");
        if (
            Number(data, "CenterX") is not { } x
            || Number(data, "CenterY") is not { } y
            || (Number(data, "RadiusX") ?? radius) is not { } rx
            || rx <= 0
            || (Number(data, "RadiusY") ?? radius) is not { } ry
            || ry <= 0
        )
        {
            return kind == "ellipse" ? Box(data, kind) : null;
        }

        IReadOnlyList<VciScreenPoint>? points = null;
        if (kind != "ellipse")
        {
            // Same measured default as the web screen projector for arcs and segments.
            var start = Number(data, "StartAngle") ?? 270;
            var range = Math.Clamp(Number(data, "AngleRange") ?? 90, -360, 360);
            var samples = EllipsePoints(x, y, rx, ry, start, range);
            points = kind == "polygon" ? [new(x, y), .. samples] : samples;
        }
        // Rotation offsets are relative to the center of the full ellipse, not its visible arc.
        return new VciScreenGeometry(kind, x - rx, y - ry, 2 * rx, 2 * ry, points);
    }

    private static IReadOnlyList<VciScreenPoint> EllipsePoints(
        double x,
        double y,
        double rx,
        double ry,
        double start,
        double range
    )
    {
        var steps = Math.Max(1, (int)Math.Ceiling(Math.Abs(range) / 8));
        var points = new VciScreenPoint[steps + 1];
        for (var index = 0; index <= steps; index++)
        {
            var angle = Radians(start + range * index / steps);
            points[index] = new(x + rx * Math.Cos(angle), y + ry * Math.Sin(angle));
        }
        return points;
    }

    private static Transform WithRotation(
        Transform transform,
        YamlMappingNode data,
        VciScreenGeometry geometry
    )
    {
        if (Number(data, "RotationAngle") is not { } degrees || degrees % 360 == 0)
        {
            return transform;
        }

        var pivotX = Number(data, "RotationCenterX") ?? 0;
        var pivotY = Number(data, "RotationCenterY") ?? 0;
        var centerX = geometry.X + geometry.Width / 2;
        var centerY = geometry.Y + geometry.Height / 2;
        VciScreenPoint pivot = Scalar(data, "RotationCenterPlacement") switch
        {
            "AbsoluteToContainer" or "2" => new(pivotX, pivotY),
            "NormedFromCenter" or "1" => new(
                centerX + pivotX * geometry.Width / 2,
                centerY + pivotY * geometry.Height / 2
            ),
            _ => new(centerX + pivotX, centerY + pivotY),
        };
        return transform.RotateAround(Radians(degrees), pivot);
    }

    private static VciScreenGeometry? ScreenGeometry(VciScreenGeometry local, Transform transform)
    {
        if (local.Points is { } points)
        {
            return FromPoints(local.Kind, points.Select(transform.Apply).ToArray());
        }
        if (transform.Rotated)
        {
            var x = local.X;
            var y = local.Y;
            var right = x + local.Width;
            var bottom = y + local.Height;
            IReadOnlyList<VciScreenPoint> boundary =
                local.Kind == "ellipse"
                    ? EllipsePoints(
                        x + local.Width / 2,
                        y + local.Height / 2,
                        local.Width / 2,
                        local.Height / 2,
                        0,
                        360
                    )
                    : [new(x, y), new(right, y), new(right, bottom), new(x, bottom)];
            return FromPoints("polygon", boundary.Select(transform.Apply).ToArray());
        }

        var topLeft = transform.Apply(new(local.X, local.Y));
        return double.IsFinite(topLeft.X + local.Width) && double.IsFinite(topLeft.Y + local.Height)
            ? local with
            {
                X = topLeft.X,
                Y = topLeft.Y,
            }
            : null;
    }

    private static VciScreenGeometry? FromPoints(string kind, IReadOnlyList<VciScreenPoint> points)
    {
        if (points.Any(point => !double.IsFinite(point.X) || !double.IsFinite(point.Y)))
        {
            return null;
        }
        var x = points.Min(point => point.X);
        var y = points.Min(point => point.Y);
        var width = points.Max(point => point.X) - x;
        var height = points.Max(point => point.Y) - y;
        return double.IsFinite(width) && double.IsFinite(height)
            ? new VciScreenGeometry(kind, x, y, width, height, points)
            : null;
    }

    private static IReadOnlyDictionary<string, object?> Properties(
        YamlMappingNode map,
        string? excluded = null
    )
    {
        var values = new Dictionary<string, object?>(StringComparer.Ordinal);
        foreach (var (key, value) in map.Children)
        {
            if (key is YamlScalarNode { Value: { } name } && name != excluded)
            {
                values.TryAdd(
                    name,
                    value is YamlScalarNode scalar && NameKeys.Contains(name)
                        ? NameScalar(scalar)
                        : PropertyValue(value)
                );
            }
        }
        return values;
    }

    // Tag and list names are free text: a tag may be named True, 1 or null.
    private static readonly HashSet<string> NameKeys = new(StringComparer.Ordinal)
    {
        "Tag",
        "ResourceList",
    };

    private static string? NameScalar(YamlScalarNode node) =>
        node.Style == ScalarStyle.Plain && node.Value is null or "" or "~" ? null : node.Value;

    private static object? PropertyValue(YamlNode node) =>
        node switch
        {
            YamlMappingNode mapping => Properties(mapping),
            YamlSequenceNode sequence => sequence.Children.Select(PropertyValue).ToArray(),
            YamlScalarNode scalar => PropertyScalar(scalar),
            _ => null,
        };

    private static object? PropertyScalar(YamlScalarNode node)
    {
        var value = node.Value;
        if (node.Style != ScalarStyle.Plain || value is null)
        {
            return value;
        }
        if (value is "" or "~" || value.Equals("null", StringComparison.OrdinalIgnoreCase))
        {
            return null;
        }
        if (bool.TryParse(value, out var boolean))
        {
            return boolean;
        }
        return
            long.TryParse(
                value,
                NumberStyles.Integer,
                CultureInfo.InvariantCulture,
                out var integer
            )
            && integer is >= -9_007_199_254_740_991 and <= 9_007_199_254_740_991
            && value == integer.ToString(CultureInfo.InvariantCulture)
            ? integer
            : value;
    }

    private static string? Scalar(YamlMappingNode data, string name) =>
        (VciSourceReader.Property(data, name) as YamlScalarNode)?.Value;

    private static double? Coordinate(YamlMappingNode data, string name) =>
        VciSourceReader.Property(data, name) is null ? 0 : Number(data, name);

    private static double? Number(YamlMappingNode data, string name) =>
        ParseNumber(Scalar(data, name));

    private static double? ParseNumber(string? text) =>
        double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out var number)
        && double.IsFinite(number)
            ? number
            : null;

    private static double Radians(double degrees) => (degrees % 360) * (Math.PI / 180);

    private readonly record struct Transform(double Cos, double Sin, double X, double Y)
    {
        public static Transform Identity => new(1, 0, 0, 0);
        public bool Rotated => Math.Abs(Sin) > 1e-12 || Math.Abs(Cos - 1) > 1e-12;

        public VciScreenPoint Apply(VciScreenPoint point) =>
            new(Cos * point.X - Sin * point.Y + X, Sin * point.X + Cos * point.Y + Y);

        public Transform Translate(double x, double y)
        {
            var origin = Apply(new(x, y));
            return this with { X = origin.X, Y = origin.Y };
        }

        public Transform RotateAround(double angle, VciScreenPoint pivot)
        {
            var cos = Math.Cos(angle);
            var sin = Math.Sin(angle);
            var offset = Apply(
                new((1 - cos) * pivot.X + sin * pivot.Y, (1 - cos) * pivot.Y - sin * pivot.X)
            );
            return new(Cos * cos - Sin * sin, Sin * cos + Cos * sin, offset.X, offset.Y);
        }
    }
}
