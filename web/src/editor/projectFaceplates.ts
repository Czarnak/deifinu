import type { BundleFaceplate, OpenedBundle } from "../bundle";
import { booleanValue, record } from "../render/normalize/values";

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
