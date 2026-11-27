using System.Collections.Generic;

namespace Deifinu.Contracts.Host;

public sealed class DoctorResult
{
    public List<DoctorCheck> Checks { get; set; } = new();
}

public sealed class DoctorCheck
{
    public string Id { get; set; } = string.Empty;

    public string Title { get; set; } = string.Empty;

    public DoctorStatus Status { get; set; }

    public string Detail { get; set; } = string.Empty;

    /// <summary>What the user should do; null when the check passed.</summary>
    public string? Fix { get; set; }
}

/// <summary>Serialized as "pass", "warn" and "fail".</summary>
public enum DoctorStatus
{
    Pass,
    Warn,
    Fail,
}
