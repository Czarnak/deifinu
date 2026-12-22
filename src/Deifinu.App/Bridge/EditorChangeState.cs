using System.Text.Json;

namespace Deifinu.App.Bridge;

/// <summary>Applied project changes and memory-only scripts have independent lifetimes.</summary>
internal sealed record EditorChangeState(bool Applied, IReadOnlyList<string> Drafts)
{
    internal bool Unsaved => Applied || Drafts.Count > 0;

    internal string CloseWarning => DesktopText.Get(
        Drafts.Count == 0 ? "EditorCloseUnsaved"
        : Applied ? "EditorCloseMixed"
        : "EditorCloseDrafts"
    );

    internal string RestartWarning => Drafts.Count == 0
        ? DesktopText.Get("UpdateRestartEditorUnsaved")
        : DesktopText.Format("UpdateRestartEditorDrafts", string.Join(Environment.NewLine, Drafts));

    // Either reporter can publish independently. Reject the entire update if either field is malformed.
    internal EditorChangeState? Update(JsonElement? parameters)
    {
        if (parameters is not { ValueKind: JsonValueKind.Object } fields)
        {
            return null;
        }
        var hasApplied = fields.TryGetProperty("dirty", out var dirty);
        var hasDrafts = fields.TryGetProperty("drafts", out var labels);
        if (
            (!hasApplied && !hasDrafts)
            || (hasApplied && dirty.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            || (hasDrafts && labels.ValueKind != JsonValueKind.Array)
        )
        {
            return null;
        }

        var applied = hasApplied ? dirty.GetBoolean() : Applied;
        if (!hasDrafts)
        {
            return this with { Applied = applied };
        }

        var names = new List<string>();
        foreach (var label in labels.EnumerateArray())
        {
            if (label.ValueKind != JsonValueKind.String)
            {
                return null;
            }
            // Project labels are untrusted. Keep each label on its own line in native prompts.
            var name = label.GetString()!.ReplaceLineEndings(" ").Replace('\0', ' ');
            names.Add(string.IsNullOrWhiteSpace(name) ? DesktopText.Get("EditorUnnamedDraft") : name);
        }
        return new(applied, names.AsReadOnly());
    }
}
