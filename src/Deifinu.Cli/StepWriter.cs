using Deifinu.Contracts.Protocol;

namespace Deifinu.Cli;

/// <summary>
/// Writes each progress step as it arrives. Progress&lt;T&gt; would post it to the thread pool, where a step
/// could print after the command's result.
/// </summary>
internal sealed class StepWriter(Action<WorkerProgress> write) : IProgress<WorkerProgress>
{
    public void Report(WorkerProgress value) => write(value);
}
