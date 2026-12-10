import {
  createContext, memo, useContext, useEffect, useEffectEvent, useId, useMemo, useRef, useState,
  type CSSProperties, type MouseEvent, type ReactNode,
} from "react";
import type { TagRef, WriteResult } from "../bindings/tagStore";
import type { RenderBox, RenderImage, RenderItem, RenderScreen } from "../normalize";
import { formatIoOutput, parseIoInput } from "./formatIo";
import type { ViewIssue, ViewNode, ViewScene } from "./scene";
import { viewIssueText } from "./scene";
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
  renderScriptBadge?: (node: ViewNode) => ReactNode;
};

type WriteTag = (ref: TagRef, value: string) => WriteResult;
type PointerArgs = readonly [x: number, y: number, modifiers: number, trigger: number];
type DispatchScriptPointer = (id: string, event: "Down" | "Up", args: PointerArgs) => void;

const SceneInteraction = createContext<Interaction>({
  selection: null,
  selectedPath: new Set(),
  showHidden: false,
  highlightFallbacks: false,
  stretchEmbeds: false,
});

function localized<T>(values: Readonly<Record<string, T>> | undefined, language: string): T | undefined {
  if (!values) return undefined;
  if (Object.hasOwn(values, language)) return values[language];
  const baseLanguage = language.split("-")[0]?.toLowerCase();
  const related = Object.entries(values).find(([culture]) => culture.split("-")[0]?.toLowerCase() === baseLanguage);
  return related?.[1] ?? Object.values(values)[0];
}

const alignVertical = { top: "flex-start", center: "center", bottom: "flex-end" } as const;
const fontFallback = '"Siemens Sans", Arial, "Liberation Sans", sans-serif';

function inputTag(item: RenderItem) {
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

function IoFieldInput({ id, name, formatted, display, format, language, unit, tag }: {
  id: string;
  name: string;
  formatted: string;
  display: string;
  format: string;
  language: string;
  unit: string | undefined;
  tag: NonNullable<ReturnType<typeof inputTag>>;
}) {
  const { onWriteTag, selectItem } = useContext(SceneInteraction);
  const [draft, setDraft] = useState<string | null>(null);
  const [focused, setFocused] = useState(false);
  const [error, setError] = useState<string>();
  const errorId = useId();

  function commit(value: string) {
    if (!tag.ref || !onWriteTag) return;
    if (value !== formatted) {
      const parsed = parseIoInput(value, format, language, tag.dataType);
      const result = parsed.ok ? onWriteTag(tag.ref, parsed.value) : parsed;
      if (!result.ok) {
        setError(result.error);
        return;
      }
    }
    setDraft(null);
    setError(undefined);
  }

  return (
    <div className="render-io-input">
      <input
        type="text"
        aria-label={name}
        aria-invalid={Boolean(error)}
        aria-describedby={error ? errorId : undefined}
        value={draft ?? (focused ? formatted : display)}
        onFocus={() => { setFocused(true); selectItem?.(id); }}
        onClick={(event) => event.stopPropagation()}
        onChange={(event) => {
          setDraft(event.currentTarget.value);
          setError(undefined);
        }}
        onBlur={(event) => { commit(event.currentTarget.value); setFocused(false); }}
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
      {unit && <span>{unit}</span>}
      {error && <span className="render-io-input__error" role="alert" id={errorId}>{error}</span>}
    </div>
  );
}

const ScreenText = memo(function ScreenText({ item, nodeId }: { item: RenderItem; nodeId?: string }) {
  const language = useContext(Language);
  const { onWriteTag } = useContext(SceneInteraction);
  const { field, style } = item;
  const { trim, padding, wrap, multiline } = style;
  const font = localized(item.fonts, language) ?? style.font;
  const unit = localized(field?.unit, language);
  const process = item.bindingResults?.ProcessValue;
  const dataType = process?.status === "resolved" && (process.strategy === "direct" || process.strategy === "property-link")
    ? process.tag?.dataType : undefined;
  const formatted = field ? formatIoOutput(field.value, field.format, language, dataType) : "";
  const localizedLabel = localized(item.text, language);
  const value = item.kind === "symbolic-io" || !field ? localizedLabel ?? formatted : formatted;
  const text = unit ? `${value} ${unit}` : value;
  const writable = field && nodeId && onWriteTag ? inputTag(item) : undefined;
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
      {writable && writable.ref && nodeId && field ? (
        <IoFieldInput key={JSON.stringify([writable.ref.scope, writable.ref.path, field.format, language])}
          id={nodeId} name={item.name} formatted={formatted} display={value} format={field.format}
          language={language} unit={unit} tag={writable} />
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
) {
  const horizontal = box.width / screen.width;
  const vertical = box.height / screen.height;
  const scale = Math.min(horizontal, vertical);
  const scaleX = stretch ? horizontal : scale;
  const scaleY = stretch ? vertical : scale;
  return { scaleX, scaleY, x: (box.width - screen.width * scaleX) / 2, y: (box.height - screen.height * scaleY) / 2 };
}

function EmbeddedScreen({ embed, box, hidden = false }: {
  embed: NonNullable<ViewNode["embed"]>;
  box: RenderBox;
  hidden?: boolean;
}) {
  const { stretchEmbeds } = useContext(SceneInteraction);
  const { screen, nodes } = embed;
  const { x, y, scaleX, scaleY } = embedTransform(box, screen, stretchEmbeds);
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
  if (node.placeholder && !(item.kind === "symbolic-io" && inputTag(item))) {
    return <Placeholder issue={node.placeholder} />;
  }
  if (node.embed) return <EmbeddedScreen embed={node.embed} box={item.box} />;

  switch (item.kind) {
    case "text":
    case "io":
    case "symbolic-io":
      return <><ScreenShape item={item} /><ScreenText item={item} nodeId={node.id} /></>;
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
  const { selectItem, selection, selectedPath, showHidden, highlightFallbacks, renderScriptBadge } = useContext(SceneInteraction);
  if (node.hiddenByOverride || (!visible && !showHidden && !selectedPath.has(id))) return null;

  const selected = id === selection;
  const material = visible || showHidden;
  const group = item.kind === "group";
  const fallback = highlightFallbacks && Object.values(item.provenance).includes("fallback");
  const canSelect = material && !group;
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
    transform: item.transform ? `rotate(${item.transform.angle}deg)` : undefined,
    transformOrigin: item.transform ? `${item.transform.pivotX}px ${item.transform.pivotY}px` : undefined,
  };
  function onClick(event: MouseEvent) {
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
      style={style}
      onClick={canSelect && selectItem ? onClick : undefined}
    >
      {visible && <ItemBody node={node} />}
      {!visible && node.embed && <EmbeddedScreen embed={node.embed} box={item.box} hidden />}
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

function pointerArgs(event: PointerEvent, screen: HTMLElement, trigger: number): PointerArgs {
  const { left, top, width, height } = screen.getBoundingClientRect();
  const scaleX = width ? parseFloat(screen.style.width) / width : 1;
  const scaleY = height ? parseFloat(screen.style.height) / height : 1;
  const modifiers = (event.ctrlKey ? 1 : 0) | (event.shiftKey ? 2 : 0) | (event.altKey ? 4 : 0);
  return [Math.round((event.clientX - left) * scaleX), Math.round((event.clientY - top) * scaleY), modifiers, trigger];
}

function useScriptPointerEvents(screenPath: string, onScriptPointer: DispatchScriptPointer | undefined) {
  const surfaceRef = useRef<HTMLDivElement>(null);
  const enabled = onScriptPointer !== undefined;
  const dispatch = useEffectEvent((id: string, event: "Down" | "Up", args: PointerArgs) => {
    onScriptPointer?.(id, event, args);
  });
  useEffect(() => {
    const surface = surfaceRef.current;
    const browser = surface?.ownerDocument.defaultView;
    if (!enabled || !surface || !browser) return;
    const presses = new Map<number, { id: string; screen: HTMLElement; args: PointerArgs }>();

    function down(event: PointerEvent) {
      if (!(event.target instanceof Element) || event.target.closest("[data-script-badge]")) return;
      const hit = event.target.closest<HTMLElement>("[data-render-item]");
      const id = hit?.dataset.renderItem;
      if (!id || !surface?.contains(hit) || hit?.dataset.renderKind === "group" || hit?.dataset.renderVisible !== "true") return;
      const trigger = event.pointerType === "touch" ? 1 : event.button === 0 ? 16 : event.button === 2 ? 18 : undefined;
      if (trigger === undefined) return;
      const screen = hit.closest<HTMLElement>("[data-render-embed], [data-render-screen]") ?? surface;
      const args = pointerArgs(event, screen, trigger);
      presses.set(event.pointerId, { id, screen, args });
      dispatch(id, "Down", args);
    }

    function release(event: PointerEvent) {
      const press = presses.get(event.pointerId);
      if (!press) return;
      presses.delete(event.pointerId);
      const args = press.screen.isConnected ? pointerArgs(event, press.screen, press.args[3]) : press.args;
      dispatch(press.id, "Up", args);
    }

    function releaseOnBlur() {
      const active = [...presses.values()];
      presses.clear();
      for (const press of active) dispatch(press.id, "Up", press.args);
    }

    surface.addEventListener("pointerdown", down);
    browser.addEventListener("pointerup", release, true);
    browser.addEventListener("pointercancel", release, true);
    browser.addEventListener("blur", releaseOnBlur);
    return () => {
      surface.removeEventListener("pointerdown", down);
      browser.removeEventListener("pointerup", release, true);
      browser.removeEventListener("pointercancel", release, true);
      browser.removeEventListener("blur", releaseOnBlur);
    };
  }, [enabled, screenPath]);
  return surfaceRef;
}

export interface ScreenSceneProps {
  scene: ViewScene;
  language: string;
  selection: string | null;
  selectItem: (id: string) => void;
  highlightFallbacks?: boolean;
  stretchEmbeds?: boolean;
  showHidden?: boolean;
  onImageIssues?: (issues: readonly ViewIssue[]) => void;
  onWriteTag?: WriteTag | undefined;
  onScriptPointer?: DispatchScriptPointer | undefined;
  renderScriptBadge?: ((node: ViewNode) => ReactNode) | undefined;
}

export function ScreenScene({
  scene, language, selection, selectItem, highlightFallbacks = false, stretchEmbeds = false, showHidden = false,
  onImageIssues, onWriteTag, onScriptPointer, renderScriptBadge,
}: ScreenSceneProps) {
  const surfaceRef = useScriptPointerEvents(scene.screen.sourcePath, onScriptPointer);
  const images = useImages(scene.images, scene.visibleImages);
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
    ...(!onScriptPointer && { selectItem }), selection, selectedPath, showHidden, highlightFallbacks, stretchEmbeds,
    ...(onWriteTag && { onWriteTag }),
    ...(renderScriptBadge && { renderScriptBadge }),
  }), [selection, selectedPath, selectItem, showHidden, highlightFallbacks, stretchEmbeds, onWriteTag, onScriptPointer, renderScriptBadge]);
  const { screen, nodes } = scene;
  return (
    <div
      ref={surfaceRef}
      className="render-screen"
      data-render-screen={screen.id}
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
