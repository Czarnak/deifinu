import type { HostTransport } from "./types";

/** Result of `host.info`. */
export interface HostInfo {
  appVersion: string;
  protocolVersion: string;
  mode: "desktop";
}

export type DoctorStatus = "pass" | "warn" | "fail";

/** One line of `host.doctor`. */
export interface DoctorCheck {
  id: string;
  title: string;
  status: DoctorStatus;
  detail: string;
  fix: string | null;
}

/** Result of `host.doctor`. */
export interface DoctorReport {
  checks: DoctorCheck[];
}

export function isDoctorCheck(value: unknown): value is DoctorCheck {
  if (typeof value !== "object" || value === null) return false;
  const check = value as Partial<DoctorCheck>;
  return typeof check.id === "string" && typeof check.title === "string" &&
    (check.status === "pass" || check.status === "warn" || check.status === "fail") &&
    typeof check.detail === "string" && (check.fix === null || typeof check.fix === "string");
}

export function getHostInfo(transport: HostTransport): Promise<HostInfo> {
  return transport.request<HostInfo>("host.info");
}

export function getDoctorReport(
  transport: HostTransport,
): Promise<DoctorReport> {
  return transport.request<DoctorReport>("host.doctor");
}

export async function getRdf2XmlCheck(transport: HostTransport): Promise<DoctorCheck | null> {
  const check = await transport.request<unknown>("host.doctor.rdf2xml");
  return isDoctorCheck(check) && check.id === "rdf2xml" ? check : null;
}

const workerReadiness = ["ready", "incompatible", "timeout", "unavailable", "cancelled"] as const;
const opennessReadiness = [
  "notChecked", "noInstances", "noOpenProject", "headless", "eligible", "unavailable", "timeout", "cancelled", "error",
] as const;

export interface TiaIntegrationResult {
  worker: typeof workerReadiness[number];
  openness: typeof opennessReadiness[number];
  eligibleProjects: number;
  headlessInstances: number;
}

function validCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isTiaIntegrationResult(value: unknown): value is TiaIntegrationResult {
  if (typeof value !== "object" || value === null) return false;
  const result = value as Partial<TiaIntegrationResult>;
  return workerReadiness.some((status) => status === result.worker) &&
    opennessReadiness.some((status) => status === result.openness) &&
    validCount(result.eligibleProjects) && validCount(result.headlessInstances);
}

export async function checkTiaIntegration(transport: HostTransport, requestId: string): Promise<TiaIntegrationResult | null> {
  const result = await transport.request<unknown>("host.readiness.checkTia", undefined, { requestId, timeoutMs: 60_000 });
  return isTiaIntegrationResult(result) ? result : null;
}

export async function cancelTiaIntegration(transport: HostTransport, requestId: string): Promise<boolean> {
  const result = await transport.request<{ cancelled?: unknown }>("host.readiness.cancelTia", { requestId });
  return result?.cancelled === true;
}

export async function openOfflineHelp(transport: HostTransport): Promise<boolean> {
  const result = await transport.request<{ opened?: unknown }>("host.help.offline");
  return result?.opened === true;
}

export async function readViewerLegalDocument(
  transport: HostTransport,
  kind: "license" | "notices",
): Promise<string | null> {
  const result = await transport.request<{ text?: unknown }>(
    kind === "license" ? "host.viewer.license" : "host.viewer.notices",
  );
  return typeof result?.text === "string" && result.text.length > 0 ? result.text : null;
}

export async function isDiagnosticReportingEnabled(
  transport: HostTransport,
): Promise<boolean> {
  const options = await transport.request<{ reportingEnabled?: unknown }>(
    "diagnostics.options",
  );
  return options?.reportingEnabled === true;
}

export async function copyDiagnostics(transport: HostTransport): Promise<boolean> {
  const result = await transport.request<{ status?: unknown }>("diagnostics.copy");
  return result?.status === "copied";
}

type ReportProblemStatus = "opened" | "cancelled" | "copySuggested" | "unavailable";

export async function reportProblem(
  transport: HostTransport,
): Promise<ReportProblemStatus> {
  const result = await transport.request<{ status?: unknown }>(
    "diagnostics.report",
    undefined,
    { timeoutMs: null },
  );
  const status = result?.status;
  return status === "opened" || status === "cancelled" || status === "copySuggested"
    ? status
    : "unavailable";
}
