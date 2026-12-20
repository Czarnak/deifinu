using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Web.Script.Serialization;
using Siemens.Engineering;
using Siemens.Engineering.HmiUnified;
using Siemens.Engineering.HmiUnified.HmiTags;
using Siemens.Engineering.HmiUnified.UI.ScreenGroup;
using Siemens.Engineering.HW;
using Siemens.Engineering.HW.Features;
using Siemens.Engineering.VersionControl;

namespace Deifinu.Acceptance.DirectImport;

internal static class PortalProbe
{
    public static int Run(ImportRequest request)
    {
        var process = FindProcess(request);
        using var portal = process.Attach();
        using var access = portal.ExclusiveAccess("Deifinu M6 S1 disposable project import probe");
        var project = portal.Projects.Single(candidate =>
            ImportRequest.SamePath(candidate.Path?.FullName, request.Copy)
        );
        CheckProject(request, process.Id, project);
        var software = FindSoftware(project, request.Device);
        var target = GetTarget(software, request);
        var before = target.Inventory().ToArray();
        var prior = FindArtifact(before, request);
        if (request.Replace != (prior is not null))
        {
            throw new InvalidOperationException(
                request.Replace
                    ? "The test object to replace is absent from the target group."
                    : "The target group already contains this test object."
            );
        }

        var evidence = Directory.CreateDirectory(request.Evidence);
        var input = request.StageInput(evidence);
        var backedUp = WriteSnapshot(evidence.CreateSubdirectory("before"), before, request);
        if (prior is not null && !backedUp)
        {
            throw new InvalidOperationException(
                "The selected existing object produced no backup files."
            );
        }

        // Check a second time after the backup, immediately before the first write.
        CheckProject(request, process.Id, project);
        bool? imported = null;
        string? importError = null;
        try
        {
            imported = target.Import(input);
        }
        catch (Exception exception)
        {
            importError = exception.ToString();
        }

        var found = false;
        string? readbackError = null;
        var readbackExported = false;
        bool? isModified = null;
        try
        {
            var after = target.Inventory().ToArray();
            found = FindArtifact(after, request) is not null;
            readbackExported = WriteSnapshot(evidence.CreateSubdirectory("after"), after, request);
            isModified = project.IsModified;
        }
        catch (Exception exception)
        {
            readbackError = exception.ToString();
        }

        WriteJson(
            evidence,
            "result.json",
            new
            {
                project = request.Copy,
                processId = process.Id,
                device = request.Device,
                kind = request.Kind,
                group = string.Join("/", request.Group),
                name = request.Name,
                replace = request.Replace,
                imported,
                importError,
                found,
                readbackExported,
                readbackError,
                isModified,
            }
        );
        Console.WriteLine(evidence.FullName);
        return imported == true && found && readbackExported && readbackError is null ? 0 : 1;
    }

    private static TiaPortalProcess FindProcess(ImportRequest request)
    {
        var processes = TiaPortal.GetProcesses();
        if (
            processes.Any(process =>
                ImportRequest.SamePath(process.ProjectPath?.FullName, request.Original)
            )
        )
        {
            throw new InvalidOperationException(
                "Close the original project before attaching to the disposable copy."
            );
        }

        var selected = processes
            .Where(process => ImportRequest.SamePath(process.ProjectPath?.FullName, request.Copy))
            .ToArray();
        if (selected.Length != 1 || selected[0].Mode != TiaPortalMode.WithUserInterface)
        {
            throw new InvalidOperationException(
                "Open exactly one instance of the disposable project in TIA Portal with its UI."
            );
        }

        return selected[0];
    }

    private static void CheckProject(ImportRequest request, int processId, Project project)
    {
        if (
            FindProcess(request).Id != processId
            || !ImportRequest.SamePath(project.Path?.FullName, request.Copy)
            || !project.IsPrimary
            || project.IsModified
        )
        {
            throw new InvalidOperationException(
                "The selected project's identity changed, or it is not the saved primary project."
            );
        }

        var service = project.GetService<VersionControlInterface>()
            ?? throw new InvalidOperationException(
                "The disposable project's VCI service is unavailable."
            );
        var found = Workspaces(service.WorkspaceGroup).ToArray();
        if (
            found.Length != 1
            || !ImportRequest.SamePath(found[0].RootPath?.FullName, request.Workspace)
            || found[0].MappedObjects.Any()
            || Directory
                .EnumerateFileSystemEntries(request.Workspace)
                .Any(path =>
                    !string.Equals(
                        Path.GetFileName(path),
                        ".vci",
                        StringComparison.OrdinalIgnoreCase
                    )
                )
        )
        {
            throw new InvalidOperationException(
                "The copy must have only the fresh test workspace, with no mapped objects or export files."
            );
        }
    }

    private static IEnumerable<Workspace> Workspaces(WorkspaceGroup group) =>
        group.Workspaces.Concat(group.Groups.SelectMany(Workspaces));

    private static HmiSoftware FindSoftware(Project project, string device)
    {
        var devices = project
            .Devices.Concat(project.DeviceGroups.SelectMany(GroupDevices))
            .Concat(project.UngroupedDevicesGroup.Devices);
        var matches = devices
            .SelectMany(candidate =>
                Software(candidate.DeviceItems)
                    .Where(software => candidate.Name == device || software.Name == device)
            )
            .ToArray();
        return matches.Length == 1
            ? matches[0]
            : throw new InvalidOperationException(
                "The device name must match exactly one Unified HMI device."
            );
    }

    private static IEnumerable<Device> GroupDevices(DeviceUserGroup group) =>
        group.Devices.Concat(group.Groups.SelectMany(GroupDevices));

    private static IEnumerable<HmiSoftware> Software(DeviceItemComposition items)
    {
        foreach (var item in items)
        {
            if (item.GetService<SoftwareContainer>()?.Software is HmiSoftware software)
            {
                yield return software;
            }

            foreach (var child in Software(item.DeviceItems))
            {
                yield return child;
            }
        }
    }

    private static ProbeTarget GetTarget(HmiSoftware software, ImportRequest request) =>
        request.Kind switch
        {
            "screen" => ScreenTarget(software, request),
            "script" => new ProbeTarget(
                () =>
                    software.Scripts.Select(module => new Artifact("", module.Name, module.Export)),
                input => software.Scripts.Import(input)
            ),
            "tags" => TagsTarget(software, request),
            _ => throw new InvalidOperationException("Unknown test object kind."),
        };

    private static ProbeTarget ScreenTarget(HmiSoftware software, ImportRequest request)
    {
        var groups = software.ScreenGroups;
        var screens = software.Screens;
        foreach (var segment in request.Group)
        {
            var group = groups.Single(candidate => candidate.Name == segment);
            screens = group.Screens;
            groups = group.Groups;
        }

        return new ProbeTarget(
            () =>
                software
                    .Screens.Select(screen => new Artifact("", screen.Name, screen.Export))
                    .Concat(software.ScreenGroups.SelectMany(group => Screens(group, group.Name))),
            input => screens.Import(input, Path.GetFileName(request.Input))
        );
    }

    private static IEnumerable<Artifact> Screens(HmiScreenGroup group, string path) =>
        group
            .Screens.Select(screen => new Artifact(path, screen.Name, screen.Export))
            .Concat(group.Groups.SelectMany(child => Screens(child, path + "/" + child.Name)));

    private static ProbeTarget TagsTarget(HmiSoftware software, ImportRequest request)
    {
        var groups = software.TagTableGroups;
        var tables = software.TagTables;
        foreach (var segment in request.Group)
        {
            var group = groups.Single(candidate => candidate.Name == segment);
            tables = group.TagTables;
            groups = group.Groups;
        }

        return new ProbeTarget(
            () =>
                software
                    .TagTables.Select(table => new Artifact("", table.Name, table.Tags.Export))
                    .Concat(
                        software.TagTableGroups.SelectMany(group => TagTables(group, group.Name))
                    ),
            input =>
                (
                    request.Replace
                        ? tables.Single(table => table.Name == request.Name)
                        : tables.Create(request.Name)
                ).Tags.Import(input)
        );
    }

    private static IEnumerable<Artifact> TagTables(HmiTagTableGroup group, string path) =>
        group
            .TagTables.Select(table => new Artifact(path, table.Name, table.Tags.Export))
            .Concat(group.Groups.SelectMany(child => TagTables(child, path + "/" + child.Name)));

    private static Artifact? FindArtifact(IEnumerable<Artifact> artifacts, ImportRequest request)
    {
        var found = artifacts.SingleOrDefault(artifact =>
            string.Equals(artifact.Name, request.Name, StringComparison.OrdinalIgnoreCase)
            && string.Equals(
                artifact.Group,
                string.Join("/", request.Group),
                StringComparison.OrdinalIgnoreCase
            )
        );
        if (
            found is not null
            && (found.Name != request.Name || found.Group != string.Join("/", request.Group))
        )
        {
            throw new InvalidOperationException(
                "The test object or group differs from the requested spelling."
            );
        }

        return found;
    }

    private static bool WriteSnapshot(
        DirectoryInfo folder,
        IReadOnlyList<Artifact> artifacts,
        ImportRequest request
    )
    {
        var backups = new List<object>();
        var exact = FindArtifact(artifacts, request);
        var exported = false;
        foreach (
            var artifact in artifacts.Where(artifact =>
                string.Equals(artifact.Name, request.Name, StringComparison.OrdinalIgnoreCase)
            )
        )
        {
            var directory = folder.CreateSubdirectory((backups.Count + 1).ToString("D2"));
            var files = artifact
                .Export(directory, request.Name)
                .Select(file => file.Name)
                .ToArray();
            backups.Add(
                new
                {
                    artifact.Group,
                    artifact.Name,
                    directory = directory.Name,
                    files,
                }
            );
            exported |= artifact == exact && files.Length > 0;
        }

        WriteJson(
            folder,
            "inventory.json",
            new
            {
                artifacts = artifacts
                    .Select(artifact => new { artifact.Group, artifact.Name })
                    .ToArray(),
                backups,
            }
        );
        return exported;
    }

    private static void WriteJson(DirectoryInfo folder, string name, object result) =>
        File.WriteAllText(
            Path.Combine(folder.FullName, name),
            new JavaScriptSerializer().Serialize(result)
        );

    private sealed class ProbeTarget(
        Func<IEnumerable<Artifact>> inventory,
        Func<DirectoryInfo, bool> import
    )
    {
        public Func<IEnumerable<Artifact>> Inventory { get; } = inventory;
        public Func<DirectoryInfo, bool> Import { get; } = import;
    }

    private sealed class Artifact(
        string group,
        string name,
        Func<DirectoryInfo, string, IEnumerable<FileInfo>> export
    )
    {
        public string Group { get; } = group;
        public string Name { get; } = name;
        public Func<DirectoryInfo, string, IEnumerable<FileInfo>> Export { get; } = export;
    }
}
