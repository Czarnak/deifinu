using System.Globalization;
using System.Resources;

namespace Deifinu.Core.Doctor;

internal static class DoctorText
{
    private static readonly ResourceManager Messages = new(
        "Deifinu.Core.Doctor.DoctorMessages",
        typeof(DoctorText).Assembly
    );

    public static string Get(string key) =>
        Messages.GetString(key, CultureInfo.CurrentUICulture)
        ?? throw new MissingManifestResourceException(key);

    public static string Format(string key, params object?[] values) =>
        string.Format(CultureInfo.CurrentCulture, Get(key), values);
}
