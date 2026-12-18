using System.IO;
using System.Text.RegularExpressions;
using Velopack;

namespace Deifinu.App.Updates;

internal static class ProductUpdateVersion
{
    private static readonly Regex PackageVersion = new(
        @"\A(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?\z",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking
    );

    internal static SemanticVersion Parse(string text)
    {
        if (
            !PackageVersion.IsMatch(text)
            || !SemanticVersion.TryParse(text, out var version)
            || version.ReleaseLabels.Any(label =>
                label.Length > 1 && label[0] == '0' && IsNumeric(label)
            )
        )
        {
            throw new InvalidDataException("The update version is not a canonical package version.");
        }

        return version;
    }

    internal static int Compare(SemanticVersion left, SemanticVersion right)
    {
        var coreOrder = SemanticVersion.CompareByVersion(left, right);
        if (coreOrder != 0)
        {
            return coreOrder;
        }

        if (left.IsPrerelease != right.IsPrerelease)
        {
            return left.IsPrerelease ? -1 : 1;
        }

        var leftLabels = left.ReleaseLabels.ToArray();
        var rightLabels = right.ReleaseLabels.ToArray();
        for (var index = 0; index < Math.Min(leftLabels.Length, rightLabels.Length); index++)
        {
            var labelOrder = CompareLabels(leftLabels[index], rightLabels[index]);
            if (labelOrder != 0)
            {
                return labelOrder;
            }
        }

        return leftLabels.Length.CompareTo(rightLabels.Length);
    }

    private static bool IsNumeric(string value) => value.All(char.IsAsciiDigit);

    private static int CompareLabels(string left, string right)
    {
        var leftNumeric = IsNumeric(left);
        var rightNumeric = IsNumeric(right);
        if (leftNumeric != rightNumeric)
        {
            return leftNumeric ? -1 : 1;
        }

        if (leftNumeric)
        {
            // Compare digit counts to avoid overflow for valid long numeric identifiers.
            var lengthOrder = left.Length.CompareTo(right.Length);
            if (lengthOrder != 0)
            {
                return lengthOrder;
            }
        }

        return string.CompareOrdinal(left, right);
    }
}
