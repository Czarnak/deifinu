using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using Deifinu.Contracts.Worker;
using Deifinu.Worker.Dispatch;
using Deifinu.Worker.Export;
using Siemens.Engineering.HmiUnified;
using Siemens.Engineering.HmiUnified.HmiTags;
using Siemens.Engineering.HmiUnified.UI.ScreenGroup;
using Siemens.Engineering.HmiUnified.UI.Screens;

namespace Deifinu.Worker.Openness;

/// <summary>
/// Writes one Unified device's screens, tag tables and scripts into a work folder through the Export methods,
/// which leave the project unmodified (live-Openness L2 to L4). The output equals the TIA Portal UI's VCI export
/// file for file.
/// </summary>
internal static class OpennessHmiExport
{
    private static readonly UTF8Encoding Utf8 = new(encoderShouldEmitUTF8Identifier: false);

    public static void Run(
        HmiSoftware software,
        HmiExportParams parameters,
        string workFolder,
        HmiExportResult result,
        RequestContext context
    )
    {
        var root = Path.Combine(
            workFolder,
            result.DevicePath.Replace('/', Path.DirectorySeparatorChar)
        );
        var screens = Screens(software).ToList();
        result.AvailableScreens.AddRange(
            screens.Select(entry => new LiveScreen
            {
                Name = entry.Screen.Name,
                Group = entry.Group,
            })
        );
        var (chosen, notFound) = HmiExportPlan.Select(
            result.AvailableScreens,
            parameters.Screens,
            parameters.AllScreens
        );
        result.NotFound.AddRange(notFound);
        var byName = screens.ToLookup(entry => entry.Screen.Name, System.StringComparer.Ordinal);
        var tables = parameters.Tags ? TagTables(software).ToList() : [];
        var total = chosen.Count + tables.Count + (parameters.Scripts ? 1 : 0);
        var done = 0;

        foreach (var picked in chosen)
        {
            context.Cancellation.ThrowIfCancellationRequested();
            context.Report(done, total, "Screen " + picked.Name);
            var screen = byName[picked.Name].First(entry => entry.Group == picked.Group).Screen;
            var folder = Directory.CreateDirectory(
                Path.Combine(root, HmiExportPlan.GroupFolder("Screens", picked.Group))
            );
            var before = HmiExportPlan.FileNames(folder);
            screen.Export(folder, screen.Name).ToList();
            var main = HmiExportPlan.MainScreenFile(HmiExportPlan.NewFiles(folder, before));
            if (main is null)
            {
                result.Warnings.Add($"Screen '{picked.Name}' exported no unique main VCI file.");
            }
            else
            {
                result.ExportedScreens.Add(
                    new HmiExportedScreen
                    {
                        Name = picked.Name,
                        // This file was found directly in the new screen export folder under workFolder.
                        Path = main
                            .FullName.Substring(
                                workFolder
                                    .TrimEnd(
                                        Path.DirectorySeparatorChar,
                                        Path.AltDirectorySeparatorChar
                                    )
                                    .Length + 1
                            )
                            .Replace('\\', '/'),
                    }
                );
            }

            done++;
        }

        foreach (var (group, table) in tables)
        {
            context.Cancellation.ThrowIfCancellationRequested();
            context.Report(done, total, "Tag table " + table.Name);
            var folder = Directory.CreateDirectory(
                Path.Combine(root, HmiExportPlan.GroupFolder("HMI tags", group))
            );
            var before = HmiExportPlan.FileNames(folder);
            table.Tags.Export(folder).ToList();
            var written = HmiExportPlan.NewFiles(folder, before);
            if (written.Count == 0)
            {
                if (parameters.IncludeEmptyTagTables && table.Tags.Count == 0)
                {
                    WriteEmptyTagTable(folder, table.Name);
                }
                else
                {
                    result.Warnings.Add($"Tag table '{table.Name}' exported no files.");
                }
            }

            foreach (var file in written)
            {
                // Openness leaves out the table wrapper the VCI export writes; restore it.
                var text = File.ReadAllText(file.FullName, Utf8);
                File.WriteAllText(file.FullName, VciTagTableText.ToVciForm(text, table.Name), Utf8);
            }

            done++;
        }

        if (parameters.Scripts)
        {
            context.Cancellation.ThrowIfCancellationRequested();
            context.Report(done, total, "Global scripts");
            software
                .Scripts.Export(Directory.CreateDirectory(Path.Combine(root, "Scripts")))
                .ToList();
            done++;
        }

        context.Report(done, total);
    }

    private static void WriteEmptyTagTable(DirectoryInfo folder, string name)
    {
        if (!DirectImportRequest.ValidSegment(name))
        {
            throw DirectImportRequest.Invalid($"Tag table '{name}' cannot be represented by a file name.");
        }

        using var output = new FileStream(Path.Combine(folder.FullName, name + ".hmi.yml"), FileMode.CreateNew);
        using var writer = new StreamWriter(output, Utf8);
        writer.Write(VciTagTableText.ToVciForm("#Version: 2.0\n", name));
    }

    internal static IEnumerable<(string Group, HmiScreen Screen)> Screens(HmiSoftware software) =>
        software
            .Screens.Select(screen => (string.Empty, screen))
            .Concat(software.ScreenGroups.SelectMany(group => Screens(group, group.Name)));

    private static IEnumerable<(string Group, HmiScreen Screen)> Screens(
        HmiScreenGroup group,
        string path
    ) =>
        group
            .Screens.Select(screen => (path, screen))
            .Concat(group.Groups.SelectMany(child => Screens(child, path + "/" + child.Name)));

    internal static IEnumerable<(string Group, HmiTagTable Table)> TagTables(HmiSoftware software) =>
        software
            .TagTables.Select(table => (string.Empty, table))
            .Concat(software.TagTableGroups.SelectMany(group => TagTables(group, group.Name)));

    private static IEnumerable<(string Group, HmiTagTable Table)> TagTables(
        HmiTagTableGroup group,
        string path
    ) =>
        group
            .TagTables.Select(table => (path, table))
            .Concat(group.Groups.SelectMany(child => TagTables(child, path + "/" + child.Name)));
}
