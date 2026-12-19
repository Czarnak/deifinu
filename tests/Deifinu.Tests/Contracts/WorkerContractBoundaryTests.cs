using System.Reflection;
using Deifinu.Contracts.Worker;
using Xunit;

namespace Deifinu.Tests.Contracts;

/// <summary>
/// TIA Portal recognises the worker by its file hashes. An app message inside the worker's library would bring
/// back the access prompt whenever the app changes.
/// </summary>
public class WorkerContractBoundaryTests
{
    [Fact]
    public void TheWorkerLibraryHoldsNoAppMessages()
    {
        var appMethods = typeof(WorkerMethods)
            .Assembly.GetTypes()
            .SelectMany(type => type.GetFields(BindingFlags.Public | BindingFlags.Static))
            .Where(field => field.IsLiteral && field.FieldType == typeof(string))
            .Where(field =>
                ((string)field.GetRawConstantValue()!).StartsWith("host.", StringComparison.Ordinal)
            )
            .Select(field => $"{field.DeclaringType!.Name}.{field.Name}");

        Assert.Empty(appMethods);
    }
}
