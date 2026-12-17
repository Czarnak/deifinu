using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32;

namespace Deifinu.App.Installation;

internal sealed class WindowsUserPathEnvironment : IUserPathEnvironment
{
    private const string EnvironmentKey = "Environment";
    private const string PathValue = "Path";
    private const int BroadcastWindow = 0xffff;
    private const uint SettingChangeMessage = 0x001A;
    private const uint AbortIfHung = 0x0002;
    private const uint ErrorOnExit = 0x0020;
    private const uint WindowTimeoutMs = 50;
    private const int BroadcastWaitMs = 250;

    public UserPathSnapshot Read()
    {
        using var key = Registry.CurrentUser.OpenSubKey(EnvironmentKey);
        return Read(key);
    }

    private static UserPathSnapshot Read(RegistryKey? key)
    {
        if (key is null || FindPathKind(key) is not { } kind)
        {
            return new UserPathSnapshot(null, RegistryValueKind.ExpandString);
        }

        RequireSupportedKind(kind);
        var value = key.GetValue(PathValue, null, RegistryValueOptions.DoNotExpandEnvironmentNames);
        if (value is not string raw || key.GetValueKind(PathValue) != kind)
        {
            throw new IOException("The user PATH changed while it was being read.");
        }

        return new UserPathSnapshot(raw, kind);
    }

    public bool TryWrite(UserPathSnapshot expected, UserPathSnapshot replacement)
    {
        RequireSupportedKind(replacement.Kind);
        using var key = expected.Raw is null && replacement.Raw is not null
            ? Registry.CurrentUser.CreateSubKey(EnvironmentKey, writable: true)
            : Registry.CurrentUser.OpenSubKey(EnvironmentKey, writable: true);
        if (Read(key) != expected)
        {
            return false;
        }

        if (key is null)
        {
            return replacement.Raw is null;
        }

        if (replacement.Raw is null)
        {
            key.DeleteValue(PathValue, throwOnMissingValue: false);
        }
        else
        {
            key.SetValue(PathValue, replacement.Raw, replacement.Kind);
        }

        return true;
    }

    public string Expand(string path) => Environment.ExpandEnvironmentVariables(path);

    public void BroadcastChange()
    {
        // The native timeout applies to each recipient. Bound the install hook's total wait separately.
        var broadcast = new Thread(() =>
        {
            SendMessageTimeoutW(
                BroadcastWindow,
                SettingChangeMessage,
                0,
                EnvironmentKey,
                AbortIfHung | ErrorOnExit,
                WindowTimeoutMs,
                out _
            );
        }) { IsBackground = true };
        broadcast.Start();
        broadcast.Join(BroadcastWaitMs);
    }

    private static RegistryValueKind? FindPathKind(RegistryKey key) =>
        key.GetValueNames().Any(name => string.Equals(name, PathValue, StringComparison.OrdinalIgnoreCase))
            ? key.GetValueKind(PathValue)
            : null;

    private static void RequireSupportedKind(RegistryValueKind kind)
    {
        if (kind is not (RegistryValueKind.String or RegistryValueKind.ExpandString))
        {
            throw new InvalidDataException("The user PATH registry value is not a string.");
        }
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern nint SendMessageTimeoutW(
        nint window,
        uint message,
        nuint wParam,
        string lParam,
        uint flags,
        uint timeoutMs,
        out nuint result
    );
}
