using System.IO;
using System.Text.Json;
using System.Text.Json.Serialization;
using Deifinu.Core.Hosting;

namespace Deifinu.App.Updates;

internal enum UpdateSourceKind
{
    None,
    LocalFolder,
    GitHub,
}

internal sealed record UpdatePreferences(
    UpdateSourceKind Source,
    string? LocalFolder,
    bool CheckAtStartup,
    bool IncludePrereleases
);

internal sealed class UpdatePreferenceStore
{
    private const string PublicUpdatesSwitch = "Deifinu.PublicUpdates";
    private static readonly UpdatePreferences PrivateDefaults = new(UpdateSourceKind.None, null, true, false);

    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web)
    {
        AllowDuplicateProperties = false,
        RespectRequiredConstructorParameters = true,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        WriteIndented = true,
        Converters =
        {
            new JsonStringEnumConverter<UpdateSourceKind>(JsonNamingPolicy.CamelCase, allowIntegerValues: false),
        },
    };

    private readonly string _settingsRoot;
    private readonly string _settingsFile;
    private readonly bool _publicUpdates;

    internal UpdatePreferenceStore(ApplicationPaths paths)
        : this(
            paths.SettingsRoot,
            AppContext.TryGetSwitch(PublicUpdatesSwitch, out var enabled) && enabled
        ) { }

    internal UpdatePreferenceStore(string settingsRoot, bool publicUpdates)
    {
        _settingsRoot = settingsRoot;
        _settingsFile = Path.Combine(settingsRoot, "update-preferences.json");
        _publicUpdates = publicUpdates;
    }

    internal UpdatePreferences Read()
    {
        try
        {
            using var stream = File.Open(
                _settingsFile,
                FileMode.Open,
                FileAccess.Read,
                FileShare.Read | FileShare.Delete
            );
            var stored = JsonSerializer.Deserialize<UpdatePreferences>(stream, Json);
            return stored is not null && TryNormalize(stored, out var preferences)
                ? preferences
                : PrivateDefaults;
        }
        catch (Exception exception) when (exception is FileNotFoundException or DirectoryNotFoundException)
        {
            return _publicUpdates
                ? PrivateDefaults with { Source = UpdateSourceKind.GitHub }
                : PrivateDefaults;
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or JsonException)
        {
            return PrivateDefaults;
        }
    }

    internal void Write(UpdatePreferences preferences)
    {
        ArgumentNullException.ThrowIfNull(preferences);
        if (!TryNormalize(preferences, out var normalized))
        {
            throw new ArgumentException(
                "Choose a valid update source and an absolute Windows folder or share when using a local source.",
                nameof(preferences)
            );
        }

        Directory.CreateDirectory(_settingsRoot);
        var staging = Path.Combine(_settingsRoot, $".update-preferences-{Guid.NewGuid():N}.tmp");
        var stream = File.Open(staging, FileMode.CreateNew, FileAccess.Write, FileShare.None);
        try
        {
            using (stream)
            {
                JsonSerializer.Serialize(stream, normalized, Json);
            }

            File.Move(staging, _settingsFile, overwrite: true);
        }
        finally
        {
            try
            {
                File.Delete(staging);
            }
            catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
            {
                // Preserve the write failure if cleanup is also denied.
            }
        }
    }

    private static bool TryNormalize(UpdatePreferences input, out UpdatePreferences normalized)
    {
        normalized = input;
        if (!Enum.IsDefined(input.Source))
        {
            return false;
        }

        if (input.LocalFolder is null)
        {
            return input.Source != UpdateSourceKind.LocalFolder;
        }

        var folder = NormalizeFolder(input.LocalFolder);
        if (folder is null)
        {
            return false;
        }

        normalized = input with { LocalFolder = folder };
        return true;
    }

    private static string? NormalizeFolder(string folder)
    {
        var windowsPath = folder.Replace('/', '\\');
        if (
            !Path.IsPathFullyQualified(windowsPath)
            || windowsPath.StartsWith(@"\\.\", StringComparison.Ordinal)
            || windowsPath.IndexOfAny(['<', '>', '"', '|', '?', '*']) >= 0
            || windowsPath.Any(char.IsControl)
        )
        {
            return null;
        }

        var network = windowsPath.StartsWith(@"\\", StringComparison.Ordinal);
        if (
            windowsPath.AsSpan(network ? 0 : 2).Contains(':')
            || (network && Path.GetPathRoot(windowsPath)?.Trim('\\').Split('\\').Length != 2)
        )
        {
            return null;
        }

        try
        {
            return Path.TrimEndingDirectorySeparator(Path.GetFullPath(windowsPath));
        }
        catch (Exception exception) when (exception is ArgumentException or NotSupportedException or PathTooLongException)
        {
            return null;
        }
    }
}
