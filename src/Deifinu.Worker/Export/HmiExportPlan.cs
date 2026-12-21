using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Worker.Dispatch;

namespace Deifinu.Worker.Export;

/// <summary>The Siemens-free decisions of <c>hmi.export</c>: where files go and which screens are exported.</summary>
public static class HmiExportPlan
{
    internal const string PcStation = "System:Device.PC";

    /// <summary>
    /// The device's folder, laid out like the TIA Portal UI's VCI export: a panel's files sit in the device
    /// folder, a PC station's in a folder named after its HMI software below it.
    /// </summary>
    /// <exception cref="WorkerRequestException">A name is not usable as one folder name.</exception>
    public static string DevicePath(
        string deviceName,
        string softwareName,
        string? typeIdentifier
    ) =>
        string.Equals(typeIdentifier, PcStation, StringComparison.Ordinal)
            ? Folder(deviceName) + "/" + Folder(softwareName)
            : Folder(deviceName);

    /// <summary><paramref name="category"/> followed by one folder per screen or tag-table group.</summary>
    /// <exception cref="WorkerRequestException">A group name is not usable as one folder name.</exception>
    public static string GroupFolder(string category, string group) =>
        group.Length == 0
            ? category
            : Path.Combine(new[] { category }.Concat(group.Split('/').Select(Folder)).ToArray());

    /// <summary>The screens to export, in the device's order, and the requested names it does not have.</summary>
    public static (IReadOnlyList<LiveScreen> Chosen, IReadOnlyList<string> NotFound) Select(
        IReadOnlyList<LiveScreen> available,
        IReadOnlyList<string> requested,
        bool all
    )
    {
        if (all)
        {
            return (available, []);
        }

        var wanted = new HashSet<string>(requested, StringComparer.Ordinal);
        var known = new HashSet<string>(
            available.Select(screen => screen.Name),
            StringComparer.Ordinal
        );
        return (
            available.Where(screen => wanted.Contains(screen.Name)).ToList(),
            requested.Where(name => !known.Contains(name)).Distinct(StringComparer.Ordinal).ToList()
        );
    }

    /// <summary>The names of the files directly in <paramref name="folder"/>.</summary>
    public static ISet<string> FileNames(DirectoryInfo folder) =>
        new HashSet<string>(
            folder.EnumerateFiles().Select(file => file.Name),
            StringComparer.OrdinalIgnoreCase
        );

    /// <summary>
    /// The files directly in <paramref name="folder"/> that are not in <paramref name="before"/>, by name.
    /// Openness reports some written files without their extension, so the folder is the record of what
    /// an export wrote.
    /// </summary>
    public static IReadOnlyList<FileInfo> NewFiles(DirectoryInfo folder, ISet<string> before) =>
        folder
            .EnumerateFiles()
            .Where(file => !before.Contains(file.Name))
            .OrderBy(file => file.Name, StringComparer.Ordinal)
            .ToList();

    public static FileInfo? MainScreenFile(IReadOnlyList<FileInfo> written)
    {
        var candidates = written
            .Where(file =>
                file.Name.EndsWith(".screen.hmi.yml", StringComparison.OrdinalIgnoreCase)
            )
            .Take(2)
            .ToArray();
        return candidates.Length == 1 ? candidates[0] : null;
    }

    private static string Folder(string name)
    {
        if (
            string.IsNullOrWhiteSpace(name)
            || name is "." or ".."
            || name.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0
            || name.IndexOfAny(['/', '\\', ':']) >= 0
        )
        {
            throw new WorkerRequestException(
                ErrorCodes.InvalidRequest,
                $"'{name}' cannot be used as a folder name for the export."
            );
        }

        return name;
    }
}
