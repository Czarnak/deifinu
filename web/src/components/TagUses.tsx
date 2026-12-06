import { useId } from "react";
import type { TagRef } from "../render/bindings/tagStore";
import type { TagUse } from "../render/view/tagUsage";
export type { TagUse } from "../render/view/tagUsage";

interface TagUsesProps {
  tag: TagRef;
  uses: readonly TagUse[];
  onSelect: (use: TagUse) => void;
  onClose: () => void;
}

export function TagUses({ tag, uses, onSelect, onClose }: TagUsesProps) {
  const heading = useId();
  const screens = new Map<string, { name: string; items: TagUse[] }>();
  for (const use of uses) {
    const screen = screens.get(use.screenPath);
    if (screen) screen.items.push(use);
    else screens.set(use.screenPath, { name: use.screenName, items: [use] });
  }

  return (
    <section className="screen-inspector__tree" aria-labelledby={heading}>
      <h4 id={heading}>Uses of {tag.path}</h4>
      <div className="screen-inspector__row"><button type="button" onClick={onClose}>Close</button></div>
      {screens.size === 0 && <p>No screen items use this tag.</p>}
      {[...screens].map(([path, screen]) => (
        <section key={path}>
          <h5 title={path}>{screen.name}</h5>
          <ul>
            {screen.items.map((use) => (
              <li key={use.id} className="screen-inspector__row">
                <button type="button" className="screen-inspector__object" title={use.name}
                  onClick={() => onSelect(use)}>
                  <span className="screen-inspector__object-name">{use.name}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </section>
  );
}
