// Simplified from tia-portal-mcp (MIT, same author): TiaMcpServer.OpennessWorker/Openness/Project/TiaPortalSession.cs
// and Openness/Hmi/HmiSoftwareLocator.cs
// Upstream: https://github.com/Czarnak/tia-portal-mcp
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Runtime.CompilerServices;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Worker.Dispatch;
using Deifinu.Worker.Export;
using Siemens.Engineering;
using Siemens.Engineering.HmiUnified;
using Siemens.Engineering.HmiUnified.UI.ScreenGroup;
using Siemens.Engineering.HW;
using Siemens.Engineering.HW.Features;

namespace Deifinu.Worker.Openness;

/// <summary>
/// One attachment to a TIA Portal the user already runs, and the project already open in it. It never starts
/// TIA Portal, opens or closes a project, and never touches another TIA Portal instance. It saves only in a compile
/// with save chosen, and only a project that had no unsaved changes before. Every call checks first that the
/// process, project and path are still the ones attached to.
/// </summary>
internal sealed partial class OpennessLiveSession : IDisposable
{
    private Attachment? _attachment;

    public SessionAttachResult Attach(SessionAttachParams parameters, RequestContext context)
    {
        RequireNoDirectImport();
        var projectPath = LiveSessionRules.Validate(parameters);
        return Guard(() => AttachAndList(parameters.ProcessId, projectPath, context));
    }

    public SessionDetachResult Detach(SessionDetachParams parameters)
    {
        RequireNoDirectImport();
        if (parameters.WorkerAttachmentId == Guid.Empty && _attachment is null)
        {
            return new SessionDetachResult { Confirmed = true };
        }

        if (parameters.WorkerAttachmentId == Guid.Empty || _attachment is not { } attachment)
        {
            throw LiveSessionRules.Lost("the requested TIA Portal attachment is no longer current");
        }

        return Guard(() => DetachCurrent(attachment, parameters.WorkerAttachmentId));
    }

    /// <summary>
    /// Exports screens, and on request tag tables and scripts, of one Unified device into the work folder, laid
    /// out like the TIA Portal UI's VCI export. Uses only the read-only Export methods.
    /// </summary>
    public HmiExportResult Export(HmiExportParams parameters, RequestContext context)
    {
        var projectPath = LiveSessionRules.Validate(
            new SessionAttachParams
            {
                ProcessId = parameters.ProcessId,
                ProjectPath = parameters.ProjectPath,
            }
        );
        if (string.IsNullOrWhiteSpace(parameters.Device))
        {
            throw new WorkerRequestException(
                ErrorCodes.InvalidRequest,
                "\"device\" must name a WinCC Unified device or its HMI software."
            );
        }

        var workFolder = WorkFolder.Require(parameters.WorkFolder);
        return Guard(() => ExportFrom(parameters, projectPath, workFolder, context));
    }

    /// <summary>Detaches. The TIA Portal and its project stay as they are.</summary>
    public void Dispose()
    {
        try
        {
            Detach();
        }
        catch (Exception exception)
        {
            // Detaching at exit must not hide the worker's real exit reason.
            Console.Error.WriteLine("Detaching from TIA Portal failed: " + exception.Message);
        }
    }

    /// <summary>Maps Openness failures to protocol errors and drops a session that cannot be trusted.</summary>
    private T Guard<T>(Func<T> read)
    {
        try
        {
            return read();
        }
        catch (Exception exception) when (LiveSessionRules.IsOpennessLoadFailure(exception))
        {
            throw new OpennessUnavailableException(
                "TIA Portal V21.1 Openness could not be loaded: " + exception.Message,
                exception
            );
        }
        catch (Exception exception) when (IsAccessDenied(exception))
        {
            Detach();
            throw new WorkerRequestException(
                ErrorCodes.OpennessAccessDenied,
                LiveSessionRules.AccessDeniedMessage,
                exception
            );
        }
        catch (Exception exception) when (IsGone(exception))
        {
            Detach();
            throw LiveSessionRules.Lost(
                "TIA Portal or its project went away (" + exception.Message + ")"
            );
        }
    }

    // Separate methods, not inlined: the Siemens assemblies load only when a live method runs, never for "ping".
    [MethodImpl(MethodImplOptions.NoInlining)]
    private static bool IsAccessDenied(Exception exception) =>
        exception is EngineeringSecurityException;

    [MethodImpl(MethodImplOptions.NoInlining)]
    private static bool IsGone(Exception exception) =>
        exception is EngineeringObjectDisposedException or NonRecoverableException;

    [MethodImpl(MethodImplOptions.NoInlining)]
    private SessionAttachResult AttachAndList(
        int processId,
        string projectPath,
        RequestContext context
    )
    {
        var attachment = Ensure(processId, projectPath);
        try
        {
            var result = new SessionAttachResult
            {
                WorkerAttachmentId = attachment.Id,
                ProcessId = attachment.ProcessId,
                ProjectPath = attachment.ProjectPath,
                IsModified = attachment.Project.IsModified,
            };
            if (result.IsModified)
            {
                result.Warnings.Add(LiveSessionRules.UnsavedChangesWarning);
            }

            result.Devices.AddRange(ListUnifiedDevices(attachment.Project, result.Warnings, context));

            if (!result.IsModified && attachment.Project.IsModified)
            {
                result.Warnings.Add(LiveSessionRules.BecameModifiedWarning);
            }

            return result;
        }
        catch
        {
            try
            {
                attachment.Portal.Dispose();
                _attachment = null;
            }
            catch (Exception exception)
            {
                // Retain the unconfirmed attachment so a later idle check cannot approve an update.
                throw new WorkerRequestException(
                    ErrorCodes.SessionLost,
                    "Device discovery failed and the TIA Portal attachment could not be released.",
                    exception
                );
            }

            throw;
        }
    }

    /// <summary>The attachment to this process and project: the current one if it still holds, else a new one.</summary>
    private Attachment Ensure(int processId, string projectPath)
    {
        if (
            _attachment is { } current
            && current.ProcessId == processId
            && LiveSessionRules.SameProject(current.ProjectPath, projectPath)
        )
        {
            CheckIdentity(current);
        }
        else
        {
            Detach();
            _attachment = Open(processId, projectPath);
        }

        return _attachment!;
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    private HmiExportResult ExportFrom(
        HmiExportParams parameters,
        string projectPath,
        string workFolder,
        RequestContext context
    )
    {
        CheckDirectImportExport(parameters, projectPath, workFolder);
        var attachment = Ensure(parameters.ProcessId, projectPath);
        var wasModified = attachment.Project.IsModified;
        var warnings = new List<string>();
        if (wasModified)
        {
            warnings.Add(LiveSessionRules.UnsavedChangesWarning);
        }

        var (device, host, software) = FindDevice(attachment.Project, parameters.Device, warnings);
        var result = new HmiExportResult
        {
            DeviceName = device.Name,
            SoftwareName = software.Name,
            DevicePath = HmiExportPlan.DevicePath(device.Name, software.Name, DeviceType(device)),
            IsModified = wasModified,
        };
        OpennessHmiExport.Run(software, parameters, workFolder, result, context);
        result.Warnings.InsertRange(0, warnings);
        if (!wasModified && attachment.Project.IsModified)
        {
            result.Warnings.Add(LiveSessionRules.BecameModifiedWarning);
        }

        result.Manifest = WorkFolderManifest.Describe(workFolder);
        ConfirmDirectImportExport(attachment, result);
        return result;
    }

    /// <summary>
    /// Creates a scratch screen with one item of each probed type, reads every attribute and deletes the screen
    /// again. It changes the project, so it runs only with <c>allowProjectChanges</c>, and never in a transaction.
    /// </summary>
    public HmiDefaultsProbeResult ProbeDefaults(
        HmiDefaultsProbeParams parameters,
        RequestContext context
    )
    {
        RequireNoDirectImport();
        DefaultsProbePlan.RequireAllowed(parameters);
        var projectPath = LiveSessionRules.Validate(
            new SessionAttachParams
            {
                ProcessId = parameters.ProcessId,
                ProjectPath = parameters.ProjectPath,
            }
        );
        var workFolder = WorkFolder.Require(parameters.WorkFolder);
        return Guard(() => ProbeFrom(parameters, projectPath, workFolder, context));
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    private HmiDefaultsProbeResult ProbeFrom(
        HmiDefaultsProbeParams parameters,
        string projectPath,
        string workFolder,
        RequestContext context
    )
    {
        var attachment = Ensure(parameters.ProcessId, projectPath);
        var warnings = new List<string>();
        var (device, host, software) = FindDevice(attachment.Project, parameters.Device, warnings);
        var result = new HmiDefaultsProbeResult
        {
            DeviceName = device.Name,
            SoftwareName = software.Name,
            DeviceType = TypeIdentifier(device, host, warnings),
        };
        result.Warnings.AddRange(warnings);
        OpennessDefaultsProbe.Run(software, workFolder, result, context);
        result.Manifest = WorkFolderManifest.Describe(workFolder);
        return result;
    }

    /// <summary>
    /// Compiles one Unified device's HMI software, and with <c>save</c> saves the project after a compile without
    /// errors. It rewrites compiled output in the project folder, so it runs only with <c>allowProjectChanges</c>,
    /// and never in a transaction.
    /// </summary>
    public HmiCompileResult Compile(HmiCompileParams parameters, RequestContext context)
    {
        RequireNoDirectImport();
        CompilePlan.RequireAllowed(parameters);
        var projectPath = LiveSessionRules.Validate(
            new SessionAttachParams
            {
                ProcessId = parameters.ProcessId,
                ProjectPath = parameters.ProjectPath,
            }
        );
        return Guard(() => CompileFrom(parameters, projectPath, context));
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    private HmiCompileResult CompileFrom(
        HmiCompileParams parameters,
        string projectPath,
        RequestContext context
    )
    {
        var attachment = Ensure(parameters.ProcessId, projectPath);
        var warnings = new List<string>();
        var (device, host, software) = FindDevice(attachment.Project, parameters.Device, warnings);
        var result = new HmiCompileResult
        {
            DeviceName = device.Name,
            SoftwareName = software.Name,
            IsModified = attachment.Project.IsModified,
        };
        CompilePlan.RequireSaveAllowed(parameters, result.IsModified);
        result.Warnings.AddRange(warnings);
        var steps = parameters.Save ? 2 : 1;
        OpennessHmiCompile.Run(device, host, software, result, context, steps);
        result.BecameModified = !result.IsModified && attachment.Project.IsModified;
        var (save, notSavedReason) = CompilePlan.SaveDecision(parameters, result.State);
        result.NotSavedReason = notSavedReason;
        if (save)
        {
            context.Report(1, steps, "Saving the project");
            Save(attachment.Project, result);
        }

        context.Report(steps, steps);
        return result;
    }

    /// <summary>Saves after a compile without errors; a refusal by TIA Portal is reported, not thrown.</summary>
    private static void Save(Project project, HmiCompileResult result)
    {
        try
        {
            project.Save();
            result.Saved = true;
        }
        catch (EngineeringException exception)
            when (exception is not EngineeringObjectDisposedException)
        {
            // EngineeringProjectVersionException among them: saving would need a new project version.
            result.NotSavedReason = "TIA Portal did not save the project: " + exception.Message;
        }
    }

    /// <summary>The one Unified device whose device or HMI software has this name.</summary>
    private static (Device Device, DeviceItem Host, HmiSoftware Software) FindDevice(
        Project project,
        string name,
        List<string> warnings
    )
    {
        var found = AllDevices(project)
            .SelectMany(device =>
                UnifiedSoftware(device.DeviceItems, warnings)
                    .Select(entry => (Device: device, entry.Host, entry.Software))
            )
            .ToList();
        var matches = found
            .Where(entry => entry.Device.Name == name || entry.Software.Name == name)
            .ToList();
        if (matches.Count == 0)
        {
            throw LiveSessionRules.DeviceNotFound(
                name,
                found.Select(entry => $"{entry.Device.Name} ({entry.Software.Name})").ToList()
            );
        }

        if (matches.Count > 1)
        {
            throw LiveSessionRules.DeviceAmbiguous(name);
        }

        return matches[0];
    }

    private static string? DeviceType(Device device)
    {
        try
        {
            return device.TypeIdentifier;
        }
        catch (EngineeringException exception)
            when (exception is not EngineeringObjectDisposedException)
        {
            return null;
        }
    }

    private static Attachment Open(int processId, string projectPath)
    {
        // The process handles are deliberately not disposed: disposing one can close TIA Portal.
        var process = TiaPortal
            .GetProcesses()
            .FirstOrDefault(candidate => candidate.Id == processId)
            ?? throw LiveSessionRules.ProcessNotFound(processId);
        if (process.Mode != TiaPortalMode.WithUserInterface)
        {
            // Detaching from a TIA Portal without a user interface can end it.
            throw LiveSessionRules.NoUserInterface(processId);
        }

        var openProject = process.ProjectPath?.FullName;
        if (!LiveSessionRules.SameProject(openProject, projectPath))
        {
            throw LiveSessionRules.OtherProject(processId, openProject, projectPath);
        }

        // The first attach of this worker build may wait for the user to answer TIA Portal's access prompt.
        var portal = process.Attach();
        try
        {
            var projects = portal.Projects.ToList();
            var project = projects.FirstOrDefault(candidate =>
                LiveSessionRules.SameProject(candidate.Path?.FullName, projectPath)
            )
                ?? throw LiveSessionRules.ProjectNotListed(
                    processId,
                    projectPath,
                    projects.Select(candidate => candidate.Path?.FullName).ToList(),
                    projects.Count == 0 ? InstalledProducts(process) : []
                );
            return new Attachment(processId, projectPath, portal, project);
        }
        catch
        {
            portal.Dispose();
            throw;
        }
    }

    /// <summary>What TIA Portal reports as installed, for an error message; empty if it cannot say.</summary>
    private static IReadOnlyList<string> InstalledProducts(TiaPortalProcess process)
    {
        try
        {
            return process
                .InstalledSoftware.Select(product => $"{product.Name} {product.Version}")
                .ToList();
        }
        catch (EngineeringException)
        {
            return [];
        }
    }

    /// <summary>Same process, still showing the same project, and the project handle still at that path.</summary>
    private void CheckIdentity(Attachment attachment)
    {
        var process = TiaPortal
            .GetProcesses()
            .FirstOrDefault(candidate => candidate.Id == attachment.ProcessId);
        if (process is null)
        {
            Detach();
            throw LiveSessionRules.Lost($"TIA Portal {attachment.ProcessId} is no longer running");
        }

        if (!LiveSessionRules.SameProject(process.ProjectPath?.FullName, attachment.ProjectPath))
        {
            Detach();
            throw LiveSessionRules.Lost(
                $"TIA Portal {attachment.ProcessId} no longer has '{attachment.ProjectPath}' open"
            );
        }

        if (
            !LiveSessionRules.SameProject(attachment.Project.Path?.FullName, attachment.ProjectPath)
        )
        {
            Detach();
            throw LiveSessionRules.Lost(
                $"the project '{attachment.ProjectPath}' was closed or moved"
            );
        }
    }

    private void Detach()
    {
        var attachment = _attachment;
        _attachment = null;
        try
        {
            CloseDirectImport();
        }
        finally
        {
            attachment?.Portal.Dispose();
        }
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    private SessionDetachResult DetachCurrent(Attachment attachment, Guid expectedId)
    {
        if (attachment.Id != expectedId)
        {
            throw LiveSessionRules.Lost("the requested TIA Portal attachment is no longer current");
        }

        CheckIdentity(attachment);
        attachment.Portal.Dispose();
        _attachment = null;
        return new SessionDetachResult { Confirmed = true, WorkerAttachmentId = attachment.Id };
    }

    private static IEnumerable<LiveHmiDevice> ListUnifiedDevices(
        ProjectBase project,
        List<string> warnings,
        RequestContext context
    )
    {
        foreach (var device in AllDevices(project))
        {
            context.Cancellation.ThrowIfCancellationRequested();
            foreach (var (host, software) in UnifiedSoftware(device.DeviceItems, warnings))
            {
                yield return new LiveHmiDevice
                {
                    DeviceName = device.Name,
                    SoftwareName = software.Name,
                    TypeIdentifier = TypeIdentifier(device, host, warnings),
                    IsPcStation = DeviceType(device) == HmiExportPlan.PcStation,
                    ScreenCount = CountScreens(software),
                };
            }
        }
    }

    private static IEnumerable<Device> AllDevices(ProjectBase project)
    {
        foreach (var device in project.Devices)
        {
            yield return device;
        }

        foreach (var device in project.DeviceGroups.SelectMany(GroupDevices))
        {
            yield return device;
        }

        foreach (var device in project.UngroupedDevicesGroup.Devices)
        {
            yield return device;
        }
    }

    private static IEnumerable<Device> GroupDevices(DeviceUserGroup group) =>
        group.Devices.Concat(group.Groups.SelectMany(GroupDevices));

    private static IEnumerable<(DeviceItem Host, HmiSoftware Software)> UnifiedSoftware(
        DeviceItemComposition items,
        List<string> warnings
    )
    {
        foreach (var item in items)
        {
            HmiSoftware? software = null;
            try
            {
                software = item.GetService<SoftwareContainer>()?.Software as HmiSoftware;
            }
            catch (EngineeringException exception)
                when (exception is not EngineeringObjectDisposedException)
            {
                warnings.Add($"A device item could not be read: {exception.Message}");
            }

            if (software is not null)
            {
                yield return (item, software);
            }

            foreach (var child in UnifiedSoftware(item.DeviceItems, warnings))
            {
                yield return child;
            }
        }
    }

    /// <summary>
    /// Panels carry the order number on the head item (named like the device), PC stations on the software item;
    /// Device.TypeIdentifier is the last resort.
    /// </summary>
    private static string? TypeIdentifier(Device device, DeviceItem host, List<string> warnings)
    {
        try
        {
            return host.TypeIdentifier
                ?? device
                    .DeviceItems.FirstOrDefault(item => item.Name == device.Name)
                    ?.TypeIdentifier
                ?? device.TypeIdentifier;
        }
        catch (EngineeringException exception)
            when (exception is not EngineeringObjectDisposedException)
        {
            warnings.Add($"The type of '{device.Name}' could not be read: {exception.Message}");
            return null;
        }
    }

    private static int CountScreens(HmiSoftware software) =>
        software.Screens.Count + software.ScreenGroups.Sum(CountScreens);

    private static int CountScreens(HmiScreenGroup group) =>
        group.Screens.Count + group.Groups.Sum(CountScreens);

    private sealed class Attachment(
        int processId,
        string projectPath,
        TiaPortal portal,
        Project project
    )
    {
        public Guid Id { get; } = Guid.NewGuid();

        public int ProcessId { get; } = processId;

        public string ProjectPath { get; } = projectPath;

        public TiaPortal Portal { get; } = portal;

        public Project Project { get; } = project;
    }
}
