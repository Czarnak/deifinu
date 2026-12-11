import { useState } from "react";
import { serializeScriptApiInventory, type ScriptApiInventory, type ScriptApiTarget, type ScriptApiUse } from "../scripts/scriptApiInventory";
import { strings } from "../strings";

const text = strings.inspector.scripts;

function saveInventory(inventory: ScriptApiInventory): void {
  const url = URL.createObjectURL(new Blob([serializeScriptApiInventory(inventory)], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "script-api-inventory.json";
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

function ApiTable({ uses }: { uses: readonly ScriptApiUse[] }) {
  if (!uses.length) return <p>{text.noCalls}</p>;
  return <table>
    <thead><tr><th scope="col">{text.api}</th><th scope="col">{text.status}</th><th scope="col">{text.count}</th></tr></thead>
    <tbody>
      {uses.map(({ api, classification, count }) => <tr key={`${api}:${classification}`}>
        <td><code>{api}</code></td><td>{text.classification[classification]}</td><td>{count}</td>
      </tr>)}
    </tbody>
  </table>;
}

export function ScriptInventoryPanel({ inventory, diagnostics = [], onSelect }: {
  inventory: ScriptApiInventory;
  diagnostics?: readonly { path: string; message: string }[];
  onSelect?: (target: ScriptApiTarget) => void;
}) {
  const [open, setOpen] = useState(false);
  return <details className="screen-inspector__diagnostics screen-inspector__scripts"
    onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>{text.title}</summary>
    {open && <div>
      {diagnostics.length > 0 && <>
        <h3>{text.problems}</h3>
        <ul>{diagnostics.map(({ path, message }, index) => <li key={`${path}:${index}`}>{path} · {message}</li>)}</ul>
      </>}
      <button type="button" onClick={() => saveInventory(inventory)}>{text.download}</button>
      <h3>{text.byApi}</h3>
      <ApiTable uses={inventory.totals} />
      <h3>{text.byScript}</h3>
      <ul>
        {inventory.scripts.map(({ moduleId, functionName, uses, targets }, index) => {
          const uniqueItems = new Map(targets.map((target) => [JSON.stringify([target.sourcePath, target.itemId]), target]));
          return <li key={JSON.stringify([moduleId, functionName, index])}>
            <details>
              <summary><code>{functionName ?? text.initialization}</code> · {moduleId}</summary>
              {onSelect && Array.from(uniqueItems, ([key, target]) => <button key={key} type="button" onClick={() => onSelect(target)}>
                {target.itemPath.join(" / ")}
              </button>)}
              <ApiTable uses={uses} />
            </details>
          </li>;
        })}
      </ul>
    </div>}
  </details>;
}
