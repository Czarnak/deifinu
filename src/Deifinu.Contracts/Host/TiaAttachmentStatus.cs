using System;

namespace Deifinu.Contracts.Host;

public enum TiaAttachmentState
{
    Disconnected,
    Attached,
    Lost,
}

/// <summary>Attachment state independent of the TIA device panel and its transient controls.</summary>
public sealed class TiaAttachmentStatus
{
    public TiaAttachmentState Attachment { get; set; }
    public int Revision { get; set; }
    public Guid? OfflineWorkspaceId { get; set; }
}
