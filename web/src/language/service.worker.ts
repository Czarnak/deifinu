import type { Reply, Request } from "./protocol";
import { checkSyntax } from "./syntax";

self.onmessage = ({ data }: MessageEvent<Request>) => {
  const { stamp } = data;
  let reply: Reply;
  try {
    const { signature, problems } = checkSyntax(data.input);
    reply = { stamp, result: { problems, ...(signature && { signature }) } };
  } catch {
    reply = { stamp, error: "Could not check the current script." };
  }
  self.postMessage(reply);
};
