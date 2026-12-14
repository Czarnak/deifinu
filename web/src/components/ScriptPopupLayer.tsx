import { ScreenScene, type ScreenSceneProps } from "../render/view";
import { strings } from "../strings";
import "./scriptPopupLayer.css";

export interface ScriptPopupSurface {
  readonly key: string;
  readonly sceneKey?: string;
  readonly caption: string;
  readonly left: number;
  readonly top: number;
  readonly hideCloseButton: boolean;
  readonly canvas: ScreenSceneProps;
}

export function ScriptPopupLayer({ popups, onClose }: {
  popups: readonly ScriptPopupSurface[];
  onClose: (key: string) => void;
}) {
  if (!popups.length) return null;
  return (
    <div className="script-popup-layer">
      {popups.map(({ key, sceneKey, caption, left, top, hideCloseButton, canvas }) => {
        const name = caption || canvas.scene.screen.name;
        return (
          <section key={key} aria-label={name} className="script-popup" data-script-popup={key}
            style={{ left, top, width: canvas.scene.screen.width }}>
            {(caption || !hideCloseButton) && (
              <div className="script-popup__bar">
                {caption && <span className="script-popup__caption">{caption}</span>}
                {!hideCloseButton && (
                  <button type="button" className="script-popup__close" aria-label={strings.inspector.scripts.closePopup(name)}
                    onClick={() => onClose(key)}>
                    <span aria-hidden="true">×</span>
                  </button>
                )}
              </div>
            )}
            <ScreenScene key={sceneKey ?? key} {...canvas} />
          </section>
        );
      })}
    </div>
  );
}
