using System;
using System.Runtime.CompilerServices;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Worker.Dispatch;
using Deifinu.Worker.Export;
using Siemens.Engineering.HmiUnified;

namespace Deifinu.Worker.Openness;

internal sealed partial class OpennessLiveSession
{
    private DirectImportSession? _directImport;

    public object BeginDirectImport(DirectImportBeginParams parameters, RequestContext context)
    {
        RequireNoDirectImport();
        var projectPath = LiveSessionRules.Validate(new SessionAttachParams
        {
            ProcessId = parameters.ProcessId,
            ProjectPath = parameters.ProjectPath,
        });
        if (!projectPath.EndsWith(".ap21_1", StringComparison.OrdinalIgnoreCase)
            || string.IsNullOrWhiteSpace(parameters.Device)
            || string.IsNullOrWhiteSpace(parameters.ExpectedSoftwareName))
        {
            throw DirectImportRequest.Invalid("Direct import requires an existing TIA Portal V21.1 project and the exact device and software names.");
        }

        DirectImportRequest.ValidateTargets(parameters.Items);
        var root = DirectImportRequest.RequireRoot(parameters.WorkFolder, projectPath);
        return Guard(() => BeginImportFrom(parameters, projectPath, root, context));
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    private object BeginImportFrom(DirectImportBeginParams parameters, string projectPath, string root, RequestContext context)
    {
        context.Cancellation.ThrowIfCancellationRequested();
        if (_attachment is not { } attachment || attachment.ProcessId != parameters.ProcessId
            || !LiveSessionRules.SameProject(attachment.ProjectPath, projectPath))
        {
            throw LiveSessionRules.Lost("the approved TIA Portal project is no longer attached");
        }

        CheckIdentity(attachment);
        RequireCleanImportProject(attachment);
        var (device, _, software) = FindDevice(attachment.Project, parameters.Device, []);
        if (device.Name != parameters.Device
            || software.Name != parameters.ExpectedSoftwareName
            || DeviceType(device) != HmiExportPlan.PcStation)
        {
            throw DirectImportRequest.Invalid("The open device and its WinCC Unified PC Runtime software must match the import review.");
        }

        var access = attachment.Portal.ExclusiveAccess("Deifinu is checking and importing the approved WinCC Unified changes");
        try
        {
            CheckIdentity(attachment);
            RequireCleanImportProject(attachment);
            foreach (var target in parameters.Items)
            {
                context.Cancellation.ThrowIfCancellationRequested();
                OpennessDirectImport.Preflight(software, target);
            }

            _directImport = new DirectImportSession(access, attachment, software, parameters.Device, root, parameters.Items);
            return new { ImportId = _directImport.Id };
        }
        catch
        {
            access.Dispose();
            throw;
        }
    }

    public object ImportItem(DirectImportItemParams parameters, RequestContext context)
    {
        var import = RequireDirectImport(parameters.ImportId);
        try
        {
            parameters.Validate();
            if (!import.FreshCaptureComplete)
            {
                throw DirectImportRequest.Invalid("A complete fresh export of the selected target is required before direct import.");
            }

            if (import.NextItem == import.Targets.Length || !import.Targets[import.NextItem].Matches(parameters))
            {
                throw DirectImportRequest.Invalid("This item does not match the next approved destination for the active import.");
            }

            var source = DirectImportRequest.RequireChild(import.Root, parameters.SourceFolder);
            var work = DirectImportRequest.RequireChild(import.Root, WorkFolder.Require(parameters.WorkFolder));
            DirectImportRequest.RequireSeparate(source, work);
            DirectImportRequest.CheckSource(parameters, source);
            var result = Guard(() => ImportOne(import, parameters, source, work, context));
            import.NextItem++;
            return result;
        }
        catch
        {
            CloseDirectImport();
            throw;
        }
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    private object ImportOne(DirectImportSession import, DirectImportTarget target, string source, string work, RequestContext context)
    {
        CheckIdentity(import.Attachment);
        context.Cancellation.ThrowIfCancellationRequested();
        if (import.NextItem == 0)
        {
            RequireCleanImportProject(import.Attachment);
        }

        // Once the first mutation starts, finish reading it back even when the host cancels.
        return new { Files = OpennessDirectImport.Apply(import.Software, target, source, work) };
    }

    public object EndDirectImport(DirectImportEndParams parameters)
    {
        if (_directImport is not null)
        {
            RequireDirectImport(parameters.ImportId);
            CloseDirectImport();
        }

        return new { Ended = true };
    }

    private void CheckDirectImportExport(HmiExportParams parameters, string projectPath, string workFolder)
    {
        if (_directImport is not { } import)
        {
            return;
        }

        if (!LiveSessionRules.SameProject(projectPath, import.Attachment.ProjectPath)
            || parameters.ProcessId != import.Attachment.ProcessId
            || parameters.Device != import.Device
            || !parameters.AllScreens || !parameters.Tags || !parameters.Scripts
            || import.NextItem != 0)
        {
            throw DirectImportRequest.Invalid("Only a fresh export of the selected target before the first write can use the active import session.");
        }

        DirectImportRequest.RequireChild(import.Root, workFolder);
    }

    private void ConfirmDirectImportExport(Attachment attachment, HmiExportResult result)
    {
        if (_directImport is not { } import)
        {
            return;
        }

        RequireCleanImportProject(attachment);
        if (result.IsModified || result.DeviceName != import.Device || result.SoftwareName != import.Software.Name
            || result.AvailableScreens.Count != result.ExportedScreens.Count
            || result.Warnings.Count != 0)
        {
            throw DirectImportRequest.Invalid("The worker could not confirm a complete fresh export of the selected direct import target.");
        }

        import.FreshCaptureComplete = true;
    }

    private DirectImportSession RequireDirectImport(Guid expected)
    {
        if (_directImport is not { } import || expected != import.Id || _attachment != import.Attachment)
        {
            throw LiveSessionRules.Lost("the requested direct import is no longer active");
        }

        return import;
    }

    private void RequireNoDirectImport()
    {
        if (_directImport is not null)
        {
            throw DirectImportRequest.Invalid("Finish the active direct import before changing the TIA session or project.");
        }
    }

    private void CloseDirectImport()
    {
        var import = _directImport;
        _directImport = null;
        import?.Access.Dispose();
    }

    private static void RequireCleanImportProject(Attachment attachment)
    {
        if (!attachment.Project.IsPrimary)
        {
            throw DirectImportRequest.Invalid("Direct import requires the primary TIA Portal project.");
        }

        if (attachment.Project.IsModified)
        {
            throw new WorkerRequestException(ErrorCodes.ProjectModified,
                "The TIA project has unsaved changes. Save it in TIA Portal, then review the import again.");
        }
    }

    private sealed class DirectImportSession(
        IDisposable access,
        Attachment attachment,
        HmiSoftware software,
        string device,
        string root,
        DirectImportTarget[] targets
    )
    {
        public Guid Id { get; } = Guid.NewGuid();
        public IDisposable Access { get; } = access;
        public Attachment Attachment { get; } = attachment;
        public HmiSoftware Software { get; } = software;
        public string Device { get; } = device;
        public string Root { get; } = root;
        public DirectImportTarget[] Targets { get; } = targets;
        public bool FreshCaptureComplete { get; set; }
        public int NextItem { get; set; }
    }
}
