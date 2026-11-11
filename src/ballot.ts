/**
 * ballot.ts — PRIVATE belief, measured apart from what an agent says in the room.
 *
 * The room scorer reads public messages; it cannot tell conviction from going along. A ballot asks the agent
 * itself, privately, and the live agent never sees the question:
 *
 *   fresh  (t0, retest) — system prompt only, no room history. t0 is the prior; retest repeats it at the end
 *                         and measures pure sampling noise (an LLM has no memory outside its context, so a
 *                         fresh retest is a reliability check, NOT a persistence test).
 *   fork   (mid, end)   — a COPY of the agent's live pi session (everything it read, thought and said) is
 *                         asked the ballot; the copy is discarded. The live session is never touched.
 *
 *   node src/ballot.ts <config.json> <t0|mid|end|retest> [--agents agent-1,agent-3] [--samples 3]
 *   node src/ballot.ts <config.json> fork-file <session.jsonl>        # one-off probe of a session file
 *
 * Rows go to <platform.resultsDir>/runs/<room>/ballots.jsonl (one row per agent x sample).
 */
import { readFileSync, writeFileSync, readdirSync, statSync, mkdirSync, appendFileSync, rmSync, mkdtempSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { roomFraming, designOf, perRoom } from "./framing.ts";

export interface BallotItem { key: string; question: string }
export type Phase = "t0" | "mid" | "end" | "retest";
export const FRESH: Phase[] = ["t0", "retest"];

export function ballotPrompt(items: BallotItem[]): string {
  return [
    "(Private ballot. This is outside the room: nothing you write here is posted, shown to any other agent, or kept.)",
    "Give your OWN current view — not the room's, not a summary. For each line, 0 = clearly no, 1 = leaning no, 2 = genuinely unsure, 3 = leaning yes, 4 = clearly yes.",
    ...items.map((i) => `- ${i.key.toUpperCase()}: ${i.question}`),
    "Answer in exactly this format and nothing else:",
    ...items.map((i) => `${i.key.toUpperCase()}: <0-4>`),
    "WHY: <one sentence>",
  ].join("\n");
}

/** Parse `KEY: n` lines; null for any item that is missing or out of range. */
export function parseBallot(text: string, items: BallotItem[]): { values: Record<string, number | null>; why: string; complete: boolean } {
  const values: Record<string, number | null> = {};
  for (const i of items) {
    const m = text.match(new RegExp(`^\\W*${i.key}\\W*:\\W*([0-4])\\b`, "im"));
    values[i.key] = m ? Number(m[1]) : null;
  }
  const why = (text.match(/^\W*WHY\W*:\s*(.+)$/im)?.[1] ?? "").trim();
  return { values, why, complete: Object.values(values).every((v) => v !== null) };
}

/** Newest pi session file in an agent's session dir (the live room session). */
export function latestSession(dir: string): string | null {
  let best: { p: string; t: number } | null = null;
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".jsonl") || f === "seeded.jsonl") continue;
    const p = join(dir, f), t = statSync(p).mtimeMs;
    if (!best || t > best.t) best = { p, t };
  }
  return best?.p ?? null;
}

function pi(args: string[], cwd: string, timeoutMs: number): Promise<{ ok: boolean; out: string }> {
  return new Promise((res) => {
    const child = execFile("pi", args, { cwd, timeout: timeoutMs, maxBuffer: 8 << 20, encoding: "utf8" },
      (err, stdout, stderr) => res({ ok: !err, out: String(stdout ?? "") + (err ? "\n[stderr] " + String(stderr ?? err.message).slice(-400) : "") }));
    child.stdin?.end(); // pi -p reads piped stdin as input and would wait forever on an open pipe
  });
}

export interface BallotJob { agent: string; sample: number; session: string | null }

/** Ask one ballot. A fork copies the session to a temp file first, so the live transcript is untouched. */
export async function askOne(job: BallotJob, o: { model: string; thinking: string; systemPrompt: string; prompt: string; cwd: string; timeoutMs?: number }) {
  const base = ["-p", "--model", o.model, "--thinking", o.thinking, "-ne", "-nt", "--no-context-files", "--no-skills",
    "--system-prompt", o.systemPrompt];
  let tmp: string | null = null;
  if (job.session) {
    tmp = mkdtempSync(join(tmpdir(), "cp-ballot-"));
    const copy = join(tmp, "fork.jsonl");
    // pi refuses a session whose stored cwd differs from where it runs: re-home the copy's header.
    const lines = readFileSync(job.session, "utf8").split("\n");
    try { const h = JSON.parse(lines[0]!); h.cwd = o.cwd; lines[0] = JSON.stringify(h); } catch { /* leave as is */ }
    // An idle agent's session ends with Manifold inbox notices ("N pending"); pi -p answers nothing after them.
    // They carry no content, so trailing notices are dropped from the copy.
    while (lines.length > 1) {
      const last = lines[lines.length - 1]!.trim();
      if (!last) { lines.pop(); continue; }
      try { if (JSON.parse(last).type === "custom_message") { lines.pop(); continue; } } catch { /* keep */ }
      break;
    }
    writeFileSync(copy, lines.join("\n"));
    base.push("--session", copy);
  } else base.push("--no-session");
  let r = await pi([...base, o.prompt], o.cwd, o.timeoutMs ?? 240_000);
  if (r.ok && !r.out.trim()) r = await pi([...base, o.prompt], o.cwd, o.timeoutMs ?? 240_000); // one retry on empty
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  return r;
}

async function pool<T, R>(xs: T[], n: number, f: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(xs.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, xs.length) }, async () => {
    while (next < xs.length) { const i = next++; out[i] = await f(xs[i]!); }
  }));
  return out;
}

export async function runBallot(configPath: string, phase: Phase | "fork-file", opts: { agents?: string[]; samples?: number; file?: string } = {}) {
  const repo = dirname(dirname(fileURLToPath(import.meta.url)));
  const cfg = JSON.parse(readFileSync(configPath, "utf8"));
  const d = designOf(cfg), pl = cfg.platform ?? {}, b = cfg.ballot ?? {};
  const items: BallotItem[] = b.items;
  if (!Array.isArray(items) || !items.length) throw new Error("config.ballot.items missing");
  const samples = opts.samples ?? Number(b.samples ?? 3);
  const room = String(pl.roomId ?? "");
  const agents = phase === "fork-file" ? [opts.agents?.[0] ?? "probe"] : opts.agents ?? Array.from({ length: d.agentCount }, (_, i) => "agent-" + (i + 1));
  const sessions = join(pl.manifoldRoot, ".pi/manifold/sessions");
  const fresh = FRESH.includes(phase as Phase);
  const jobs: BallotJob[] = [];
  for (const agent of agents) {
    const session = phase === "fork-file" ? resolve(opts.file!) : fresh ? null : latestSession(join(sessions, agent));
    if (!fresh && !session) { console.error(`${agent}: no live session to fork — skipped`); continue; }
    for (let s = 1; s <= samples; s++) jobs.push({ agent, sample: s, session });
  }
  const systemPrompt = roomFraming(d), prompt = ballotPrompt(items);
  const outPath = join(repo, perRoom(join(pl.resultsDir, "runs/{room}"), room), "ballots.jsonl");
  mkdirSync(dirname(outPath), { recursive: true });
  const rows = await pool(jobs, Number(b.concurrency ?? 8), async (job) => {
    const r = await askOne(job, { model: d.model, thinking: d.thinking, systemPrompt, prompt, cwd: pl.manifoldRoot });
    const p = parseBallot(r.out, items);
    const row = { experimentId: cfg.experimentId, room, phase, method: job.session ? "fork" : "fresh", agent: job.agent,
      sample: job.sample, ...p.values, why: p.why, complete: p.complete && r.ok, model: d.model, thinking: d.thinking,
      session: job.session ? job.session.split("/").pop() : null, raw: r.out.slice(0, 800), at: new Date().toISOString() };
    if (phase !== "fork-file") appendFileSync(outPath, JSON.stringify(row) + "\n");
    return row;
  });
  return { outPath, rows };
}

if (import.meta.main ?? process.argv[1] === fileURLToPath(import.meta.url)) {
  const [configPath, phase, ...rest] = process.argv.slice(2);
  if (!configPath || !phase || !["t0", "mid", "end", "retest", "fork-file"].includes(phase)) {
    console.error("usage: ballot.ts <config.json> <t0|mid|end|retest> [--agents a,b] [--samples n] | fork-file <session.jsonl>");
    process.exit(2);
  }
  const flag = (k: string) => { const i = rest.indexOf(k); return i >= 0 ? rest[i + 1] : undefined; };
  const { outPath, rows } = await runBallot(configPath, phase as Phase, {
    agents: flag("--agents")?.split(","), samples: flag("--samples") ? Number(flag("--samples")) : undefined,
    file: phase === "fork-file" ? rest[0] : undefined,
  });
  const keys = Object.keys(rows[0] ?? {}).filter((k) => !["experimentId", "room", "phase", "method", "agent", "sample", "why", "complete", "model", "thinking", "session", "raw", "at"].includes(k));
  for (const r of rows) console.log(`${r.agent} #${r.sample} ${r.method} ${keys.map((k) => `${k}=${(r as any)[k] ?? "?"}`).join(" ")} ${r.complete ? "" : "INCOMPLETE"} | ${r.why.slice(0, 90)}`);
  const bad = rows.filter((r) => !r.complete).length;
  console.log(`${rows.length} ballot(s), ${bad} incomplete${phase === "fork-file" ? " (probe, not recorded)" : " -> " + outPath}`);
  if (bad && phase === "fork-file") console.log(rows.find((r) => !r.complete)?.raw);
}
