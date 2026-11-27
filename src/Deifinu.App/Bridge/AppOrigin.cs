namespace Deifinu.App.Bridge;

/// <summary>The one origin the desktop UI is served from, mapped to the wwwroot folder.</summary>
public static class AppOrigin
{
    public const string HostName = "app.deifinu.local";
    public const string StartPage = "https://" + HostName + "/index.html";

    public static bool IsAppUri(string? uri) =>
        Uri.TryCreate(uri, UriKind.Absolute, out var parsed)
        && parsed.Scheme == Uri.UriSchemeHttps
        && parsed.Host.Equals(HostName, StringComparison.OrdinalIgnoreCase)
        && parsed.IsDefaultPort
        && parsed.UserInfo.Length == 0;
}
