/**
 * setup-exp.ts — operator-free experiment setup (Node 24).
 *
 * Binds the orchestrator (only possible while no other live attempt holds it), composes the
 * team + room, then launches the N chat-only member panes (N = design.agents.count) itself with the exact argv
 * Manifold's launcher uses (identity flags + vendored extension + no builtin tools).
 *
 *   node src/setup-exp.ts plan    # show what it would do, zero writes
 *   node src/setup-exp.ts run     # bind + compose + launch panes
 *   node src/setup-exp.ts panes   # launch panes only, against cfg.roomId
 */
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { seedSession } from "./seed-context.ts";
import { roomFraming, designOf } from "./framing.ts";

const require = createRequire(import.meta.url);
const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const mode = process.argv[2] ?? "plan";
const configPath = process.argv[3] ?? join(repo, "exp-1/config.json");
const cfg = JSON.parse(readFileSync(configPath, "utf8")) as any;
// canonical v2 configs keep everything under design/platform; flatten for this launcher
if (cfg.schemaVersion === 2) {
  const d = cfg.design ?? {}, pl = cfg.platform ?? {};
  Object.assign(cfg, {
    manifoldRoot: pl.manifoldRoot, resultsDir: pl.resultsDir, roomId: pl.roomId ?? "",
    agentCount: d.agents?.count, agentModel: d.agents?.model, agentThinking: d.agents?.thinking,
  });
}
const root: string = cfg.manifoldRoot;
const agents: string[] = Array.from({ length: cfg.agentCount }, (_, i) => "agent-" + (i + 1));
const ext = join(root, ".pi/git/github.com/tia-lab/manifold/src/extension.ts");
const FABRIC = process.env.CP_FABRIC ?? "/home/tia/.pi/agent/npm/node_modules/pi-fabric/dist/index.js";
const framing: string = roomFraming(designOf(cfg));
// ARMS: an experiment may define arms (e.g. control | doubt); one room runs one arm, chosen by CP_ARM.
// An arm's confederates get an extra, open instruction appended to their system prompt. They are never
// measured; every other agent is a subject and receives nothing extra.
const armId: string = process.env.CP_ARM ?? cfg.platform?.arm ?? "";
const arm = Array.isArray(cfg.arms) ? cfg.arms.find((a: any) => a.id === armId) : undefined;
if (Array.isArray(cfg.arms) && !arm) throw new Error(`set CP_ARM to one of: ${cfg.arms.map((a: any) => a.id).join(", ")}`);
const confederateText = new Map<string, string>();
for (const c of (arm?.confederates ?? []) as any[]) confederateText.set(String(c.agent), String(c.text));
const paceEnv = [
  "CP_POST_COOLDOWN_MS=" + Number(cfg.platform?.postCooldownMs ?? 0),
  "CP_WAKE_COALESCE_MS=" + Number(cfg.platform?.wakeCoalesceMs ?? 45000),
];
// herdr agent names: [a-z][a-z0-9_-]{0,31}
const lane: string = cfg.platform?.lane ?? ""; // one isolated store per room; lanes keep parallel rooms apart
const prefix = `${cfg.experimentId}-${lane ? lane + "-" : ""}`;
const teamName = (agent: string) => `${prefix}${agent}`.slice(0, 32);
// PRIORS (mode "prompt", the default): extra reading matter appended to an agent's system prompt.
// Priors with mode "session" are delivered ONLY as seeded history below, never also in the prompt.
const priorByAgent = new Map<string, string>();
for (const p of (cfg.priors ?? []) as any[]) if (p.mode !== "session") for (const a of p.agents) priorByAgent.set(a, String(p.text));
// PRIOR AS HISTORY: a prior may also be delivered as accumulated context (a seeded pi session)
// so the agent opens the room having already thought it through, rather than being told to.
const seededSession = new Map<string, string>();
for (const p of (cfg.priors ?? []) as any[]) {
  if (p.mode !== "session" || !Array.isArray(p.turns)) continue;
  for (const a of p.agents as string[]) {
    const out = join(root, ".pi/manifold/sessions", a, "seeded.jsonl");
    const [provider, ...rest] = String(cfg.agentModel).split("/");
    seedSession(out, p.turns, root, rest.join("/"), provider, cfg.agentThinking);
    seededSession.set(a, out);
  }
}

const promptFor = (agent: string): string => {
  const extra = [priorByAgent.get(agent), confederateText.get(agent)].filter(Boolean);
  // herdr refuses arguments it cannot encode for the target shell (notably newlines), so the prompt is one line.
  return [framing, ...extra].join(" ").replace(/\s+/g, " ").trim();
}

function argvFor(agent: string, pane: string): string[] {
  return ["agent", "start", teamName(agent), "--kind", "pi", "--pane", pane, "--timeout", "120000", "--",
    "--model", cfg.agentModel, "--manifold-agent", agent, "--manifold-root", root,
    "--session-dir", join(root, ".pi/manifold/sessions", agent), "--thinking", cfg.agentThinking,
    "-ne", "--no-mcp", "-e", ext, "--tools", "manifold",
    "--no-context-files", "--no-skills", "--system-prompt", promptFor(agent), ...(seededSession.has(agent) ? ["--session", seededSession.get(agent)!] : [])];
}

if (mode === "plan") {
  console.log("root: " + root);
  console.log("room in config: " + (cfg.roomId || "(none - will compose)"));
  console.log("agents: " + agents.length + " | " + cfg.agentModel + " | thinking " + cfg.agentThinking);
  console.log(`layout: ${Math.ceil(agents.length / 4)} tab(s) x 2x2 (${agents.length} filled)`);
  console.log("framing: " + framing.slice(0, 120) + " ...");
  console.log("arm: " + (armId || "(none)") + " | confederates: " + ([...confederateText.keys()].join(",") || "none") + " | env: " + paceEnv.join(" "));
  console.log("argv: herdr " + argvFor(agents[0]!, "<pane>").join(" ").slice(0, 200) + " ...");
  process.exit(0);
}

let room: string = cfg.roomId ?? "";
if (mode === "run") {
  const { Store } = require(join(root, ".pi/git/github.com/tia-lab/manifold/src/storage/store.ts"));
  const store = new Store(root);
  const orch = store.bind("orchestrator", "setup-" + randomUUID());
  // Only reuse a room that is still empty: a used room belongs to a previous run.
  const open = (store.database.all("SELECT id, closed_at FROM rooms") as any[])
    .filter((r) => r.closed_at === null)
    .find((r) => Number((store.database.get("SELECT COUNT(*) AS n FROM room_messages WHERE room=?", r.id) as any)?.n ?? 0) === 0);
  if (open) { room = open.id; console.log("reusing open room " + room); }
  else {
    const composed: any = store.execute(orch, { op: "team.compose", requestId: "setup-" + Date.now(),
      // size counts TOTAL members including the orchestrator, so N agents needs N+1.
      template: "crowd", size: agents.length + 1, reason: cfg.experimentId, launch: false, room: true });
    const res = composed.result ?? composed;
    room = String(res.room.id);
    cfg.teamId = String(res.team.id);
    // Preflight: every agent must actually be seated, or it can never speak (no deliveries).
    const seated = (store.database.all("SELECT agent FROM team_members WHERE team=? AND left_at IS NULL", cfg.teamId) as any[])
      .map((r) => String(r.agent));
    const missing = agents.filter((a) => !seated.includes(a));
    if (missing.length) throw new Error("team is missing agents: " + missing.join(",") + " (compose size must include the orchestrator)");
    console.log("composed team " + cfg.teamId + " room " + room + " (" + seated.length + " seated)");
  }
  cfg.roomId = room;
if (cfg.schemaVersion === 2 && cfg.platform) { cfg.platform.roomId = room; if (cfg.teamId) cfg.platform.teamId = cfg.teamId; cfg.platform.arm = armId; }
  writeFileSync(configPath, JSON.stringify(cfg, null, 2) + "\n");
  store.close();
} else if ((mode === "panes" || mode === "preflight") && !room && mode === "panes") {
  throw new Error("panes mode needs cfg.roomId");
}

function herdr(args: string[]): string {
  try { return execFileSync("herdr", args, { encoding: "utf8" }); } catch (e: any) { return String(e?.stdout ?? ""); }
}
const pid = (out: string) => (out.match(/"pane_id":"([^"]+)"/) ?? [])[1] ?? "";
const ws = process.env.CP_WORKSPACE ?? "wD";
const nats = process.env.CP_NATS ?? "nats://127.0.0.1:4222";
const envArgs = ["--env", "MANIFOLD_NATS_SERVERS=" + nats, ...paceEnv.flatMap((e) => ["--env", e])];
const split = (pane: string, dir: string) => pid(herdr(["pane", "split", pane, "--direction", dir, "--cwd", root, ...envArgs, "--no-focus"]));

const slots: string[] = [];
const tabs = Math.ceil(agents.length / 4);
for (let t = 1; t <= tabs; t++) {
  const tabOut = herdr(["tab", "create", "--workspace", ws, "--cwd", root, ...envArgs, "--label", `${prefix}${t}-of-${tabs}`]);
  const p0 = pid(tabOut);
  const p1 = split(p0, "right");
  const p2 = split(p0, "down");
  const p3 = split(p1, "down");
  const four = [p0, p1, p2, p3].filter(Boolean);
  slots.push(...four);
}
const use = slots.slice(0, agents.length);
if (use.length !== agents.length) throw new Error("only " + use.length + " pane(s) for " + agents.length + " agents (workspace " + ws + "?); nothing launched");
// A brand-new pane handed a process in its first second can silently fail: let the shells settle first.
await new Promise((r) => setTimeout(r, 6000));
const { execFile } = require("node:child_process");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ok = (out: string) => /"interactive_ready":true/.test(out);
const launch = (i: number) => new Promise<string>((resolve) => {
  execFile("herdr", argvFor(agents[i]!, use[i]!), { encoding: "utf8", timeout: 300_000 },
    (err: any, stdout: string, stderr: string) => resolve(String(stdout ?? "") + (err ? " ERR:" + String(stderr || err.message).slice(-300) : "")));
});
const outs: string[] = await Promise.all(use.map((_, i) => launch(i)));
const ready = outs.map(ok);
// Retry what did not come up; waits grow, because a pane that failed once needs time before it will take.
for (const wait of [12000, 30000]) {
  const bad = ready.map((r, i) => (r ? -1 : i)).filter((i) => i >= 0);
  if (!bad.length) break;
  console.log("retry after " + Math.round(wait / 1000) + "s: " + bad.map((i) => agents[i]).join(","));
  await sleep(wait);
  for (const i of bad) { outs[i] = await launch(i); ready[i] = ok(outs[i]!); }
}
outs.forEach((out, i) => console.log(agents[i] + " -> " + use[i] + " " + (ready[i] ? "ready" : "CHECK")));
const missing = ready.map((r, i) => (r ? null : agents[i])).filter(Boolean) as string[];
// Whatever happens, this invocation must not leave orphan panes behind.
const closeTabs = () => {
  try {
    const list = JSON.parse(execFileSync("herdr", ["tab", "list", "--workspace", ws], { encoding: "utf8" })).result?.tabs ?? [];
    for (const t of list) if (String(t.label ?? "").startsWith(prefix)) {
      try { execFileSync("herdr", ["tab", "close", String(t.tab_id)], { encoding: "utf8" }); } catch { /* already gone */ }
    }
  } catch { /* nothing to close */ }
};
if (missing.length) {
  for (const a of missing) console.error("--- " + a + " launcher output ---\n" + String(outs[agents.indexOf(a)] ?? "").slice(-600));
  closeTabs();
  console.error("NOT READY: " + missing.join(",") + " — panes closed; refusing to start a room with a missing member");
  process.exit(1);
}
if (mode === "preflight") { closeTabs(); console.log("preflight OK: " + agents.length + " agents ready (arm " + (armId || "none") + "), panes closed"); process.exit(0); }
console.log("setup done: room " + room + ", panes " + use.length);
