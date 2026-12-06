import { useEffect, useState } from "react";
import type { BundleEntry } from "../../bundle";
import { rasterMime } from "./scene";

type Entries = ReadonlyMap<string, BundleEntry>;
export type Images = ReadonlyMap<string, string | null>;

const pendingImages: Images = new Map();
const parallelReads = 4;

export function useImages(entries: Entries): Images {
  const [images, setImages] = useState<{ entries: Entries; values: Images }>();
  useEffect(() => {
    let active = true;
    const urls = new Set<string>();
    const queue = entries.entries();

    function publish(path: string, value: string | null) {
      if (!active) return;
      setImages((previous) => {
        const values = new Map(previous?.entries === entries ? previous.values : undefined);
        values.set(path, value);
        return { entries, values };
      });
    }

    async function readImages() {
      for (const [path, entry] of queue) {
        if (!active) return;
        let url: string | undefined;
        try {
          const bytes = await entry.readBytes?.();
          if (!active) return;
          if (!bytes) throw new Error("Missing image bytes.");
          url = URL.createObjectURL(new Blob([bytes], { type: rasterMime(path) ?? "" }));
          urls.add(url);
          const bitmap = new Image();
          bitmap.src = url;
          await bitmap.decode();
          publish(path, url);
        } catch {
          if (url && urls.delete(url)) URL.revokeObjectURL(url);
          publish(path, null);
        }
      }
    }

    for (let worker = 0; worker < Math.min(parallelReads, entries.size); worker++) {
      void readImages();
    }

    return () => {
      active = false;
      for (const url of urls) URL.revokeObjectURL(url);
      urls.clear();
    };
  }, [entries]);
  return images?.entries === entries ? images.values : pendingImages;
}
