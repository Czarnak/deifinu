import { useEffect, useRef } from "react";
import { strings } from "../strings";
import type { HostTransport } from "../transport";
import {
  CloseIcon, DownloadIcon, EditIcon, EyeIcon, FolderIcon, HomeIcon,
  MoonIcon, PlusIcon, RegistryIcon, SaveIcon, ShieldCheckIcon, SunIcon, TiaSyncIcon,
} from "./Icons";
import { ViewerLegalDocuments } from "./ViewerLegalDocuments";

export interface MainMenuDrawerProps {
  open: boolean;
  onClose: () => void;
  transport: HostTransport;
  theme: "light" | "dark";
  onToggleTheme: () => void;
  liveBusy: boolean;
  hasProject: boolean;
  hasBundle: boolean;
  canEditBundle: boolean;
  canSave: boolean;
  zipBlocked: boolean;
  onNewProject: () => void;
  onOpenProject: () => void;
  onNewProjectFromBundle?: (() => void) | undefined;
  onOpenBundleFolder: () => void;
  onOpenBundleZip: () => void;
  onOpenExample: () => void;
  onSaveProject?: (() => void) | undefined;
  onDownloadZip?: (() => void) | undefined;
  onPromoteBundle?: (() => void) | undefined;
  onReturnHome: () => void;
  onSelectTia?: (() => void) | undefined;
  onSelectRegistry?: (() => void) | undefined;
  onOpenSystemCheck?: ((opener?: HTMLElement) => void) | undefined;
}

const commit = import.meta.env.DEIFINU_COMMIT;

export function MainMenuDrawer({
  open,
  onClose,
  transport,
  theme,
  onToggleTheme,
  liveBusy,
  hasProject,
  hasBundle,
  canEditBundle,
  canSave,
  zipBlocked,
  onNewProject,
  onOpenProject,
  onNewProjectFromBundle,
  onOpenBundleFolder,
  onOpenBundleZip,
  onOpenExample,
  onSaveProject,
  onDownloadZip,
  onPromoteBundle,
  onReturnHome,
  onSelectTia,
  onSelectRegistry,
  onOpenSystemCheck,
}: MainMenuDrawerProps) {
  const isDesktop = transport.mode === "desktop";
  const closeButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    closeButton.current?.focus();
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const act = (fn?: () => void) => () => {
    onClose();
    fn?.();
  };

  return (
    <>
      <div className="menu-backdrop" aria-hidden="true" onClick={onClose} />
      <aside
        className="menu-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="Deifinu menu"
      >
        <div className="menu-drawer__header">
          <span className="menu-drawer__title">Deifinu Menu</span>
          <button
            ref={closeButton}
            type="button"
            className="btn-ghost btn-icon"
            aria-label="Close menu"
            onClick={onClose}
          >
            <CloseIcon size={16} />
          </button>
        </div>

        <div className="menu-drawer__body">
          <section className="menu-drawer__group" aria-labelledby="menu-create-open">
            <h3 id="menu-create-open">Create &amp; Open</h3>
            <button
              type="button"
              className="menu-drawer__item"
              disabled={liveBusy}
              onClick={act(onNewProject)}
            >
              <PlusIcon size={16} />
              <span>
                <strong>New project</strong>
                <small>Start a blank editable WinCC Unified folder</small>
              </span>
            </button>
            <button
              type="button"
              className="menu-drawer__item"
              disabled={liveBusy}
              onClick={act(onOpenProject)}
            >
              <EditIcon size={16} />
              <span>
                <strong>Open project</strong>
                <small>Continue editing a .deifinu folder or archive</small>
              </span>
            </button>
            {isDesktop && onNewProjectFromBundle && (
              <button
                type="button"
                className="menu-drawer__item"
                disabled={liveBusy}
                onClick={act(onNewProjectFromBundle)}
              >
                <FolderIcon size={16} />
                <span>
                  <strong>New project from bundle</strong>
                  <small>Copy a captured bundle into an editable project</small>
                </span>
              </button>
            )}
            <button type="button" className="menu-drawer__item" onClick={act(onOpenBundleFolder)}>
              <FolderIcon size={16} />
              <span>
                <strong>Open bundle</strong>
                <small>Inspect and simulate a bundle folder</small>
              </span>
            </button>
            <button type="button" className="menu-drawer__item" onClick={act(onOpenBundleZip)}>
              <DownloadIcon size={16} />
              <span>
                <strong>Open ZIP bundle</strong>
                <small>Open a portable .deifinu or .zip archive</small>
              </span>
            </button>
            <button type="button" className="menu-drawer__item" onClick={act(onOpenExample)}>
              <EyeIcon size={16} />
              <span>
                <strong>Open example</strong>
                <small>Explore the synthetic Dynamics demo offline</small>
              </span>
            </button>
          </section>

          {(hasProject || hasBundle) && (
            <section className="menu-drawer__group" aria-labelledby="menu-workspace">
              <h3 id="menu-workspace">Current Workspace</h3>
              {hasProject && canSave && onSaveProject && (
                <button type="button" className="menu-drawer__item" onClick={act(onSaveProject)}>
                  <SaveIcon size={16} />
                  <span>
                    <strong>Save project</strong>
                    <small>Write draft changes to disk (Ctrl+S)</small>
                  </span>
                </button>
              )}
              {hasProject && !isDesktop && onDownloadZip && (
                <button
                  type="button"
                  className="menu-drawer__item"
                  disabled={zipBlocked}
                  onClick={act(onDownloadZip)}
                >
                  <DownloadIcon size={16} />
                  <span>
                    <strong>Download project ZIP</strong>
                    <small>Keep an editable copy of your project</small>
                  </span>
                </button>
              )}
              {!hasProject && hasBundle && canEditBundle && onPromoteBundle && (
                <button type="button" className="menu-drawer__item" disabled={liveBusy} onClick={act(onPromoteBundle)}>
                  <EditIcon size={16} />
                  <span>
                    <strong>Convert to editable draft</strong>
                    <small>Edit screens, tags, and scripts in place</small>
                  </span>
                </button>
              )}
              <button type="button" className="menu-drawer__item" disabled={liveBusy} onClick={act(onReturnHome)}>
                <HomeIcon size={16} />
                <span>
                  <strong>Return to Start menu</strong>
                  <small>{hasProject ? "Close project and go home" : "Go back to the startup menu"}</small>
                </span>
              </button>
            </section>
          )}

          <section className="menu-drawer__group" aria-labelledby="menu-tools">
            <h3 id="menu-tools">Tools &amp; Environment</h3>
            {isDesktop && onSelectTia && (
              <button type="button" className="menu-drawer__item" onClick={act(onSelectTia)}>
                <TiaSyncIcon size={16} />
                <span>
                  <strong>TIA Portal &amp; VCI</strong>
                  <small>Read live, pick VCI workspace, compile, or export</small>
                </span>
              </button>
            )}
            {isDesktop && onSelectRegistry && (
              <button type="button" className="menu-drawer__item" onClick={act(onSelectRegistry)}>
                <RegistryIcon size={16} />
                <span>
                  <strong>Faceplate registry</strong>
                  <small>Review captures and manage local definitions</small>
                </span>
              </button>
            )}
            {isDesktop && onOpenSystemCheck && (
              <button
                type="button"
                className="menu-drawer__item"
                onClick={(event) => {
                  const target = event.currentTarget;
                  onClose();
                  onOpenSystemCheck(target);
                }}
              >
                <ShieldCheckIcon size={16} />
                <span>
                  <strong>{strings.systemCheck.heading}</strong>
                  <small>Check desktop, offline, and TIA requirements</small>
                </span>
              </button>
            )}
            <button type="button" className="menu-drawer__item" onClick={onToggleTheme}>
              {theme === "dark" ? <SunIcon size={16} /> : <MoonIcon size={16} />}
              <span>
                <strong>{theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}</strong>
                <small>Applies instantly across the workspace</small>
              </span>
            </button>
          </section>
        </div>

        <footer className="menu-drawer__footer">
          <span>{strings.app.version} {import.meta.env.DEIFINU_VERSION}</span>
          <span>
            {strings.app.commit}{" "}
            <code title={commit ?? undefined}>{commit?.slice(0, 12) ?? strings.app.unknownCommit}</code>
          </span>
          {isDesktop && <ViewerLegalDocuments transport={transport} />}
        </footer>
      </aside>
    </>
  );
}
