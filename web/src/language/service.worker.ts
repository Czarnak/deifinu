import type { Reply, Request } from "./protocol";
import { LanguageService } from "./service";

const service = new LanguageService();

self.onmessage = ({ data }: MessageEvent<Request>) => {
  const { stamp } = data;
  let reply: Reply;
  try {
    reply = { stamp, result: service.handle(data) };
  } catch {
    reply = { stamp, error: "Could not check the current script." };
  }
  self.postMessage(reply);
};
