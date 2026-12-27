import type { BundleEntry, BundleFaceplate, OpenedBundle } from "../bundle";
import type { Bundle, FaceplateRef } from "../generated/types";
import { booleanValue, record } from "../render/normalize/values";
import type { RegistryFaceplatePackage } from "../transport/faceplateRegistry";
import type { ProjectChange } from "./projectFiles";

export interface CapturedFaceplateChoice {
  token: string;
  label: string;
  definition: BundleFaceplate["definition"];
  path: string;
  contentHash: string;
  width: number;
  height: number;
}

export interface InterfacePort {
  name: string;
  kind: "tag" | "simple";
  dataType: string;
  defaultValue?: unknown;
}

function dimension(raw: unknown, fallback: number): number {
  const value = typeof raw === "number" || typeof raw === "string" ? Number(raw) : NaN;
  return Number.isInteger(value) && value > 0 && value <= 2_147_483_647 ? value : fallback;
}

export function projectFaceplateChoices(bundle: OpenedBundle): CapturedFaceplateChoice[] {
  const candidates = new Map<string, CapturedFaceplateChoice>();
  const seen = new Set<string>();
  for (const { reference, definition } of bundle.faceplates.values()) {
    const token = reference.containedType;
    if (!token) continue;
    if (seen.has(token)) {
      candidates.delete(token);
      continue;
    }
    seen.add(token);
    if (token !== definition.compiledName || !reference.contentHash ||
        reference.type !== definition.type || reference.version !== definition.version ||
        token !== `${definition.type}_V_${definition.version.replaceAll(".", "_")}`) continue;
    candidates.set(token, {
      token, label: `${definition.type} ${definition.version}`, definition,
      path: reference.path, contentHash: reference.contentHash,
      width: dimension(definition.faceplate?.properties?.Width, 160),
      height: dimension(definition.faceplate?.properties?.Height, 100),
    });
  }
  return [...candidates.values()].sort((left, right) => left.label.localeCompare(right.label));
}

export function interfaceDataType(raw: unknown): string {
  return typeof raw === "string" ? raw.split(",")[0]!.trim().replace(/^ChromDataType_/iu, "") : "";
}

export function faceplateInterfacePorts(choice: CapturedFaceplateChoice): InterfacePort[] {
  const entries = choice.definition.interface ?? [];
  const names = entries.map(({ name }) => name);
  return entries.flatMap((entry): InterfacePort[] => {
    const info = record(entry);
    const name = entry.name;
    if (!name || !info || booleanValue(info.isArray) || names.filter((other) => other === name).length !== 1) return [];
    if (info.$type === "VCS20FaceplateTagProperty" && info.tagPropertyType === "SimpleTag") {
      const type = interfaceDataType(info.tagType);
      return type ? [{ name, kind: "tag", dataType: type }] : [];
    }
    if (info.$type === "VCS20FaceplateProperty") {
      const type = interfaceDataType(info.typeSpecifier ?? entry.dataType);
      if (type === "Bool" || type === "Int" || type === "Color") {
        return [{ name, kind: "simple", dataType: type, defaultValue: info.defaultValue }];
      }
    }
    return [];
  });
}

function decodeBase64(encoded: string): Uint8Array<ArrayBuffer> {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function nextFaceplateIndex(entries: readonly BundleEntry[], refs: readonly FaceplateRef[]): number {
  let highest = 0;
  const recordIndex = (path: string): void => {
    const match = /^faceplates\/([0-9]+)\//i.exec(path);
    if (match) highest = Math.max(highest, Number(match[1]));
  };
  for (const entry of entries) recordIndex(entry.path);
  for (const ref of refs) recordIndex(ref.path);
  return highest + 1;
}

export interface EmbeddedRegistryFaceplateResult {
  changes: ProjectChange[];
  token: string;
  width: number;
  height: number;
}

/** Package a resolved faceplate (and any nested descendants) from the active registry into an editable project. */
export async function planEmbedRegistryFaceplate(
  entries: readonly BundleEntry[],
  pkg: RegistryFaceplatePackage,
): Promise<EmbeddedRegistryFaceplateResult> {
  const textEncoder = new TextEncoder();
  const textDecoder = new TextDecoder("utf-8", { fatal: true });
  const manifestEntry = entries.find(({ path }) => path === "bundle.json");
  if (!manifestEntry) throw new Error("The project manifest is missing.");
  const manifest = JSON.parse(await manifestEntry.read()) as Bundle;
  const existingRefs = [...manifest.contents.faceplates];
  const byHash = new Map<string, FaceplateRef>();
  const byToken = new Map<string, FaceplateRef>();
  for (const ref of existingRefs) {
    if (ref.contentHash) byHash.set(ref.contentHash.toLowerCase(), ref);
    if (ref.containedType) byToken.set(ref.containedType, ref);
  }

  const rootEntry = pkg.entries.find((entry) =>
    entry.contentHash.toLowerCase() === pkg.root.contentHash.toLowerCase()) ?? pkg.entries[0];
  if (!rootEntry) throw new Error("The registry package is empty.");

  let nextIndex = nextFaceplateIndex(entries, existingRefs);
  const changes: ProjectChange[] = [];
  const pathByHash = new Map<string, string>();
  const pendingRefs = new Map<string, FaceplateRef>();
  let added = false;

  for (const entry of pkg.entries) {
    const hashKey = entry.contentHash.toLowerCase();
    const existingByHash = byHash.get(hashKey);
    if (existingByHash) {
      pathByHash.set(hashKey, existingByHash.path);
      continue;
    }
    const conflicting = byToken.get(entry.containedType);
    if (conflicting && conflicting.contentHash?.toLowerCase() !== hashKey) {
      throw new Error(`The project already embeds a different version of '${entry.containedType}'.`);
    }

    const folder = `faceplates/${String(nextIndex++).padStart(4, "0")}/${entry.contentHash}`;
    const definitionPath = `${folder}/definition.json`;
    const graphicPaths: string[] = [];
    for (const file of entry.files) {
      const targetPath = `${folder}/${file.relativePath}`;
      changes.push({ path: targetPath, bytes: decodeBase64(file.base64) });
      if (file.relativePath.startsWith("graphics/")) graphicPaths.push(targetPath);
    }

    const ref: FaceplateRef = {
      type: entry.type,
      version: entry.version,
      containedType: entry.containedType,
      contentHash: entry.contentHash,
      ...(entry.versionGuid && { versionGuid: entry.versionGuid }),
      path: definitionPath,
      files: graphicPaths,
    };
    pathByHash.set(hashKey, definitionPath);
    pendingRefs.set(hashKey, ref);
    existingRefs.push(ref);
    byHash.set(hashKey, ref);
    byToken.set(entry.containedType, ref);
    added = true;
  }

  let hasChildren = false;
  for (const entry of pkg.entries) {
    const ref = pendingRefs.get(entry.contentHash.toLowerCase());
    if (!ref || !entry.children.length) continue;
    hasChildren = true;
    const links = entry.children.map((child) => {
      const childPath = pathByHash.get(child.contentHash.toLowerCase());
      if (!childPath) throw new Error(`Nested faceplate '${child.containedType}' is missing from the registry package.`);
      return {
        itemId: child.itemId,
        type: child.type,
        version: child.version,
        containedType: child.containedType,
        contentHash: child.contentHash,
        path: childPath,
      };
    });
    if (links.length) ref.children = [links[0]!, ...links.slice(1)];
  }

  if (added) {
    const nextManifest: Bundle = {
      ...manifest,
      registry: manifest.registry ?? pkg.registryName,
      contents: { ...manifest.contents, faceplates: existingRefs },
    };
    if (hasChildren && nextManifest.schemaVersion !== "0.6") {
      nextManifest.schemaVersion = "0.6";
      nextManifest.producer = nextManifest.producer ?? { name: "Deifinu", version: "0.1.0" };
    }
    changes.push({ path: "bundle.json", bytes: textEncoder.encode(JSON.stringify(nextManifest, null, 2) + "\n") });
  }

  let width = 160;
  let height = 100;
  const rootDefFile = rootEntry.files.find((file) => file.relativePath === "definition.json");
  if (rootDefFile) {
    const def = JSON.parse(textDecoder.decode(decodeBase64(rootDefFile.base64))) as BundleFaceplate["definition"];
    width = dimension(def.faceplate?.properties?.Width, 160);
    height = dimension(def.faceplate?.properties?.Height, 100);
  }

  return { changes, token: pkg.root.containedType, width, height };
}
