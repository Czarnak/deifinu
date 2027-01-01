using System.Text.Json;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Editor;

namespace Deifinu.App.Bridge;

internal sealed partial class EditorProjectBridge
{
    public const string ReadIntakeMethod = "host.editor.intake.read";
    public const string PublishIntakeMethod = "host.editor.intake.publish";
    public const string CancelIntakeMethod = "host.editor.intake.cancel";

    private PendingIntake? _intake;

    // The pickers and file copy can outlive the requesting WebView document. Check ownership
    // after they return and before making the stage available to any subsequent request.
    private object PrepareIntake(string destination, string input, Action<Guid> trackIntake)
    {
        var pending = new PendingIntake(EditorProject.PrepareIntake(destination, input));
        try
        {
            lock (_gate)
            {
                ObjectDisposedException.ThrowIf(_disposed, this);
                trackIntake(pending.Id);
                RenewIntake(pending);
                _intake = pending;
                return new { Provisional = new { pending.Id, pending.Project.Screens } };
            }
        }
        catch
        {
            pending.Dispose();
            throw;
        }
    }

    private object ReadIntake(RpcRequest request, Action<Guid> trackIntake)
    {
        var parameters = Parameters(request);
        lock (_gate)
        {
            var pending = RequireIntake(parameters);
            var path = RequireString(parameters, "sourcePath");
            var bytes = pending.Project.Read(path, RequireString(parameters, "version"));
            trackIntake(pending.Id);
            pending.ReadSources.Add(path);
            RenewIntake(pending);
            return new { Base64 = bytes };
        }
    }

    private object PublishIntake(RpcRequest request)
    {
        var parameters = Parameters(request);
        lock (_gate)
        {
            // Claim once even if decoding or validation subsequently fails.
            using var pending = RequireIntake(parameters);
            _intake = null;
            if (pending.ReadSources.Count != pending.Project.Screens.Count)
                throw Invalid("Read every staged screen before publishing the project.");
            var replacements = ReadChanges(parameters, pending.ReadSources)
                .ToDictionary(pair => pair.Key, pair => pair.Value!, StringComparer.Ordinal);

            // A change to the previously active project must still be reviewable there.
            // Hold its transaction until the new selection is ready to replace it.
            var previous = _session?.Snapshot;
            using var transaction = previous is null ? null : EditorProjectTransaction.Open(previous.Root);
            if (previous is not null) previous.RequireImportVersion(previous.Root);
            var project = pending.Project.Publish(replacements);
            return Publish(EditorProjectSnapshot.Open(project.Root));
        }
    }

    private object CancelIntake(RpcRequest request)
    {
        if (!Guid.TryParse(RequireString(Parameters(request), "id"), out var id))
            throw Invalid("Expected a provisional project identifier.");
        return new { Cancelled = DiscardIntake(id) };
    }

    private PendingIntake RequireIntake(JsonElement parameters)
    {
        if (Guid.TryParse(RequireString(parameters, "id"), out var id)
            && _intake is { } pending && pending.Id == id)
        {
            if (Environment.TickCount64 < pending.ExpiresAt) return pending;
            DiscardIntake(id);
        }
        throw new EditorProjectException(
            "editor_intake_unavailable",
            "Project preparation expired or was cancelled. Start project creation again."
        );
    }

    internal bool DiscardIntake(Guid? id = null)
    {
        lock (_gate)
        {
            if (_intake is not { } pending || (id.HasValue && pending.Id != id)) return false;
            _intake = null;
            pending.Dispose();
            return true;
        }
    }

    private void RenewIntake(PendingIntake pending)
    {
        var timeout = _options.IntakeTimeout;
        pending.ExpiresAt = Environment.TickCount64 + (long)Math.Ceiling(timeout.TotalMilliseconds);
        pending.Timer ??= new Timer(_ => ExpireIntake(pending));
        pending.Timer.Change(timeout, Timeout.InfiniteTimeSpan);
    }

    private void ExpireIntake(PendingIntake pending)
    {
        lock (_gate)
        {
            // A callback already queued before a successful read must honor the new deadline.
            if (_intake != pending) return;
            var remaining = pending.ExpiresAt - Environment.TickCount64;
            if (remaining > 0)
                pending.Timer!.Change(remaining, Timeout.Infinite);
            else
                DiscardIntake(pending.Id);
        }
    }

    private sealed class PendingIntake(EditorProjectIntake project) : IDisposable
    {
        public Guid Id { get; } = Guid.NewGuid();
        public EditorProjectIntake Project { get; } = project;
        public HashSet<string> ReadSources { get; } = new(StringComparer.Ordinal);
        public long ExpiresAt { get; set; }
        public Timer? Timer { get; set; }

        public void Dispose()
        {
            Timer?.Dispose();
            Project.Dispose();
        }
    }
}
