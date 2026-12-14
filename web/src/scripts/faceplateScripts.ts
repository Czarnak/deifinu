import type {
  CompiledFaceplateElement,
  CompiledFaceplateEvent,
  FaceplateDefinition,
} from "../generated/types";

interface FaceplateScriptElement {
  readonly element: CompiledFaceplateElement;
  /** null identifies the faceplate root; numbers retain positions in screenItems. */
  readonly index: number | null;
  readonly events: readonly CompiledFaceplateEvent[];
}

function list<T>(value: T | T[] | undefined): readonly T[] {
  return value === undefined ? [] : Array.isArray(value) ? value : [value];
}

/** Supplies one form for the decoded collections while leaving the raw capture untouched. */
export function normalizeFaceplateScripts(definition: FaceplateDefinition) {
  const modules = (definition.scriptModules ?? []).map((module) => ({
    ...module,
    scripts: list(module.scripts),
  }));
  const elements: FaceplateScriptElement[] = [];

  function collect(element: CompiledFaceplateElement, index: number | null) {
    const events = list(element.events);
    if (events.length > 0 || element.dynamics !== undefined) elements.push({ element, index, events });
  }

  if (definition.faceplate) collect(definition.faceplate, null);
  definition.screenItems?.forEach(collect);
  return { modules, elements };
}
