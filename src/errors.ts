/**
 * Readable text for a thrown value.
 *
 * `@honcho-ai/sdk` does not always throw an `Error`: a failed request can
 * surface a plain response object, or an array of them. `String(value)` renders
 * both as `[object Object]`, discarding the only diagnostic the failure has.
 */

import { inspect } from "node:util";

/**
 * @param error - any thrown value.
 * @returns the message of an `Error`, JSON for structured data, and an inspected form otherwise.
 */
export function describeError(error: unknown): string {
  if (error instanceof Error) {
    const detail = describeDetail((error as { body?: { detail?: unknown } }).body?.detail);
    return detail && detail !== error.message ? `${error.message}: ${detail}` : error.message;
  }
  if (typeof error === "string") return error;
  try {
    const json = JSON.stringify(error);
    // `{}` carries nothing; fall through to inspect, which at least shows the shape.
    if (json && json !== "{}") return json;
  } catch {
    // Circular or otherwise unserializable: inspect handles both.
  }
  return inspect(error, { depth: 2, breakLength: Infinity });
}

/**
 * Honcho's validation errors (422) carry their reasons only in `body.detail`, a
 * list of `{ loc, msg }`; the SDK's message is then just `HTTP 422`. One line
 * per reason, so a rejected upload says which field and why.
 */
function describeDetail(detail: unknown): string {
  if (typeof detail === "string") return detail;
  if (!Array.isArray(detail)) return "";
  return detail
    .map((d: { loc?: unknown; msg?: unknown }) => {
      const loc = Array.isArray(d?.loc) ? d.loc.filter((part) => part !== "body").join(".") : "";
      const msg = typeof d?.msg === "string" ? d.msg : JSON.stringify(d);
      return loc ? `${loc}: ${msg}` : msg;
    })
    .slice(0, 5)
    .join("; ");
}
