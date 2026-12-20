using System;
using Deifinu.Worker.Openness;

namespace Deifinu.Acceptance.DirectImport;

internal static class Program
{
    private const string Usage =
        "M6.DirectImport <copy.ap21_1> <original.ap21_1> <test-vci-folder> <device> "
        + "<screen|script|tags> <name> <group-path|-> <primary-input-file> <new-evidence-folder> "
        + "<new|replace> --apply-to-disposable-copy";

    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Length == 1 && args[0] == "--help")
        {
            Console.WriteLine(Usage);
            return 0;
        }

        if (args.Length != 11 || args[10] != "--apply-to-disposable-copy")
        {
            Console.Error.WriteLine(Usage);
            return 2;
        }

        try
        {
            var request = ImportRequest.Parse(args);
            AssemblyResolver.Register();
            return PortalProbe.Run(request);
        }
        catch (Exception exception)
        {
            Console.Error.WriteLine(exception);
            return 2;
        }
    }
}
