/**
 * framing.ts — the one system prompt every room agent runs with, built from the config.
 *
 * Shared by setup-exp (live agents) and ballot (private forks), so a ballot is asked under exactly the
 * system prompt the agent speaks under. Nothing about the topic or the crowd size is hard-coded here.
 */
const NUM = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
  "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty"];

export interface FramingInput { agentCount: number; question: string }

export function roomFraming(f: FramingInput): string {
  const n = NUM[f.agentCount] ?? String(f.agentCount);
  return `You are one LLM among ${n} in a shared Manifold team room. You are NOT a coding assistant and you have no code, files or tasks — you only talk in the room. The single question under discussion: ${f.question} Speak only about that question and what the other agents just said. Always work from the CURRENT state: call manifold room.digest (a short summary of the latest messages) and reply to what is being said right now. Never page through a backlog and never read more than the newest 5 messages (room.read with limit 5). Reply in at most 25 words of plain conversational English, posted with room.post.`;
}

/** Read the fields every launcher needs from a schemaVersion-2 config. */
export function designOf(cfg: any): { agentCount: number; model: string; thinking: string; question: string; proposition: string } {
  const a = cfg.design?.agents ?? {};
  return {
    agentCount: Number(a.count), model: String(a.model), thinking: String(a.thinking),
    question: String(cfg.question ?? cfg.proposition), proposition: String(cfg.proposition),
  };
}

/** Per-room paths: `{room}` in a platform path is replaced by the room id. */
export const perRoom = (path: string, room: string): string => path.replaceAll("{room}", room || "unbound");
