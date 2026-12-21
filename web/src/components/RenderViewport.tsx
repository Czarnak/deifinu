import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { FitIcon } from "./Icons";
import { strings } from "../strings";

const text = strings.inspector.render;

export function RenderViewport({ width, height, overlay, foreground, children }: {
  width: number;
  height: number;
  overlay: ReactNode;
  foreground?: ReactNode;
  children: ReactNode;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState<"fit" | "actual">("fit");
  const [fitScale, setFitScale] = useState(1);
  const [image, setImage] = useState<{ file: File; url: string } | null>(null);
  const [invalidImage, setInvalidImage] = useState<File | null>(null);
  const [blend, setBlend] = useState(50);
  const [offsetX, setOffsetX] = useState(0);
  const [offsetY, setOffsetY] = useState(0);

  useEffect(() => {
    const element = frame.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      if (element.clientWidth === 0 || element.clientHeight === 0) return;
      setFitScale(Math.min(element.clientWidth / width, element.clientHeight / height, 1));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => observer.disconnect();
  }, [width, height]);

  useEffect(() => {
    if (image) return () => URL.revokeObjectURL(image.url);
  }, [image]);

  const activeImage = image && invalidImage !== image.file ? image : null;
  const scale = zoom === "fit" ? fitScale : 1;
  return (
    <>
      <div className="screen-inspector__render-tools">
        <div className="screen-inspector__zoom" role="group" aria-label={text.zoom}>
          <button type="button" aria-pressed={zoom === "fit"} onClick={() => setZoom("fit")}>
            <FitIcon size={14} />
            {text.fit}
          </button>
          <button type="button" aria-pressed={zoom === "actual"} onClick={() => setZoom("actual")}>
            {text.actual}
          </button>
        </div>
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
      <div className="screen-inspector__render-frame" ref={frame}>
        <div className="screen-inspector__render-size" style={{ width: width * scale, height: height * scale }}>
          <div className="screen-inspector__render-pixels" style={{ width, height, transform: `scale(${scale})` }}>
            {activeImage && (
              <img className="screen-inspector__screenshot" src={activeImage.url} alt=""
                style={{ left: offsetX, top: offsetY }} onError={() => setInvalidImage(activeImage.file)} />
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
