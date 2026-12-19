import type { Dispatch, RefObject, SetStateAction } from "react";
import type { BundleEntry } from "../bundle";
import type { ScreenView } from "../generated/types";
import type { LiveResolver } from "../render/bindings";
import { languageId } from "../render/bindings/languageId";
import type { RenderModel, ResolveRenderProperties } from "../render/normalize";
import { retirePopupTagScopes, scriptNodeOperable } from "../render/view";
import { resolveScreen } from "../render/view/faceplateInstances";
import type { ScriptUiOrigin, ScriptUiProblem } from "../scripts/scriptSession";
import type { ScriptUiEffect } from "../scripts/scriptWorkerProtocol";
import { strings } from "../strings";
import {
  sceneSession,
  type OpenPopup,
  type SceneSession,
  type ScriptSurfaces,
} from "./sceneSession";
import type {
  ExampleScreenSelection,
  LocalScreenNavigation,
  ScriptFocus,
} from "./screenNavigation";
import {
  resolveScriptSceneItem,
  rootScriptInstance,
  scriptObjectPath,
  uniformScriptObjectPath,
  type ScriptScenePlacement,
} from "./scriptScene";

const scriptUiText = strings.inspector.scripts.uiProblems;

/** The mounted screen, its popups and the setters that a script's UI effects may change. */
export interface ScriptUiHost {
  activePath: string | undefined;
  currentPopups: RefObject<readonly OpenPopup[]>;
  entries: ReadonlyMap<string, BundleEntry>;
  example: ExampleScreenSelection | undefined;
  live: LiveResolver | undefined;
  model: RenderModel | undefined;
  nextPopup: RefObject<number>;
  onClosePopup: (key: string) => void;
  resolveProperties: ResolveRenderProperties | undefined;
  rootSession: SceneSession;
  screenRootIds: ReadonlyMap<string, string>;
  screens: readonly ScreenView[];
  setLocalNavigation: Dispatch<
    SetStateAction<LocalScreenNavigation | undefined>
  >;
  setLoginRequest: Dispatch<SetStateAction<object | undefined>>;
  setPopups: Dispatch<SetStateAction<readonly OpenPopup[]>>;
  setScriptFocus: Dispatch<SetStateAction<ScriptFocus | undefined>>;
}

/** Applies the screen changes, popups, language, login and focus requests of one script run, in order. */
export function routeScriptUi(
  host: ScriptUiHost,
  origin: ScriptUiOrigin,
  effects: readonly ScriptUiEffect[],
): readonly ScriptUiProblem[] {
  const {
    activePath,
    currentPopups,
    entries,
    example,
    live,
    model,
    nextPopup,
    onClosePopup,
    resolveProperties,
    rootSession,
    screenRootIds,
    screens,
    setLocalNavigation,
    setLoginRequest,
    setPopups,
    setScriptFocus,
  } = host;
  let activeSession = rootSession;
  function currentMounts(): ScriptSurfaces {
    const open = [
      { key: rootScriptInstance, session: activeSession },
      ...currentPopups.current,
    ];
    return new Map(
      open.flatMap(({ key, session }) => {
        const snapshot = session.getSnapshot();
        const surface = { key, session, snapshot };
        return [...snapshot.scriptScenes.byKey].map(
          ([key, placement]) => [key, { surface, placement }] as const,
        );
      }),
    );
  }
  const originalMounts = currentMounts();
  const caller = originalMounts.get(origin.instanceKey);
  if (!caller || caller.placement.screen.sourcePath !== origin.sourcePath)
    return [];
  function mountPath(
    entry: ScriptScenePlacement,
    mounts = originalMounts,
  ): string {
    if (entry.parentKey === undefined)
      return (
        currentPopups.current.find(({ key }) => key === entry.key)?.path ?? "/"
      );
    const parent = mounts.get(entry.parentKey);
    const container =
      entry.containerId &&
      parent?.surface.snapshot.scene?.byId.get(entry.containerId);
    return parent && container
      ? scriptObjectPath(
          container.item.name,
          mountPath(parent.placement, mounts),
        )
      : "/";
  }
  function findObject(path: string) {
    const mounted = currentMounts();
    const placements = new Map(
      [...mounted].map(([key, { placement }]) => [key, placement]),
    );
    const uniform = uniformScriptObjectPath(path);
    let found: ReturnType<typeof resolveScriptSceneItem> = undefined;
    if (uniform.startsWith("/")) {
      const absolute = scriptObjectPath(uniform);
      const popup = currentPopups.current
        .filter(({ path }) => absolute.startsWith(`${path}/`))
        .sort((left, right) => right.path.length - left.path.length)[0];
      if (popup) {
        found = resolveScriptSceneItem(
          placements,
          popup.key,
          absolute.slice(popup.path.length + 1),
        );
        if (!found) return undefined;
      }
    }
    found ??= resolveScriptSceneItem(placements, origin.instanceKey, uniform);
    const surface = found && mounted.get(found.placement.key)?.surface;
    return surface && found ? { ...found, surface } : undefined;
  }
  const callerPath = mountPath(caller.placement);
  const branchPath =
    currentPopups.current.find(({ key }) => key === caller.surface.key)?.path ??
    "/";
  const problems: ScriptUiProblem[] = [];
  let rootPath = activePath;
  const openedInBatch = new Set<string>();
  function retireUnpublishedPopup(popup: OpenPopup) {
    if (live && openedInBatch.delete(popup.session.tagNamespace))
      retirePopupTagScopes(live.store, popup.session.tagNamespace);
  }
  function closePopup(popup: OpenPopup) {
    onClosePopup(popup.key);
    retireUnpublishedPopup(popup);
  }
  for (const effect of effects) {
    if (effect.kind === "changeScreen" || effect.kind === "openPopup") {
      let popupPath: string | undefined;
      if (effect.kind === "openPopup") {
        if (!effect.name || /^(?:\.|\.\.)$|[/\\]/.test(effect.name)) {
          problems.push({
            code: "invalid-popup-name",
            message: scriptUiText.invalidPopupName,
          });
          continue;
        }
        const parent = effect.parentScreenPath
          ? scriptObjectPath(
              effect.parentScreenPath,
              callerPath,
              branchPath,
            ).replace(/\/Screen$/, "") || "/"
          : "/";
        const mounts = currentMounts();
        if (
          effect.parentScreenPath &&
          ![...mounts.values()].some(
            ({ placement }) => mountPath(placement, mounts) === parent,
          )
        ) {
          problems.push({
            code: "popup-parent-not-found",
            message: scriptUiText.popupParentNotFound(effect.parentScreenPath),
          });
          continue;
        }
        popupPath = scriptObjectPath(effect.name, parent);
        const prior = currentPopups.current.find(
          (popup) => popup.path === popupPath,
        );
        if (prior) {
          if (effect.toggleOpen) closePopup(prior);
          continue;
        }
      }
      const target =
        model &&
        resolveScreen(model.screens, caller.placement.screen, effect.screen);
      const screenView =
        target &&
        screens.find(({ sourcePath }) => sourcePath === target.sourcePath);
      if (!target || !screenView) {
        problems.push({
          code: "screen-not-in-bundle",
          message: scriptUiText.screenNotInBundle(effect.screen),
        });
        continue;
      }
      if (effect.kind === "changeScreen") {
        const window = uniformScriptObjectPath(effect.window);
        const callerWindow =
          window === "." ? caller.placement.parentKey : undefined;
        const topLevel =
          window === "~" ||
          window === "~/" ||
          (window === "." && callerWindow === undefined);
        if (topLevel && caller.surface.key !== rootScriptInstance) {
          const popup = currentPopups.current.find(
            ({ key }) => key === caller.surface.key,
          );
          if (!popup || target.sourcePath === popup.screen.sourcePath) continue;
          popup.session.detach();
          retireUnpublishedPopup(popup);
          // The shell outlives the previous screen's tag scopes and pending unload handlers.
          const tagNamespace = `popup:${++nextPopup.current}`;
          const session = sceneSession(
            target,
            model,
            entries,
            screenRootIds,
            resolveProperties,
            live,
            popup.key,
            tagNamespace,
          );
          session.setPreview({ mode: "at-rest", visibility: new Map() });
          openedInBatch.add(tagNamespace);
          currentPopups.current = currentPopups.current.map((entry) =>
            entry === popup ? { ...popup, screen: screenView, session } : entry,
          );
          setPopups(currentPopups.current);
          setScriptFocus((focus) =>
            focus?.surfaceKey === popup.key ? undefined : focus,
          );
        } else if (!window || window === "//" || topLevel) {
          if (rootPath === target.sourcePath) continue;
          rootPath = target.sourcePath;
          activeSession = sceneSession(
            target,
            model,
            entries,
            screenRootIds,
            resolveProperties,
            live,
          );
          activeSession.setPreview({ mode: "at-rest", visibility: new Map() });
          setScriptFocus(undefined);
          setLocalNavigation({
            example,
            path: target.sourcePath,
            session: activeSession,
          });
        } else {
          const parent =
            callerWindow === undefined
              ? undefined
              : currentMounts().get(callerWindow);
          const container = caller.placement.containerId;
          const node =
            parent && container
              ? parent.surface.snapshot.scene?.byId.get(container)
              : undefined;
          const resolved =
            callerWindow === undefined
              ? findObject(window)
              : node && parent && { ...parent, node };
          if (resolved?.node.item.kind === "window") {
            resolved.surface.session.changeWindow(
              resolved.placement.key,
              resolved.node.id,
              target,
            );
          } else
            problems.push({
              code: "screen-window-not-found",
              message: scriptUiText.screenWindowNotFound(effect.window),
            });
        }
        continue;
      }
      if (popupPath === undefined) continue;
      const key = `popup:${++nextPopup.current}`;
      const { caption, left, top, hideCloseButton } = effect;
      const session = sceneSession(
        target,
        model,
        entries,
        screenRootIds,
        resolveProperties,
        live,
        key,
      );
      session.setPreview({ mode: "at-rest", visibility: new Map() });
      openedInBatch.add(key);
      currentPopups.current = [
        ...currentPopups.current,
        {
          key,
          path: popupPath,
          screen: screenView,
          caption,
          left,
          top,
          hideCloseButton,
          session,
        },
      ];
      setPopups(currentPopups.current);
    } else if (effect.kind === "closePopup") {
      const path = scriptObjectPath(effect.path, callerPath, branchPath);
      const popup = currentPopups.current.find((entry) => entry.path === path);
      if (popup) closePopup(popup);
      else
        problems.push({
          code: "popup-not-found",
          message: scriptUiText.popupNotFound(effect.path),
        });
    } else if (effect.kind === "language") {
      const language =
        effect.lcid > 0 &&
        caller.placement.screen.languages.find(
          (culture) => languageId(culture) === effect.lcid,
        );
      if (language) live?.store.setLanguage(language);
      else
        problems.push({
          code: "unknown-language",
          message: scriptUiText.unknownLanguage(effect.lcid),
        });
    } else if (effect.kind === "login") {
      setLoginRequest({});
    } else if (effect.kind === "focus") {
      const resolved = findObject(effect.path);
      if (resolved && scriptNodeOperable(resolved.node)) {
        setScriptFocus({
          example,
          surfaceKey: resolved.surface.key,
          request: { nodeId: resolved.node.id },
        });
      } else
        problems.push({
          code: "script-focus-target",
          message: scriptUiText.cannotFocusItem(effect.path),
        });
    }
  }
  return problems;
}
