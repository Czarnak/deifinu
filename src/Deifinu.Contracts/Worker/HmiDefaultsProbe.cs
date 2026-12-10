using System.Collections.Generic;

namespace Deifinu.Contracts.Worker;

/// <summary>Parameters of <see cref="WorkerMethods.HmiProbeDefaults"/>.</summary>
public sealed class HmiDefaultsProbeParams
{
    /// <summary>The TIA Portal process, as <c>listPortals</c> reports it.</summary>
    public int ProcessId { get; set; }

    /// <summary>The project open in that process: a disposable project, because the probe changes it.</summary>
    public string ProjectPath { get; set; } = string.Empty;

    /// <summary>The device name, or the HMI software name, of one WinCC Unified device.</summary>
    public string Device { get; set; } = string.Empty;

    /// <summary>Must be true: the probe creates and deletes a screen, which leaves the project modified.</summary>
    public bool AllowProjectChanges { get; set; }

    /// <summary>An absolute path to an existing, empty folder for <c>defaults.json</c> and the screen export.</summary>
    public string WorkFolder { get; set; } = string.Empty;
}

public sealed class HmiDefaultsProbeResult
{
    public string DeviceName { get; set; } = string.Empty;

    public string SoftwareName { get; set; } = string.Empty;

    /// <summary>The device's type identifier (for example <c>OrderNumber:6AV2 ...</c>), when TIA Portal reports it.</summary>
    public string? DeviceType { get; set; }

    /// <summary>The scratch screen the probe created.</summary>
    public string ScreenName { get; set; } = string.Empty;

    /// <summary>Whether the scratch screen was deleted again.</summary>
    public bool ScreenDeleted { get; set; }

    /// <summary>Openness type names of the items that were created and read.</summary>
    public List<string> Probed { get; set; } = new();

    /// <summary>Items that could not be created or read, with the reason.</summary>
    public List<string> Failed { get; set; } = new();

    public List<string> Warnings { get; set; } = new();

    /// <summary>The files in the work folder: <c>defaults.json</c> and the scratch screen's VCI export.</summary>
    public WorkFolderManifest Manifest { get; set; } = new();
}
