// Adapted from tia-portal-mcp (MIT, same author): TiaMcpServer/Diagnostics/Checks (operating system,
// .NET Framework and Openness group checks)
// Upstream: https://github.com/Czarnak/tia-portal-mcp
using System.Runtime.InteropServices;
using Microsoft.Win32;

namespace Deifinu.Core.Doctor;

/// <summary>Checks about Windows itself.</summary>
internal sealed class MachineChecks(
    ISystemEnvironment environment,
    IRegistryReader registry,
    IIdentityService identity
)
{
    private const int FirstWindows10Build = 10240;
    private const int FirstWindows11Build = 22000;
    private const int NetFramework48Release = 528040;
    private const string NetFrameworkKey = @"SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full";
    private const string OpennessGroupName = "Siemens TIA Openness";
    private const string WebViewClientKey =
        @"Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";

    public CheckOutcome OperatingSystem()
    {
        const string fix =
            "Use a 64-bit (x64) Windows 10 or Windows 11 computer, as TIA Portal V21 requires.";
        if (!environment.IsWindows)
        {
            return CheckOutcome.Fail("This computer is not running on Windows.", fix);
        }

        var version = environment.OsVersion;
        var architecture = environment.OsArchitecture;
        if (version.Major != 10 || version.Build < FirstWindows10Build)
        {
            return CheckOutcome.Fail($"Windows {version} is too old or not supported.", fix);
        }

        var name = version.Build >= FirstWindows11Build ? "Windows 11" : "Windows 10";
        var detail = $"{name} (build {version.Build}), {architecture}.";
        return architecture == Architecture.X64
            ? CheckOutcome.Pass(detail)
            : CheckOutcome.Fail(detail, fix);
    }

    public CheckOutcome NetFramework48()
    {
        const string fix =
            "Install Microsoft .NET Framework 4.8 through Windows Update or from the Microsoft website.";
        var release = ReadNetFrameworkRelease(RegistryView.Registry64)
            ?? ReadNetFrameworkRelease(RegistryView.Registry32);

        return release switch
        {
            null => CheckOutcome.Fail(".NET Framework 4.8 was not found.", fix),
            < NetFramework48Release => CheckOutcome.Fail(
                $"An older .NET Framework is installed (release {release}).",
                fix
            ),
            _ => CheckOutcome.Pass(
                $".NET Framework 4.8 or newer is installed (release {release})."
            ),
        };
    }

    public CheckOutcome OpennessGroup()
    {
        const string group = $"\"{OpennessGroupName}\"";
        return identity.GetGroupMembership(OpennessGroupName) switch
        {
            GroupMembership.Member => CheckOutcome.Pass(
                $"Your Windows user is in the group {group}."
            ),
            GroupMembership.NotMember => CheckOutcome.Fail(
                $"Your Windows user is not in the group {group}.",
                $"Ask your administrator to add your user to the Windows group {group}, then sign out and sign in again."
            ),
            GroupMembership.GroupMissing => CheckOutcome.Fail(
                $"The Windows group {group} does not exist.",
                "Install TIA Portal V21.1 with the Openness option, which creates this group, then add your user to it and sign in again."
            ),
            _ => CheckOutcome.Warn(
                $"Windows could not tell whether your user is in the group {group}.",
                $"Check in Windows Computer Management that your user is a member of the group {group}."
            ),
        };
    }

    public CheckOutcome WebView2()
    {
        // Registry locations documented by Microsoft for detecting the Evergreen runtime.
        var versions = new[]
        {
            ReadWebViewVersion(RegistryHive.LocalMachine, RegistryView.Registry32, "SOFTWARE"),
            ReadWebViewVersion(RegistryHive.CurrentUser, RegistryView.Default, "Software"),
        };
        var version = versions.FirstOrDefault(value => value is not (null or "" or "0.0.0.0"));

        return version is null
            ? CheckOutcome.Fail(
                "The Microsoft Edge WebView2 Runtime, which shows the user interface, was not found.",
                "Install the free Microsoft Edge WebView2 Runtime from the Microsoft website, then start Deifinu again."
            )
            : CheckOutcome.Pass($"WebView2 Runtime {version} is installed.");
    }

    private int? ReadNetFrameworkRelease(RegistryView view) =>
        registry.GetValue(RegistryHive.LocalMachine, view, NetFrameworkKey, "Release") as int?;

    private string? ReadWebViewVersion(RegistryHive hive, RegistryView view, string root) =>
        registry.GetValue(hive, view, $@"{root}\{WebViewClientKey}", "pv") as string;
}
