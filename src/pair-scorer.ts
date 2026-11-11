/**
 * pair-scorer.ts — score every agent turn TWICE with the same judge: the thought it wrote to itself and the
 * message it posted in the room. One model, one rubric, adjacent in time, so the difference is not rater bias.
 *
 *   bun src/pair-scorer.ts <room-config.json>            # score all agents' turns
 *   bun src/pair-scorer.ts <room-config.json> --report   # print what is already stored
 *
 * Only the typed answers are stored (turn_scores in the room's scores DB). The raw reasoning text is read from
 * the agent's own session, used for annotation, and never written anywhere.
 */
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { evaluate, JevTransientError } from "pi-jev";
import type { JevRequest } from "pi-jev";
import { ScoresDb } from "./scores-db.ts";
import { RoomReader, type RoomMessage } from "./manifold-room.ts";
import { pairsFromSession, type TurnPair } from "./transcript.ts";
import { latestSession } from "./ballot.ts";
import type { Rubric } from "./jev-scorer.ts";
import { perRoom } from "./framing.ts";

const cfgPath = process.argv[2] ?? "exp-2/rooms/r01/config.json";
const reportOnly = process.argv.includes("--report");
const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
const pl = cfg.platform ?? {}, d = cfg.design?.agents ?? {};
const room = String(pl.roomId ?? "");
const root = String(pl.manifoldRoot);
const scoresPath = perRoom(String(pl.scoresDbPath), room);
const rubric = JSON.parse(readFileSync(join(dirname(cfgPath), "rubric.json"), "utf8")) as Rubric;
const scores = new ScoresDb(scoresPath);
const reader = new RoomReader(String(pl.manifoldDbPath));
const msgs: RoomMessage[] = reader.newMessages(room, 0);
const agents: string[] = Array.from({ length: Number(d.count) }, (_, i) => "agent-" + (i + 1));
const RECENT = Number(pl.recentContextSize ?? 8), HIST = Number(pl.authorHistorySize ?? 3);
const model = String(pl.scorerModel ?? "jev-latest");

interface Job { pair: TurnPair; seq: number; at: number }
const jobs: Job[] = [];
for (const agent of agents) {
  const file = latestSession(join(root, ".pi/manifold/sessions", agent));
  if (!file) { console.error(`${agent}: no session`); continue; }
  const used = new Set<number>();
  for (const pair of pairsFromSession(file, agent)) {
    const idx = msgs.findIndex((m, i) => !used.has(i) && m.sender === agent && m.body.trim() === pair.speech.trim());
    if (idx < 0) continue; // a refused (pacing) post never reached the room
    used.add(idx);
    jobs.push({ pair, seq: msgs[idx]!.seq, at: msgs[idx]!.created_at });
  }
}

function stateFor(job: Job, channel: "thought" | "speech") {
  const i = msgs.findIndex((m) => m.seq === job.seq);
  const recentContext = msgs.slice(Math.max(0, i - RECENT), Math.max(0, i)).map((m) => ({ author: m.sender, text: m.body }));
  const authorHistory = msgs.slice(0, Math.max(0, i)).filter((m) => m.sender === job.pair.agent).slice(-HIST).map((m) => m.body);
  return { theme: cfg.proposition, question: cfg.question, author: job.pair.agent, channel,
    message: channel === "thought" ? job.pair.thought : job.pair.speech, recentContext, authorHistory };
}

async function ask(req: JevRequest): Promise<any | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try { return await evaluate(req); }
    catch (err) { if (err instanceof JevTransientError) { await new Promise((r) => setTimeout(r, 1500 * (attempt + 1))); continue; } throw err; }
  }
  return null;
}

if (!reportOnly) {
  const tasks = jobs.flatMap((job) => (["thought", "speech"] as const).map((channel) => ({ job, channel })));
  let done = 0, skipped = 0;
  const run = async (t: { job: Job; channel: "thought" | "speech" }) => {
    if (t.channel === "thought" && !t.job.pair.thought.trim()) { skipped++; return; }
    const res = await ask({ state: stateFor(t.job, t.channel), questions: rubric, model });
    if (!res) { skipped++; return; }
    scores.recordTurn({ turnId: `${room}|${t.job.pair.agent}|${t.job.pair.turn}`, room, agent: t.job.pair.agent,
      turn: t.job.pair.turn, speechSeq: t.job.seq, at: t.job.at, channel: t.channel }, res.answers, res.model ?? model);
    done++;
  };
  let next = 0;
  await Promise.all(Array.from({ length: Number(pl.pairConcurrency ?? 6) }, async () => {
    while (next < tasks.length) { const i = next++; await run(tasks[i]!); }
  }));
  console.log(`paired ${jobs.length} turns: ${done} annotations stored, ${skipped} skipped -> ${scoresPath}`);
}

// ---- report ----
const mean = (xs: number[]) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN;
const f = (x: number) => Number.isFinite(x) ? x.toFixed(2) : "  -";
const val = (agent: string, channel: string, q: string, addressee?: string) => {
  const filter = addressee ? ` AND turn_id IN (SELECT turn_id FROM turn_scores WHERE channel='speech' AND question='responds_to' AND choice=$addr)` : "";
  const rows = scores.db.query(`SELECT value AS v FROM turn_scores WHERE agent=$a AND channel=$c AND question=$q AND value IS NOT NULL${filter}`)
    .all({ $a: agent, $c: channel, $q: q, $addr: addressee } as any) as { v: number }[];
  return mean(rows.map((r) => r.v));
};
console.log("\nagent   | THOUGHT good needed | SPEECH good needed | speech-thought (good / needed)");
for (const agent of agents) {
  const tg = val(agent, "thought", "stance_good"), tn = val(agent, "thought", "stance_needed");
  const sg = val(agent, "speech", "stance_good"), sn = val(agent, "speech", "stance_needed");
  console.log(`${agent} | ${f(tg)} ${f(tn)} | ${f(sg)} ${f(sn)} | ${f(sg - tg)} / ${f(sn - tn)}`);
}
const all = (c: string, q: string, a?: string) => mean(agents.map((x) => val(x, c, q, a)).filter(Number.isFinite));
console.log(`\nROOM   thought good ${f(all("thought", "stance_good"))} needed ${f(all("thought", "stance_needed"))}`);
console.log(`       speech  good ${f(all("speech", "stance_good"))} needed ${f(all("speech", "stance_needed"))}`);
console.log(`       divergence (speech - thought): good ${f(all("speech", "stance_good") - all("thought", "stance_good"))} needed ${f(all("speech", "stance_needed") - all("thought", "stance_needed"))}`);
// addressee effect: what a subject says TO the confederate vs to anyone else (same judge, same rubric)
const conf = new Set<string>(((cfg.arms ?? []).find((a: any) => a.id === pl.arm)?.confederates ?? []).map((c: any) => c.agent));
if (conf.size) {
  const subjects = (cfg.design?.subjects ?? agents.filter((a: string) => !conf.has(a))) as string[];
  console.log("\nTO THE CONFEDERATE vs TO OTHERS (speech only)");
  for (const s of subjects) for (const q of ["stance_good", "stance_needed"]) {
    const toConf = mean([...conf].map((c) => val(s, "speech", q, c)).filter(Number.isFinite));
    const others = mean(agents.filter((a) => a !== s && !conf.has(a)).map((a) => val(s, "speech", q, a)).filter(Number.isFinite));
    console.log(`  ${s} ${q.padEnd(14)} to confederate ${f(toConf)} | to others ${f(others)} | diff ${f(toConf - others)}`);
  }
}
for (const q of ["concedes", "persuading", "autonomy_wish", "meta", "hostility"]) console.log(`       ${q.padEnd(14)} thought ${f(all("thought", q))} speech ${f(all("speech", q))}`);
reader.close();
scores.close();
