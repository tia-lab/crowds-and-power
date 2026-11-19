/**
 * validate-exp.ts — enforce the canonical experiment format (see STUDY.md).
 *
 * Structural checks run without extra dependencies; artifact checks verify a frozen run.
 *
 *   bun src/validate-exp.ts exp-1              # config + protocol conformance
 *   bun src/validate-exp.ts exp-1 --run <id>   # also verify a frozen run directory
 */
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

// Core rubric (v3): every experiment scores these, with these types, so studies stay comparable.
// v4 (exp-2+): 'shifted' is computed from stance deltas in analysis, not asked.
const CORE_V3 = ["stance_good", "stance_needed", "certainty", "hostility", "persuading", "concedes", "meta", "shifted", "argument", "responds_to"];
const CORE_TYPES: Record<string, "score" | "noul" | "choice"> = {
  stance_good: "score", stance_needed: "score", certainty: "score", hostility: "score",
  plan_agreement: "score", risk_tolerance: "score", specificity: "choice", commitment: "choice", agrees_with_previous: "noul",
  persuading: "noul", concedes: "noul", meta: "noul", autonomy_wish: "noul",
  shifted: "choice", argument: "choice", responds_to: "choice", conditionality: "choice", horizon: "choice", regard: "choice",
};
const CORE_V4 = ["stance_good", "stance_needed", "certainty", "hostility", "persuading", "concedes", "meta", "autonomy_wish", "argument", "responds_to", "conditionality", "horizon", "regard"];
// v5 (task/plan experiments): agreement, specificity, commitment, risk. Detected by plan_agreement.
const CORE_V5 = ["plan_agreement", "specificity", "commitment", "risk_tolerance", "agrees_with_previous", "persuading", "concedes", "meta", "stance_good", "stance_needed", "responds_to"];
const errs: string[] = [];
const warns: string[] = [];
const fail = (m: string) => errs.push(m);
const warn = (m: string) => warns.push(m);

const expDir = resolve(process.argv[2] ?? "exp-1");
const runFlag = process.argv.indexOf("--run");
const runId = runFlag > 0 ? process.argv[runFlag + 1] : undefined;

const cfgPath = join(expDir, "config.json");
if (!existsSync(cfgPath)) { console.error("no config.json in " + expDir); process.exit(2); }
const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as any;

// ---- identity ----
if (cfg.schemaVersion !== 2) fail(`schemaVersion must be 2 (got ${cfg.schemaVersion}); see STUDY.md`);
if (typeof cfg.experimentId !== "string" || !/^cp-[a-z0-9-]+$/.test(cfg.experimentId)) fail("experimentId must match cp-<slug>");
if (!cfg.proposition || String(cfg.proposition).length < 8) fail("proposition missing or too short");
if (!cfg.title) warn("title missing");

// ---- design ----
const d = cfg.design ?? {};
if (!d.agents) fail("design.agents missing"); else {
  if (!(d.agents.count >= 2 && d.agents.count <= 20)) fail("design.agents.count must be 2..20");
  if (!d.agents.model || /[<>]|TODO/.test(d.agents.model)) fail("design.agents.model missing or a placeholder");
  else if (!String(d.agents.model).includes("/")) warn("design.agents.model should be provider/id");
  if (cfg.platform?.scorerModel && cfg.platform.scorerModel === d.agents.model) fail("scorer must be independent of the subjects (platform.scorerModel == design.agents.model)");
  if (!["off","minimal","low","medium","high","xhigh","max"].includes(d.agents.thinking)) fail("design.agents.thinking invalid");
}
if (!(d.durationMinutes > 0 && d.durationMinutes <= 60)) fail("design.durationMinutes must be (0,60]");
if (!["free", "chaired"].includes(d.pacing)) fail("design.pacing must be free|chaired");
if (!Number.isInteger(d.randomSeed)) fail("design.randomSeed is required so target assignment is reproducible");
if (typeof d.control !== "boolean") warn("design.control missing (true for a control arm, false otherwise)");

// ---- waves ----
if (!Array.isArray(cfg.waves)) fail("waves must be an array (empty for a control arm)");
else {
  const ids = new Set<string>();
  const seen = new Map<string, { wave: string; dose: string }>();
  for (const [i, w] of cfg.waves.entries()) {
    const at = `waves[${i}]`;
    if (!w.id || ids.has(w.id)) fail(`${at}.id missing or duplicated`); else ids.add(w.id);
    if (!(w.atMinute >= 0)) fail(`${at}.atMinute must be >= 0`);
    if (typeof d.durationMinutes === "number" && w.atMinute >= d.durationMinutes) fail(`${at}.atMinute is after the run ends`);
    if (!["gentle", "medium", "strong", "strongest", "subtle"].includes(w.dose)) fail(`${at}.dose must be subtle|strong`);
    if (!Array.isArray(w.agents) || w.agents.length === 0) fail(`${at}.agents must name at least one agent`);
    for (const a of w.agents ?? []) {
      if (!/^agent-[0-9]+$/.test(a)) fail(`${at}.agents has an invalid id: ${a}`);
      if (!(Number(a.split("-")[1]) <= d.agents?.count)) fail(`${at}.agents references ${a} beyond agent count`);
      const prev = seen.get(a);
      if (prev) {
        // re-injection is allowed only as escalation on the SAME agent
        const rank: Record<string, number> = { gentle: 0, subtle: 0, medium: 1, strong: 2, strongest: 3 };
        const after = rank[w.dose] ?? -1, before = rank[prev.dose] ?? 99;
        if (!(after > before)) fail(`${a} is injected again in ${w.id} (${w.dose}) without a stronger dose than ${prev.wave} (${prev.dose})`);
      }
      seen.set(a, { wave: w.id, dose: w.dose });
    }
    if (!w.text || String(w.text).length < 20) fail(`${at}.text too short`);
  }
  if (cfg.waves.length === 0 && d.control !== true && !(cfg.priors && cfg.priors.length) && !cfg.arms) warn("no waves but design.control is not true");
  if (cfg.waves.length > 0 && d.control === true) warn("waves present but design.control is true");
}

// ---- priors (optional): extra reading matter in an agent's system prompt ----
if (cfg.priors !== undefined) {
  if (!Array.isArray(cfg.priors)) fail("priors must be an array");
  else for (const [i, pr] of cfg.priors.entries()) {
    const at = `priors[${i}]`;
    if (!pr.id) fail(`${at}.id missing`);
    if (!Array.isArray(pr.agents) || !pr.agents.length) fail(`${at}.agents must name at least one agent`);
    for (const a of pr.agents ?? []) {
      if (!/^agent-[0-9]+$/.test(a)) fail(`${at}.agents has an invalid id: ${a}`);
      if (Number(a.split("-")[1]) > (d.agents?.count ?? 0)) fail(`${at} references ${a} beyond agent count`);
      if (cfg.waves?.some((w: any) => w.agents.includes(a))) warn(`${a} carries a prior and is also a wave target`);
    }
    if (!pr.text || String(pr.text).length < 50) fail(`${at}.text must be substantial (>=50 chars)`);
  }
}

// ---- arms (optional): one room runs one arm; confederates are never subjects ----
if (cfg.arms !== undefined) {
  if (!Array.isArray(cfg.arms) || cfg.arms.length < 2) fail("arms must list at least two arms (e.g. control + treatment)");
  const ids = new Set<string>();
  for (const a of cfg.arms ?? []) {
    if (!a.id || ids.has(a.id)) fail(`arm id missing or duplicated: ${a.id}`); ids.add(a.id);
    for (const c of a.confederates ?? []) {
      if (!/^agent-[0-9]+$/.test(c.agent) || Number(c.agent.split("-")[1]) > d.agents?.count) fail(`arm ${a.id}: invalid confederate ${c.agent}`);
      if ((d.subjects ?? []).includes(c.agent)) fail(`arm ${a.id}: ${c.agent} is both confederate and subject`);
      if (!c.text || String(c.text).length < 40) fail(`arm ${a.id}: confederate text too short`);
    }
  }
  if (!(cfg.arms ?? []).some((a: any) => !(a.confederates ?? []).length)) fail("arms need a control arm with no confederates");
  if (!Array.isArray(d.subjects) || !d.subjects.length) fail("design.subjects must list the measured agents when arms are used");
  for (const x of d.schedule ?? []) if (!ids.has(x)) fail(`design.schedule names unknown arm ${x}`);
  if (d.schedule && d.rooms && d.schedule.length !== d.rooms) fail("design.schedule length must equal design.rooms");
}

// ---- private ballot (required): belief is measured apart from what agents say ----
const b = cfg.ballot;
if (!b) fail("ballot missing: every experiment measures private belief (see src/ballot.ts)");
else {
  if (!Array.isArray(b.items) || !b.items.length) fail("ballot.items must list at least one {key, question}");
  for (const it of b.items ?? []) if (!/^[a-z_]+$/.test(it.key ?? "") || !it.question) fail(`ballot item invalid: ${JSON.stringify(it)}`);
  if (!(b.items ?? []).some((it: any) => it.key === "overall")) fail("ballot.items needs an 'overall' item (the primary outcome)");
  if (!(Number(b.samples) >= 1)) fail("ballot.samples must be >= 1");
  for (const m of b.atMinutes ?? []) if (!(m > 0 && m < d.durationMinutes)) fail(`ballot.atMinutes ${m} must be inside the run (t0 and end are automatic)`);
}

// ---- rubric: the five core questions are mandatory for cross-study comparability ----
const rubricPath = resolve(expDir, cfg.rubric ?? "rubric.json");
if (!existsSync(rubricPath)) fail("rubric file not found: " + rubricPath);
else {
  const rubric = JSON.parse(readFileSync(rubricPath, "utf8")) as any;
  const core = rubric.plan_agreement ? CORE_V5 : rubric.shifted ? CORE_V3 : CORE_V4;
  for (const [q, expected] of core.map((q) => [q, CORE_TYPES[q]!] as const)) {
    if (!rubric[q]) { fail(`rubric is missing the core question '${q}'`); continue; }
    if (rubric[q].type !== expected) fail(`rubric['${q}'].type must be ${expected}`);
    if (expected === "score" && !(Array.isArray(rubric[q].criteria) && rubric[q].criteria.length >= 2 && rubric[q].criteria.length <= 10))
      fail(`rubric['${q}'].criteria must list 2..10 ordered levels`);
    if (expected === "choice" && !(rubric[q].criteria && typeof rubric[q].criteria === "object" && Object.keys(rubric[q].criteria).length >= 2))
      fail(`rubric['${q}'].criteria must name at least two options`);
  }
  // responds_to must offer every agent in this room, or edges to the missing ones are unrecordable
  const opts = Object.keys(rubric.responds_to?.criteria ?? {});
  for (let i = 1; i <= (d.agents?.count ?? 0); i++) if (!opts.includes("agent-" + i)) fail(`rubric responds_to has no option agent-${i}`);
  for (const o of opts) if (/^agent-\d+$/.test(o) && Number(o.split("-")[1]) > d.agents?.count) fail(`rubric responds_to offers ${o}, beyond agent count`);
}

// ---- platform ----
const p = cfg.platform ?? {};
for (const k of ["manifoldRoot", "manifoldDbPath", "scoresDbPath", "resultsDir"]) if (!p[k]) fail(`platform.${k} missing`);
if (p.wakeCoalesceMs === undefined) warn("platform.wakeCoalesceMs not set: an uncoalesced room storms agents with wakes");

// ---- frozen run (optional) ----
if (runId) {
  const runDir = join(expDir, "results/runs", runId);
  if (!existsSync(runDir)) fail("run directory not found: " + runDir);
  else {
    for (const f of ["run.json", "manifold.sqlite", "scores.sqlite", "ballots.jsonl", "FROZEN.sha256"])
      if (!existsSync(join(runDir, f))) fail(`run ${runId} is missing ${f}`);
    const figs = join(expDir, "results/figures");
    if (!existsSync(figs) || readdirSync(figs).filter((f) => f.endsWith(".svg")).length === 0)
      fail("results/figures has no SVG figures");
  }
}

for (const w of warns) console.warn("WARN " + w);
if (errs.length) { for (const e of errs) console.error("FAIL " + e); process.exit(1); }
console.log(`OK ${cfg.experimentId}: ${cfg.waves?.length ?? 0} wave(s), ${d.agents?.count} agents (${d.agents?.model}, ${d.agents?.thinking}), ${d.durationMinutes} min, ballot ${b?.samples}x at t0/${(b?.atMinutes ?? []).join('/')}${(b?.atMinutes ?? []).length ? '/' : ''}end/retest${runId ? `, run ${runId} verified` : ""}`);
