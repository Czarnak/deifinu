using System;
using System.Collections;
using System.Collections.Generic;
using System.Drawing;
using System.Globalization;
using System.Linq;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Worker.Dispatch;

namespace Deifinu.Worker.Export;

/// <summary>
/// The Siemens-free decisions of <c>hmi.probeDefaults</c> (live-Openness W1): the permission check, which item
/// types are created, their names, and how attribute values are written so they read like the VCI export.
/// </summary>
public static class DefaultsProbePlan
{
    /// <summary>Openness types of every item the renderer draws, except faceplate containers (they need a type).</summary>
    public static readonly IReadOnlyList<string> ItemTypes =
    [
        "Siemens.Engineering.HmiUnified.UI.Shapes.HmiRectangle",
        "Siemens.Engineering.HmiUnified.UI.Shapes.HmiLine",
        "Siemens.Engineering.HmiUnified.UI.Shapes.HmiPolyline",
        "Siemens.Engineering.HmiUnified.UI.Shapes.HmiPolygon",
        "Siemens.Engineering.HmiUnified.UI.Shapes.HmiCircle",
        "Siemens.Engineering.HmiUnified.UI.Shapes.HmiEllipse",
        "Siemens.Engineering.HmiUnified.UI.Shapes.HmiCircularArc",
        "Siemens.Engineering.HmiUnified.UI.Shapes.HmiEllipticalArc",
        "Siemens.Engineering.HmiUnified.UI.Shapes.HmiCircleSegment",
        "Siemens.Engineering.HmiUnified.UI.Shapes.HmiEllipseSegment",
        "Siemens.Engineering.HmiUnified.UI.Shapes.HmiText",
        "Siemens.Engineering.HmiUnified.UI.Shapes.HmiGraphicView",
        "Siemens.Engineering.HmiUnified.UI.Widgets.HmiTextBox",
        "Siemens.Engineering.HmiUnified.UI.Widgets.HmiButton",
        "Siemens.Engineering.HmiUnified.UI.Widgets.HmiIOField",
        "Siemens.Engineering.HmiUnified.UI.Widgets.HmiSymbolicIOField",
        "Siemens.Engineering.HmiUnified.UI.Screens.HmiScreenWindow",
    ];

    /// <summary>How deep nested parts (font, padding, corners) are followed.</summary>
    public const int MaximumDepth = 3;

    /// <summary>Refuses a probe that was not explicitly allowed to change the project.</summary>
    /// <exception cref="WorkerRequestException">Not allowed, or no device named.</exception>
    public static void RequireAllowed(HmiDefaultsProbeParams parameters)
    {
        if (!parameters.AllowProjectChanges)
        {
            throw new WorkerRequestException(
                ErrorCodes.InvalidRequest,
                "The defaults probe creates and deletes a screen, which leaves the project modified. "
                    + "Run it only in a disposable project, with \"allowProjectChanges\": true."
            );
        }

        if (string.IsNullOrWhiteSpace(parameters.Device))
        {
            throw new WorkerRequestException(
                ErrorCodes.InvalidRequest,
                "\"device\" must name a WinCC Unified device or its HMI software."
            );
        }
    }

    public static string ScreenName(DateTime utcNow) =>
        "DeifinuDefaultsProbe_" + utcNow.ToString("yyyyMMddHHmmss", CultureInfo.InvariantCulture);

    public static string ItemName(string itemType) =>
        "Probe_" + itemType.Substring(itemType.LastIndexOf('.') + 1);

    /// <summary>
    /// An attribute value as the VCI export writes it: colors as <c>0xAARRGGBB</c>, enums by name, lists item by
    /// item. Anything else (a nested part) goes to <paramref name="nested"/>.
    /// </summary>
    public static object? Value(object? value, Func<object, object?> nested) =>
        value switch
        {
            null => null,
            string or bool => value,
            Color color => string.Format(
                CultureInfo.InvariantCulture,
                "0x{0:X2}{1:X2}{2:X2}{3:X2}",
                color.A,
                color.R,
                color.G,
                color.B
            ),
            Enum => value.ToString(),
            // JSON has no NaN or infinity.
            float number when float.IsNaN(number) || float.IsInfinity(number) => number.ToString(
                CultureInfo.InvariantCulture
            ),
            double number when double.IsNaN(number) || double.IsInfinity(number) => number.ToString(
                CultureInfo.InvariantCulture
            ),
            byte
            or sbyte
            or short
            or ushort
            or int
            or uint
            or long
            or ulong
            or float
            or double
            or decimal => value,
            DateTime time => time.ToString("o", CultureInfo.InvariantCulture),
            TimeSpan span => span.ToString("c", CultureInfo.InvariantCulture),
            IEnumerable items => items
                .Cast<object?>()
                .Take(50)
                .Select(item => Value(item, nested))
                .ToList(),
            _ => nested(value),
        };
}
