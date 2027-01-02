import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { FitIcon } from "./Icons";
import { useWorkspaceViewport } from "./useWorkspaceViewport";
import { WorkspaceZoom } from "./WorkspaceZoom";
import { strings } from "../strings";

const text = strings.inspector.render;

export function RenderViewport({ width, height, overlay, foreground, children,
  showOutside = false, onShowOutsideChange }: {
  width: number;
  height: number;
  showOutside?: boolean;
  onShowOutsideChange?: (show: boolean) => void;
  overlay: ReactNode;
  foreground?: ReactNode;
  children: ReactNode;
}) {
  const workspace = useWorkspaceViewport({ width, height, identity: "simulation", enabled: showOutside });
  const { viewport: frame, stage, pixels } = workspace;
  const normalScroll = useRef<{ left: number; top: number } | null>(null);
  const [zoom, setZoom] = useState<"fit" | "actual">("fit");
  const [fitScale, setFitScale] = useState(1);
  const [image, setImage] = useState<{ file: File; url: string } | null>(null);
  const [invalidImage, setInvalidImage] = useState<File | null>(null);
  const [blend, setBlend] = useState(50);
  const [offsetX, setOffsetX] = useState(0);
  const [offsetY, setOffsetY] = useState(0);

  useLayoutEffect(() => {
    const scroll = normalScroll.current;
    if (!showOutside && frame.current && scroll) {
      frame.current.scrollTo?.(scroll);
      normalScroll.current = null;
    }
  }, [frame, showOutside]);

  useEffect(() => {
    const element = frame.current;
    if (!element || showOutside || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      if (element.clientWidth === 0 || element.clientHeight === 0) return;
      setFitScale(Math.min(element.clientWidth / width, element.clientHeight / height, 1));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => observer.disconnect();
  }, [width, height, showOutside, frame]);

  useEffect(() => {
    if (image) return () => URL.revokeObjectURL(image.url);
  }, [image]);

  const activeImage = image && invalidImage !== image.file ? image : null;
  const scale = showOutside ? workspace.scale : zoom === "fit" ? fitScale : 1;
  const extent = showOutside ? 3 : 1;
  return (
    <>
      <div className="screen-inspector__render-tools">
        {showOutside ? <WorkspaceZoom view={workspace} /> :
        <div className="screen-inspector__zoom" role="group" aria-label={text.zoom}>
          <button type="button" aria-pressed={zoom === "fit"} onClick={() => setZoom("fit")}>
            <FitIcon size={14} />
            {text.fit}
          </button>
          <button type="button" aria-pressed={zoom === "actual"} onClick={() => setZoom("actual")}>
            {text.actual}
          </button>
        </div>}
        {onShowOutsideChange && (
          <label>
            <input type="checkbox" checked={showOutside} onChange={(event) => {
              const next = event.currentTarget.checked;
              if (next && frame.current) {
                normalScroll.current = { left: frame.current.scrollLeft, top: frame.current.scrollTop };
              }
              onShowOutsideChange(next);
            }} />
            Show outside screen
          </label>
        )}
        <label>
          {text.compare}
          <input
            type="file"
            accept="image/png,image/jpeg,image/webp,image/bmp"
            aria-label={text.compare}
            className="screen-inspector__screenshot-input"
            onChange={(event) => {
              const next = event.currentTarget.files?.[0];
              if (!next) return;
              setImage({ file: next, url: URL.createObjectURL(next) });
              setInvalidImage(null);
              event.currentTarget.value = "";
            }}
          />
        </label>
        {image && (
          <button type="button" onClick={() => setImage(null)}>{text.removeScreenshot}</button>
        )}
      </div>
      {image && invalidImage === image.file && <p role="status">{text.screenshotError}</p>}
      {activeImage && (
        <div className="screen-inspector__render-tools">
          <label>
            {text.screenshotOpacity}
            <input type="range" min={0} max={100} value={blend}
              onChange={(event) => setBlend(event.currentTarget.valueAsNumber)} />
            <output>{blend}%</output>
          </label>
          <label>
            {text.offsetX}
            <input type="number" step={1} value={offsetX}
              onChange={(event) => setOffsetX(event.currentTarget.valueAsNumber || 0)} />
          </label>
          <label>
            {text.offsetY}
            <input type="number" step={1} value={offsetY}
              onChange={(event) => setOffsetY(event.currentTarget.valueAsNumber || 0)} />
          </label>
        </div>
      )}
      <div className="screen-inspector__render-frame" ref={frame} data-show-outside={showOutside}
        data-pan={workspace.panning} tabIndex={showOutside ? 0 : undefined}
        {...(showOutside ? workspace.panProps : {})}>
        <div className="screen-inspector__render-size" ref={stage}
          style={{ width: width * extent * scale, height: height * extent * scale }}>
          <div className="screen-inspector__render-pixels" ref={pixels} style={{
            width, height, transform: `scale(${scale})`,
            ...(showOutside && { left: width * scale, top: height * scale, outlineWidth: 1 / scale }),
          }}>
            {activeImage && (
              <div className="screen-inspector__comparison">
                <img className="screen-inspector__screenshot" src={activeImage.url} alt=""
                  style={{ left: offsetX, top: offsetY }} onError={() => setInvalidImage(activeImage.file)} />
              </div>
            )}
            <div className="screen-inspector__render-content"
              style={activeImage ? { opacity: (100 - blend) / 100 } : undefined}>
              {children}
            </div>
            {overlay && <div className="screen-inspector__render-overlay">{overlay}</div>}
            {foreground}
          </div>
        </div>
      </div>
    </>
  );
}
