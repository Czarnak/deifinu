import {
  createContext, memo, useContext, useEffect, useMemo, useRef, type CSSProperties, type MouseEvent,
} from "react";
import type { RenderBox, RenderItem, RenderScreen } from "../normalize";
import { formatIoOutput } from "./formatIo";
import type { ViewIssue, ViewNode, ViewScene } from "./scene";
import { viewIssueText } from "./scene";
import { ScreenShape } from "./shapes";
import { useImages, type Images } from "./useImages";
import "./screenScene.css";

const Language = createContext("");
const ImageUrls = createContext<Images>(new Map());

type Interaction = {
  selectItem: (id: string) => void;
  selection: string | null;
  selectedPath: ReadonlySet<string>;
  showHidden: boolean;
  highlightFallbacks: boolean;
  stretchEmbeds: boolean;
};

const SceneInteraction = createContext<Interaction>({
  selectItem: () => undefined,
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

const ScreenText = memo(function ScreenText({ item }: { item: RenderItem }) {
  const language = useContext(Language);
  const { field, style } = item;
  const { trim, padding, wrap, multiline } = style;
  const font = localized(item.fonts, language) ?? style.font;
  const unit = localized(field?.unit, language);
  const value = field ? formatIoOutput(field.value, field.format, language) : localized(item.text, language) ?? "";
  const text = unit ? `${value} ${unit}` : value;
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
        overflow: trim === "none" ? "visible" : "hidden",
      }}
    >
      <div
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
      </div>
    </div>
  );
});

function Placeholder({ issue }: { issue: ViewIssue }) {
  const message = viewIssueText(issue);
  return <div className="render-placeholder" title={message}>{message}</div>;
}

const fitMode = { none: "none", fill: "fill", uniform: "contain", "uniform-to-fill": "cover" } as const;

const ScreenGraphic = memo(function ScreenGraphic({ node }: { node: ViewNode }) {
  const urls = useContext(ImageUrls);
  const image = node.item.image;
  if (!image?.path) return null;

  const src = urls.get(image.path);
  if (src === undefined) return null;
  if (src === null) {
    return <Placeholder issue={{ code: "graphic-read", selectionId: node.id, detail: image.name }} />;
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
  if (node.placeholder) return <Placeholder issue={node.placeholder} />;
  if (node.embed) return <EmbeddedScreen embed={node.embed} box={item.box} />;

  switch (item.kind) {
    case "text":
    case "io":
      return <><ScreenShape item={item} /><ScreenText item={item} /></>;
    case "button":
      return <><ScreenShape item={item} /><ScreenGraphic node={node} />
        {item.alternateText ? <>
          <div className="render-button-base"><ScreenText item={item} /></div>
          <div className="render-button-alternate"><ScreenText item={{ ...item, text: item.alternateText }} /></div>
        </> : <ScreenText item={item} />}
      </>;
    case "graphic":
      return <><ScreenShape item={item} /><ScreenGraphic node={node} /></>;
    case "group":
      return null;
    default:
      return <ScreenShape item={item} />;
  }
});

const ScreenNodeView = memo(function ScreenNodeView({ node }: { node: ViewNode }) {
  const { id, item, visible, children } = node;
  const { selectItem, selection, selectedPath, showHidden, highlightFallbacks } = useContext(SceneInteraction);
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
    selectItem(id);
  }
  return (
    <div
      className={className}
      data-render-item={id}
      data-render-kind={item.kind}
      data-render-visible={visible}
      data-render-selected={selected}
      style={style}
      onClick={canSelect ? onClick : undefined}
    >
      {visible && <ItemBody node={node} />}
      {!visible && node.embed && <EmbeddedScreen embed={node.embed} box={item.box} hidden />}
      {children.length > 0 && <NodeList nodes={children} />}
      {visible && Object.values(item.bindingResults ?? {}).some(({ flash }) => flash) && (
        <span className="render-flashing-badge">Flashing</span>
      )}
    </div>
  );
});

const NodeList = memo(function NodeList({ nodes }: { nodes: readonly ViewNode[] }) {
  return nodes.map((node) => <ScreenNodeView key={node.id} node={node} />);
});

export interface ScreenSceneProps {
  scene: ViewScene;
  language: string;
  selection: string | null;
  selectItem: (id: string) => void;
  highlightFallbacks?: boolean;
  stretchEmbeds?: boolean;
  showHidden?: boolean;
  if (item.kind === "symbolic-io") return <><ScreenShape item={item} /><ScreenText item={item} /></>;
  onImageIssue?: (issue: ViewIssue) => void;
}

export function ScreenScene({
  scene, language, selection, selectItem, highlightFallbacks = false, stretchEmbeds = false, showHidden = false,
  onImageIssue,
}: ScreenSceneProps) {
  const images = useImages(scene.images);
  const reportedImages = useRef(new WeakMap<ViewScene, Set<string>>());
  useEffect(() => {
    if (!onImageIssue) return;
    const reported = reportedImages.current.get(scene) ?? new Set<string>();
    reportedImages.current.set(scene, reported);
    for (const { id, item } of scene.byId.values()) {
      if (item.image?.path && images.get(item.image.path) === null && !reported.has(id)) {
        reported.add(id);
        onImageIssue({ code: "graphic-read", selectionId: id, detail: item.image.name });
      }
    }
  }, [images, scene, onImageIssue]);

  const interaction = useMemo(() => {
    const selectedPath = new Set<string>();
    let id = selection;
    while (id && !selectedPath.has(id)) {
      selectedPath.add(id);
      id = scene.byId.get(id)?.parentId ?? null;
    }
    return { selectItem, selection, selectedPath, showHidden, highlightFallbacks, stretchEmbeds };
  }, [scene, selection, selectItem, showHidden, highlightFallbacks, stretchEmbeds]);
  const { screen, nodes } = scene;
  return (
    <div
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
