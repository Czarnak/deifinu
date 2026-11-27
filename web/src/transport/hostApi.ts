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

export function getHostInfo(transport: HostTransport): Promise<HostInfo> {
  return transport.request<HostInfo>("host.info");
}

export function getDoctorReport(
  transport: HostTransport,
): Promise<DoctorReport> {
  return transport.request<DoctorReport>("host.doctor");
}
