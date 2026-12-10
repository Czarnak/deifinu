using System.Collections.Generic;

namespace Deifinu.Contracts.Worker;

/// <summary>Parameters of <see cref="WorkerMethods.HmiCompile"/>.</summary>
public sealed class HmiCompileParams
{
    /// <summary>The TIA Portal process, as <c>listPortals</c> reports it.</summary>
    public int ProcessId { get; set; }

    /// <summary>The project open in that process: a disposable one while compiling is a spike.</summary>
    public string ProjectPath { get; set; } = string.Empty;

    /// <summary>The device name, or the HMI software name, of one WinCC Unified device.</summary>
    public string Device { get; set; } = string.Empty;

    /// <summary>Must be true: compiling rewrites the device's compiled output in the project folder.</summary>
    public bool AllowProjectChanges { get; set; }

    /// <summary>
    /// Save the project after a compile without errors. Refused, before anything runs, when the project already
    /// has unsaved changes, so only the compile's own output is ever saved.
    /// </summary>
    public bool Save { get; set; }
}

public sealed class HmiCompileResult
{
    public string DeviceName { get; set; } = string.Empty;

    public string SoftwareName { get; set; } = string.Empty;

    /// <summary>Which object offered the compile service: <c>software</c>, <c>deviceItem</c> or <c>device</c>.</summary>
    public string CompiledWith { get; set; } = string.Empty;

    /// <summary>The compiler's overall state: <c>Success</c>, <c>Information</c>, <c>Warning</c> or <c>Error</c>.</summary>
    public string State { get; set; } = string.Empty;

    public int ErrorCount { get; set; }

    public int WarningCount { get; set; }

    public long DurationMs { get; set; }

    /// <summary>The compiler messages, depth first, at most <c>CompilePlan.MaximumMessages</c>.</summary>
    public List<HmiCompileMessage> Messages { get; set; } = new();

    /// <summary>Whether messages were left out because there were more than the maximum.</summary>
    public bool MessagesTruncated { get; set; }

    /// <summary>Whether the project had unsaved changes before compiling.</summary>
    public bool IsModified { get; set; }

    /// <summary>Whether compiling made the project modified (checked before any save).</summary>
    public bool BecameModified { get; set; }

    /// <summary>Whether the project was saved after compiling; only with <see cref="HmiCompileParams.Save"/>.</summary>
    public bool Saved { get; set; }

    /// <summary>With <see cref="HmiCompileParams.Save"/>: why the project was not saved, otherwise null.</summary>
    public string? NotSavedReason { get; set; }

    public List<string> Warnings { get; set; } = new();
}

public sealed class HmiCompileMessage
{
    /// <summary>Nesting level, 0 for a top-level message.</summary>
    public int Depth { get; set; }

    public string? Path { get; set; }

    public string? Description { get; set; }

    public string? State { get; set; }
}
