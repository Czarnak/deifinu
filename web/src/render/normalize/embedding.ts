import type { RenderProperties } from "./properties";
import type { RenderItem } from "./types";
import { enumParser, stringValue } from "./values";

type Adaption = "None" | "WindowToScreen" | "ScreenToWindow";

// Siemens WinCC Unified V21 defines the same modes for screen windows and faceplate containers.
const adaptionMode = enumParser<Adaption>([
  [0, "None", "None"],
  [1, "WindowToScreen", "WindowToScreen"],
  [2, "ScreenToWindow", "ScreenToWindow"],
]);

function adaption(props: RenderProperties): Adaption {
  const mode = props.take("Adaption", adaptionMode, "ScreenToWindow");
  if (mode !== "ScreenToWindow") {
    props.diagnostics.push({
      code: "adaption-preview", property: "Adaption",
      message: `The static viewer uses its fit or stretch setting in place of ${mode}.`,
    });
  }
  return mode;
}

export function normalizeWindow(props: RenderProperties): NonNullable<RenderItem["window"]> {
  return { screenName: props.take("Screen", stringValue, ""), adaption: adaption(props) };
}

export function normalizeContainer(
  props: RenderProperties, template: NonNullable<RenderItem["faceplate"]>,
): NonNullable<RenderItem["faceplate"]> {
  const type = props.take("ContainedType", stringValue, template.type, props.raw.ContainedType ?? template.type);
  const reference = {
    type, adaption: adaption(props), interface: template.interface,
    ...(template.interfaceLinks && type === template.type && { interfaceLinks: template.interfaceLinks }),
  };
  if (type !== template.type && template.definitionPath) {
    props.diagnostics.push({
      code: "faceplate-reference-changed", property: "ContainedType",
      message: "The linked faceplate type differs from the definition embedded for this container.",
    });
    return reference;
  }
  return template.definitionPath ? { ...reference, definitionPath: template.definitionPath } : reference;
}
