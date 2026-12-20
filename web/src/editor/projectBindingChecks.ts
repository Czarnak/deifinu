import type { OpenedBundle } from "../bundle";
import type { ScreenView } from "../generated/types";
import type { FaceplateInterfaceBinding } from "./faceplateInterfaceEdits";
import {
  canUseProjectBindingList, canUseProjectBindingTag, findProjectBindingTag, projectBindingBitCount, projectBindingLists, projectBindingRangeInput,
  projectBindingTags,
} from "./projectBindingInventory";
import { faceplateInterfacePorts, interfaceDataType, projectFaceplateChoices, type CapturedFaceplateChoice } from "./projectFaceplates";
import type { ScreenEditOperation } from "./screenEdits";

type CapturedFaceplates = ReadonlyMap<string, CapturedFaceplateChoice>;

export function bindingFaceplates(
  bundle: OpenedBundle | undefined,
  screen: ScreenView,
  operations: readonly ScreenEditOperation[],
): CapturedFaceplates {
  const faces = new Map((bundle ? projectFaceplateChoices(bundle) : []).map((choice) => [choice.token, choice]));
  const tags = bundle ? projectBindingTags(bundle, screen.sourcePath) : [];
  for (const operation of operations) {
    if (operation.op === "addItem" && operation.type === "HmiFaceplateContainer") {
      const token = operation.set?.ContainedType;
      if (typeof token !== "string" || !faces.has(token)) {
        throw new Error("Choose a uniquely captured faceplate type from the project.");
      }
    }
    if (operation.op !== "setItemBinding") continue;
    const binding = operation.binding;
    const tag = findProjectBindingTag(tags, binding.tag);
    if (!tag || !canUseProjectBindingTag(tag, binding.kind, operation.property)) {
      throw new Error(`The destination has no compatible captured tag named '${binding.tag}'.`);
    }
    if (binding.kind === "range" && binding.inputType === "DInt" && projectBindingRangeInput(tag) !== "DInt") {
      throw new Error(`Choose the range input type measured for '${tag.name}'.`);
    }
    if (binding.kind === "bit" && binding.bit >= projectBindingBitCount(tag)) {
      throw new Error(`Bit ${String(binding.bit)} is outside '${tag.name}'.`);
    }
    if (binding.kind === "textList" || binding.kind === "graphicList") {
      const list = bundle && projectBindingLists(bundle, binding.kind).find(({ reference }) => reference === binding.list);
      if (!list) {
        throw new Error(`The destination has no captured ${binding.kind === "textList" ? "text" : "graphic"} list '${binding.list}'.`);
      }
      if (!canUseProjectBindingList(tag, list.mode)) {
        throw new Error(`Choose a compatible captured tag for '${list.name}'.`);
      }
    }
  }
  return faces;
}

export function checkFaceplateAssignments(
  bundle: OpenedBundle | undefined,
  screen: ScreenView,
  faces: CapturedFaceplates,
  bindings: readonly FaceplateInterfaceBinding[],
): void {
  if (!bindings.length) return;
  const tags = bundle ? projectBindingTags(bundle, screen.sourcePath) : [];
  for (const binding of bindings) {
    const faceplate = faces.get(binding.faceplateType);
    const port = faceplate && faceplateInterfacePorts(faceplate).find(({ name }) => name === binding.interfaceName);
    if (!port || port.kind !== binding.bindingKind || (port.kind === "simple" && port.dataType !== binding.dataType)) {
      throw new Error(`'${binding.interfaceName}' is not a compatible captured interface on '${binding.faceplateType}'.`);
    }
    if (binding.tag) {
      const tag = findProjectBindingTag(tags, binding.tag);
      if (!tag || tag.structured || interfaceDataType(tag.dataType).toLowerCase() !== port.dataType.toLowerCase()) {
        throw new Error(`Choose a captured ${port.dataType} tag for '${binding.interfaceName}'.`);
      }
    }
  }
}
