import { useSyncExternalStore } from "react";

export type FlashRate = "slow" | "medium" | "fast";
export type FlashPhases = Readonly<Record<FlashRate, boolean>>;

export const firstFlashPhases: FlashPhases = { slow: false, medium: false, fast: false };

// The measured fast half-cycle is about 500 ms. Medium and slow share its boundaries.
const tickMs = 500;
const ticksPerCycle = 8;
const phases: readonly FlashPhases[] = [
  firstFlashPhases,
  ...Array.from({ length: ticksPerCycle - 1 }, (_, index): FlashPhases => {
    const tick = index + 1;
    return { slow: tick >= 4, medium: tick % 4 >= 2, fast: tick % 2 !== 0 };
  }),
];
const subscribers = new Set<() => void>();
let timer: number | undefined;
let currentTick = 0;

function subscribeClock(notify: () => void): () => void {
  subscribers.add(notify);
  if (timer === undefined) {
    const started = performance.now();
    timer = window.setInterval(() => {
      const tick = Math.floor((performance.now() - started) / tickMs) % ticksPerCycle;
      if (tick === currentTick) return;
      currentTick = tick;
      subscribers.forEach((subscriber) => subscriber());
    }, tickMs);
  }
  return () => {
    subscribers.delete(notify);
    if (subscribers.size > 0) return;
    window.clearInterval(timer);
    timer = undefined;
    currentTick = 0;
  };
}

function motionQuery(): MediaQueryList | undefined {
  return typeof window === "undefined" ? undefined : window.matchMedia?.("(prefers-reduced-motion: reduce)");
}

function subscribeMotion(notify: () => void): () => void {
  const query = motionQuery();
  query?.addEventListener("change", notify);
  return () => query?.removeEventListener("change", notify);
}

const readMotion = () => motionQuery()?.matches ?? false;
const noMotionPreference = () => false;
const readTick = () => currentTick;
const firstTick = () => 0;
const subscribeInert = () => () => undefined;

export function useFlashClock(active: boolean, paused: boolean): { phases: FlashPhases; reducedMotion: boolean } {
  const reducedMotion = useSyncExternalStore(subscribeMotion, readMotion, noMotionPreference);
  const running = active && !paused && !reducedMotion;
  const tick = useSyncExternalStore(
    running ? subscribeClock : subscribeInert,
    running ? readTick : firstTick,
    firstTick,
  );
  return { phases: phases[tick] ?? firstFlashPhases, reducedMotion };
}
