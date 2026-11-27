using System.IO;

namespace Deifinu.Worker.Dispatch;

public static class WorkerLoop
{
    /// <summary>Answers every non-blank line until the host closes the input.</summary>
    public static void Run(TextReader input, TextWriter output, WorkerDispatcher dispatcher)
    {
        string? line;
        while ((line = input.ReadLine()) is not null)
        {
            if (line.Trim().Length == 0)
            {
                continue;
            }

            output.WriteLine(dispatcher.HandleLine(line));
            output.Flush();
        }
    }
}
