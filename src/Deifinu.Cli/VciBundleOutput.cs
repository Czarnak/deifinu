using Deifinu.Contracts.Protocol;
using Deifinu.Core.Vci;
using static Deifinu.Cli.CliExit;

namespace Deifinu.Cli;

/// <summary>Writes one result for each bundle command in JSON mode.</summary>
internal sealed class VciBundleOutput(TextWriter output, TextWriter error, bool json)
{
    public TextWriter Progress => json ? error : output;

    public void Warning(string message) => error.WriteLine(message);

    public int Fail(
        int exitCode,
        string code,
        string text,
        IReadOnlyList<VciDiagnostic>? diagnostics = null
    )
    {
        error.WriteLine(text);
        if (json)
        {
            output.WriteLine(
                ProtocolJson.Serialize(
                    new
                    {
                        Status = exitCode == UsageError ? "usageError" : "failure",
                        Code = code,
                        Diagnostics = DiagnosticCodes(diagnostics),
                    }
                )
            );
        }
        return exitCode;
    }

    public int Published(string destination, VciGraphicsReport? graphics, bool screenOnlyMessage)
    {
        if (json)
        {
            output.WriteLine(
                ProtocolJson.Serialize(
                    new
                    {
                        Status = "success",
                        Destination = destination,
                        Graphics = graphics,
                        Diagnostics = Array.Empty<object>(),
                    }
                )
            );
            return Success;
        }

        output.WriteLine($"Bundle written to {destination}");
        if (screenOnlyMessage)
        {
            output.WriteLine("Screen-only bundle. No Saved compile was selected.");
        }
        if (graphics is not null)
        {
            var skipped = graphics.Truncated ? $"at least {graphics.Skipped}" : $"{graphics.Skipped}";
            output.WriteLine(
                $"Graphics: {graphics.Written} written, {graphics.Named} named, {graphics.Unnamed} unnamed, {skipped} skipped, {graphics.Diagnostics} diagnostics."
            );
            if (graphics.Identity is { } identity)
            {
                output.WriteLine($"Compiled identity: {identity}");
            }
            if (graphics.Freshness is { } freshness)
            {
                output.WriteLine($"Compiled freshness: {freshness}");
            }
        }
        if (graphics?.Lists is { } lists)
        {
            output.WriteLine(
                $"Resource lists: {lists.TextLists} text, {lists.GraphicLists} graphic, {lists.Diagnostics} diagnostics."
            );
        }
        return Success;
    }

    // Messages and paths from imported projects belong to the human-readable diagnostic stream.
    private static object[] DiagnosticCodes(IReadOnlyList<VciDiagnostic>? diagnostics) =>
        diagnostics?.Select(diagnostic => (object)new { diagnostic.Code }).ToArray() ?? [];
}
