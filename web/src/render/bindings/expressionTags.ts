import { record, stringValue } from "./tagValues";

interface ParentTag {
  objectId: string;
  path: string;
  array: boolean;
}

export function expressionPropertyName(reference: string): string | undefined {
  return /^@p<\d+\.([^<>@]+)>@$/i.exec(reference)?.[1];
}

/**
 * Compiled faceplate conditions use a local system ID and address tags by object ID,
 * optionally with a member element ID. Display names only exist in the local tag tree.
 */
export function createExpressionTagResolver(localTags: readonly unknown[]): (reference: string) => string | undefined {
  const paths = new Map<string, string | undefined>();
  const index = (raw: unknown, parent?: ParentTag): void => {
    const tag = record(raw);
    if (!tag) return;
    const name = stringValue(tag.name);
    const objectId = parent?.objectId ?? numericId(tag.objectId);
    if (!name || objectId === undefined) return;

    const member = name.replace(/^\./, "");
    const path = !parent ? name
      : parent.array && /^\d+$/.test(member) ? `${parent.path}[${member}]` : `${parent.path}.${member}`;
    const elementId = parent && numericId(tag.elementId);
    const address = !parent ? objectId : elementId === undefined ? undefined : `${objectId}.${elementId}`;
    if (address !== undefined) paths.set(address, paths.has(address) ? undefined : path);

    const array = /array$/i.test(stringValue(tag.dataType) ?? "");
    const children = Array.isArray(tag.member) ? tag.member : tag.member == null ? [] : [tag.member];
    for (const child of children) index(child, { objectId, path, array });
  };
  for (const tag of localTags) index(tag);

  return (reference) => {
    if (!reference.startsWith("@") || !reference.endsWith(">@")) return reference;
    const address = /^@t<4294967295::(\d+)(?:\.(\d+))?>@$/i.exec(reference);
    if (!address) return undefined;
    const objectId = address[1]!.replace(/^0+(?=\d)/, "");
    const elementId = numericId(address[2]);
    return paths.get(elementId === undefined ? objectId : `${objectId}.${elementId}`);
  };
}

function numericId(value: unknown): string | undefined {
  const text = typeof value === "number" ? String(value) : stringValue(value);
  return text && /^\d+$/.test(text) ? text.replace(/^0+(?=\d)/, "") : undefined;
}
