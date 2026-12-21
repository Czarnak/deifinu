using System.Collections.Generic;

namespace Deifinu.Contracts.Worker;

/// <summary>Parameters of <see cref="WorkerMethods.HmiExport"/>.</summary>
public sealed class HmiExportParams
{
    /// <summary>The TIA Portal process, as <c>listPortals</c> reports it.</summary>
    public int ProcessId { get; set; }

    /// <summary>The project open in that process. The worker never opens a project.</summary>
    public string ProjectPath { get; set; } = string.Empty;

    /// <summary>The device name, or the HMI software name, of one WinCC Unified device.</summary>
    public string Device { get; set; } = string.Empty;

    /// <summary>Names of the screens to export. Unknown names are reported, not fatal.</summary>
    public List<string> Screens { get; set; } = new();

    /// <summary>Export every screen of the device; <see cref="Screens"/> is then ignored.</summary>
    public bool AllScreens { get; set; }

    /// <summary>Also export every tag table, in the UI VCI export's file form.</summary>
    public bool Tags { get; set; }

    /// <summary>Record tables confirmed empty when native export emits no file.</summary>
    public bool IncludeEmptyTagTables { get; set; }

    /// <summary>Also export the global script modules.</summary>
    public bool Scripts { get; set; }

    /// <summary>An absolute path to an existing, empty folder for the exported files.</summary>
    public string WorkFolder { get; set; } = string.Empty;
}

public sealed class HmiExportResult
{
    public string DeviceName { get; set; } = string.Empty;

    public string SoftwareName { get; set; } = string.Empty;

    /// <summary>
    /// The folder below the work folder that holds this device's files, laid out like the UI VCI export:
    /// <c>&lt;device&gt;</c> for a panel, <c>&lt;device&gt;/&lt;software&gt;</c> for a PC station.
    /// </summary>
    public string DevicePath { get; set; } = string.Empty;

    /// <summary>Every screen of the device, exported or not.</summary>
    public List<LiveScreen> AvailableScreens { get; set; } = new();

    /// <summary>Requested screen names the device does not have.</summary>
    public List<string> NotFound { get; set; } = new();

    /// <summary>Screens for which the worker observed a main VCI file.</summary>
    public List<HmiExportedScreen> ExportedScreens { get; set; } = new();

    public bool IsModified { get; set; }

    public List<string> Warnings { get; set; } = new();

    /// <summary>Every file written, relative to the work folder.</summary>
    public WorkFolderManifest Manifest { get; set; } = new();
}

public sealed class HmiExportedScreen
{
    public string Name { get; set; } = string.Empty;

    /// <summary>The main VCI file path relative to the work folder, with forward slashes.</summary>
    public string Path { get; set; } = string.Empty;
}

/// <summary>A screen of a WinCC Unified device.</summary>
public sealed class LiveScreen
{
    public string Name { get; set; } = string.Empty;

    /// <summary>The screen-group path, with '/' between groups; empty at the top level.</summary>
    public string Group { get; set; } = string.Empty;
}
