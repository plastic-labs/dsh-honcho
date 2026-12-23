/** What happens when the Honcho account runs out of credits: uploads pause, and the chat says so. */

import { HonchoError } from "@honcho-ai/sdk";
import { createUserMessage } from "@deepseek-ai/dsh-llm";

/** Honcho's own words, with the link to fix it, when it refused a request for lack of credits (402). */
export function outOfCredits(error: unknown): string | undefined {
  if (!(error instanceof HonchoError) || error.status !== 402) return undefined;
  return error.message.replace(/^Payment required:\s*/, "") || "The Honcho account is out of credits.";
}

/** What the agent should tell the user: that uploads are paused, or (no `reason`) that they are back. */
export function pauseNotice(reason?: string) {
  const text = reason
    ? `Honcho memory is paused. ${reason} This chat's messages are kept and will be sent when Honcho accepts them again. Until then \`honcho_chat\` fails. Tell the user in one short line, with the link.`
    : "Honcho memory is saving again, including this chat's messages from while it was paused. Tell the user in one short line.";
  return createUserMessage({ content: [{ type: "text", text }], source: { kind: "honcho" } });
}
