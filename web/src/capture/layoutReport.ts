import type { ViewIssue, ViewScene } from "../render/view/scene";

interface Bounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

interface ObjectRef {
  id: string;
  name: string;
  layer: string | null;
}

interface LayoutObject extends ObjectRef {
  parentId: string | null;
  bounds: Bounds;
}

type LayoutIssue =
  | { code: "overlap"; objects: [ObjectRef, ObjectRef]; overlap: Bounds }
  | { code: "outside_screen"; object: ObjectRef; bounds: Bounds; viewport: Bounds }
  | { code: "text_overflow"; object: ObjectRef; horizontal: boolean; vertical: boolean };

const epsilon = 0.5;
const maximumOverlapPairs = 250_000;
const maximumReportedOverlaps = 1_000;
const itemSelector = "[data-render-item][data-render-visible=true]";

/** Report geometry in root-screen CSS pixels. Overlaps are axis-aligned bounds of visible siblings. */
export function measureLayout(
  root: HTMLElement,
  scene: ViewScene,
  language: string,
  imageIssues: readonly ViewIssue[],
) {
  const { name, sourcePath, width, height } = scene.screen;
  const rootBounds = root.getBoundingClientRect();
  const viewport = relativeBounds(rootBounds, rootBounds);
  const layers = new Map(scene.layers.map((layer) => [layer.id, layer.name]));
  const objects: LayoutObject[] = [];
  const issues: LayoutIssue[] = [];
  const viewports = new Map<Element, Bounds>();
  for (const element of root.querySelectorAll<HTMLElement>(itemSelector)) {
    const id = element.dataset.renderItem;
    const node = id === undefined ? undefined : scene.byId.get(id);
    if (!node || node.item.kind === "group") continue;
    const object = { id: node.id, name: node.item.name, layer: layers.get(node.layerId ?? "") ?? null };
    const bounds = relativeBounds(element.getBoundingClientRect(), rootBounds);
    const embed = element.closest("[data-render-embed]");
    let limit = viewport;
    if (embed) {
      const owner = embed.parentElement ?? embed;
      limit = viewports.get(owner) ?? relativeBounds(owner.getBoundingClientRect(), rootBounds);
      viewports.set(owner, limit);
    }
    if (outside(bounds, limit)) {
      issues.push({ code: "outside_screen", object, bounds, viewport: limit });
    }

    // Include only the portion inside the screen or window in overlap checks.
    const visible = intersect(bounds, intersect(viewport, limit));
    if (visible.right - visible.left > epsilon && visible.bottom - visible.top > epsilon) {
      objects.push({ ...object, parentId: node.parentId, bounds: visible });
    }

    for (const text of element.querySelectorAll<HTMLElement>(".render-text__value, .render-io-input input")) {
      if (text.closest("[data-render-item]") !== element || !text.getClientRects().length) continue;
      const container = text.parentElement!;
      const horizontal = text.scrollWidth > text.clientWidth || container.scrollWidth > container.clientWidth;
      const vertical = text.scrollHeight > text.clientHeight || container.scrollHeight > container.clientHeight;
      if (horizontal || vertical) issues.push({ code: "text_overflow", object, horizontal, vertical });
    }
  }

  const overlaps = findOverlaps(objects);
  return {
    version: 1,
    screen: { name, sourcePath, width, height },
    language,
    issues: [...issues, ...overlaps.issues],
    overlapsTruncated: overlaps.truncated,
    renderIssues: [...scene.issues, ...imageIssues],
  };
}

export function findOverlaps(objects: readonly LayoutObject[]) {
  const siblings = new Map<string | null, LayoutObject[]>();
  for (const object of objects) {
    const group = siblings.get(object.parentId);
    if (group) group.push(object);
    else siblings.set(object.parentId, [object]);
  }
  const issues: LayoutIssue[] = [];
  let compared = 0;
  for (const group of siblings.values()) {
    group.sort((a, b) => a.bounds.left - b.bounds.left);
    for (const [index, first] of group.entries()) {
      for (let nextIndex = index + 1; nextIndex < group.length; nextIndex++) {
        const second = group[nextIndex]!;
        if (second.bounds.left >= first.bounds.right - epsilon) break;
        if (++compared > maximumOverlapPairs || issues.length >= maximumReportedOverlaps) {
          return { issues, truncated: true };
        }
        const overlap = intersect(first.bounds, second.bounds);
        if (overlap.right - overlap.left > epsilon && overlap.bottom - overlap.top > epsilon) {
          issues.push({ code: "overlap", objects: [describe(first), describe(second)], overlap });
        }
      }
    }
  }
  return { issues, truncated: false };
}

function describe({ id, name, layer }: LayoutObject): ObjectRef {
  return { id, name, layer };
}

function relativeBounds(rect: DOMRect, origin: DOMRect): Bounds {
  return {
    left: rect.left - origin.left,
    top: rect.top - origin.top,
    right: rect.right - origin.left,
    bottom: rect.bottom - origin.top,
  };
}

function intersect(a: Bounds, b: Bounds): Bounds {
  return {
    left: Math.max(a.left, b.left),
    top: Math.max(a.top, b.top),
    right: Math.min(a.right, b.right),
    bottom: Math.min(a.bottom, b.bottom),
  };
}

function outside(item: Bounds, viewport: Bounds): boolean {
  return item.left < viewport.left - epsilon || item.top < viewport.top - epsilon ||
    item.right > viewport.right + epsilon || item.bottom > viewport.bottom + epsilon;
}
