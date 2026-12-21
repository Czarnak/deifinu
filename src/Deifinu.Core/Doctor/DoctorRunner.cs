// Adapted from tia-portal-mcp (MIT, same author): TiaMcpServer/Diagnostics/DoctorRunner.cs
// Upstream: https://github.com/Czarnak/tia-portal-mcp
using Deifinu.Core.Graphics;
using Deifinu.Core.HostMessages;
using Deifinu.Core.Rdf;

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
                Guard("os", DoctorText.Get("WindowsVersionTitle"), machine.OperatingSystem),
                Guard("netfx48", DoctorText.Get("NetFrameworkTitle"), machine.NetFramework48),
                Guard("tia-v21", DoctorText.Get("TiaInstallationTitle"), tia.Installation),
                Guard(
                    "openness-assemblies",
                    DoctorText.Get("OpennessFilesTitle"),
                    tia.OpennessAssemblies
                ),
                Guard(
                    "openness-group",
                    DoctorText.Get("OpennessGroupTitle"),
                    machine.OpennessGroup
                ),
                CheckRdf2Xml(),
                Guard("webview2", DoctorText.Get("WebViewRuntimeTitle"), machine.WebView2),
            },
        };
    }

    /// <summary>Checks the converter alone when opening a VCI workspace.</summary>
    public DoctorCheck CheckRdf2Xml() => Guard("rdf2xml", DoctorText.Get("RdfToolTitle"), Rdf2Xml);

    private CheckOutcome Rdf2Xml()
    {
        if (CompiledRdfAdapter.NativeBuild)
        {
            return CheckOutcome.Pass(
                "The native RDF reader supports Saved device identification and graphics. Compiled resource lists and faceplate capture are unavailable."
            );
        }

        var tool = new Rdf2XmlToolResolver(environment, registry, files).Resolve();
        if (tool.Status == Rdf2XmlToolStatus.Available && tool.Paths is { } found)
        {
            var version = Rdf2XmlDecoder.ReadVersion(found.Executable);
            return CheckOutcome.Pass(
                version is null
                    ? DoctorText.Format("FoundAt", found.Executable)
                    : DoctorText.Format("RdfToolVersionFound", version, found.Executable)
            );
        }

        var variable = Rdf2XmlDecoder.ToolPathVariable;
        var detail =
            tool.Paths is not { } paths ? DoctorText.Format("RdfToolInvalidOverride", variable)
            : tool.Status == Rdf2XmlToolStatus.PluginsMissing
                ? DoctorText.Format("RdfToolPluginsMissing", paths.Plugins)
            : DoctorText.Format("NotFoundAt", paths.Executable);
        if (tool.IsOverride && tool.Paths is not null)
        {
            detail = DoctorText.Format("RdfToolOverrideUnavailable", variable, detail);
        }
        return CheckOutcome.Warn(detail, DoctorText.Format("RdfToolMissingFix", variable));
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
                DoctorText.Format("CheckCouldNotRun", exception.Message),
                DoctorText.Get("CheckCouldNotRunFix")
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
