import type { MouseEvent } from "react";
import { FitIcon, ZoomInIcon, ZoomOutIcon } from "./Icons";
import type { useWorkspaceViewport } from "./useWorkspaceViewport";
import "./projectObjectCanvas.css";

export function WorkspaceZoom({ view }: { view: ReturnType<typeof useWorkspaceViewport> }) {
  const { scale, minimumZoom, maximumZoom, zoomOut, zoomIn, fitMode, centerScreen, centerWorkspace, resetZoom } = view;
  const command = (run: () => void) => (event: MouseEvent<HTMLButtonElement>) => {
    run();
    if (event.detail > 0) view.viewport.current?.focus({ preventScroll: true });
  };
  return (
    <div className="project-canvas__zoom" role="group" aria-label="Canvas zoom">
      <button type="button" className="btn-secondary btn-icon" aria-label="Zoom out" title="Zoom out"
        disabled={scale <= minimumZoom} onClick={command(zoomOut)}>
        <ZoomOutIcon size={15} />
      </button>
      <output aria-label="Zoom level">{Math.max(1, Math.round(scale * 100))}%</output>
      <button type="button" className="btn-secondary btn-icon" aria-label="Zoom in" title="Zoom in"
        disabled={scale >= maximumZoom} onClick={command(zoomIn)}>
        <ZoomInIcon size={15} />
      </button>
      <button type="button" className="btn-secondary" aria-pressed={fitMode === "screen"} onClick={command(centerScreen)}>
        <FitIcon size={14} /> Center screen
      </button>
      <button type="button" className="btn-secondary" aria-pressed={fitMode === "workspace"} onClick={command(centerWorkspace)}>
        Center workspace
      </button>
      <button type="button" className="btn-secondary" aria-pressed={fitMode === null && scale === 1}
        title="Actual size" onClick={command(resetZoom)}>100%</button>
    </div>
  );
}
