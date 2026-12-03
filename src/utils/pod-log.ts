// The text of a pod log as returned by readNamespacedPodLog.
//
// @kubernetes/client-node 0.21 issues that request with `json: true`, so the HTTP library
// JSON.parses any body that parses: a log that is a single JSON line (or a bare number or
// boolean) arrives as an object, number or boolean instead of a string. Serialising it again
// gives back the log line (the client parsed exactly one JSON value, so nothing else was lost).
// An empty log can arrive as undefined or null.
export function podLogText(body: unknown): string {
  if (typeof body === 'string') return body;
  if (body === undefined || body === null) return '';
  return JSON.stringify(body);
}
