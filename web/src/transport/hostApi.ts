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
