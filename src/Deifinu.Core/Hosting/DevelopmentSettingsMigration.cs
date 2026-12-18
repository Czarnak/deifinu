using System.ComponentModel;
using System.Diagnostics;
using System.Text.Json;

namespace Deifinu.Core.Hosting;

/// <summary>Copies the legacy registry preference once when development starts with no open legacy profile.</summary>
public static class DevelopmentSettingsMigration
{
    private const int MaxPreferenceBytes = 256 * 1024;
    private const FileAttributes NonRegularFile =
        FileAttributes.Directory | FileAttributes.ReparsePoint;

    public static void Run(ApplicationPaths paths, Func<bool>? isLegacyProfileOpen = null)
    {
        ArgumentNullException.ThrowIfNull(paths);
        if (paths.LegacyDevelopmentRoot is not { } legacyRoot)
        {
            return;
        }

        var source = Path.Combine(legacyRoot, ApplicationPaths.RegistryPreferenceFileName);
        var destination = paths.RegistryPreferencePath;
        try
        {
            var desktopRunning = isLegacyProfileOpen ?? AnotherDesktopIsRunning;
            bool ProfileOpen() => desktopRunning() || LegacyProfileHasLock(legacyRoot);
            if (
                AttributesIfPresent(destination) is not null
                || AttributesIfPresent(source) is not { } attributes
                || (attributes & NonRegularFile) != 0
                || HasReparsePoint(legacyRoot)
                || HasReparsePoint(paths.SettingsRoot)
                || ProfileOpen()
            )
            {
                return;
            }

            using var preference = new FileStream(
                source,
                FileMode.Open,
                FileAccess.Read,
                FileShare.Read
            );
            if (preference.Length > MaxPreferenceBytes || !IsRegistryPreference(preference))
            {
                return;
            }

            Directory.CreateDirectory(paths.SettingsRoot);
            if (!HasReparsePoint(paths.SettingsRoot))
            {
                Publish(preference, destination, ProfileOpen);
            }
        }
        catch (Exception exception)
            when (exception
                    is IOException
                        or UnauthorizedAccessException
                        or ArgumentException
                        or JsonException
                        or Win32Exception
                        or InvalidOperationException
            )
        {
            Trace.TraceWarning("The earlier Deifinu registry preference could not be migrated.");
        }
    }

    private static bool IsRegistryPreference(FileStream preference)
    {
        using var reader = new StreamReader(preference, leaveOpen: true);
        var registry = JsonSerializer.Deserialize<string>(reader.ReadToEnd());
        return registry is not null && Path.IsPathFullyQualified(registry);
    }

    private static void Publish(FileStream preference, string destination, Func<bool> profileOpen)
    {
        var directory = Path.GetDirectoryName(destination)!;
        var staging = Path.Combine(directory, $".registry-migration-{Guid.NewGuid():N}.tmp");
        var staged = false;
        try
        {
            using (
                var output = new FileStream(
                    staging,
                    FileMode.CreateNew,
                    FileAccess.Write,
                    FileShare.None
                )
            )
            {
                staged = true;
                preference.Position = 0;
                preference.CopyTo(output);
                output.Flush(flushToDisk: true);
            }

            if (!profileOpen() && !HasReparsePoint(directory))
            {
                // A competing startup or the desktop preference picker may have published first.
                File.Move(staging, destination, overwrite: false);
                staged = false;
            }
        }
        catch (IOException) when (AttributesIfPresent(destination) is not null) { }
        finally
        {
            if (staged)
            {
                File.Delete(staging);
            }
        }
    }

    private static bool AnotherDesktopIsRunning()
    {
        // The earlier desktop used this executable name and did not publish its profile mode.
        var desktops = Process.GetProcessesByName("Deifinu");
        try
        {
            return desktops.Any(process =>
                process.Id != Environment.ProcessId && !process.HasExited
            );
        }
        finally
        {
            foreach (var desktop in desktops)
            {
                desktop.Dispose();
            }
        }
    }

    private static bool LegacyProfileHasLock(string legacyRoot)
    {
        var webView = Path.Combine(legacyRoot, "WebView2");
        return IsProfileLockHeld(Path.Combine(webView, "EBWebView", "lockfile"))
            || IsProfileLockHeld(Path.Combine(webView, "lockfile"));
    }

    private static bool IsProfileLockHeld(string path)
    {
        if (HasReparsePoint(path))
        {
            return true;
        }
        if (AttributesIfPresent(path) is not { } attributes)
        {
            return false;
        }
        if ((attributes & NonRegularFile) != 0)
        {
            return true;
        }

        try
        {
            // A WebView2 browser can retain the writer handle after its desktop process exits.
            using var probe = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.Read);
            return false;
        }
        catch (FileNotFoundException)
        {
            return false;
        }
        catch (DirectoryNotFoundException)
        {
            return false;
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
        {
            return true;
        }
    }

    private static bool HasReparsePoint(string path)
    {
        for (string? part = path; part is not null; part = Path.GetDirectoryName(part))
        {
            if (
                AttributesIfPresent(part) is { } attributes
                && attributes.HasFlag(FileAttributes.ReparsePoint)
            )
            {
                return true;
            }
        }
        return false;
    }

    private static FileAttributes? AttributesIfPresent(string path)
    {
        try
        {
            return File.GetAttributes(path);
        }
        catch (FileNotFoundException)
        {
            return null;
        }
        catch (DirectoryNotFoundException)
        {
            return null;
        }
    }
}
