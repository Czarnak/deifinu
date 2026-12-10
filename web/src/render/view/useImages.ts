import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { BundleEntry } from "../../bundle";
import { imageMime } from "./scene";

type Entries = ReadonlyMap<string, BundleEntry>;
export type Images = ReadonlyMap<string, string | null>;

const emptyEntries: Entries = new Map();
const emptyDemand: ReadonlySet<string> = new Set();
const parallelReads = 4;

interface ImageRequest {
  entry: BundleEntry;
  url?: string;
}

type LoadedImages = ReadonlyMap<string, { entry: BundleEntry; value: string | null }>;

function revoke(request: ImageRequest) {
  if (request.url === undefined) return;
  URL.revokeObjectURL(request.url);
  delete request.url;
}

/** Owns object URLs and the read queue for one mounted scene renderer. */
class ImageLoader {
  private readonly requests = new Map<string, ImageRequest>();
  private readonly queued = new Map<string, BundleEntry>();
  private readonly listeners = new Set<() => void>();
  private loaded: LoadedImages = new Map();
  private inFlight = 0;

  readonly snapshot = (): LoadedImages => this.loaded;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  replace(entries: Entries, demand: ReadonlySet<string>) {
    let remaining: Map<string, { entry: BundleEntry; value: string | null }> | undefined;
    for (const [path, request] of this.requests) {
      if (entries.get(path) === request.entry) continue;
      this.requests.delete(path);
      revoke(request);
      if (this.loaded.has(path)) {
        remaining ??= new Map(this.loaded);
        remaining.delete(path);
      }
    }
    this.queued.clear();
    for (const path of demand) {
      const entry = entries.get(path);
      if (entry && !this.requests.has(path)) this.queued.set(path, entry);
    }
    if (remaining) this.publish(remaining);
    this.readQueued();
  }

  private publish(loaded: LoadedImages) {
    this.loaded = loaded;
    for (const listener of this.listeners) listener();
  }

  private readQueued() {
    for (const [path, entry] of this.queued) {
      if (this.inFlight >= parallelReads) break;
      this.queued.delete(path);
      const request: ImageRequest = { entry };
      this.requests.set(path, request);
      this.inFlight++;
      void this.read(path, request);
    }
  }

  private async read(path: string, request: ImageRequest) {
    try {
      const bytes = await request.entry.readBytes?.();
      if (this.requests.get(path) !== request) return;
      if (!bytes) throw new Error("Missing image bytes.");
      const url = URL.createObjectURL(new Blob([bytes], { type: imageMime(path) ?? "" }));
      request.url = url;
      const bitmap = new Image();
      bitmap.src = url;
      await bitmap.decode();
      this.publishResult(path, request, url);
    } catch {
      revoke(request);
      this.publishResult(path, request, null);
    } finally {
      this.inFlight--;
      this.readQueued();
    }
  }

  private publishResult(path: string, request: ImageRequest, value: string | null) {
    if (this.requests.get(path) !== request) return;
    this.publish(new Map(this.loaded).set(path, { entry: request.entry, value }));
  }
}

export function useImages(entries: Entries, demand: ReadonlySet<string>): Images {
  const [loader] = useState(() => new ImageLoader());
  const loaded = useSyncExternalStore(loader.subscribe, loader.snapshot);
  useEffect(() => () => { loader.replace(emptyEntries, emptyDemand); }, [loader]);
  useEffect(() => { loader.replace(entries, demand); }, [demand, entries, loader]);
  return useMemo(() => {
    const images = new Map<string, string | null>();
    for (const [path, { entry, value }] of loaded) {
      if (entries.get(path) === entry) images.set(path, value);
    }
    return images;
  }, [entries, loaded]);
}
