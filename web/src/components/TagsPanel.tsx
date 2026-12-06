import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { BundleTag, BundleTagTable } from "../bundle";
import { tagMemberPath, tagRefKey } from "../render/bindings/tagStore";
import type { TagRef, TagStore } from "../render/bindings/tagStore";
import "./tagsPanel.css";

interface TagNode {
  ref: TagRef;
  name: string;
  dataType: string;
  children: readonly TagNode[];
  readOnly?: true;
}

interface TagGroup {
  key: string;
  name: string;
  title?: string;
  tags: readonly TagNode[];
}

interface TagPanelProps {
  store: TagStore;
  tables: readonly BundleTagTable[];
  scope: string;
  selectedTag?: TagRef | undefined;
  onWhereUsed?: ((ref: TagRef) => void) | undefined;
}

function tagNode(tag: BundleTag, scope: string, path = tag.name): TagNode {
  return {
    ref: { scope, path },
    name: tag.name,
    dataType: tag.dataType,
    children: tag.members.map((member) => tagNode(member, scope, tagMemberPath(path, tag.dataType, member.name))),
  };
}

function includesTag(node: TagNode, selected: TagRef | undefined): boolean {
  if (!selected || node.ref.scope !== selected.scope) return false;
  const { path } = node.ref;
  return selected.path === path || selected.path.startsWith(path + ".") || selected.path.startsWith(path + "[");
}

function containsTag(node: TagNode, ref: TagRef): boolean {
  return node.ref.scope === ref.scope && node.ref.path === ref.path || node.children.some((child) => containsTag(child, ref));
}

function filterTag(node: TagNode, query: string, selected: TagRef | undefined): TagNode | undefined {
  if (node.ref.path.toLowerCase().includes(query) || node.dataType.toLowerCase().includes(query)) return node;
  const children = node.children.flatMap((child) => filterTag(child, query, selected) ?? []);
  if (children.length > 0) return { ...node, children };
  if (includesTag(node, selected)) return node;
}

interface TagEditorProps {
  node: TagNode;
  store: TagStore;
}

function TagEditor({ node, store }: TagEditorProps) {
  const { ref, dataType, readOnly } = node;
  const sample = store.read(ref);
  const value = typeof sample?.value === "object" ? "" : String(sample?.value ?? "");
  const type = dataType.replace(/^ChromDatatype_/i, "").toLowerCase();
  const example = /^(?:date_?and_?time|datetime|dtl?|ldt)$/.test(type)
    ? "YYYY-MM-DDTHH:mm:ss"
    : type === "ltime" ? "LT#1s" : undefined;
  const [edit, setEdit] = useState<{ baseline: string; value: string; error?: string }>();
  const activeEdit = edit?.baseline === value ? edit : undefined;
  const error = activeEdit?.error;
  const errorId = useId();
  const disabled = sample === undefined;

  function write(next: string | boolean) {
    const result = store.write(ref, next);
    if (result.ok) setEdit(undefined);
    else setEdit({ baseline: value, value: String(next), error: result.error });
  }

  function reset() {
    setEdit(undefined);
    store.reset(ref);
  }

  const commonAttributes = {
    "aria-label": ref.path,
    "aria-invalid": error !== undefined || undefined,
    "aria-describedby": error ? errorId : undefined,
    disabled,
  };

  return (
    <>
      <div className="tags-panel__editor">
        {type === "bool" ? (
          <label className="tags-panel__switch">
            <input {...commonAttributes} type="checkbox" role="switch" checked={sample?.value === true}
              onChange={(event) => write(event.currentTarget.checked)} />
            <span>{sample?.value === true ? "On" : "Off"}</span>
          </label>
        ) : (
          <input {...commonAttributes} type="text" value={activeEdit?.value ?? value} readOnly={readOnly}
            autoComplete="off" placeholder={disabled ? "Unavailable" : example}
            onChange={(event) => setEdit({ baseline: value, value: event.currentTarget.value })}
            onBlur={() => {
              if (!readOnly && activeEdit && !error) write(activeEdit.value);
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") setEdit(undefined);
              if (event.key !== "Enter") return;
              event.preventDefault();
              if (!readOnly && activeEdit) write(activeEdit.value);
            }} />
        )}
        {!readOnly && (
          <button type="button" aria-label={`Reset ${ref.path}`} onClick={reset} disabled={disabled}>Reset</button>
        )}
      </div>
      {error && <p className="tags-panel__error" id={errorId} role="alert">{error}</p>}
    </>
  );
}

interface TagBranchProps {
  node: TagNode;
  store: TagStore;
  selectedTag: TagPanelProps["selectedTag"];
  onWhereUsed: TagPanelProps["onWhereUsed"];
  searching: boolean;
  resetCount: number;
}

function TagBranch({ node, store, selectedTag, onWhereUsed, searching, resetCount }: TagBranchProps) {
  const [expanded, setExpanded] = useState(false);
  const [resetChildren, setResetChildren] = useState(0);
  const selected = node.ref.path === selectedTag?.path && node.ref.scope === selectedTag.scope;
  const forcedOpen = searching || includesTag(node, selectedTag);
  const open = expanded || forcedOpen;
  const grouped = node.children.length > 0;
  return (
    <li>
      <div className="tags-panel__row" title={node.ref.path} tabIndex={selected ? -1 : undefined}
        data-selected-tag={selected || undefined}>
        <div className="tags-panel__label">
          {grouped ? (
            <button type="button" className="tags-panel__branch" aria-expanded={open} disabled={forcedOpen}
              onClick={() => setExpanded(!expanded)}>
              <span aria-hidden="true">{open ? "▾" : "▸"}</span> {node.name}
            </button>
          ) : <span>{node.name}</span>}
          <small>{node.dataType}</small>
        </div>
        {grouped ? (
          <button type="button" aria-label={`Reset ${node.ref.path}`} onClick={() => {
            store.reset(node.ref);
            setResetChildren((count) => count + 1);
          }}>Reset</button>
        ) : <TagEditor key={resetCount} node={node} store={store} />}
        {onWhereUsed && (
          <button type="button" aria-label={`Where used: ${node.ref.path}`}
            onClick={() => onWhereUsed(node.ref)}>Where used</button>
        )}
      </div>
      {grouped && open && (
        <ul>
          {node.children.map((child) => <TagBranch key={tagRefKey(child.ref)} node={child} store={store}
            selectedTag={selectedTag} onWhereUsed={onWhereUsed} searching={searching}
            resetCount={resetCount + resetChildren} />)}
        </ul>
      )}
    </li>
  );
}

function TagTable({ group, initiallyOpen, ...props }: Omit<TagBranchProps, "node"> & {
  group: TagGroup;
  initiallyOpen: boolean;
}) {
  const [expanded, setExpanded] = useState(initiallyOpen);
  const forcedOpen = props.searching || group.tags.some((tag) => includesTag(tag, props.selectedTag));
  const open = expanded || forcedOpen;
  return (
    <li>
      <button type="button" className="tags-panel__branch" title={group.title}
        aria-expanded={open} disabled={forcedOpen} onClick={() => setExpanded(!expanded)}>
        <span aria-hidden="true">{open ? "▾" : "▸"}</span> {group.name}
      </button>
      {open && (
        <ul>
          {group.tags.map((tag) => <TagBranch key={tagRefKey(tag.ref)} node={tag} {...props} />)}
        </ul>
      )}
    </li>
  );
}

export function TagsPanel({ store, tables, scope, selectedTag, onWhereUsed }: TagPanelProps) {
  useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const [filter, setFilter] = useState("");
  const [resetCount, setResetCount] = useState(0);
  const groups = useMemo((): TagGroup[] => {
    const device = tables.map((table) => ({
      key: JSON.stringify([table.path, table.name]),
      name: table.name,
      title: table.path,
      tags: table.tags.map((tag) => tagNode(tag, store.tableScope(table.path))),
    }));
    return [...device, {
      key: "system",
      name: "System tags",
      tags: [
        { ref: store.resolve({ scope, path: "@CurrentLanguage" }),
          name: "@CurrentLanguage", dataType: "Int", children: [], readOnly: true },
        { ref: store.resolve({ scope, path: "@UserName" }), name: "@UserName", dataType: "String", children: [] },
      ],
    }];
  }, [scope, store, tables]);
  const inferred = store.inferredTags(scope);
  const withInferred = inferred.length > 0 ? [...groups, {
    key: "inferred", name: "Tags from faceplate interfaces",
    tags: inferred.map(({ ref, dataType }) => ({ ref, name: ref.path, dataType, children: [] })),
  }] : groups;
  const selectedSample = selectedTag && !withInferred.some((group) => group.tags.some((tag) => containsTag(tag, selectedTag)))
    ? store.read(selectedTag) : undefined;
  const available = selectedSample ? [...withInferred, {
    key: "selected", name: "Faceplate tag",
    tags: [{ ref: selectedSample.ref, name: selectedSample.name, dataType: selectedSample.dataType, children: [] }],
  }] : withInferred;
  const query = filter.trim().toLowerCase();
  const visible = available.flatMap((group) => {
    const tags = group.name.toLowerCase().includes(query) ? group.tags
      : group.tags.flatMap((tag) => filterTag(tag, query, selectedTag) ?? []);
    return tags.length > 0 ? [{ ...group, tags }] : [];
  });
  const panel = useRef<HTMLDivElement>(null);
  const selectedKey = selectedTag ? tagRefKey(selectedTag) : undefined;
  useEffect(() => {
    const container = panel.current;
    if (!selectedKey || !container) return;
    const row = container.querySelector<HTMLElement>("[data-selected-tag]");
    if (!row) return;
    row.focus({ preventScroll: true });
    const bounds = container.getBoundingClientRect();
    const target = row.getBoundingClientRect();
    if (target.top < bounds.top) container.scrollTop += target.top - bounds.top;
    if (target.bottom > bounds.bottom) container.scrollTop += target.bottom - bounds.bottom;
  }, [selectedKey]);

  return (
    <div className="tags-panel" ref={panel}>
      <div className="tags-panel__controls">
        <input type="search" aria-label="Find tags" placeholder="Find tags" value={filter}
          onChange={(event) => setFilter(event.currentTarget.value)} />
        <button type="button" onClick={() => {
          store.reset();
          setResetCount((count) => count + 1);
        }}>Reset all</button>
      </div>
      {visible.length > 0 ? (
        <ul>
          {visible.map((group) => <TagTable key={group.key} group={group} store={store} selectedTag={selectedTag}
            onWhereUsed={onWhereUsed} initiallyOpen={group.key === groups[0]?.key}
            searching={query.length > 0} resetCount={resetCount} />)}
        </ul>
      ) : <p>No matching tags.</p>}
    </div>
  );
}
