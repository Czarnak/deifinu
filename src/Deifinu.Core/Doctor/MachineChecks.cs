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
        var fix = DoctorText.Get("OperatingSystemFix");
        if (!environment.IsWindows)
        {
            return CheckOutcome.Fail(DoctorText.Get("OperatingSystemNotWindows"), fix);
        }

        var version = environment.OsVersion;
        var architecture = environment.OsArchitecture;
        if (version.Major != 10 || version.Build < FirstWindows10Build)
        {
            return CheckOutcome.Fail(DoctorText.Format("OperatingSystemUnsupported", version), fix);
        }

        var name = DoctorText.Get(
            version.Build >= FirstWindows11Build
                ? "OperatingSystemWindows11"
                : "OperatingSystemWindows10"
        );
        var detail = DoctorText.Format("OperatingSystemDetail", name, version.Build, architecture);
        return architecture == Architecture.X64
            ? CheckOutcome.Pass(detail)
            : CheckOutcome.Fail(detail, fix);
    }

    public CheckOutcome NetFramework48()
    {
        var fix = DoctorText.Get("NetFrameworkFix");
        var release = ReadNetFrameworkRelease(RegistryView.Registry64)
            ?? ReadNetFrameworkRelease(RegistryView.Registry32);

        return release switch
        {
            null => CheckOutcome.Fail(DoctorText.Get("NetFrameworkMissing"), fix),
            < NetFramework48Release => CheckOutcome.Fail(
                DoctorText.Format("NetFrameworkOutdated", release),
                fix
            ),
            _ => CheckOutcome.Pass(DoctorText.Format("NetFrameworkAvailable", release)),
        };
    }

    public CheckOutcome OpennessGroup()
    {
        return identity.GetGroupMembership(OpennessGroupName) switch
        {
            GroupMembership.Member => CheckOutcome.Pass(
                DoctorText.Format("OpennessGroupMember", OpennessGroupName)
            ),
            GroupMembership.NotMember => CheckOutcome.Fail(
                DoctorText.Format("OpennessGroupNonMember", OpennessGroupName),
                DoctorText.Format("OpennessGroupNonMemberFix", OpennessGroupName)
            ),
            GroupMembership.GroupMissing => CheckOutcome.Fail(
                DoctorText.Format("OpennessGroupMissing", OpennessGroupName),
                DoctorText.Get("OpennessGroupMissingFix")
            ),
            _ => CheckOutcome.Warn(
                DoctorText.Format("OpennessGroupUnknown", OpennessGroupName),
                DoctorText.Format("OpennessGroupUnknownFix", OpennessGroupName)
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
                DoctorText.Get("WebViewRuntimeMissing"),
                DoctorText.Get("WebViewRuntimeMissingFix")
            )
            : CheckOutcome.Pass(DoctorText.Format("WebViewRuntimeAvailable", version));
    }

    private int? ReadNetFrameworkRelease(RegistryView view) =>
        registry.GetValue(RegistryHive.LocalMachine, view, NetFrameworkKey, "Release") as int?;

    private string? ReadWebViewVersion(RegistryHive hive, RegistryView view, string root) =>
        registry.GetValue(hive, view, $@"{root}\{WebViewClientKey}", "pv") as string;
}
