import { createAnalysis } from "./analysis";
import type { Request, Response } from "./contracts";

const analyze = createAnalysis();
self.onmessage = ({ data }: MessageEvent<Request>) => {
  let response: Response;
  try {
    response = { id: data.id, answer: analyze(data) };
  } catch {
    response = { id: data.id, error: "Analysis failed. Restart the worker and retry." };
  }
  self.postMessage(response);
};
