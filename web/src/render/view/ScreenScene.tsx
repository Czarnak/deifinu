import {
  createContext, memo, useContext, useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type MouseEvent as ReactMouseEvent, type ReactNode,
} from "react";
import { pendingSpaceTaps } from "../../spaceGesture";
import { getItemDescription } from "../../editor/catalogue";
import type { TagRef, WriteResult } from "../bindings/tagStore";
import type { RenderBox, RenderImage, RenderItem, RenderScreen } from "../normalize";
import { localizedValue, numberValue } from "../normalize/values";
import { BasicControls } from "./BasicControls";
import { formatIoOutput, parseIoInput } from "./formatIo";
import {
  acceptsOperatorFocus, acceptsOperatorPoint, guardOperatorInput, operatorCenter, syncOperatorFocus,
} from "./operatorBoundary";
import type { ViewIssue, ViewNode, ViewScene } from "./scene";
import { scriptNodeOperable, viewIssueText } from "./scene";
import { ScreenShape } from "./shapes";
import { useImages, type Images } from "./useImages";
import "./screenScene.css";

const Language = createContext("");
const ImageUrls = createContext<Images>(new Map());

type Interaction = {
  selectItem?: (id: string) => void;
  selection: string | null;
  selectedPath: ReadonlySet<string>;
  showHidden: boolean;
  highlightFallbacks: boolean;
  stretchEmbeds: boolean;
  onWriteTag?: WriteTag;
  onScriptEvent?: DispatchScriptEvent;
  isScriptFocusTarget?: (node: ViewNode, purpose?: "navigation" | "keyboard") => boolean;
  renderScriptBadge?: (node: ViewNode) => ReactNode;
};

type WriteTag = (ref: TagRef, value: string) => WriteResult & { changed?: boolean };
type PointerArgs = readonly [x: number, y: number, modifiers: number, trigger: number];
export type ScriptSceneEvent =
  | { name: "Down" | "Up" | "Tapped" | "ContextTapped"; args: PointerArgs }
  | { name: "KeyDown" | "KeyUp"; args: readonly [keyCode: number, modifiers: number] }
  | { name: "Activated" | "Deactivated" | "AlarmStateTapped"; args: readonly [] }
  | { name: "GestureDetected"; args: readonly [gesture: 1 | 2 | 3 | 4] }
  | { name: "StateChanged"; args: readonly [isAlternate: boolean] }
  | { name: "InputFinished"; ref: TagRef };
type DispatchScriptEvent = (id: string, event: ScriptSceneEvent) => void;

const SceneInteraction = createContext<Interaction>({
  selection: null,
  selectedPath: new Set(),
  showHidden: false,
  highlightFallbacks: false,
  stretchEmbeds: false,
});

const alignVertical = { top: "flex-start", center: "center", bottom: "flex-end" } as const;
const fontFallback = '"Siemens Sans", Arial, "Liberation Sans", sans-serif';

function inputTag(item: RenderItem) {
  if (item.processValueReadOnly) return undefined;
  const process = item.bindingResults?.ProcessValue;
  if ((item.kind !== "io" && item.kind !== "symbolic-io")
    || process?.status !== "resolved" || process.strategy !== "direct" || !process.tag?.ref) {
    return undefined;
  }
  const mode = item.bindingResults?.IOFieldType;
  const value = mode?.status === "resolved" ? mode.value : item.effective.IOFieldType ?? item.raw.IOFieldType
    ?? Object.entries(item.raw).find(([key]) => key.startsWith("IOFieldType AS "))?.[1];
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  return /^(?:1|2|input|inout|inputoutput)$/i.test(String(value).trim().split(".").at(-1) ?? "") ? process.tag : undefined;
}

function IoFieldInput({ id, name, formatted, display, format, language, unit, disabled, tag }: {
  id: string;
  name: string;
  formatted: string;
  display: string;
  format: string;
  language: string;
  unit: string | undefined;
  disabled: boolean;
  tag: NonNullable<ReturnType<typeof inputTag>>;
}) {
  const { onWriteTag, onScriptEvent, selectItem } = useContext(SceneInteraction);
  const [draft, setDraft] = useState<string | null>(null);
  const [focused, setFocused] = useState(false);
  const [error, setError] = useState<string>();
  const errorId = useId();

  function commit(value: string) {
    if (disabled || !tag.ref || !onWriteTag) return;
    if (value !== formatted) {
      const parsed = parseIoInput(value, format, language, tag.dataType);
      const result = parsed.ok ? onWriteTag(tag.ref, parsed.value) : parsed;
      if (!result.ok) {
        setError(result.error);
        return;
      }
      if (result.changed) onScriptEvent?.(id, { name: "InputFinished", ref: tag.ref });
    }
    setDraft(null);
    setError(undefined);
  }

  return (
    <div className="render-io-input">
      <input
        type="text"
        aria-label={name}
        disabled={disabled}
        aria-invalid={Boolean(error)}
        aria-describedby={error ? errorId : undefined}
        value={draft ?? (focused ? formatted : display)}
        onFocus={() => { setFocused(true); selectItem?.(id); }}
        onClick={(event) => event.stopPropagation()}
        onChange={(event) => {
          setDraft(event.currentTarget.value);
          setError(undefined);
        }}
        onBlur={(event) => {
          // A script can move a focused field outside the frame. Losing access
          // to the field is not an operator confirmation of its draft.
          if (acceptsOperatorFocus(event.currentTarget)) commit(event.currentTarget.value);
          else {
            setDraft(null);
            setError(undefined);
          }
          setFocused(false);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            commit(event.currentTarget.value);
          } else if (event.key === "Escape") {
            event.preventDefault();
            setDraft(null);
            setError(undefined);
          }
        }}
      />
      {unit && <span className="render-io-input__unit">{unit}</span>}
      {error && <span className="render-io-input__error" role="alert" id={errorId}>{error}</span>}
    </div>
  );
}

const ScreenText = memo(function ScreenText({ item, node }: { item: RenderItem; node?: ViewNode }) {
  const language = useContext(Language);
  const { onWriteTag } = useContext(SceneInteraction);
  const { field, style } = item;
  const { trim, padding, wrap, multiline } = style;
  const font = localizedValue(item.fonts, language) ?? style.font;
  const unit = localizedValue(field?.unit, language);
  const process = item.bindingResults?.ProcessValue;
  const dataType = process?.status === "resolved" && (process.strategy === "direct" || process.strategy === "property-link")
    ? process.tag?.dataType : undefined;
  const formatted = field ? formatIoOutput(field.value, field.format, language, dataType) : "";
  const localizedLabel = localizedValue(item.text, language);
  const value = item.kind === "symbolic-io" || !field ? localizedLabel ?? formatted : formatted;
  const text = unit ? `${value} ${unit}` : value;
  const writable = field && node && !node.authorizationRequired && onWriteTag ? inputTag(item) : undefined;
  const whiteSpace = wrap ? (multiline ? "pre-wrap" : "normal") : (multiline ? "pre" : "nowrap");
  const clamp = trim === "ellipsis" && (wrap || multiline);
  const lines = Math.max(1, Math.floor((item.box.height - padding[0] - padding[2]) / (font.size * 1.2)));
  return (
    <div
      className="render-text"
      style={{
        color: style.color,
        fontFamily: font.family ? `${JSON.stringify(font.family)}, ${fontFallback}` : fontFallback,
        fontSize: font.size,
        fontWeight: font.bold ? "bold" : "normal",
        fontStyle: font.italic ? "italic" : "normal",
        textDecoration: [font.underline && "underline", font.strikethrough && "line-through"].filter(Boolean).join(" "),
        textAlign: style.horizontalAlign,
        justifyContent: alignVertical[style.verticalAlign],
        padding: padding.map((pixels) => `${pixels}px`).join(" "),
        overflow: writable || trim === "none" ? "visible" : "hidden",
      }}
    >
      {writable && writable.ref && node && field ? (
        <IoFieldInput key={JSON.stringify([writable.ref.scope, writable.ref.path, field.format, language])}
          id={node.id} name={item.name} formatted={formatted} display={value} format={field.format}
          language={language} unit={unit} disabled={!scriptNodeOperable(node)} tag={writable} />
      ) : <div
        className="render-text__value"
        style={{
          whiteSpace,
          overflowWrap: wrap ? "anywhere" : undefined,
          overflow: trim === "none" ? undefined : "hidden",
          textOverflow: trim === "ellipsis" ? "ellipsis" : undefined,
          display: clamp ? "-webkit-box" : undefined,
          WebkitBoxOrient: clamp ? "vertical" : undefined,
          WebkitLineClamp: clamp ? lines : undefined,
        }}
      >
        {text}
      </div>}
    </div>
  );
});

function Placeholder({ issue }: { issue: ViewIssue }) {
  const message = viewIssueText(issue);
  return <div className="render-placeholder" title={message}>{message}</div>;
}

const fitMode = { none: "none", fill: "fill", uniform: "contain", "uniform-to-fill": "cover" } as const;

const ScreenGraphic = memo(function ScreenGraphic({ image, selectionId }: {
  image: RenderImage | undefined;
  selectionId: string;
}) {
  const urls = useContext(ImageUrls);
  if (!image?.path) return null;

  const src = urls.get(image.path);
  if (src === undefined) return null;
  if (src === null) {
    return <Placeholder issue={{ code: "graphic-read", selectionId, detail: image.name }} />;
  }
  if (image.stretch === "tiled") {
    return (
      <div
        className="render-bitmap render-bitmap--tiled"
        role="img"
        aria-label={image.name}
        style={{ backgroundImage: `url("${src}")` }}
      />
    );
  }
  return <img className="render-bitmap" src={src} draggable={false} alt={image.name} style={{ objectFit: fitMode[image.stretch] }} />;
});

function ButtonGraphics({ node }: { node: ViewNode }) {
  const urls = useContext(ImageUrls);
  const { image, alternateImage } = node.item;
  const primary = <ScreenGraphic image={image} selectionId={node.id} />;
  if (!alternateImage?.path || !urls.get(alternateImage.path)) return primary;
  return <>
    <div className="render-button-base">{primary}</div>
    <div className="render-button-alternate"><ScreenGraphic image={alternateImage} selectionId={node.id} /></div>
  </>;
}

export function embedTransform(
  box: Pick<RenderBox, "width" | "height">, screen: Pick<RenderScreen, "width" | "height">, stretch: boolean,
  verticalAlignment: RenderScreen["verticalAlignment"] = "center",
) {
  const horizontal = box.width / screen.width;
  const vertical = box.height / screen.height;
  const scale = Math.min(horizontal, vertical);
  const scaleX = stretch ? horizontal : scale;
  const scaleY = stretch ? vertical : scale;
  const verticalSpace = Math.max(0, box.height - screen.height * scaleY);
  const verticalOffset = { top: 0, center: 0.5, bottom: 1 }[verticalAlignment];
  return { scaleX, scaleY, x: (box.width - screen.width * scaleX) / 2, y: verticalSpace * verticalOffset };
}

function EmbeddedScreen({ embed, item, hidden = false }: {
  embed: NonNullable<ViewNode["embed"]>;
  item: RenderItem;
  hidden?: boolean;
}) {
  const { stretchEmbeds } = useContext(SceneInteraction);
  const { screen, nodes } = embed;
  const windowAlignment = item.window?.adaption === "ScreenToWindow" ? screen.verticalAlignment ?? "top" : "center";
  const verticalAlignment = item.kind === "faceplate" ? "top" : windowAlignment;
  const { x, y, scaleX, scaleY } = embedTransform(item.box, screen, stretchEmbeds, verticalAlignment);
  return (
    <div className="render-embed">
      <div
        className="render-embed__screen"
        data-render-embed={screen.id}
        style={{
          left: x,
          top: y,
          width: screen.width,
          height: screen.height,
          backgroundColor: hidden ? undefined : screen.background,
          transform: `scale(${scaleX}, ${scaleY})`,
        }}
      >
        <NodeList nodes={nodes} />
      </div>
    </div>
  );
}

const ItemBody = memo(function ItemBody({ node }: { node: ViewNode }) {
  const { item } = node;
  const { onScriptEvent, onWriteTag } = useContext(SceneInteraction);
  const language = useContext(Language);
  if (node.placeholder && !(item.kind === "symbolic-io" && !node.authorizationRequired && inputTag(item))) {
    return <Placeholder issue={node.placeholder} />;
  }
  if (node.embed) return <EmbeddedScreen embed={node.embed} item={item} />;

  switch (item.kind) {
    case "control": {
      const state = item.bindingResults?.IsAlternateState;
      const ref = item.objectType === "HmiToggleSwitch" && state?.writable ? state.tag?.ref : undefined;
      const running = onScriptEvent !== undefined && scriptNodeOperable(node);
      return <BasicControls item={item} language={language} running={running}
        onToggleChanged={(value) => onScriptEvent?.(node.id, { name: "StateChanged", args: [value] })}
        renderToggleGraphic={(image) => <ScreenGraphic image={image} selectionId={node.id} />}
        {...(ref && onWriteTag && running && { writeToggle: (value: boolean) => onWriteTag(ref, String(value)).ok })} />;
    }
    case "text":
    case "io":
    case "symbolic-io":
      return <><ScreenShape item={item} /><ScreenText item={item} node={node} /></>;
    case "button":
      return <><ScreenShape item={item} /><ButtonGraphics node={node} />
        {item.alternateText ? <>
          <div className="render-button-base"><ScreenText item={item} /></div>
          <div className="render-button-alternate"><ScreenText item={{ ...item, text: item.alternateText }} /></div>
        </> : <ScreenText item={item} />}
      </>;
    case "graphic":
      return <><ScreenShape item={item} /><ScreenGraphic image={item.image} selectionId={node.id} /></>;
    case "group":
      return null;
    default:
      return <ScreenShape item={item} />;
  }
});

const ScreenNodeView = memo(function ScreenNodeView({ node }: { node: ViewNode }) {
  const { id, item, visible, children } = node;
  const { selectItem, selection, selectedPath, showHidden, highlightFallbacks, renderScriptBadge,
    onWriteTag, onScriptEvent, isScriptFocusTarget } = useContext(SceneInteraction);
  if (node.hiddenByOverride || (!visible && !showHidden && !selectedPath.has(id))) return null;

  const selected = id === selection;
  const material = visible || showHidden;
  const group = item.kind === "group";
  const fallback = highlightFallbacks && Object.values(item.provenance).includes("fallback");
  const canSelect = material && !group;
  const scriptEnabled = scriptNodeOperable(node);
  const hasEditableInput = item.field && onWriteTag && scriptEnabled && inputTag(item);
  const focusable = onScriptEvent && scriptEnabled && !hasEditableInput;
  const hasControlFocus = item.kind === "control" &&
    (item.objectType === "HmiToggleSwitch" || item.objectType === "HmiCheckBoxGroup" || item.objectType === "HmiSlider");
  const tabStop = focusable && !hasControlFocus && (item.kind === "button" || isScriptFocusTarget?.(node));
  const tabIndex = focusable ? (tabStop ? 0 : -1) : undefined;
  const className = [
    "render-item",
    group && "render-item--group",
    !visible && "render-item--hidden",
    selected && "render-item--selected",
    fallback && material && "render-item--fallback",
  ].filter(Boolean).join(" ");
  const { x, y, width, height } = item.box;
  const style: CSSProperties = {
    left: x,
    top: y,
    width,
    height,
    minWidth: !group && width === 0 ? 1 : undefined,
    minHeight: !group && height === 0 ? 1 : undefined,
    opacity: visible ? node.previewOpacity ?? item.style.opacity : undefined,
    touchAction: focusable && item.objectType === "HmiTouchArea" ? "none" : undefined,
    transform: item.transform ? `rotate(${item.transform.angle}deg)` : undefined,
    transformOrigin: item.transform ? `${item.transform.pivotX}px ${item.transform.pivotY}px` : undefined,
  };
  function onClick(event: ReactMouseEvent) {
    event.stopPropagation();
    selectItem?.(id);
  }
  return (
    <div
      className={className}
      data-render-item={id}
      data-render-kind={item.kind}
      data-render-visible={visible}
      data-render-selected={selected}
      data-render-script-enabled={onScriptEvent ? scriptEnabled : undefined}
      data-operator-tab={tabIndex}
      tabIndex={tabIndex}
      style={style}
      onClick={canSelect && selectItem ? onClick : undefined}
    >
      {visible && <ItemBody node={node} />}
      {!visible && node.embed && <EmbeddedScreen embed={node.embed} item={item} hidden />}
      {children.length > 0 && <NodeList nodes={children} />}
      {visible && renderScriptBadge?.(node)}
      {visible && Object.values(item.bindingResults ?? {}).some(({ flash }) => flash) && (
        <span className="render-flashing-badge">Flashing</span>
      )}
    </div>
  );
});

const NodeList = memo(function NodeList({ nodes }: { nodes: readonly ViewNode[] }) {
  return nodes.map((node) => <ScreenNodeView key={node.id} node={node} />);
});

function modifiers(event: MouseEvent | KeyboardEvent): number {
  return (event.ctrlKey ? 1 : 0) | (event.shiftKey ? 2 : 0) | (event.altKey ? 4 : 0);
}

function screenPoint(screen: HTMLElement, clientX: number, clientY: number): [number, number] {
  const { left, top, width, height } = screen.getBoundingClientRect();
  const scaleX = width ? parseFloat(screen.style.width) / width : 1;
  const scaleY = height ? parseFloat(screen.style.height) / height : 1;
  return [Math.round((clientX - left) * scaleX), Math.round((clientY - top) * scaleY)];
}

function pointerArgs(event: MouseEvent, screen: HTMLElement, trigger: number): PointerArgs {
  return [...screenPoint(screen, event.clientX, event.clientY), modifiers(event), trigger];
}

function swipeGesture(start: PointerArgs, end: PointerArgs): 1 | 2 | 3 | 4 | undefined {
  const dx = end[0] - start[0];
  const dy = end[1] - start[1];
  // Simulator dead zone in screen coordinates. HmiGesture uses left/right/up/down = 1/2/3/4.
  if (Math.max(Math.abs(dx), Math.abs(dy)) < 8) return undefined;
  return Math.abs(dx) >= Math.abs(dy) ? (dx < 0 ? 1 : 2) : (dy < 0 ? 3 : 4);
}

function scriptHit(surface: HTMLElement, target: EventTarget | null) {
  if (!(target instanceof Element) || target.closest("[data-script-badge]")) return undefined;
  const element = target.closest<HTMLElement>("[data-render-item]");
  const id = element?.dataset.renderItem;
  if (!element || !id || element.dataset.renderScriptEnabled !== "true" || element.closest("[data-render-screen]") !== surface) {
    return undefined;
  }
  return { id, element };
}

function isTab(event: KeyboardEvent): boolean {
  return event.key === "Tab" || event.keyCode === 9;
}

function useScriptSceneEvents(
  scene: ViewScene, onScriptEvent: DispatchScriptEvent | undefined, isScriptFocusTarget: Interaction["isScriptFocusTarget"],
) {
  const surfaceRef = useRef<HTMLDivElement>(null);
  const enabled = onScriptEvent !== undefined;
  const screenPath = scene.screen.sourcePath;
  const retainPointerFocus = useEffectEvent((id: string) => {
    const node = scene.byId.get(id);
    if (!node || !scriptNodeOperable(node) || !isScriptFocusTarget?.(node, "keyboard")) return false;
    // TabIndex is static and scoped to the owning screen, including its grouped children.
    for (const { item } of scene.byId.values()) {
      if (item.sourcePath === node.item.sourcePath && (numberValue(item.effective.TabIndex ?? item.raw.TabIndex) ?? 0) > 0) {
        return false;
      }
    }
    return true;
  });
  const dispatch = useEffectEvent((id: string, event: ScriptSceneEvent, start?: PointerArgs) => {
    const node = scene.byId.get(id);
    if (!node || !scriptNodeOperable(node)) return;
    const type = node.item.objectType;
    if (event.name === "Tapped" && type === "HmiAlarmIndicator") event = { name: "AlarmStateTapped", args: [] };
    if (event.name === "Tapped" && type === "HmiTouchArea" && start) {
      const direction = swipeGesture(start, event.args);
      if (!direction) return;
      event = { name: "GestureDetected", args: [direction] };
    }
    const description = getItemDescription(type);
    // A hit on an embedded faceplate can also target the compiled root's own handlers.
    if (description && !node.embed?.faceplate && !description.events?.some(({ name }) => name === event.name)) return;
    if (!description && (event.name === "Activated" || event.name === "Deactivated")) return;
    onScriptEvent?.(id, event);
  });
  useLayoutEffect(() => {
    const surface = surfaceRef.current;
    const browser = surface?.ownerDocument.defaultView;
    if (!enabled || !surface || !browser) return;
    const root = surface;
    const document = root.ownerDocument;
    const presses = new Map<number, {
      id: string; element: HTMLElement; screen: HTMLElement; args: PointerArgs; contextTapped?: boolean;
    }>();
    let keyPress: { id: string; key: string; args: PointerArgs } | undefined;
    let pointerFocus: HTMLElement | undefined;
    let activated: HTMLElement | undefined;
    let pendingSpace: KeyboardEvent | undefined;

    function owningScreen(element: HTMLElement) {
      return element.closest<HTMLElement>("[data-render-embed], [data-render-screen]") ?? root;
    }

    function down(event: PointerEvent) {
      if (event.button !== 0) return;
      const hit = scriptHit(root, event.target);
      pointerFocus = hit?.element;
      if (!hit) return;
      const trigger = event.pointerType === "touch" ? 1 : 16;
      const screen = owningScreen(hit.element);
      const args = pointerArgs(event, screen, trigger);
      presses.set(event.pointerId, { ...hit, screen, args });
      dispatch(hit.id, { name: "Down", args });
    }

    function release(event: PointerEvent) {
      const press = presses.get(event.pointerId);
      if (!press) return;
      presses.delete(event.pointerId);
      if (pointerFocus === press.element && (event.type === "pointercancel" || document.activeElement !== press.element)) {
        pointerFocus = undefined;
      }
      const args = press.screen.isConnected ? pointerArgs(event, press.screen, press.args[3]) : press.args;
      dispatch(press.id, { name: "Up", args });
      if (event.type !== "pointerup" || press.contextTapped || !acceptsOperatorPoint(press.element, event)) return;
      // Touch capture can leave event.target on the original node after the pointer has moved away.
      const target = typeof document.elementFromPoint === "function"
        ? document.elementFromPoint(event.clientX, event.clientY) : event.target;
      if (scriptHit(root, target)?.element === press.element) dispatch(press.id, { name: "Tapped", args }, press.args);
    }

    function releaseOnBlur() {
      pointerFocus = undefined;
      pendingSpace = undefined;
      const active = [...presses.values()];
      presses.clear();
      for (const press of active) dispatch(press.id, { name: "Up", args: press.args });
      releaseKey();
    }

    function contextTapped(event: MouseEvent) {
      const hit = scriptHit(root, event.target);
      if (!hit) return;
      const trigger = "pointerType" in event && event.pointerType === "touch" ? 1 : 18;
      for (const press of presses.values()) {
        if (press.element === hit.element && press.args[3] === 1) press.contextTapped = true;
      }
      dispatch(hit.id, { name: "ContextTapped", args: pointerArgs(event, owningScreen(hit.element), trigger) });
      if (!(event.target instanceof HTMLInputElement)) event.preventDefault();
    }

    function focusedHit(event: KeyboardEvent) {
      return event.target instanceof Element && event.target === document.activeElement && acceptsOperatorFocus(event.target)
        ? scriptHit(root, event.target) : undefined;
    }

    function focusChanged(event: FocusEvent) {
      if (event.type === "focusout" && event.target === pointerFocus) pointerFocus = undefined;
      const hit = scriptHit(root, event.target);
      if (!hit || hit.element === scriptHit(root, event.relatedTarget)?.element) return;
      if (event.type === "focusout" && keyPress?.id === hit.id) releaseKey();
      if (event.type === "focusin") {
        if (!acceptsOperatorFocus(hit.element)) return;
        activated = hit.element;
      } else {
        if (activated !== hit.element) return;
        activated = undefined;
        pendingSpace = undefined;
      }
      dispatch(hit.id, { name: event.type === "focusin" ? "Activated" : "Deactivated", args: [] });
    }

    function keyDown(event: KeyboardEvent) {
      if (pendingSpaceTaps.has(event)) {
        if (!event.repeat) pendingSpace = event;
        return;
      }
      const hit = focusedHit(event);
      if (!hit) return;
      if (event.key === "Escape") pointerFocus = undefined;
      if (isTab(event)) {
        // PC Runtime retains the clicked item without a configured sequence. Escape or
        // modified Tab resumes browser navigation. Keyboard entry and native inputs stay native.
        if (modifiers(event) || event.metaKey) pointerFocus = undefined;
        if (pointerFocus === hit.element && event.target === hit.element &&
          hit.element.tabIndex === 0 && retainPointerFocus(hit.id)) {
          event.preventDefault();
        }
        return;
      }
      if ((event.key === "Enter" || event.key === " ") && !event.isComposing
        && !(event.target instanceof HTMLInputElement)) {
        // Keep native button activation, but don't scroll the canvas or auto-repeat an action.
        if (event.repeat || !(event.target instanceof HTMLButtonElement)) event.preventDefault();
        if (!event.repeat && !keyPress) {
          const { clientX, clientY } = operatorCenter(hit.element);
          const args: PointerArgs = [
            ...screenPoint(owningScreen(hit.element), clientX, clientY),
            modifiers(event), event.key === "Enter" ? 256 : 257,
          ];
          keyPress = { id: hit.id, key: event.key, args };
          dispatch(hit.id, { name: "Down", args });
        }
      }
      dispatch(hit.id, { name: "KeyDown", args: [event.keyCode, modifiers(event)] });
    }

    function releaseKey(releaseModifiers?: number, activeId?: string) {
      const press = keyPress;
      keyPress = undefined;
      if (!press) return;
      const [x, y, downModifiers, trigger] = press.args;
      const args: PointerArgs = [x, y, releaseModifiers ?? downModifiers, trigger];
      dispatch(press.id, { name: "Up", args });
      if (activeId === press.id) dispatch(press.id, { name: "Tapped", args });
    }

    function keyUp(event: KeyboardEvent) {
      if (isTab(event)) return;
      let nativeTap: HTMLButtonElement | undefined;
      if (event.code === "Space" && pendingSpace) {
        const down = pendingSpace;
        pendingSpace = undefined;
        if (event.target instanceof HTMLButtonElement) {
          event.preventDefault();
          nativeTap = event.target;
        }
        if (!pendingSpaceTaps.delete(down) || down.target !== event.target) return;
        keyDown(down);
      }
      const hit = focusedHit(event);
      if (hit) dispatch(hit.id, { name: "KeyUp", args: [event.keyCode, modifiers(event)] });
      if (event.key === keyPress?.key) releaseKey(modifiers(event), hit?.id);
      if (hit && nativeTap) nativeTap.click();
    }

    root.addEventListener("pointerdown", down);
    root.addEventListener("focusin", focusChanged);
    root.addEventListener("focusout", focusChanged);
    root.addEventListener("contextmenu", contextTapped);
    root.addEventListener("keydown", keyDown);
    browser.addEventListener("keyup", keyUp, true);
    browser.addEventListener("pointerup", release, true);
    browser.addEventListener("pointercancel", release, true);
    browser.addEventListener("blur", releaseOnBlur);
    return () => {
      root.removeEventListener("pointerdown", down);
      root.removeEventListener("focusin", focusChanged);
      root.removeEventListener("focusout", focusChanged);
      root.removeEventListener("contextmenu", contextTapped);
      root.removeEventListener("keydown", keyDown);
      browser.removeEventListener("keyup", keyUp, true);
      browser.removeEventListener("pointerup", release, true);
      browser.removeEventListener("pointercancel", release, true);
      browser.removeEventListener("blur", releaseOnBlur);
    };
  }, [enabled, screenPath]);
  return surfaceRef;
}

export interface ScreenSceneFocusRequest {
  readonly nodeId: string;
}

export interface ScreenSceneProps {
  scene: ViewScene;
  language: string;
  selection: string | null;
  selectItem: (id: string) => void;
  highlightFallbacks?: boolean;
  stretchEmbeds?: boolean;
  showHidden?: boolean;
  /** Expose the root scene in an engineering workspace. Embedded screens keep their local clips. */
  exposeRootOverflow?: boolean;
  /** The editing canvas owns its own gestures, including those outside the native screen. */
  operatorBoundary?: boolean;
  onImageIssues?: (issues: readonly ViewIssue[]) => void;
  onImagesSettled?: () => void;
  onWriteTag?: WriteTag | undefined;
  onScriptEvent?: DispatchScriptEvent | undefined;
  isScriptFocusTarget?: Interaction["isScriptFocusTarget"];
  focusRequest?: ScreenSceneFocusRequest | undefined;
  renderScriptBadge?: ((node: ViewNode) => ReactNode) | undefined;
}

// A clock or tag update can replace the scene while reusing its layout. Avoid
// forcing a DOM layout for every focus target when only the paint changed.
function sameOperatorLayout(previous: ViewScene, scene: ViewScene): boolean {
  if (previous.screen !== scene.screen || previous.byId.size !== scene.byId.size) return false;
  for (const [id, node] of scene.byId) {
    const old = previous.byId.get(id);
    if (old === node) continue;
    if (!old || old.parentId !== node.parentId || old.visible !== node.visible ||
        old.hiddenByOverride !== node.hiddenByOverride || old.embed !== node.embed ||
        scriptNodeOperable(old) !== scriptNodeOperable(node)) return false;
    const item = node.item;
    if (old.item !== item && (old.item.kind !== item.kind || item.kind === "control" || item.field ||
        old.item.transform !== item.transform || old.item.box.x !== item.box.x || old.item.box.y !== item.box.y ||
        old.item.box.width !== item.box.width || old.item.box.height !== item.box.height)) return false;
  }
  return true;
}

export function ScreenScene({
  scene, language, selection, selectItem, highlightFallbacks = false, stretchEmbeds = false, showHidden = false,
  onImageIssues, onImagesSettled, onWriteTag, onScriptEvent, isScriptFocusTarget, focusRequest, renderScriptBadge,
  exposeRootOverflow = false, operatorBoundary = true,
}: ScreenSceneProps) {
  const surfaceRef = useScriptSceneEvents(scene, onScriptEvent, isScriptFocusTarget);
  const handledFocus = useRef<ScreenSceneFocusRequest>(undefined);
  const running = onScriptEvent !== undefined;
  const inspect = useEffectEvent((id: string) => selectItem(id));
  useLayoutEffect(() => {
    const surface = surfaceRef.current;
    if (!operatorBoundary || !surface) return;
    const removeGuard = guardOperatorInput(surface, (id) => inspect(id));
    // A desktop pane can stay mounted under a hidden ancestor. Restoring it
    // does not change the scene, so recheck its controls once it has layout.
    let collapsed = !surface.offsetWidth || !surface.offsetHeight;
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(() => {
      const hidden = !surface.offsetWidth || !surface.offsetHeight;
      if (collapsed && !hidden) syncOperatorFocus(surface);
      collapsed = hidden;
    });
    observer?.observe(surface);
    return () => {
      observer?.disconnect();
      removeGuard();
    };
  }, [operatorBoundary, surfaceRef]);
  const measuredScene = useRef<ViewScene | null>(null);
  useLayoutEffect(() => {
    measuredScene.current = null;
  }, [running, onWriteTag, isScriptFocusTarget, showHidden, stretchEmbeds,
    renderScriptBadge, operatorBoundary, exposeRootOverflow, surfaceRef]);
  useLayoutEffect(() => {
    const surface = surfaceRef.current;
    if (!surface || !operatorBoundary) return;
    if (!measuredScene.current || !sameOperatorLayout(measuredScene.current, scene)) syncOperatorFocus(surface);
    measuredScene.current = scene;
  }, [scene, running, onWriteTag, isScriptFocusTarget, showHidden, stretchEmbeds,
    renderScriptBadge, operatorBoundary, exposeRootOverflow, surfaceRef]);
  useLayoutEffect(() => {
    const surface = surfaceRef.current;
    if (!running || !surface || !focusRequest || handledFocus.current === focusRequest) return;
    handledFocus.current = focusRequest;
    const item = Array.from(surface.querySelectorAll<HTMLElement>("[data-render-script-enabled=true]")).find(
      (node) => node.dataset.renderItem === focusRequest.nodeId && node.closest("[data-render-screen]") === surface,
    );
    if (!item || !acceptsOperatorFocus(item)) return;
    const input = Array.from(item.querySelectorAll<HTMLElement>(
      'input:enabled, button:enabled, [role="slider"][tabindex="0"]',
    )).find(
      (node) => !node.closest("[data-script-badge]") && node.closest("[data-render-item]") === item,
    );
    const target = input ?? item;
    if (acceptsOperatorFocus(target)) target.focus({ preventScroll: true });
  }, [focusRequest, running, surfaceRef]);
  const images = useImages(scene.images, scene.visibleImages);
  useEffect(() => {
    if (onImagesSettled && Array.from(scene.visibleImages).every(
      (path) => !scene.images.has(path) || images.has(path),
    )) onImagesSettled();
  }, [images, scene, onImagesSettled]);
  useEffect(() => {
    if (!onImageIssues) return;
    const issues: ViewIssue[] = [];
    for (const { id, item } of scene.byId.values()) {
      for (const [image, property] of [[item.image, "Graphic"], [item.alternateImage, "AlternateGraphic"]] as const) {
        if (image?.path && images.get(image.path) === null) {
          issues.push({ code: "graphic-read", selectionId: id, detail: image.name, property });
        }
      }
    }
    onImageIssues(issues);
  }, [images, scene, onImageIssues]);

  const path = new Set<string>();
  let id = selection;
  while (id && !path.has(id)) {
    path.add(id);
    id = scene.byId.get(id)?.parentId ?? null;
  }
  const pathKey = JSON.stringify([...path]);
  const selectedPath = useMemo(() => new Set(JSON.parse(pathKey) as string[]), [pathKey]);
  const interaction = useMemo(() => ({
    ...(!onScriptEvent && { selectItem }), selection, selectedPath, showHidden, highlightFallbacks, stretchEmbeds,
    ...(onWriteTag && { onWriteTag }),
    ...(onScriptEvent && { onScriptEvent }),
    ...(isScriptFocusTarget && { isScriptFocusTarget }),
    ...(renderScriptBadge && { renderScriptBadge }),
  }), [selection, selectedPath, selectItem, showHidden, highlightFallbacks, stretchEmbeds,
    onWriteTag, onScriptEvent, isScriptFocusTarget, renderScriptBadge]);
  const { screen, nodes } = scene;
  return (
    <div
      ref={surfaceRef}
      className={exposeRootOverflow ? "render-screen render-screen--workspace" : "render-screen"}
      data-render-screen={screen.id}
      data-operator-boundary={operatorBoundary ? undefined : "off"}
      style={{ width: screen.width, height: screen.height, backgroundColor: screen.background }}
    >
      <SceneInteraction.Provider value={interaction}>
        <Language.Provider value={language}>
          <ImageUrls.Provider value={images}>
            <NodeList nodes={nodes} />
          </ImageUrls.Provider>
        </Language.Provider>
      </SceneInteraction.Provider>
    </div>
  );
}
