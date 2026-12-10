export const scriptPolicy = [
  "default-src 'none'",
  "script-src 'self' blob:",
  "worker-src blob:",
  "connect-src 'none'",
  "img-src 'self' blob: data:",
  "style-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");
