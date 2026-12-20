namespace Deifinu.Core.HostMessages;

public sealed class HostInfoResult
{
    public const string DesktopMode = "desktop";

    public string AppVersion { get; set; } = string.Empty;

    public string ProtocolVersion { get; set; } = string.Empty;

    public string Mode { get; set; } = string.Empty;
}
