using System;
using System.Collections.Generic;
using System.Linq;

namespace Deifinu.Worker.Export;

/// <summary>
/// Rewrites a tag table exported through Openness (<c>HmiTagComposition.Export</c>) into the file the TIA Portal
/// UI's VCI export writes for the same table. Checked byte for byte against 51 real tables (live-Openness L4).
/// </summary>
public static class VciTagTableText
{
    // The VCI export's section order; Openness writes the sections in varying order.
    private static readonly string[] SectionOrder = ["SimpleTags", "StructureTags", "ArrayTags"];

    /// <remarks>
    /// The VCI file wraps the tags in <c>TagTables: &lt;name&gt;: ObjectType: TagTable</c>, indents them by four
    /// spaces, has no blank lines inside and ends with one. Blank lines are dropped everywhere, so a block scalar
    /// with an empty line would lose it; tag tables have no block scalars. Quoting of unusual table names follows
    /// YAML single-quote rules and has not been compared with a VCI export.
    /// </remarks>
    public static string ToVciForm(string liveText, string tableName)
    {
        if (liveText is null)
        {
            throw new ArgumentNullException(nameof(liveText));
        }

        var newline = liveText.Contains("\r\n") ? "\r\n" : "\n";
        var lines = liveText.Split(["\r\n", "\n"], StringSplitOptions.None);
        var header = lines
            .TakeWhile(line => line.StartsWith("#", StringComparison.Ordinal))
            .ToList();
        var sections = new List<(string Key, List<string> Lines)>();
        foreach (var line in lines.Skip(header.Count))
        {
            if (line.Trim().Length == 0)
            {
                continue;
            }

            if (line[0] != ' ' || sections.Count == 0)
            {
                sections.Add((line.TrimEnd().TrimEnd(':'), new List<string>()));
            }

            sections[sections.Count - 1].Lines.Add(line);
        }

        var output = new List<string>(header)
        {
            string.Empty,
            "TagTables:",
            "  " + Key(tableName) + ":",
            "    ObjectType: TagTable",
        };
        output.AddRange(
            sections
                .Select((section, index) => (section, index))
                .OrderBy(entry => Rank(entry.section.Key))
                .ThenBy(entry => entry.index)
                .SelectMany(entry => entry.section.Lines)
                .Select(line => "    " + line)
        );
        return string.Join(newline, output) + newline + newline;
    }

    private static int Rank(string key)
    {
        var index = Array.IndexOf(SectionOrder, key);
        return index < 0 ? SectionOrder.Length : index;
    }

    private static string Key(string name)
    {
        var plain =
            name.Length > 0
            && name.Trim() == name
            && "#&*!|>'\"%@`-?:,[]{}".IndexOf(name[0]) < 0
            && !name.Contains(": ")
            && !name.Contains(" #")
            && !name.EndsWith(":", StringComparison.Ordinal);
        return plain ? name : "'" + name.Replace("'", "''") + "'";
    }
}
