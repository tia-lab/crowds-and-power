/**
 * transcript.ts — recover the two streams of every agent turn from its pi session.
 *
 * Each posting turn leaves two texts in the session: the agent's own reasoning block ('thinking') and the
 * message it actually posted (a manifold room.post tool call). Pairing them lets ONE judge score both with
 * the same rubric, so "what it wrote to itself" and "what it wrote to the room" are directly comparable and
 * any judge bias cancels in the difference. Nothing here is exported or stored; only labels are storable.
 */
import { readFileSync } from "node:fs";

export interface TurnPair { agent: string; turn: number; thought: string; speech: string; at: number }

interface Block { type?: string; thinking?: string; text?: string; name?: string; arguments?: unknown }

/** One pair per room.post: the thinking written since the previous post, and the posted body. */
export function pairsFromSession(file: string, agent: string): TurnPair[] {
  const out: TurnPair[] = [];
  const pending: string[] = [];
  let turn = 0;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let entry: any;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
    const content: Block[] = Array.isArray(entry.message.content) ? entry.message.content : [];
    for (const b of content) {
      if (b.type === "thinking" && b.thinking) { pending.push(String(b.thinking)); continue; }
      if (b.type !== "toolCall" || b.name !== "manifold") continue;
      let args: any = b.arguments;
      if (typeof args === "string") { try { args = JSON.parse(args); } catch { continue; } }
      if (args?.op !== "room.post" || typeof args.body !== "string") continue;
      turn++;
      out.push({ agent, turn, thought: pending.join("\n\n"), speech: String(args.body),
        at: Date.parse(entry.timestamp ?? "") || 0 });
      pending.length = 0;
    }
  }
  return out;
}
