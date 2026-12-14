// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useFlashClock } from "../src/render/bindings/flashClock";

function Probe({ active = true, paused = false }: { active?: boolean; paused?: boolean }) {
  const { phases, reducedMotion } = useFlashClock(active, paused);
  return <output data-reduced-motion={reducedMotion}>
    {Number(phases.slow)}{Number(phases.medium)}{Number(phases.fast)}
  </output>;
}

function advanceClock(milliseconds: number): void {
  act(() => {
    vi.advanceTimersByTime(milliseconds);
  });
}

describe("shared flashing clock", () => {
  let host: HTMLDivElement;
  let root: Root;
  let media: EventTarget & { matches: boolean };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    media = Object.assign(new EventTarget(), { matches: false });
    vi.stubGlobal("matchMedia", () => media);
    host = document.createElement("div");
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("uses half-cycle transitions and one timer even with several subscribers", () => {
    act(() => root.render(<><Probe /><Probe /></>));
    const phases = () => [...host.querySelectorAll("output")].map((element) => element.textContent);

    expect(vi.getTimerCount()).toBe(1);
    expect(phases()).toEqual(["000", "000"]);
    advanceClock(499);
    expect(phases()).toEqual(["000", "000"]);
    advanceClock(1);
    expect(phases()).toEqual(["001", "001"]);
    advanceClock(500);
    expect(phases()).toEqual(["010", "010"]);
    advanceClock(1_000);
    expect(phases()).toEqual(["100", "100"]);
    advanceClock(2_000);
    expect(phases()).toEqual(["000", "000"]);
  });

  it("holds the first phase and releases the timer while paused or inactive", () => {
    act(() => root.render(<Probe />));
    advanceClock(500);
    expect(host.textContent).toBe("001");
    act(() => root.render(<Probe paused />));
    expect(host.textContent).toBe("000");
    expect(vi.getTimerCount()).toBe(0);

    act(() => root.render(<Probe active={false} />));
    expect(host.textContent).toBe("000");
    expect(vi.getTimerCount()).toBe(0);
    act(() => root.render(<Probe />));
    expect(host.textContent).toBe("000");
    expect(vi.getTimerCount()).toBe(1);
  });

  it("reacts to reduced-motion preference changes and resumes from the first phase", () => {
    act(() => root.render(<Probe />));
    advanceClock(1_000);
    expect(host.textContent).toBe("010");
    act(() => {
      media.matches = true;
      media.dispatchEvent(new Event("change"));
    });
    expect(host.textContent).toBe("000");
    expect(host.querySelector("output")?.dataset.reducedMotion).toBe("true");
    expect(vi.getTimerCount()).toBe(0);

    act(() => {
      media.matches = false;
      media.dispatchEvent(new Event("change"));
    });
    expect(host.querySelector("output")?.dataset.reducedMotion).toBe("false");
    expect(host.textContent).toBe("000");
    advanceClock(1_000);
    expect(host.textContent).toBe("010");
  });
});
