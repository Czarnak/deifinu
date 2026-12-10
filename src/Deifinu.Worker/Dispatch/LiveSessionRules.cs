using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;

namespace Deifinu.Worker.Dispatch;

/// <summary>The Siemens-free decisions of a live session: what to accept, what to say.</summary>
public static class LiveSessionRules
{
    public const string AccessDeniedMessage =
        "TIA Portal refused Openness access. Fix: when TIA Portal asks whether to allow access for "
        + "Deifinu.Worker, choose Yes; if no prompt appears, add your Windows user to the 'Siemens TIA Openness' "
        + "group, sign out and in again, then retry.";

    public const string UnsavedChangesWarning =
        "The project has unsaved changes. A live read sees them, but graphics and lists come from the last "
        + "compile of the saved project (IM\\HMI\\I\\<n>\\Saved): a compile without saving goes to a separate "
        + "folder until you save.";

    public const string BecameModifiedWarning =
        "The project became modified while Deifinu read it. Close it without saving if you did not change it "
        + "yourself, and report this.";

    /// <exception cref="WorkerRequestException">The parameters cannot name a running project.</exception>
    public static string Validate(SessionAttachParams parameters)
    {
        if (parameters.ProcessId <= 0)
        {
            throw new WorkerRequestException(
                ErrorCodes.InvalidRequest,
                "\"processId\" must be the ID of a running TIA Portal (see listPortals)."
            );
        }

        if (
            string.IsNullOrWhiteSpace(parameters.ProjectPath)
            || !Path.IsPathRooted(parameters.ProjectPath)
        )
        {
            throw new WorkerRequestException(
                ErrorCodes.InvalidRequest,
                "\"projectPath\" must be the absolute path of the project open in that TIA Portal."
            );
        }

        return Path.GetFullPath(parameters.ProjectPath);
    }

    /// <summary>Whether two project paths name the same file: full paths compared without case.</summary>
    public static bool SameProject(string? left, string? right)
    {
        if (string.IsNullOrWhiteSpace(left) || string.IsNullOrWhiteSpace(right))
        {
            return false;
        }

        try
        {
            return string.Equals(
                Path.GetFullPath(left),
                Path.GetFullPath(right),
                StringComparison.OrdinalIgnoreCase
            );
        }
        catch (Exception exception)
            when (exception is ArgumentException or NotSupportedException or PathTooLongException)
        {
            return false;
        }
    }

    /// <param name="devices">The Unified devices there are, as "device (software)".</param>
    public static WorkerRequestException DeviceNotFound(
        string requested,
        IReadOnlyList<string> devices
    ) =>
        new(
            ErrorCodes.TargetNotFound,
            $"The project has no WinCC Unified device or HMI software named '{requested}'. Devices: "
                + (devices.Count == 0 ? "(none)" : string.Join(", ", devices))
                + "."
        );

    public static WorkerRequestException DeviceAmbiguous(string requested) =>
        new(
            ErrorCodes.InvalidRequest,
            $"More than one WinCC Unified device or HMI software is named '{requested}'. Name the device instead."
        );

    public static WorkerRequestException ProcessNotFound(int processId) =>
        new(
            ErrorCodes.TargetNotFound,
            $"No running TIA Portal has process ID {processId}. Run 'deifinu-cli worker list-portals'."
        );

    public static WorkerRequestException NoUserInterface(int processId) =>
        new(
            ErrorCodes.TargetNotFound,
            $"TIA Portal {processId} runs without a user interface. Deifinu attaches only to a TIA Portal you can see."
        );

    public static WorkerRequestException OtherProject(
        int processId,
        string? openProject,
        string requested
    ) =>
        new(
            ErrorCodes.TargetNotFound,
            $"TIA Portal {processId} has {(openProject is null ? "no project" : $"'{openProject}'")} open, "
                + $"not '{requested}'. Deifinu never opens or switches projects."
        );

    /// <summary>TIA Portal shows the project, but the attached instance does not list it.</summary>
    /// <param name="installed">The products TIA Portal reports as installed, for the empty-list case.</param>
    public static WorkerRequestException ProjectNotListed(
        int processId,
        string requested,
        IReadOnlyList<string?> listed,
        IReadOnlyList<string> installed
    )
    {
        if (listed.Count > 0)
        {
            return new(
                ErrorCodes.TargetNotFound,
                $"TIA Portal {processId} shows '{requested}', but its Openness project list holds "
                    + string.Join(", ", listed.Select(path => $"'{path ?? "(no path)"}'"))
                    + ". Deifinu never opens or switches projects."
            );
        }

        // Seen live (2026-12-10): a project using products that were not installed opened in the
        // TIA Portal window, while every Openness client saw an empty project list.
        var projectInfo = Path.Combine(
            Path.GetDirectoryName(requested) ?? string.Empty,
            "ProjectInfo.txt"
        );
        return new(
            ErrorCodes.ProjectNotVisible,
            $"TIA Portal {processId} shows '{requested}', but gives Openness no access to it. "
                + "This happens when the project uses products that are not installed, such as "
                + $"STEP 7 Safety or a technology package. The project lists them under UsedProducts in '{projectInfo}'. "
                + $"Installed: {(installed.Count == 0 ? "(unknown)" : string.Join(", ", installed))}. "
                + "Fix: install the missing products, reopen the project in TIA Portal, then retry."
        );
    }

    public static WorkerRequestException Lost(string what) =>
        new(
            ErrorCodes.SessionLost,
            $"Session lost: {what}. Nothing was read. Attach again to continue."
        );

    /// <summary>
    /// Whether <paramref name="exception"/> means the Openness assemblies could not be loaded. A missing file
    /// counts only when it names an assembly, never a file of the export.
    /// </summary>
    public static bool IsOpennessLoadFailure(Exception exception) =>
        exception switch
        {
            FileNotFoundException missing => NamesAnAssembly(missing.FileName),
            FileLoadException or BadImageFormatException or TypeLoadException => true,
            _ => false,
        };

    private static bool NamesAnAssembly(string? fileName) =>
        fileName is null
        || !Path.IsPathRooted(fileName)
        || fileName.EndsWith(".dll", StringComparison.OrdinalIgnoreCase)
        || fileName.EndsWith(".exe", StringComparison.OrdinalIgnoreCase);

    public static WorkerRequestException NotAttached() =>
        new(ErrorCodes.NotAttached, "No TIA Portal is attached. Call session.attach first.");
}
