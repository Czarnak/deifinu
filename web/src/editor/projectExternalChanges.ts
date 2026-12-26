import equal from "fast-deep-equal";
import { isMap, isScalar, visit, type Pair, type YAMLMap } from "yaml";
import type { ScreenNode, ScreenView } from "../generated/types";
import type { ProjectChange, ProjectFile, ProjectSnapshot } from "./projectFiles";
import {
  projectManifestPath, projectMetadataPath, projectSourcePrefix, screenEventSuffix,
  screenFontSuffix, screenSuffix, screenTextSuffix, screenTriggerSuffix,
} from "./projectScreenLifecycle";
import { faceplateLinks, withOriginalEncoding } from "./projectScreens";
import { projectVciScreen } from "./projection";
import { sourceDocument } from "./sourcePatches";
import { entry, StructuralYaml, type Span } from "./structuralYaml";

type Bytes = Uint8Array<ArrayBuffer>;
type Choice = "local" | "external";
type Conflict = { id: string; label: string; scope?: "package"; views?: string[] };
type FileIndex = ReadonlyMap<string, ProjectFile>;
type Overlay = ReadonlyMap<string, Bytes | null>;

const decoder = new TextDecoder("utf-8", { fatal: true });
const suffixes = [screenSuffix, screenTextSuffix, screenFontSuffix, screenEventSuffix, screenTriggerSuffix];

export function externalProjectItemId(sourcePath: string, itemPath: readonly string[]): string {
  return JSON.stringify(["item", sourcePath, ...itemPath]);
}

interface MergeContext {
  external: Set<string>;
  conflicts: Map<string, Conflict>;
  choose(id: string, label: string, views?: string[]): Choice;
}

interface Chunk {
  id: string;
  label: string;
  raw: string;
  branch?: { head: string; children: readonly Chunk[]; tail: string };
}

interface SourceTree {
  root: Chunk;
  // In source order, including layer and group ancestors. Properties are deliberately excluded.
  structure: readonly string[];
}

function bytesEqual(left: Bytes | null, right: Bytes | null): boolean {
  return left === right || left !== null && right !== null && left.length === right.length &&
    left.every((byte, index) => byte === right[index]);
}

function jsonEqual(left: unknown, right: unknown): boolean {
  return equal(left, right);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function asArray(value: unknown): readonly unknown[] | undefined {
  return Array.isArray(value) ? value : undefined;
}

function read(files: FileIndex, path: string, changes?: Overlay): Promise<Bytes | null> {
  return changes?.has(path) ? Promise.resolve(changes.get(path)!)
    : files.get(path)?.readBytes() ?? Promise.resolve(null);
}

function readJson(bytes: Bytes | null): unknown {
  return bytes && JSON.parse(decoder.decode(bytes)) as unknown;
}

function screenFile(path: string): string | undefined {
  const suffix = suffixes.find((candidate) => path.toLowerCase().endsWith(candidate.toLowerCase()));
  if (suffix === undefined || !path.startsWith(projectSourcePrefix)) return undefined;
  return path.slice(0, -suffix.length) + screenSuffix;
}

function sourceTree(text: string, path: string): SourceTree | undefined {
  try {
    const yaml = new StructuralYaml(text);
    const document = sourceDocument(text);
    let hasAlias = false;
    visit(document, { Alias: () => { hasAlias = true; } });
    if (hasAlias || document.errors.length || !isMap(document.contents)) return undefined;
    const sourcePath = path.slice(projectSourcePrefix.length);
    const structure: string[] = [];

    function checkedSpan(pair: Pair): Span {
      const span = yaml.pairSpan(pair);
      if (span.end < span.start) throw new Error("Invalid YAML entry range.");
      return span;
    }

    function split(span: Span, children: readonly Pair[], id: string, label: string,
      build: (pair: Pair, bounds: Span) => Chunk): Chunk {
      const result = { id, label, raw: text.slice(span.start, span.end) };
      if (!children.length) return result;
      const ranges = children.map(checkedSpan);
      if (ranges.some(({ start, end }, index) => start < (ranges[index - 1]?.end ?? span.start) || end > span.end)) {
        throw new Error("Overlapping YAML entry ranges.");
      }
      return { ...result, branch: {
        head: text.slice(span.start, ranges[0]!.start),
        children: children.map((pair, index) => build(pair, {
          start: ranges[index]!.start, end: ranges[index + 1]?.start ?? ranges[index]!.end,
        })),
        tail: text.slice(ranges.at(-1)!.end, span.end),
      } };
    }

    function namedMapping(pair: Pair): [string, YAMLMap] {
      if (!isScalar(pair.key) || typeof pair.key.value !== "string" || !isMap(pair.value)) {
        throw new Error("Expected a named YAML mapping.");
      }
      return [pair.key.value, pair.value];
    }

    function node(pair: Pair, span: Span, parent: readonly string[], kind: "screen" | "layer" | "item"): Chunk {
      const [name, map] = namedMapping(pair);
      const names = kind === "screen" ? parent : [...parent, name];
      const id = kind === "item" ? externalProjectItemId(sourcePath, names) : JSON.stringify([path, "node", ...names]);
      const label = `${sourcePath} · ${names.join(" / ") || name}`;
      const type = map.get("ObjectType");
      const contained = type === "HmiFaceplateContainer" ? map.get("ContainedType") : undefined;
      if ([type, contained].some((value) => value !== undefined && typeof value !== "string")) {
        throw new Error("Unsupported object type.");
      }
      structure.push(JSON.stringify([id, name, type, contained]));
      const collection = entry(map, kind === "screen" ? "Layers" : "Items");
      if (!collection || isMap(collection.value) && !collection.value.items.length) {
        return { id, label, raw: text.slice(span.start, span.end) };
      }
      if (!isMap(collection.value) || collection.value.flow) throw new Error("Unsupported object collection.");
      const items = collection.value.items;
      return split(span, [collection], id, label, (_child, bounds) => split(bounds, items,
        JSON.stringify([id, "children"]), `${label} · object order`, (item, itemSpan) =>
          node(item, itemSpan, names, kind === "screen" ? "layer" : "item")));
    }

    const screens = entry(document.contents, "Screens");
    if (!screens || !isMap(screens.value) || screens.value.items.length !== 1) return undefined;
    const root = split({ start: 0, end: text.length }, screens.value.items, path, sourcePath,
      (pair, span) => node(pair, span, [], "screen"));
    return { root, structure };
  } catch {
    return undefined;
  }
}

function mergeOrder(base: readonly string[], local: readonly string[], external: readonly string[],
  kept: ReadonlySet<string>, resolve: () => Choice): string[] {
  const common = base.filter((key) => kept.has(key) && local.includes(key) && external.includes(key));
  const core = new Set(common);
  const localOrder = local.filter((key) => core.has(key));
  const externalOrder = external.filter((key) => core.has(key));
  const preferLocal = !jsonEqual(localOrder, externalOrder) && !jsonEqual(common, localOrder) &&
    (jsonEqual(common, externalOrder) || resolve() === "local");
  const [first, second] = preferLocal ? [local, external] : [external, local];
  const order = first.filter((key) => kept.has(key));
  const included = new Set(order);
  for (let index = 0; index < second.length; index++) {
    const key = second[index]!;
    if (included.has(key) || !kept.has(key)) continue;
    const previous = second.slice(0, index).findLast((candidate) => included.has(candidate));
    if (previous !== undefined) order.splice(order.indexOf(previous) + 1, 0, key);
    else {
      const next = second.slice(index + 1).find((candidate) => included.has(candidate));
      order.splice(next === undefined ? order.length : order.indexOf(next), 0, key);
    }
    included.add(key);
  }
  return order;
}

function mergeChunk(base: Chunk | undefined, local: Chunk | undefined, external: Chunk | undefined,
  choose: MergeContext["choose"]): string | undefined {
  if (local?.raw === external?.raw || local?.raw === base?.raw) return external?.raw;
  if (external?.raw === base?.raw) return local?.raw;
  const conflict = local ?? external ?? base!;
  const chooseChunk = () => choose(conflict.id, conflict.label) === "local" ? local : external;
  if (!base?.branch || !local?.branch || !external?.branch) return chooseChunk()?.raw;
  const left = local.branch;
  const right = external.branch;
  const prior = base.branch;
  const shell = (branch: typeof prior) => [branch.head, branch.tail];
  const selected = jsonEqual(shell(left), shell(right)) || jsonEqual(shell(left), shell(prior)) ? right
    : jsonEqual(shell(right), shell(prior)) ? left : chooseChunk()!.branch!;
  const baseById = new Map(prior.children.map((child) => [child.id, child]));
  const localById = new Map(left.children.map((child) => [child.id, child]));
  const externalById = new Map(right.children.map((child) => [child.id, child]));
  const kept = new Map<string, string>();
  for (const id of new Set([...localById.keys(), ...externalById.keys()])) {
    const merged = mergeChunk(baseById.get(id), localById.get(id), externalById.get(id), choose);
    if (merged !== undefined) kept.set(id, merged);
  }
  const order = mergeOrder([...baseById.keys()], [...localById.keys()], [...externalById.keys()],
    new Set(kept.keys()), () => choose(conflict.id, conflict.label));
  return selected.head + order.map((id) => kept.get(id)).join("") + selected.tail;
}

function viewChangeIds(before: ScreenView | undefined, after: ScreenView | undefined): string[] {
  const sourcePath = (after ?? before)?.sourcePath;
  if (sourcePath === undefined) return [];
  function items(view: ScreenView | undefined): Map<string, unknown> {
    const values = new Map<string, unknown>();
    function walk(node: ScreenNode, itemPath: string[]): void {
      if (node.kind === "item" || node.kind === "group") {
        values.set(externalProjectItemId(sourcePath!, itemPath), [node.objectType, node.properties]);
      }
      node.children.forEach((child) => walk(child, [...itemPath, child.name]));
    }
    if (view) walk(view.root, []);
    return values;
  }
  const base = items(before);
  const latest = items(after);
  return [...new Set([...base.keys(), ...latest.keys()])].filter((id) => !jsonEqual(base.get(id), latest.get(id)));
}

function mergeJson(base: unknown, local: unknown, external: unknown, label: string, choose: () => Choice): unknown {
  if (jsonEqual(local, external) || jsonEqual(base, local)) return external;
  if (jsonEqual(base, external)) return local;
  const prior = asRecord(base);
  const left = asRecord(local);
  const right = asRecord(external);
  if (prior && left && right) {
    return Object.fromEntries([...new Set([...Object.keys(right), ...Object.keys(left)])].map((key) =>
      [key, mergeJson(prior[key], left[key], right[key], label + "." + key, choose)]));
  }
  if ([".contents.screens", ".contents.sources", ".contents.resources", ".drafts"].includes(label) &&
      (base === undefined || Array.isArray(base)) && Array.isArray(local) && Array.isArray(external)) {
    const toMap = (values: unknown[]) => new Map(values.map((value) => {
      const key = label === ".drafts" ? asRecord(value)?.sourcePath : value;
      return [typeof key === "string" ? key : JSON.stringify(value), value];
    }));
    const baseById = toMap(base ?? []);
    const localById = toMap(local);
    const externalById = toMap(external);
    const kept = new Map<string, unknown>();
    for (const key of new Set([...localById.keys(), ...externalById.keys()])) {
      const value = mergeJson(baseById.get(key), localById.get(key), externalById.get(key), "", choose);
      if (value !== undefined) kept.set(key, value);
    }
    const order = mergeOrder([...baseById.keys()], [...localById.keys()], [...externalById.keys()], new Set(kept.keys()), choose);
    return order.map((key) => kept.get(key));
  }
  return choose() === "local" ? local : external;
}

interface ViewEntry { path: string; view: ScreenView }

async function views(files: FileIndex, overlay?: Overlay): Promise<Map<string, ViewEntry>> {
  const manifest = asRecord(readJson(await read(files, projectManifestPath, overlay)));
  const screens = asRecord(manifest?.contents)?.screens;
  const result = new Map<string, ViewEntry>();
  if (!Array.isArray(screens)) return result;
  for (let start = 0; start < screens.length; start += 8) {
    const batch = await Promise.all(screens.slice(start, start + 8).map(async (path: unknown) => {
      if (typeof path !== "string") return undefined;
      const view = readJson(await read(files, path, overlay)) as ScreenView | null;
      return view ? { path, view } : undefined;
    }));
    for (const item of batch) if (item) result.set(projectSourcePrefix + item.view.sourcePath, item);
  }
  return result;
}

async function setJson(files: FileIndex, overlay: Map<string, Bytes | null>, path: string,
  update: (value: Record<string, unknown>) => unknown): Promise<void> {
  const bytes = await read(files, path, overlay);
  const value = asRecord(readJson(bytes));
  if (!value) return;
  const changed = update(value);
  if (!jsonEqual(value, changed)) {
    overlay.set(path, withOriginalEncoding(JSON.stringify(changed, null, 2) + "\n", bytes ?? undefined));
  }
}

async function moveCollidingLocalViews(base: FileIndex, latest: FileIndex, local: Map<string, Bytes | null>,
  localViews: Map<string, ViewEntry>, externalViews: ReadonlyMap<string, ViewEntry>): Promise<void> {
  const incoming = new Map([...externalViews].map(([source, { path }]) => [path.toLowerCase(), source]));
  const occupied = new Set([...base.keys(), ...latest.keys(), ...local.keys()].map((path) => path.toLowerCase()));
  const moved = new Map<string, string>();
  let next = 1;
  for (const [source, view] of localViews) {
    const other = incoming.get(view.path.toLowerCase());
    if (!other || other === source || base.has(view.path) || !local.get(view.path)) continue;
    let target: string;
    do { target = `screens/${String(next++).padStart(4, "0")}.json`; } while (occupied.has(target.toLowerCase()));
    occupied.add(target.toLowerCase());
    moved.set(view.path, target);
    local.set(target, local.get(view.path)!);
    local.delete(view.path);
    localViews.set(source, { ...view, path: target });
  }
  if (!moved.size) return;
  await setJson(base, local, projectManifestPath, (value) => {
    const contents = asRecord(value.contents);
    if (!Array.isArray(contents?.screens)) return value;
    return { ...value, contents: { ...contents,
      screens: contents.screens.map((path: unknown) => typeof path === "string" ? moved.get(path) ?? path : path),
    } };
  });
  await setJson(base, local, projectMetadataPath, (value) => {
    if (!Array.isArray(value.drafts)) return value;
    return { ...value, drafts: value.drafts.map((item: unknown) => {
      const draft = asRecord(item);
      const path = typeof draft?.viewPath === "string" ? moved.get(draft.viewPath) : undefined;
      return path ? { ...draft, viewPath: path } : item;
    }) };
  });
}

async function reproject(sourcePath: string, view: ViewEntry, previous: readonly ScreenView[], files: FileIndex,
  changes: Map<string, Bytes | null>): Promise<void> {
  const stem = sourcePath.slice(0, -screenSuffix.length);
  const merged = (suffix: string) => {
    const requested = stem + suffix;
    const actual = [...changes.keys(), ...files.keys()].find((path) => path.toLowerCase() === requested.toLowerCase());
    return actual === undefined ? Promise.resolve(null) : read(files, actual, changes);
  };
  const [source, text, font, event, trigger] = await Promise.all(suffixes.map(merged));
  if (!source) return;
  const links = faceplateLinks([view.view, ...previous]);
  const projected = projectVciScreen({
    sourcePath: view.view.sourcePath, source: decoder.decode(source),
    resolveFaceplate: (token) => links.get(token),
    companions: {
      ...(text && { textLibrary: decoder.decode(text) }), ...(font && { fontLibrary: decoder.decode(font) }),
      eventModule: Boolean(event), triggerModule: Boolean(trigger),
    },
  });
  const onDisk = await read(files, view.path);
  const previousBytes = await read(files, view.path, changes);
  if (!jsonEqual(projected, readJson(previousBytes))) {
    const bytes = withOriginalEncoding(JSON.stringify(projected) + "\n", previousBytes ?? undefined);
    if (!bytesEqual(bytes, onDisk)) changes.set(view.path, bytes);
    else changes.delete(view.path);
  }
}

function fileChanged(base: FileIndex, latest: FileIndex, path: string): boolean {
  return base.get(path)?.version !== latest.get(path)?.version;
}

/** A historical state can merge cleanly precisely because it predates the conflict.
 * Only retain an inverse within a chosen package if it restores the original local
 * edit on the same objects, without switching the package or changing companions. */
export function preservesReviewedPackages(
  conflicts: readonly Conflict[], choices: ReadonlyMap<string, Choice>, current: readonly ProjectChange[],
  original: readonly ProjectChange[], inverse: readonly ProjectChange[],
): boolean {
  for (const { id, views } of conflicts) {
    if (!views) continue;
    const affected = inverse.filter(({ path }) => screenFile(path)?.toLowerCase() === id.toLowerCase());
    if (!affected.length && !inverse.some(({ path }) => views.includes(path))) continue;
    const restored = affected.find(({ path }) => path === id)?.bytes;
    if (choices.get(id) !== "local" || affected.length !== 1 || !restored) return false;
    const prior = original.find(({ path }) => path === id);
    const edited = current.find(({ path }) => path === id)?.bytes;
    if (!prior || !bytesEqual(prior.bytes, restored) || !edited) return false;
    const from = sourceTree(decoder.decode(edited), id);
    const to = sourceTree(decoder.decode(restored), id);
    if (!from || !to || !jsonEqual(from.structure, to.structure)) return false;
  }
  return true;
}

/** Rebase whole local object edits onto a coherent newer disk snapshot. Choices are scoped to this snapshot pair. */
export async function rebaseProjectChanges(base: ProjectSnapshot, latest: ProjectSnapshot,
  local: readonly ProjectChange[], resolutions: ReadonlyMap<string, Choice> = new Map()): Promise<{
    changes: ProjectChange[];
    conflicts: Conflict[];
    external: string[];
    externalPaths: string[];
  }> {
  if (base.recoveryKey !== latest.recoveryKey) throw new Error("This project refresh belongs to a different project.");
  const before = new Map(base.files.map((file) => [file.path, file]));
  const after = new Map(latest.files.map((file) => [file.path, file]));
  const ours = new Map(local.map(({ path, bytes }) => [path, bytes]));
  const remotePaths = [...new Set([...before.keys(), ...after.keys()])].filter((path) => fileChanged(before, after, path));
  if (!remotePaths.length) return { changes: [...local], conflicts: [], external: [], externalPaths: [] };
  if (ours.size && remotePaths.some((path) => path.startsWith(".editor/baseline/"))) {
    throw new Error("The original TIA baseline changed on disk. Keep the current recovery copy and reopen the project to inspect the new baseline.");
  }

  const context: MergeContext = {
    external: new Set(remotePaths), conflicts: new Map(),
    choose(id, label, views) {
      const choice = resolutions.get(id);
      if (choice) return choice;
      context.conflicts.set(id, { id, label, ...(views && { scope: "package", views }) });
      return "external";
    },
  };
  const changes = new Map<string, Bytes | null>();
  const screenTouched = (path: string) => Boolean(screenFile(path)) || path.startsWith("screens/");
  const screenRelated = [...remotePaths, ...ours.keys()].some(screenTouched);
  const originalViews = screenRelated ? await views(before) : new Map<string, ViewEntry>();
  const externalViews = screenRelated ? await views(after) : new Map<string, ViewEntry>();
  const localViews = screenRelated && ours.size ? await views(before, ours) : originalViews;
  if (screenRelated) await moveCollidingLocalViews(before, after, ours, localViews, externalViews);
  const viewSets = [originalViews, localViews, externalViews];
  const handled = new Set<string>();
  const incomingByLowerPath = new Map(remotePaths.filter((path) => after.has(path)).map((path) => [path.toLowerCase(), path]));
  const screenGroups = new Map<string, Set<string>>();
  // Renaming a draft keeps its view path. Present one decision for the old and new
  // sources, otherwise the two choices could independently replace the same view.
  const originalSources = new Map([...originalViews].map(([source, view]) => [view.path, source]));
  for (const [source, view] of viewSets.flatMap((set) => [...set])) {
    const key = (originalSources.get(view.path) ?? source).toLowerCase();
    const spellings = screenGroups.get(key) ?? new Set<string>();
    spellings.add(source);
    screenGroups.set(key, spellings);
  }

  for (const spellings of screenGroups.values()) {
    const sources = new Set([...spellings].map((path) => path.toLowerCase()));
    const [baseView, ourView, otherView] = viewSets.map((set) => [...spellings].map((path) => set.get(path)).find(Boolean));
    const source = spellings.values().next().value!;
    const inPackage = (path: string) => sources.has(screenFile(path)?.toLowerCase() ?? "") ||
      [baseView, ourView, otherView].some((view) => view?.path === path);
    const localPaths = [...ours.keys()].filter(inPackage);
    const incomingPaths = remotePaths.filter(inPackage);
    if (!incomingPaths.length) continue;
    context.external.add(source);
    for (const id of viewChangeIds(baseView?.view, otherView?.view)) context.external.add(id);
    if (!localPaths.length) continue;
    localPaths.forEach((path) => handled.add(path));
    const sourcePath = source.slice(projectSourcePrefix.length);
    const companionsChanged = (paths: readonly string[]) => paths.some((path) => screenFile(path) && path !== source);
    const changedLocalCompanions = companionsChanged(localPaths);
    const changedExternalCompanions = companionsChanged(incomingPaths);
    const lifecycle = !ourView || !otherView || ourView.path !== otherView.path || spellings.size > 1;
    if (!lifecycle && changedLocalCompanions && changedExternalCompanions &&
        localPaths.length === incomingPaths.length && incomingPaths.every((path) => ours.has(path))) {
      const identical = await Promise.all(incomingPaths.map(async (path) => bytesEqual(ours.get(path)!, await read(after, path))));
      if (identical.every(Boolean) && otherView) {
        await reproject(source, otherView, [], after, changes);
        continue;
      }
    }
    const packageConflict = () => context.choose(source, `${sourcePath} · screen and associated files`,
      [...new Set([baseView, ourView, otherView].flatMap((view) => view ? [view.path] : []))]);
    let mergeFailed = lifecycle || changedLocalCompanions && changedExternalCompanions ||
      changedLocalCompanions && !localPaths.includes(source) || changedExternalCompanions && !incomingPaths.includes(source);

    if (!mergeFailed && localPaths.includes(source) && incomingPaths.includes(source)) {
      const [old, left, right] = await Promise.all([read(before, source), read(before, source, ours), read(after, source)]);
      if (!bytesEqual(left, right) && !bytesEqual(old, left)) {
        const [priorTree, leftTree, rightTree] = [old, left, right].map((bytes) =>
          bytes && sourceTree(decoder.decode(bytes), source));
        const localStructure = !jsonEqual(priorTree?.structure, leftTree?.structure);
        const diskStructure = !jsonEqual(priorTree?.structure, rightTree?.structure);
        // Paths identify stable objects. Two different structural edits can remove the same
        // path and add different ones. Combining those additions would duplicate one object.
        // A module may refer to a removed or renamed object even when the YAML edits are disjoint.
        if (!priorTree || !leftTree || !rightTree || localStructure && (diskStructure || changedExternalCompanions) ||
            diskStructure && changedLocalCompanions) mergeFailed = true;
        else {
          const collisions = new Map<string, string>();
          const merged = mergeChunk(priorTree.root, leftTree.root, rightTree.root, (id, label) => {
            collisions.set(id, label);
            return resolutions.get(id) ?? "external";
          });
          const needsPackage = localStructure || diskStructure || changedLocalCompanions || changedExternalCompanions;
          if (collisions.size > 0 && needsPackage || merged === undefined || !sourceTree(merged, source)) {
            mergeFailed = true;
          } else {
            for (const [id, label] of collisions) context.choose(id, label);
            const bytes = withOriginalEncoding(merged, right ?? undefined);
            if (!bytesEqual(bytes, right)) changes.set(source, bytes);
          }
        }
      }
    } else if (!mergeFailed && ours.has(source)) {
      changes.set(source, ours.get(source)!);
    }

    if (mergeFailed) {
      const choice = packageConflict();
      if (choice === "local") {
        for (const path of new Set([...localPaths, ...incomingPaths])) {
          const bytes = await read(before, path, ours);
          if (!bytesEqual(bytes, await read(after, path))) changes.set(path, bytes);
        }
      }
      // A writer may have updated only the engineering files. Never trust a cached view
      // after a package decision or borrow faceplate links from the discarded version.
      const selected = choice === "local" ? ourView : otherView;
      if (selected && resolutions.has(source)) {
        await reproject(projectSourcePrefix + selected.view.sourcePath, selected, [], after, changes);
      }
      continue;
    }
    for (const path of localPaths) {
      if (path === source || path === ourView?.path) continue;
      const bytes = ours.get(path)!;
      if (!bytesEqual(bytes, await read(after, path))) changes.set(path, bytes);
    }
    if (ourView && (localPaths.includes(source) || localPaths.some((path) => changes.has(path)))) {
      await reproject(source, otherView ?? ourView, [ourView.view], after, changes);
    }
  }

  for (const [path, bytes] of ours) {
    if (handled.has(path)) continue;
    const sameName = incomingByLowerPath.get(path.toLowerCase());
    if (sameName && sameName !== path && bytes !== null && !before.has(path)) {
      if (context.choose(path, `${path} · same file name as ${sameName}`) === "local") {
        changes.set(sameName, null);
        changes.set(path, bytes);
      }
      continue;
    }
    if (!fileChanged(before, after, path)) {
      changes.set(path, bytes);
      continue;
    }
    const external = await read(after, path);
    if (bytesEqual(bytes, external)) continue;
    if (path === projectManifestPath || path === projectMetadataPath) {
      const prior = await read(before, path);
      const right = readJson(external);
      const merged = mergeJson(readJson(prior), readJson(bytes), right, "", () => context.choose(path, path));
      if (!jsonEqual(merged, right)) changes.set(path, merged == null ? null :
        withOriginalEncoding(JSON.stringify(merged, null, 2) + "\n", external ?? undefined));
    } else if (context.choose(path, path) === "local") changes.set(path, bytes);
  }

  if (changes.size || ours.size && context.conflicts.size === 0) {
    const exists = (path: string) => changes.has(path) ? changes.get(path) !== null : after.has(path);
    const manifests = await Promise.all([read(before, projectManifestPath, ours), read(after, projectManifestPath)]);
    const inventories = manifests.map((bytes) => asRecord(asRecord(readJson(bytes))?.contents));
    await setJson(after, changes, projectManifestPath, (value) => {
      const current = asRecord(value.contents);
      if (!current) return value;
      const contents = { ...current };
      for (const key of ["screens", "sources", "resources"]) {
        const declared = [contents[key], ...inventories.map((inventory) => inventory?.[key])].map(asArray);
        if (!declared.some((value) => value !== undefined)) continue;
        const paths = declared.flatMap((field) => field ?? []);
        contents[key] = [...new Set(paths.filter((path): path is string => typeof path === "string" && exists(path)))];
      }
      return { ...value, contents };
    });
    const metadatas = await Promise.all([read(after, projectMetadataPath), read(before, projectMetadataPath, ours)]);
    const draftEntries = metadatas.flatMap((bytes) => asArray(asRecord(readJson(bytes))?.drafts) ?? []);
    await setJson(after, changes, projectMetadataPath, (value) => {
      const drafts = asArray(value.drafts);
      if (!drafts) return value;
      const kept = new Map<string, Record<string, unknown>>();
      for (const candidate of [...draftEntries, ...drafts]) {
        const draft = asRecord(candidate);
        if (typeof draft?.sourcePath !== "string" || typeof draft.viewPath !== "string" ||
            !exists(projectSourcePrefix + draft.sourcePath) || !exists(draft.viewPath)) continue;
        kept.set(draft.sourcePath, draft);
      }
      return { ...value, drafts: [...kept.values()] };
    });
  }

  for (const [path, bytes] of changes) if (bytesEqual(bytes, await read(after, path))) changes.delete(path);
  return {
    changes: [...changes].map(([path, bytes]) => ({ path, bytes })),
    conflicts: [...context.conflicts.values()], external: [...context.external], externalPaths: remotePaths,
  };
}
