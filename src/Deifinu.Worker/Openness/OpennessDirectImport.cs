using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using Deifinu.Contracts.Worker;
using Deifinu.Worker.Dispatch;
using Deifinu.Worker.Export;
using Siemens.Engineering;
using Siemens.Engineering.HmiUnified;
using Siemens.Engineering.HmiUnified.HmiTags;
using Siemens.Engineering.HmiUnified.UI.Screens;

namespace Deifinu.Worker.Openness;

/// <summary>Imports reviewed screen packages through the native TIA Portal V21.1 APIs.</summary>
internal static class OpennessDirectImport
{
    private static readonly UTF8Encoding Utf8 = new(false, true);

    public static void Preflight(HmiSoftware software, DirectImportTarget target)
    {
        // Resolve the group and compare every named item, including other groups. TIA can otherwise
        // accept a screen create but silently give it a suffixed name.
        _ = Resolve(software, target);
        RequireIdentity(software, target, target.Replace);
    }

    public static WorkFolderManifest Apply(HmiSoftware software, DirectImportTarget target, string source, string work,
        Action confirmFiles)
    {
        var route = Resolve(software, target);
        RequireIdentity(software, target, target.Replace);
        confirmFiles();

        try
        {
            if (!route.Import(new DirectoryInfo(source)))
            {
                throw new InvalidOperationException("TIA Portal returned false from import.");
            }
        }
        catch (Exception exception) when (IsOperationFailure(exception))
        {
            throw Failure("direct_import_write_failed", target, exception);
        }

        try
        {
            RequireIdentity(software, target, exists: true);
            route.Export(new DirectoryInfo(work));
            var files = new DirectoryInfo(work).EnumerateFileSystemInfos().ToArray();
            if (files.Any(file => file is not FileInfo || DirectImportRequest.IsReparsePoint(file) || !target.AllowsFile(file.Name))
                || files.All(file => file.Name != target.MainFile)
                || (target.Kind == "script" && files.Length != 2))
            {
                throw new InvalidDataException("The readback did not contain exactly the expected native files.");
            }

            if (target.Kind == "tagTable")
            {
                var path = Path.Combine(work, target.MainFile);
                File.WriteAllText(path, VciTagTableText.ToVciForm(File.ReadAllText(path, Utf8), target.Name), Utf8);
            }

            return WorkFolderManifest.Describe(work);
        }
        catch (Exception exception) when (IsOperationFailure(exception))
        {
            throw Failure("direct_import_readback_failed", target, exception);
        }
    }

    private static bool IsOperationFailure(Exception exception) =>
        exception is not (EngineeringSecurityException or EngineeringObjectDisposedException or NonRecoverableException)
        && exception is WorkerRequestException or InvalidOperationException or InvalidDataException or IOException
            or UnauthorizedAccessException or DecoderFallbackException or EngineeringException;

    private static WorkerRequestException Failure(string code, DirectImportTarget target, Exception cause) =>
        new(code, $"Direct import of '{target.Name}' stopped: {cause.Message} TIA Portal may contain unsaved import changes.", cause);

    private static Route Resolve(HmiSoftware software, DirectImportTarget target) => target.Kind switch
    {
        "screen" => ScreenRoute(ScreenGroup(software, target), target),
        "script" => new Route(
            source => software.Scripts.Import(source),
            work => software.Scripts.Single(module => module.Name == target.Name).Export(work, target.Name).ToArray()),
        "tagTable" => TagRoute(TagGroup(software, target), target),
        _ => throw DirectImportRequest.Invalid("This kind does not support direct import."),
    };

    private static HmiScreenComposition ScreenGroup(HmiSoftware software, DirectImportTarget target) =>
        target.Group.Length == 0 ? software.Screens
            : software.ScreenGroups.SingleOrDefault(group => group.Name == target.Group[0])?.Screens
                ?? throw DirectImportRequest.Invalid($"Screen group '{target.Group[0]}' is no longer present.");

    private static HmiTagTableComposition TagGroup(HmiSoftware software, DirectImportTarget target) =>
        target.Group.Length == 0 ? software.TagTables
            : software.TagTableGroups.SingleOrDefault(group => group.Name == target.Group[0])?.TagTables
                ?? throw DirectImportRequest.Invalid($"Tag table group '{target.Group[0]}' is no longer present.");

    private static Route ScreenRoute(HmiScreenComposition screens, DirectImportTarget target) =>
        new(
            source => screens.Import(source, target.MainFile),
            work => screens.Single(screen => screen.Name == target.Name).Export(work, target.Name).ToArray());

    private static Route TagRoute(HmiTagTableComposition tables, DirectImportTarget target) =>
        new(
            source => (target.Replace ? tables.Single(table => table.Name == target.Name) : tables.Create(target.Name))
                .Tags.Import(source),
            work => tables.Single(table => table.Name == target.Name).Tags.Export(work, target.Name).ToArray());

    private static void RequireIdentity(HmiSoftware software, DirectImportTarget target, bool exists)
    {
        IEnumerable<(string Group, string Name)> items = target.Kind switch
        {
            "screen" => OpennessHmiExport.Screens(software).Select(item => (item.Group, item.Screen.Name)),
            "script" => software.Scripts.Select(module => (string.Empty, module.Name)),
            "tagTable" => OpennessHmiExport.TagTables(software).Select(item => (item.Group, item.Table.Name)),
            _ => throw DirectImportRequest.Invalid("This kind does not support direct import."),
        };
        var targetName = target.Name.Normalize();
        var matches = items.Where(item => string.Equals(item.Name.Normalize(), targetName, StringComparison.OrdinalIgnoreCase)).ToArray();
        if (exists && matches.Length == 1 && matches[0].Name == target.Name
            && matches[0].Group == string.Join("/", target.Group))
        {
            return;
        }

        if (!exists && matches.Length == 0)
        {
            return;
        }

        throw new WorkerRequestException("direct_import_target_changed",
            $"'{target.Name}' is missing from its approved location or conflicts with another name in the target HMI.");
    }

    private sealed class Route(Func<DirectoryInfo, bool> import, Action<DirectoryInfo> export)
    {
        public Func<DirectoryInfo, bool> Import { get; } = import;
        public Action<DirectoryInfo> Export { get; } = export;
    }
}
