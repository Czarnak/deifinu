import type { GraphicsIndexEntry } from "../generated/types";
import { validResourceReference } from "./importDiagnostics";

/** Match only exact, unambiguous graphics references with a retained image. */
export function capturedProjectGraphics(
  entries: readonly GraphicsIndexEntry[],
  hasFile: (path: string) => boolean,
): ReadonlyMap<string, string> {
  const graphics = new Map<string, string>();
  const conflicts = new Set<string>();
  for (const { name, file } of entries) {
    if (name === null) continue;
    const reference = `GraphicCollection.${name}`;
    if (!validResourceReference("Graphic", reference)) continue;
    const prior = graphics.get(reference);
    if (prior !== undefined && prior !== file) conflicts.add(reference);
    graphics.set(reference, file);
  }
  return new Map([...graphics].filter(([reference, file]) => !conflicts.has(reference) && hasFile(file))
    .sort(([left], [right]) => left.localeCompare(right)));
}
