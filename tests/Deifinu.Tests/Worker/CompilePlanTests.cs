using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Worker.Dispatch;
using Deifinu.Worker.Export;
using Xunit;

namespace Deifinu.Tests.Worker;

public class CompilePlanTests
{
    private sealed record Node(string Name, params Node[] Children);

    [Fact]
    public void CompilingNeedsPermissionAndADevice()
    {
        var refused = Assert.Throws<WorkerRequestException>(() =>
            CompilePlan.RequireAllowed(new HmiCompileParams { Device = "HMI_1" })
        );
        Assert.Equal(ErrorCodes.InvalidRequest, refused.Code);
        Assert.Contains("allowProjectChanges", refused.Message);

        Assert.Throws<WorkerRequestException>(() =>
            CompilePlan.RequireAllowed(new HmiCompileParams { AllowProjectChanges = true })
        );
        CompilePlan.RequireAllowed(
            new HmiCompileParams { Device = "HMI_1", AllowProjectChanges = true }
        );
    }

    [Fact]
    public void MessagesAreFlattenedDepthFirstWithTheirLevel()
    {
        var roots = new[]
        {
            new Node("a", new Node("a1", new Node("a1x")), new Node("a2")),
            new Node("b"),
        };

        var (messages, truncated) = CompilePlan.Flatten(
            roots,
            node => node.Children,
            (node, depth) => new HmiCompileMessage { Depth = depth, Path = node.Name }
        );

        Assert.Equal(
            new[] { "0 a", "1 a1", "2 a1x", "1 a2", "0 b" },
            messages.Select(message => $"{message.Depth} {message.Path}")
        );
        Assert.False(truncated);
    }

    [Fact]
    public void FlatteningStopsAtTheMaximum()
    {
        var roots = Enumerable
            .Range(0, CompilePlan.MaximumMessages + 5)
            .Select(i => new Node($"m{i}"));

        var (messages, truncated) = CompilePlan.Flatten(
            roots,
            node => node.Children,
            (node, depth) => new HmiCompileMessage { Depth = depth, Path = node.Name }
        );

        Assert.Equal(CompilePlan.MaximumMessages, messages.Count);
        Assert.True(truncated);
    }

    [Fact]
    public void DeeplyNestedMessagesStopAtTheDepthLimit()
    {
        var node = new Node("leaf");
        for (var i = 0; i < CompilePlan.MaximumDepth + 3; i++)
        {
            node = new Node($"n{i}", node);
        }

        var (messages, truncated) = CompilePlan.Flatten(
            [node],
            item => item.Children,
            (item, depth) => new HmiCompileMessage { Depth = depth, Path = item.Name }
        );

        Assert.Equal(CompilePlan.MaximumDepth, messages.Max(message => message.Depth));
        Assert.True(truncated);
    }
}
