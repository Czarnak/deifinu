import { useState, type DragEvent, type FormEvent } from "react";
import { entriesFromDataTransfer, type BundleEntry } from "../bundle";
import { canPickBrowserProject } from "../editor/projectStorage";
import { strings } from "../strings";
import type { HostTransport } from "../transport";
import {
  DownloadIcon, EditIcon, EyeIcon, FolderIcon, LayersIcon, PlusIcon,
  RegistryIcon, ScreensIcon, ShieldCheckIcon, TiaSyncIcon,
} from "./Icons";

const text = strings.open;

interface StartupMenuProps {
  transport: HostTransport;
  liveBusy: boolean;
  hasLiveCheckIssue: boolean;
  onOpenBundle: (entries: BundleEntry[] | Promise<BundleEntry[]>) => void;
  onOpenArchiveFile: (file: File) => void;
  onTriggerBundleFolder: () => void;
  onTriggerBundleZip: () => void;
  onExample: () => void;
  onDesktopNewProject: () => void;
  onDesktopOpenProject: () => void;
  onDesktopNewFromBundle: () => void;
  onBrowserNewProject: (name: string) => void;
  onBrowserOpenInPlace: () => void;
  onBrowserOpenFolder: () => void;
  onBrowserOpenZip: () => void;
  onOpenTiaHub?: (() => void) | undefined;
  onOpenRegistry?: (() => void) | undefined;
  onOpenSystemCheck?: ((opener: HTMLButtonElement) => void) | undefined;
}

export function StartupMenu({
  transport,
  liveBusy,
  hasLiveCheckIssue,
  onOpenBundle,
  onOpenArchiveFile,
  onTriggerBundleFolder,
  onTriggerBundleZip,
  onExample,
  onDesktopNewProject,
  onDesktopOpenProject,
  onDesktopNewFromBundle,
  onBrowserNewProject,
  onBrowserOpenInPlace,
  onBrowserOpenFolder,
  onBrowserOpenZip,
  onOpenTiaHub,
  onOpenRegistry,
  onOpenSystemCheck,
}: StartupMenuProps) {
  const isDesktop = transport.mode === "desktop";
  const [isDragging, setDragging] = useState(false);
  const [creatingWebProject, setCreatingWebProject] = useState(false);

  const dragOver = (event: DragEvent): void => {
    event.preventDefault();
    setDragging(true);
  };
  const dragLeave = (event: DragEvent): void => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
  };
  const drop = (event: DragEvent): void => {
    event.preventDefault();
    setDragging(false);
    const { files, items } = event.dataTransfer;
    const file = files.length === 1 ? files[0] : undefined;
    if (
      file
      && /\.(deifinu|zip)$/i.test(file.name)
      && items[0]?.webkitGetAsEntry()?.isDirectory !== true
    ) {
      onOpenArchiveFile(file);
    } else {
      onOpenBundle(entriesFromDataTransfer(items));
    }
  };

  function submitWebProject(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const raw = new FormData(event.currentTarget).get("name");
    const name = typeof raw === "string" ? raw.trim() : "";
    if (!name) return;
    setCreatingWebProject(false);
    onBrowserNewProject(name);
  }

  return (
    <section className="startup-menu" aria-labelledby="open-heading">
      <div className="startup-menu__card">
        <div className="startup-menu__left">
          <div className="startup-menu__brand">
            <span className="startup-menu__logo" aria-hidden="true">
              <ScreensIcon size={18} />
            </span>
            <div>
              <h2 id="open-heading">{text.welcomeHeading}</h2>
              <p className="muted">Inspect, simulate, and edit WinCC Unified screens in one unified workspace.</p>
            </div>
          </div>

          <div className="startup-menu__group">
            <h3>Editable projects</h3>
            {isDesktop ? (
              <div className="startup-menu__actions">
                <button type="button" disabled={liveBusy} onClick={onDesktopOpenProject}>
                  <EditIcon size={15} />
                  Open project
                </button>
                <button type="button" className="btn-secondary" disabled={liveBusy} onClick={onDesktopNewProject}>
                  <PlusIcon size={15} />
                  New project
                </button>
                <button type="button" className="btn-secondary" disabled={liveBusy} onClick={onDesktopNewFromBundle}>
                  <FolderIcon size={15} />
                  New project from bundle
                </button>
              </div>
            ) : (
              <div className="startup-menu__actions">
                {creatingWebProject ? (
                  <form className="startup-menu__new-form" onSubmit={submitWebProject}>
                    <label>
                      Project name
                      <input name="name" required maxLength={100} placeholder="e.g. Mixer line HMI" autoFocus />
                    </label>
                    <div className="startup-menu__new-actions">
                      <button type="submit">Create</button>
                      <button type="button" className="btn-secondary" onClick={() => setCreatingWebProject(false)}>Cancel</button>
                    </div>
                  </form>
                ) : (
                  <button type="button" onClick={() => setCreatingWebProject(true)}>
                    <PlusIcon size={15} />
                    New project
                  </button>
                )}
                {canPickBrowserProject() && (
                  <button type="button" className="btn-secondary" onClick={onBrowserOpenInPlace}>
                    <EditIcon size={15} />
                    Open project for in-place saving
                  </button>
                )}
                <button type="button" className="btn-secondary" onClick={onBrowserOpenFolder}>
                  <FolderIcon size={15} />
                  Open project folder
                </button>
                <button type="button" className="btn-secondary" onClick={onBrowserOpenZip}>
                  <DownloadIcon size={15} />
                  Open project ZIP
                </button>
              </div>
            )}
          </div>

          <div className="startup-menu__group">
            <h3>Quick start</h3>
            <button type="button" className="btn-secondary startup-menu__full" onClick={onExample}>
              <EyeIcon size={15} />
              {text.exampleButton}
            </button>
          </div>
        </div>

        <div className="startup-menu__right">
          <div
            className={isDragging ? "startup-menu__drop is-dragging" : "startup-menu__drop"}
            onDragOver={dragOver}
            onDragLeave={dragLeave}
            onDrop={drop}
          >
            <span className="drop-zone__icon" aria-hidden="true">
              <LayersIcon size={22} />
            </span>
            <h3>Open a bundle</h3>
            <p className="muted">{text.dropHint}</p>
            <div className="drop-zone__actions">
              <button type="button" onClick={onTriggerBundleFolder}>{text.button}</button>
              <button type="button" className="btn-secondary" onClick={onTriggerBundleZip}>{text.archiveButton}</button>
            </div>
          </div>

          {isDesktop && (
            <div className="startup-menu__desktop-links" aria-label="Engineering tools">
              {onOpenTiaHub && (
                <button type="button" className="startup-menu__tile" onClick={onOpenTiaHub}>
                  <TiaSyncIcon size={16} />
                  <span>
                    <strong>TIA Portal &amp; VCI</strong>
                    <small>Read live, open VCI workspace, compile, or export</small>
                  </span>
                </button>
              )}
              {onOpenRegistry && (
                <button type="button" className="startup-menu__tile" onClick={onOpenRegistry}>
                  <RegistryIcon size={16} />
                  <span>
                    <strong>Faceplate registry</strong>
                    <small>Manage local definitions and capture reviews</small>
                  </span>
                </button>
              )}
              {onOpenSystemCheck && (
                <button
                  type="button"
                  className="startup-menu__tile"
                  onClick={(event) => onOpenSystemCheck(event.currentTarget)}
                >
                  <ShieldCheckIcon size={16} />
                  <span>
                    <strong>{strings.systemCheck.heading}</strong>
                    <small>{hasLiveCheckIssue ? "TIA prerequisite warning — review" : "Review desktop and offline readiness"}</small>
                  </span>
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
