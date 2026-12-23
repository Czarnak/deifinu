import type { OpenedBundle } from "../bundle";
import type { FaceplateResolution, ScreenNode } from "../generated/types";
import { readInterfaceEvents, type InterfaceEvent } from "../scripts/faceplateEvents";
import { projectFaceplateChoices, type CapturedFaceplateChoice } from "./projectFaceplates";

export type InterfaceEventResolver = (token: string, event: string) => string | undefined;

function signature(event: InterfaceEvent) {
  return ["item", ...event.params.map(param => param.name)].join(", ");
}

function matches(choice: CapturedFaceplateChoice, link?: FaceplateResolution | null) {
  return !link || (link.status === "resolved" && link.path === choice.path &&
    link.contentHash?.toLowerCase() === choice.contentHash.toLowerCase());
}

export function faceplateEvents(bundle: OpenedBundle, token: string | null | undefined, link?: FaceplateResolution | null) {
  if (!token) return [];
  const choice = projectFaceplateChoices(bundle).find(face => face.token === token);
  if (!choice || !matches(choice, link)) return [];
  return readInterfaceEvents(choice.definition.interfaceEvents)
    .map(event => ({ ...event, parameters: signature(event), contentHash: choice.contentHash }));
}

/** Project metadata is supplied by the host, never by a user edit operation. */
export function interfaceEventResolver(declarations: ReadonlyMap<string, unknown>): InterfaceEventResolver {
  const cache = new Map<string, readonly InterfaceEvent[]>();
  return (token, event) => {
    if (!cache.has(token)) cache.set(token, readInterfaceEvents(declarations.get(token)));
    const declaration = cache.get(token)?.find(candidate => candidate.name === event);
    return declaration && signature(declaration);
  };
}

export function projectEventResolver(choices: ReadonlyMap<string, CapturedFaceplateChoice>, root: ScreenNode) {
  const declarations = new Map([...choices].map(([token, choice]) => [token, choice.definition.interfaceEvents]));
  function checkLink(node: ScreenNode) {
    const choice = node.faceplateType && choices.get(node.faceplateType);
    if (choice && !matches(choice, node.faceplate)) declarations.delete(choice.token);
    node.children.forEach(checkLink);
  }
  checkLink(root);
  return interfaceEventResolver(declarations);
}
