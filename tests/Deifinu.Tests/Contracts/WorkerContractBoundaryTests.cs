using System.Reflection;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Xunit;

namespace Deifinu.Tests.Contracts;

/// <summary>
/// TIA Portal recognises the worker by its file hashes. Anything that only the app needs inside the worker's library
/// would bring back the access prompt whenever the app changes. Extend these lists only for the worker protocol.
/// </summary>
public class WorkerContractBoundaryTests
{
    private static readonly string[] ProtocolTypes =
    [
        "ErrorCodes",
        "HmiCompileMessage",
        "HmiCompileParams",
        "HmiCompileResult",
        "HmiDefaultsProbeParams",
        "HmiDefaultsProbeResult",
        "HmiExportParams",
        "HmiExportResult",
        "HmiExportedScreen",
        "ListPortalsResult",
        "LiveHmiDevice",
        "LiveScreen",
        "PingResult",
        "PortalInfo",
        "ProtocolException",
        "ProtocolInfo",
        "ProtocolJson",
        "RpcError",
        "RpcRequest",
        "RpcResponse",
        "SessionAttachParams",
        "SessionAttachResult",
        "SessionDetachParams",
        "SessionDetachResult",
        "WorkFolderFile",
        "WorkFolderManifest",
        "WorkerLine",
        "WorkerMethods",
        "WorkerProgress",
    ];

    private static readonly string[] WorkerErrorCodes =
    [
        "Cancelled",
        "InternalError",
        "InvalidRequest",
        "NotAttached",
        "OpennessAccessDenied",
        "OpennessUnavailable",
        "ProjectModified",
        "ProjectNotVisible",
        "SessionLost",
        "TargetNotFound",
        "UnknownMethod",
    ];

    [Fact]
    public void TheWorkerLibraryHoldsOnlyProtocolTypes()
    {
        var types = typeof(WorkerMethods).Assembly.GetExportedTypes().Select(type => type.Name);

        Assert.Equal(
            ProtocolTypes.Order(StringComparer.Ordinal),
            types.Order(StringComparer.Ordinal)
        );
    }

    [Fact]
    public void TheWorkerLibraryHoldsOnlyWorkerErrorCodes()
    {
        var codes = Constants(typeof(ErrorCodes)).Select(field => field.Name);

        Assert.Equal(WorkerErrorCodes, codes.Order(StringComparer.Ordinal));
    }

    [Fact]
    public void TheWorkerLibraryHoldsNoAppMethods()
    {
        var appMethods = typeof(WorkerMethods)
            .Assembly.GetTypes()
            .SelectMany(Constants)
            .Where(field =>
                ((string)field.GetRawConstantValue()!).StartsWith("host.", StringComparison.Ordinal)
            )
            .Select(field => $"{field.DeclaringType!.Name}.{field.Name}");

        Assert.Empty(appMethods);
    }

    private static IEnumerable<FieldInfo> Constants(Type type) =>
        type.GetFields(BindingFlags.Public | BindingFlags.Static)
            .Where(field => field.IsLiteral && field.FieldType == typeof(string));
}
