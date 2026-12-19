using Deifinu.Contracts.Protocol;
using Deifinu.Core.HostMessages;
using static Deifinu.Cli.CliExit;

namespace Deifinu.Cli;

internal sealed class DoctorCommand(Func<DoctorResult> runDoctor, TextWriter output)
{
    public int Run(bool json)
    {
        var report = runDoctor();
        if (json)
        {
            output.WriteLine(ProtocolJson.Serialize(report));
        }
        else
        {
            foreach (var check in report.Checks)
            {
                var status = check.Status.ToString().ToUpperInvariant();
                output.WriteLine($"[{status}] {check.Title}: {check.Detail}");
                if (check.Fix is not null)
                {
                    output.WriteLine($"       Fix: {check.Fix}");
                }
            }
        }

        return report.Checks.Any(check => check.Status == DoctorStatus.Fail) ? Failure : Success;
    }
}
