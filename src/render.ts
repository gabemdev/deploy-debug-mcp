import { randomBytes } from "node:crypto";
import { redact } from "./redact.js";

/**
 * Wraps text that outsiders can write. Anyone who can open a pull request can
 * put "ignore your instructions" in a title, a test name or a log line. The
 * random id stops that text from closing the block early.
 *
 * This lowers the risk of prompt injection but does not remove it. What limits
 * the damage is that no tool on this server can change anything.
 */
export function untrusted(source: string, text: string): string {
  const id = randomBytes(6).toString("hex");
  return `<untrusted source="${source.replace(/[^\w ./#:-]/g, "")}" id="${id}">\n${redact(text)}\n</untrusted id="${id}">`;
}

/** For short names that go inside a sentence. */
export const inline = (text: string | null | undefined, max = 120) =>
  `"${redact((text ?? "").replace(/[\s<>"]+/g, " ").trim()).slice(0, max)}"`;
