import { record, stringValue, tagMemberPath } from "./tagValues";

const localSystemId = "4294967295";
const rootElementId = "1";

interface ParentTag {
  objectId: string;
  path: string;
  dataType: string;
}

export interface ExpressionTagResolver {
  (reference: string): string | undefined;
  resolveCompiledTagId(reference: unknown): string | undefined;
}

export function expressionPropertyName(reference: string): string | undefined {
  return /^@p<\d+\.([^<>@]+)>@$/i.exec(reference)?.[1];
}

/**
 * Compiled faceplate conditions use a local system ID and address tags by object ID,
 * optionally with a member element ID. Display names only exist in the local tag tree.
 */
export function createExpressionTagResolver(localTags: readonly unknown[]): ExpressionTagResolver {
  const paths = new Map<string, string | undefined>();
  const index = (raw: unknown, parent?: ParentTag): void => {
    const tag = record(raw);
    if (!tag) return;
    const name = stringValue(tag.name);
    const objectId = parent?.objectId ?? numericId(tag.objectId);
    if (!name || objectId === undefined) return;

    const path = parent ? tagMemberPath(parent.path, parent.dataType, name) : name;
    const elementId = parent && numericId(tag.elementId);
    const address = !parent ? objectId : elementId === undefined ? undefined : `${objectId}.${elementId}`;
    if (address !== undefined) paths.set(address, paths.has(address) ? undefined : path);

    const dataType = stringValue(tag.dataType) ?? "";
    const children = Array.isArray(tag.member) ? tag.member : tag.member == null ? [] : [tag.member];
    for (const child of children) index(child, { objectId, path, dataType });
  };
  for (const tag of localTags) index(tag);

  const resolve = (reference: string): string | undefined => {
    if (!reference.startsWith("@") || !reference.endsWith(">@")) return reference;
    const address = /^@t<(\d+)::(\d+)(?:\.(\d+))?>@$/i.exec(reference);
    if (!address || numericId(address[1]) !== localSystemId) return undefined;
    return find(numericId(address[2]), numericId(address[3]));
  };
  function find(objectId: string | undefined, elementId: string | undefined): string | undefined {
    if (objectId === undefined) return undefined;
    return paths.get(elementId === undefined ? objectId : `${objectId}.${elementId}`);
  }
  return Object.assign(resolve, {
    resolveCompiledTagId(reference: unknown): string | undefined {
      const id = record(reference);
      if (numericId(id?.systemId) !== localSystemId) return undefined;
      const elementId = numericId(id?.elementId);
      if (elementId === undefined) return undefined;
      // TagDynamic records use element 1 for the root; expression tokens omit the element.
      return find(numericId(id?.objectId), elementId === rootElementId ? undefined : elementId);
    },
  });
}

function numericId(value: unknown): string | undefined {
  const text = typeof value === "number" ? String(value) : stringValue(value);
  return text && /^\d+$/.test(text) ? text.replace(/^0+(?=\d)/, "") : undefined;
}
