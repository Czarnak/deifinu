// Adapted from tia-portal-mcp (MIT, same author): TiaMcpServer.OpennessWorker/Program.cs
// Upstream: https://github.com/Czarnak/tia-portal-mcp
using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Worker.Dispatch;
using Deifinu.Worker.Openness;

namespace Deifinu.Worker;

internal static class Program
{
    private static void Main()
    {
        AssemblyResolver.Register();

        var utf8 = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false);
        using var input = new StreamReader(Console.OpenStandardInput(), utf8);
        using var output = new StreamWriter(Console.OpenStandardOutput(), utf8) { NewLine = "\n" };
        using var error = new StreamWriter(Console.OpenStandardError(), utf8) { AutoFlush = true };

        // stdout carries the protocol only: any other Console write goes to stderr.
        Console.SetOut(error);
        Console.SetError(error);

        // The attached session lives as long as the worker, which lives as long as its host.
        using var session = new OpennessLiveSession();
        var handlers = new Dictionary<string, WorkerHandler>
        {
            [WorkerMethods.SessionAttach] = (request, context) =>
                session.Attach(ProtocolJson.ReadParams<SessionAttachParams>(request), context),
            [WorkerMethods.SessionDetach] = (request, _) =>
                session.Detach(ProtocolJson.ReadParams<SessionDetachParams>(request)),
            [WorkerMethods.HmiExport] = (request, context) =>
                session.Export(ProtocolJson.ReadParams<HmiExportParams>(request), context),
            [WorkerMethods.HmiCompile] = (request, context) =>
                session.Compile(ProtocolJson.ReadParams<HmiCompileParams>(request), context),
            [WorkerMethods.HmiProbeDefaults] = (request, context) =>
                session.ProbeDefaults(
                    ProtocolJson.ReadParams<HmiDefaultsProbeParams>(request),
                    context
                ),
            ["hmi.import.begin"] = (request, context) =>
                session.BeginDirectImport(ProtocolJson.ReadParams<DirectImportBeginParams>(request), context),
            ["hmi.import.preflight"] = (request, context) =>
                session.PreflightDirectImport(ProtocolJson.ReadParams<DirectImportPreflightParams>(request), context),
            ["hmi.import.item"] = (request, context) =>
                session.ImportItem(ProtocolJson.ReadParams<DirectImportItemParams>(request), context),
            ["hmi.import.end"] = (request, _) =>
                session.EndDirectImport(ProtocolJson.ReadParams<DirectImportEndParams>(request)),
        };
        WorkerLoop.Run(input, output, new WorkerDispatcher(new OpennessPortalLister(), handlers));
    }
}
