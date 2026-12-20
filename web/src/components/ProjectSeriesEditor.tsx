import { useId, useRef, useState, type FormEvent } from "react";
import {
  isDuplicateSeriesOperation,
  maxSeriesCount,
  maxSeriesIndex,
  maxSeriesPadding,
  type DuplicateSeriesOperation,
  type SeriesPreviewRow,
  type SeriesTagRule,
} from "../editor/itemSeries";
import { canArrangeObject, type EditorObject } from "./ProjectObjectTools";
import "./projectSeriesEditor.css";

type PreviewSeries = (operation: DuplicateSeriesOperation) => Promise<readonly SeriesPreviewRow[]>;

interface SeriesEditorProps {
  object: EditorObject;
  disabled: boolean;
  onPreview: PreviewSeries;
  onApply: (operation: DuplicateSeriesOperation, onDone?: () => void) => void;
}

interface TagRuleDraft extends SeriesTagRule {
  id: number;
}

interface SeriesDraft {
  namePattern: string;
  start: string;
  count: string;
  padding: string;
  dx: string;
  dy: string;
  tagRules: readonly TagRuleDraft[];
}

type PreviewResult = { source: PreviewSeries } & (
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; operation: DuplicateSeriesOperation; rows: readonly SeriesPreviewRow[] }
);

const minimumOffset = -2_147_483_648;
const maximumOffset = 2_147_483_647;
const indexMarker = "{n}";
const defaultCopies = 9;
const numericFields = [
  { field: "start", label: "Start number", minimum: 0, maximum: maxSeriesIndex },
  { field: "count", label: "Copies", minimum: 1, maximum: maxSeriesCount },
  { field: "padding", label: "Minimum digits", minimum: 0, maximum: maxSeriesPadding },
  { field: "dx", label: "X step", minimum: minimumOffset, maximum: maximumOffset },
  { field: "dy", label: "Y step", minimum: minimumOffset, maximum: maximumOffset },
] as const;

function initialDraft(object: EditorObject): SeriesDraft {
  const { item } = object.target;
  const [, prefix, digits] = /^(.+?)(\d+)$/u.exec(item) ?? [];
  const number = Number(digits);
  const numbered = prefix !== undefined && digits !== undefined && digits.length <= maxSeriesPadding &&
    number + defaultCopies <= maxSeriesIndex;
  const width = Math.ceil(object.node.geometry?.width ?? 0);
  const step = width > 0 && width <= maximumOffset / maxSeriesCount - 12 ? width + 12 : 80;
  return {
    namePattern: `${numbered ? prefix : item}${indexMarker}`,
    start: String(numbered ? number + 1 : 1),
    count: String(defaultCopies),
    padding: String(numbered ? digits.length : 2),
    dx: String(step),
    dy: "0",
    tagRules: [],
  };
}

function numberField(value: string): number {
  return value.trim() ? Number(value) : Number.NaN;
}

function editOperation(object: EditorObject, draft: SeriesDraft): DuplicateSeriesOperation {
  return {
    op: "duplicateSeries",
    ...object.target,
    namePattern: draft.namePattern,
    start: numberField(draft.start),
    count: numberField(draft.count),
    padding: numberField(draft.padding),
    dx: numberField(draft.dx),
    dy: numberField(draft.dy),
    tagRules: draft.tagRules.map(({ from, pattern }) => ({ from, pattern })),
  };
}

function SeriesPreview({ rows }: { rows: readonly SeriesPreviewRow[] }) {
  const caption = useId();
  return (
    <div className="project-series__preview" role="region" aria-labelledby={caption} tabIndex={0}>
      <table>
        <caption id={caption}>Series preview</caption>
        <thead>
          <tr>
            <th scope="col">Index</th>
            <th scope="col">Object</th>
            <th scope="col"><abbr title="Horizontal offset">X</abbr></th>
            <th scope="col"><abbr title="Vertical offset">Y</abbr></th>
            <th scope="col">Tags</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ index, name, children, dx, dy, tags }) => (
            <tr key={name}>
              <td>{index}</td>
              <th scope="row">
                {name}
                {children?.map((child) => <span className="project-series__child" key={child}>{child}</span>)}
              </th>
              <td>{dx}</td>
              <td>{dy}</td>
              <td>
                {tags.length ? (
                  <ul>
                    {tags.map(({ item, from, to }) => (
                      <li key={JSON.stringify([item, from, to])}>
                        {item !== name && <strong>{item} </strong>}<code>{from}</code> → <code>{to}</code>
                      </li>
                    ))}
                  </ul>
                ) : "None"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function SeriesForm({ object, disabled, onPreview, onApply }: SeriesEditorProps) {
  const [draft, setDraft] = useState(() => initialDraft(object));
  const [result, setResult] = useState<PreviewResult>();
  const [message, setMessage] = useState("");
  const request = useRef(0);
  const nextRuleId = useRef(0);
  const hints = useId();
  const preview = result?.source === onPreview ? result : undefined;

  function invalidate(): void {
    request.current += 1;
    setResult(undefined);
    setMessage("");
  }

  function changeField(field: keyof Omit<SeriesDraft, "tagRules">, value: string): void {
    invalidate();
    setDraft((current) => ({ ...current, [field]: value }));
  }

  function changeRules(update: (rules: readonly TagRuleDraft[]) => readonly TagRuleDraft[]): void {
    invalidate();
    setDraft((current) => ({ ...current, tagRules: update(current.tagRules) }));
  }

  async function generate(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (disabled || preview?.status === "loading") return;
    const operation = editOperation(object, draft);
    const current = ++request.current;
    setMessage("");
    if (!isDuplicateSeriesOperation({ ...operation })) {
      setResult({
        source: onPreview, status: "error",
        message: "Use one {n} in each pattern, exact source tags, and a valid range of whole numbers.",
      });
      return;
    }
    setResult({ source: onPreview, status: "loading" });
    try {
      const rows = await onPreview(operation);
      if (current === request.current) setResult({ source: onPreview, status: "ready", operation, rows });
    } catch (error) {
      if (current === request.current) {
        setResult({
          source: onPreview, status: "error",
          message: error instanceof Error ? error.message : "The series could not be previewed.",
        });
      }
    }
  }

  function apply(): void {
    if (disabled || preview?.status !== "ready") return;
    setResult(undefined);
    const current = ++request.current;
    onApply(preview.operation, () => {
      if (current !== request.current) return;
      const count = preview.rows.length;
      setMessage(count === 1 ? "Created 1 copy." : `Created ${count} copies.`);
    });
  }

  return (
    <details className="project-editor__arrange project-series">
      <summary>Duplicate as series</summary>
      <form className="project-editor__fields" aria-label="Duplicate as series" aria-describedby={hints}
        onSubmit={(event) => { void generate(event); }}>
        <p id={hints}>Use {indexMarker} for the copy number. Offsets accumulate with each copy.</p>
        <label>Object name pattern
          <input required value={draft.namePattern} disabled={disabled}
            onChange={(event) => changeField("namePattern", event.currentTarget.value)} />
        </label>
        {numericFields.map(({ field, label, minimum, maximum }) => (
          <label key={field}>{label}
            <input type="number" step={1} min={minimum} max={maximum} required value={draft[field]}
              disabled={disabled} onChange={(event) => changeField(field, event.currentTarget.value)} />
          </label>
        ))}
        {draft.tagRules.map(({ id, from, pattern }, index) => (
          <fieldset className="project-series__rule" key={id} disabled={disabled}>
            <legend>Tag rule {index + 1}</legend>
            <label>Source tag
              <input required value={from} placeholder="Motor01Run"
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  changeRules((rules) => rules.map((rule) => rule.id === id ? { ...rule, from: value } : rule));
                }} />
            </label>
            <label>Replacement pattern
              <input required value={pattern} placeholder="Motor{n}Run"
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  changeRules((rules) => rules.map((rule) => rule.id === id ? { ...rule, pattern: value } : rule));
                }} />
            </label>
            <button type="button" aria-label={`Remove tag rule ${index + 1}`}
              onClick={() => changeRules((rules) => rules.filter((rule) => rule.id !== id))}>Remove</button>
          </fieldset>
        ))}
        <div className="project-series__actions">
          <button type="button" disabled={disabled} onClick={() => {
            const id = nextRuleId.current++;
            changeRules((rules) => [...rules, { id, from: "", pattern: "" }]);
          }}>Add tag rule</button>
          <button type="submit" disabled={disabled || preview?.status === "loading"}>Preview series</button>
          <button type="button" disabled={disabled || preview?.status !== "ready"} onClick={apply}>Apply series</button>
        </div>
      </form>
      {preview?.status === "loading" && <p role="status">Checking series…</p>}
      {preview?.status === "error" && <p className="alert" role="alert">{preview.message}</p>}
      {preview?.status === "ready" && <SeriesPreview rows={preview.rows} />}
      {message && <p role="status">{message}</p>}
    </details>
  );
}

export function ProjectSeriesEditor(props: SeriesEditorProps) {
  const { object } = props;
  if (object.depth !== 0 || !canArrangeObject(object.node)) return null;
  return <SeriesForm key={JSON.stringify([object.node.id, object.target.layer, object.target.item])} {...props} />;
}
