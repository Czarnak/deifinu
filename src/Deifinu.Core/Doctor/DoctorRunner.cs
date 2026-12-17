// Adapted from tia-portal-mcp (MIT, same author): TiaMcpServer/Diagnostics/DoctorRunner.cs
// Upstream: https://github.com/Czarnak/tia-portal-mcp
using Deifinu.Contracts.Host;

namespace Deifinu.Core.Doctor;

/// <summary>Checks whether this machine can read screens from TIA Portal V21.1 and show the UI.</summary>
public sealed class DoctorRunner(
    ISystemEnvironment environment,
    IRegistryReader registry,
    IFileSystem files,
    IIdentityService identity
)
{
    public static DoctorRunner CreateDefault() =>
        new(
            new SystemEnvironment(),
            new WindowsRegistryReader(),
            new SystemFileSystem(),
            new WindowsIdentityService()
        );

    public DoctorResult Run()
    {
        var machine = new MachineChecks(environment, registry, identity);
        var tia = new TiaChecks(environment, registry, files);

        return new DoctorResult
        {
            Checks =
            {
                Guard("os", "Windows version", machine.OperatingSystem),
                Guard("netfx48", ".NET Framework 4.8", machine.NetFramework48),
                Guard("tia-v21", "TIA Portal V21.1", tia.Installation),
                Guard("openness-assemblies", "TIA Openness files", tia.OpennessAssemblies),
                Guard("openness-group", "TIA Openness user group", machine.OpennessGroup),
                Guard("rdf2xml", "WinCC Unified RDF2XML tool", tia.FaceplateTool),
                Guard("webview2", "WebView2 Runtime", machine.WebView2),
            },
        };
    }

    private static DoctorCheck Guard(string id, string title, Func<CheckOutcome> check)
    {
        CheckOutcome outcome;
        try
        {
            outcome = check();
        }
        catch (Exception exception)
        {
            // One broken check must not hide the results of the others.
            outcome = CheckOutcome.Fail(
                "The check could not run: " + exception.Message,
                "Run the system check again, and report this message if it comes back."
            );
        }

        return new DoctorCheck
        {
            Id = id,
            Title = title,
            Status = outcome.Status,
            Detail = outcome.Detail,
            Fix = outcome.Fix,
        };
    }
}

internal sealed record CheckOutcome(DoctorStatus Status, string Detail, string? Fix)
{
    public static CheckOutcome Pass(string detail) => new(DoctorStatus.Pass, detail, null);

    public static CheckOutcome Warn(string detail, string fix) =>
        new(DoctorStatus.Warn, detail, fix);

    public static CheckOutcome Fail(string detail, string fix) =>
        new(DoctorStatus.Fail, detail, fix);
}
