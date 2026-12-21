using System;
using System.Collections.Generic;

namespace Deifinu.Contracts.Worker;

/// <summary>Parameters of <see cref="WorkerMethods.SessionAttach"/>.</summary>
public sealed class SessionAttachParams
{
    /// <summary>The TIA Portal process, as <c>listPortals</c> reports it.</summary>
    public int ProcessId { get; set; }

    /// <summary>The project open in that process. The worker never opens a project.</summary>
    public string ProjectPath { get; set; } = string.Empty;
}

public sealed class SessionAttachResult
{
    public Guid WorkerAttachmentId { get; set; }
    public int ProcessId { get; set; }

    public string ProjectPath { get; set; } = string.Empty;

    /// <summary>The project has unsaved changes, which a live read sees and the compiled folder may not.</summary>
    public bool IsModified { get; set; }

    public List<LiveHmiDevice> Devices { get; set; } = new();

    /// <summary>Things the user should know that did not stop the request.</summary>
    public List<string> Warnings { get; set; } = new();
}

public sealed class SessionDetachParams
{
    /// <summary>The ID from the attach response. An empty ID asks for idle confirmation only.</summary>
    public Guid WorkerAttachmentId { get; set; }
}

public sealed class SessionDetachResult
{
    public bool Confirmed { get; set; }

    /// <summary>The ID of the released attachment, or empty for a confirmed idle worker.</summary>
    public Guid WorkerAttachmentId { get; set; }
}

/// <summary>A WinCC Unified HMI found in the attached project.</summary>
public sealed class LiveHmiDevice
{
    public string DeviceName { get; set; } = string.Empty;

    public string SoftwareName { get; set; } = string.Empty;

    /// <summary>Order number or type identifier, when Openness reports one.</summary>
    public string? TypeIdentifier { get; set; }

    /// <summary>Whether the device itself is a PC station, independently of its software item's order number.</summary>
    public bool IsPcStation { get; set; }

    /// <summary>Screens in the HMI, including those in screen groups.</summary>
    public int ScreenCount { get; set; }
}
