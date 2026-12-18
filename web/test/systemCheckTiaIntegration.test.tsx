// @vitest-environment jsdom
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { SystemCheck } from "../src/components/SystemCheck";
import type { DoctorState } from "../src/store";
import { HostError, type HostTransport } from "../src/transport";

const check = "host.readiness.checkTia";
const cancel = "host.readiness.cancelTia";
const staticResult: DoctorState = { status: "ready", checks: [
  { id: "os", title: "Windows version", status: "pass", detail: "Windows 11", fix: null },
] };

function renderProbe(reply: (...args: Parameters<HostTransport["request"]>) => Promise<unknown>) {
  const request = vi.fn(reply);
  const transport: HostTransport = {
    mode: "desktop",
    request: <T,>(...args: Parameters<HostTransport["request"]>) => request(...args) as Promise<T>,
  };
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const render = (state: DoctorState) => flushSync(() => root.render(<SystemCheck state={state} transport={transport} />));
  render(staticResult);
  const button = (label: string) => {
    const target = [...container.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
    if (!target) throw new Error(`Missing button: ${label}`);
    return target;
  };
  return {
    request, container, render, button,
    click: (label: string) => flushSync(() => button(label).click()),
    close() { root.unmount(); container.remove(); },
  };
}

function probeResult(openness: string, eligibleProjects = 0, headlessInstances = 0) {
  return { worker: "ready", openness, eligibleProjects, headlessInstances };
}

it("keeps the integration probe idle while showing or refreshing static results and copying diagnostics", async () => {
  const view = renderProbe((method) => Promise.resolve(
    method === "diagnostics.copy" ? { status: "copied" } : { reportingEnabled: false },
  ));
  try {
    expect(view.container.textContent).toContain("Not checked");
    view.render({ status: "loading" });
    view.render(staticResult);
    view.click("Copy diagnostics");
    await vi.waitFor(() => expect(view.container.textContent).toContain("Diagnostics copied."));
    expect(view.request.mock.calls).toEqual([["diagnostics.options"], ["diagnostics.copy"]]);
    expect(view.container.textContent).toContain("Not checked");
  } finally { view.close(); }
});

it.each([
  ["noInstances", 0, 0, "No running TIA Portal instances found."],
  ["noOpenProject", 0, 0, "No open project found in a TIA Portal window."],
  ["headless", 0, 1, "Only headless TIA Portal instances are running."],
  ["eligible", 1, 0, "1 eligible UI project found."],
  ["unavailable", 0, 0, "The Siemens Openness API is unavailable."],
  ["timeout", 0, 0, "Project discovery timed out."],
])("shows worker and %s discovery results independently after the explicit check", async (openness, projects, headless, expected) => {
  const view = renderProbe((method) => Promise.resolve(method === check
    ? probeResult(openness, projects, headless) : { reportingEnabled: false }));
  try {
    view.click("Check TIA integration");
    const probeCall = view.request.mock.calls.at(-1);
    expect(probeCall?.slice(0, 2)).toEqual([check, undefined]);
    expect(probeCall?.[2]?.requestId).toMatch(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
    expect(probeCall?.[2]?.timeoutMs).toBe(60_000);
    await vi.waitFor(() => expect(view.container.textContent).toContain(expected));
    expect(view.container.textContent).toContain("Verified worker responded.");
    expect(view.container.textContent).toContain("Windows 11");
    expect(view.request.mock.calls.map(([method]) => method)).toEqual(["diagnostics.options", check]);
  } finally { view.close(); }
});

it("keeps Openness discovery unchecked when the worker is incompatible", async () => {
  const view = renderProbe((method) => Promise.resolve(method === check
    ? { ...probeResult("notChecked"), worker: "incompatible" } : { reportingEnabled: false }));
  try {
    view.click("Check TIA integration");
    await vi.waitFor(() => expect(view.container.textContent).toContain("The worker version or protocol is incompatible."));
    expect(view.container.querySelector("[role=status] dl div:last-child dd")?.textContent).toBe("Not checked");
  } finally { view.close(); }
});

it("cancels the outstanding request and permits retry only after it finishes", async () => {
  let finish: (value: unknown) => void = () => undefined;
  const pending = new Promise((resolve) => { finish = resolve; });
  const view = renderProbe((method) => {
    if (method === check) return pending;
    if (method === cancel) return Promise.resolve({ cancelled: true });
    return Promise.resolve({ reportingEnabled: false });
  });
  try {
    view.click("Check TIA integration");
    const requestId = view.request.mock.calls.find(([method]) => method === check)?.[2]?.requestId;
    expect(requestId).toBeTruthy();
    expect(view.button("Check TIA integration").disabled).toBe(true);
    view.click("Check TIA integration");
    view.click("Cancel check");
    expect(view.request).toHaveBeenLastCalledWith(cancel, { requestId });
    expect(view.button("Check TIA integration").disabled).toBe(true);
    finish(probeResult("cancelled"));
    await vi.waitFor(() => expect(view.button("Check TIA integration").disabled).toBe(false));
    expect(view.container.textContent).toContain("Project discovery cancelled.");
    expect(view.request.mock.calls.filter(([method]) => method === check)).toHaveLength(1);
  } finally { view.close(); }
});

it("offers guidance when a live session blocks the check and accepts a retry", async () => {
  let attempted = false;
  const view = renderProbe((method) => {
    if (method !== check) return Promise.resolve({ reportingEnabled: false });
    if (attempted) return Promise.resolve(probeResult("noInstances"));
    attempted = true;
    return Promise.reject(new HostError("workspace-busy", "C:/Private workstation data"));
  });
  try {
    view.click("Check TIA integration");
    await vi.waitFor(() => expect(view.container.textContent).toContain("Finish the current TIA operation or disconnect from TIA, then try again."));
    expect(view.container.textContent).not.toContain("C:/Private");
    view.click("Check TIA integration");
    await vi.waitFor(() => expect(view.container.textContent).toContain("No running TIA Portal instances found."));
    expect(view.request.mock.calls.filter(([method]) => method === check)).toHaveLength(2);
  } finally { view.close(); }
});

it("keeps the active check when the host cannot yet confirm cancellation", async () => {
  let finish: (value: unknown) => void = () => undefined;
  const pending = new Promise((resolve) => { finish = resolve; });
  const view = renderProbe((method) => {
    if (method === check) return pending;
    return Promise.resolve({ cancelled: false });
  });
  try {
    view.click("Check TIA integration");
    view.click("Cancel check");
    await vi.waitFor(() => expect(view.container.textContent).toContain("The TIA integration check is still running."));
    expect(view.button("Check TIA integration").disabled).toBe(true);
    expect(view.button("Cancel check").disabled).toBe(false);
    finish(probeResult("noInstances"));
    await vi.waitFor(() => expect(view.container.textContent).toContain("No running TIA Portal instances found."));
  } finally { view.close(); }
});

it("requests cancellation and allows another check after the client deadline", async () => {
  const view = renderProbe((method) => method === check
    ? Promise.reject(new HostError("timeout", "Synthetic timeout")) : Promise.resolve({ cancelled: true }));
  try {
    view.click("Check TIA integration");
    const requestId = view.request.mock.calls.find(([method]) => method === check)?.[2]?.requestId;
    await vi.waitFor(() => expect(view.container.textContent).toContain("Timed out waiting for the TIA integration check."));
    expect(view.request).toHaveBeenLastCalledWith(cancel, { requestId });
    expect(view.button("Check TIA integration").disabled).toBe(false);
  } finally { view.close(); }
});

it("cancels an outstanding request when the panel is removed", () => {
  const view = renderProbe((method) => method === check ? new Promise(() => undefined) : Promise.resolve({}));
  view.click("Check TIA integration");
  const requestId = view.request.mock.calls.find(([method]) => method === check)?.[2]?.requestId;
  view.close();
  expect(view.request).toHaveBeenLastCalledWith(cancel, { requestId });
});
