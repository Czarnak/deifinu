using System.Collections.Generic;

namespace Deifinu.Contracts.Worker;

public sealed class ListPortalsResult
{
    public List<PortalInfo> Portals { get; set; } = new();
}

/// <summary>A running TIA Portal instance. The worker only looks at it; it never attaches.</summary>
public sealed class PortalInfo
{
    public int ProcessId { get; set; }

    public string? ProjectPath { get; set; }

    public string Mode { get; set; } = string.Empty;
}
