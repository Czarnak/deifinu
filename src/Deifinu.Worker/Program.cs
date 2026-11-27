// Adapted from tia-portal-mcp (MIT, same author): TiaMcpServer.OpennessWorker/Program.cs
using System;
using System.IO;
using System.Text;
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

        WorkerLoop.Run(input, output, new WorkerDispatcher(new OpennessPortalLister()));
    }
}
