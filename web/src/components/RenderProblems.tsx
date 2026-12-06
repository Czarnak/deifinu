import { useEffect, useMemo, useState } from "react";
import { viewIssueText } from "../render/view";
import type { ViewIssue, ViewScene } from "../render/view";
import { strings } from "../strings";

const text = strings.inspector.render;

function issueLabel(issue: ViewIssue): string {
  return [issue.property, viewIssueText(issue)].filter(Boolean).join(" · ");
}

function fallbackCounts(scene: ViewScene) {
  const counts = new Map<string, { count: number; selectionId: string }>();
  const provenance = [
    { id: scene.screen.id, values: scene.screen.provenance },
    ...Array.from(scene.byId.values(), (node) => ({ id: node.id, values: node.item.provenance })),
  ];
  for (const { id, values } of provenance) {
    for (const [property, source] of Object.entries(values)) {
      if (source !== "fallback") continue;
      const current = counts.get(property);
      if (current) current.count++;
      else counts.set(property, { count: 1, selectionId: id });
    }
  }
  return [...counts].sort(([first], [second]) => first.localeCompare(second));
}

function useSiemensSansUnavailable(needed: boolean): boolean {
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => {
    if (!needed || typeof FontFace === "undefined") return;
    let active = true;
    const face = new FontFace("Siemens Sans", 'local("Siemens Sans")');
    void face.load().catch(() => {
      if (active) setUnavailable(true);
    });
    return () => { active = false; };
  }, [needed]);
  return needed && unavailable;
}

export function RenderProblems({ scene, imageIssues, sourceIssues, selectItem }: {
  scene: ViewScene;
  imageIssues: readonly ViewIssue[];
  sourceIssues: readonly { path: string; message: string }[];
  selectItem: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const counts = useMemo(() => fallbackCounts(scene), [scene]);
  const usesSiemensSans = useMemo(() => Array.from(scene.byId.values()).some(({ item, visible }) =>
    visible && ["text", "button", "io"].includes(item.kind)
      && item.style.font.family.trim().toLowerCase() === "siemens sans"
  ), [scene]);
  const fontFallback = useSiemensSansUnavailable(usesSiemensSans);
  const count = scene.issues.length + imageIssues.length + counts.length + sourceIssues.length + Number(fontFallback);
  const nameOf = (id: string) => scene.byId.get(id)?.item.name ?? scene.screen.name;
  return (
    <details className="screen-inspector__diagnostics screen-inspector__problems"
      onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{text.problems(count)}</summary>
      {open && (
        <ul>
          {[...scene.issues, ...imageIssues].map((issue, index) => (
            <li key={index}>
              <button type="button" onClick={() => selectItem(issue.selectionId)}>
                <strong>{nameOf(issue.selectionId)}</strong> · {issueLabel(issue)}
              </button>
            </li>
          ))}
          {counts.map(([property, { count, selectionId }]) => (
            <li key={property}>
              <button type="button" onClick={() => selectItem(selectionId)}>
                {text.fallbackCount(property, count)}
              </button>
            </li>
          ))}
          {sourceIssues.map(({ path, message }, index) => <li key={index}>{path} · {message}</li>)}
          {fontFallback && <li>{text.fontFallback}</li>}
          {count === 0 && <li>{text.noProblems}</li>}
        </ul>
      )}
    </details>
  );
}
