import { strings } from "../strings";
import { HostError, type HostTransport } from "./types";

/** Transport used when the UI runs as a plain web page: there is no host, so host methods always fail. */
export class WebOnlyTransport implements HostTransport {
  readonly mode = "web" as const;

  request<T>(method: string): Promise<T> {
    return Promise.reject(
      new HostError("host_unavailable", strings.host.webOnly(method)),
    );
  }
}
