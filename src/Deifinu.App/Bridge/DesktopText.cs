using System.Globalization;
using System.Resources;

namespace Deifinu.App;

public static class DesktopText
{
    private static readonly ResourceManager Messages = new(
        "Deifinu.App.DesktopMessages",
        typeof(DesktopText).Assembly
    );

    public static string SmartScreenDisclosure => Get(nameof(SmartScreenDisclosure));
    public static string MicrosoftPrivacyStatement => Get(nameof(MicrosoftPrivacyStatement));
    public static string SmartScreenPrivacyDetails => Get(nameof(SmartScreenPrivacyDetails));
    public static string UpdateAboutButton => Get(nameof(UpdateAboutButton));
    public static string ReportAProblem => Get(nameof(ReportAProblem));
    public static string DraftExplanation => Get(nameof(DraftExplanation));
    public static string DiagnosticsReport => Get(nameof(DiagnosticsReport));
    public static string Cancel => Get(nameof(Cancel));
    public static string OpenGitHubDraft => Get(nameof(OpenGitHubDraft));

    internal static string Get(string key) =>
        Messages.GetString(key, CultureInfo.CurrentUICulture)
        ?? throw new MissingManifestResourceException(key);

    internal static string Format(string key, params object?[] values) =>
        string.Format(CultureInfo.CurrentCulture, Get(key), values);
}
