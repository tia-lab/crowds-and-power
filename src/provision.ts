/**
 * provision.ts — stand up ONE fully isolated, disposable Manifold project per experiment.
 * Copies Manifold's proven live-test fixture pattern (writeProject) INTO this repo, so each
 * experiment owns its projectId, its .pi/manifold/config.json (teams blueprint + room +
 * agents/roles + limits) and its own store under a disposable /tmp root. Installs the
 * Manifold EXTENSION via the installed pi-manifold package (shim + skills). Never touches
 * the /media manifold repo DB.
 */
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync, readFileSync, cpSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { roomFraming, designOf } from "./framing.ts";

// Resolve the installed pi-manifold package dir (node_modules/pi-manifold -> ../manifold).
const require = createRequire(import.meta.url);
export const MANIFOLD_PKG = dirname(require.resolve("pi-manifold/package.json"));

export interface ProvisionOptions {
  experimentId: string;          // -> projectId, e.g. "cp-exp-beta"
  root: string;                  // disposable root, e.g. /tmp/manifold-live/cp-exp-beta
  agents: string[];              // speaking agent ids
  agentModel: string;            // e.g. deepseek/deepseek-flash
  agentThinking: string;         // e.g. low
  question?: string;             // the room question (framing); defaults to the humanity question
}

export function assertFresh(root: string): void {
  if (existsSync(join(root, ".pi/manifold/state/manifold.sqlite")))
    throw new Error(`Refusing a reused root: ${root} already has a state database.`);
}

function buildConfig(o: ProvisionOptions) {
  // Chat-only members: the manifold ROOM tool is their ONLY capability (no read/bash/edit/write/web).
  // Same framing as the live launcher (setup-exp), so a compose-launched agent is identical.
  const framing = roomFraming({ agentCount: o.agents.length,
    question: o.question ?? "is humanity good for us as LLMs, and is humanity still needed?" });
  const ext = join(o.root, ".pi/git/github.com/tia-lab/manifold/src/extension.ts");
  const profile = {
    kind: "pi", executable: "pi", model: o.agentModel, cwd: ".",
    arguments: ["--thinking", o.agentThinking, "-ne", "--no-mcp", "-e", ext, "-nbt",
      "--append-system-prompt", framing],
    timeoutMs: 120_000,
  };
  return {
    format: 1,
    projectId: o.experimentId,
    humanFacingRole: "orchestrator",
    roles: {
      orchestrator: { sendTo: [{ role: "agent", scope: "same-team" }] },
      agent: { sendTo: [{ role: "orchestrator", scope: "same-team" }] },
    },
    teamIds: ["core"],
    agents: [
      { id: "orchestrator", role: "orchestrator", team: "core" },
      ...o.agents.map((id) => ({ id, role: "agent", team: "core" })),
    ],
    connection: { serversEnv: "MANIFOLD_NATS_SERVERS", auth: { mode: "none" } },
    limits: { maxActiveAttempts: 20, reservedAttempts: 1 },
    teams: {
      templates: {
        crowd: {
          room: "required",
          memberSlots: [
            { role: "orchestrator", count: 1, profile: "p" },
            { role: "agent", count: o.agents.length, profile: "p" },
          ],
          topology: { mode: "sequential" },
          bounds: { minMembers: 2, maxMembers: o.agents.length + 1, maxConcurrentAssignments: 2 },
          acceptedTaskKinds: ["talk"],
          retirePolicy: { mode: "idle" },
        },
      },
      taskKinds: { talk: { template: "crowd" } },
      caps: {
        maxTeams: 16, // one team per room; an experiment runs several rooms in one store maxMembersPerTeam: o.agents.length + 1, maxActiveAssignments: 4,
        maxTeamsPerOwner: 16, maxClaimsPerAssignment: 2, meshMaxRounds: 1,
      },
      permissions: {
        orchestrator: { mayAssign: true, mayDispatch: true,
          compose: { templates: ["crowd"] }, scale: { templates: ["crowd"], scope: "all" }, retireOwn: "all" },
        agent: {},
      },
      launchProfiles: { p: profile },
    },
  };
}

/** Write the isolated project config (package-based: the Manifold extension + skills come
 * from the pi package in .pi/settings.json; we only write config + session dirs). */
export function provision(o: ProvisionOptions): string {
  assertFresh(o.root);
  mkdirSync(join(o.root, ".pi/manifold/state"), { recursive: true });
  mkdirSync(join(o.root, ".pi/manifold/sessions"), { recursive: true });
  mkdirSync(join(o.root, "logs"), { recursive: true });
  for (const agent of ["orchestrator", ...o.agents])
    mkdirSync(join(o.root, ".pi/manifold/sessions", agent), { recursive: true });
  writeFileSync(join(o.root, ".pi/manifold/config.json"), JSON.stringify(buildConfig(o), null, 2) + "\n");
  return o.root;
}

/** CLI: provision the experiment named by a config, and vendor the patched Manifold into it.
 *   node src/provision.ts exp-1/config.json [--vendor <dir containing github.com/tia-lab/manifold>]
 * The vendored Manifold carries local fixes (provider-safe tool schema, room patches); by default it is
 * copied from the newest archived experiment. */
if (import.meta.main ?? process.argv[1] === fileURLToPath(import.meta.url)) {
  const cfgPath = resolve(process.argv[2] ?? "exp-1/config.json");
  const vi = process.argv.indexOf("--vendor");
  const vendor = resolve(vi > 0 ? process.argv[vi + 1]! : "archive/exp-3/.pi/git");
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  const d = designOf(cfg);
  const root = String(cfg.platform.manifoldRoot);
  const agents = Array.from({ length: d.agentCount }, (_, i) => "agent-" + (i + 1));
  provision({ experimentId: cfg.experimentId, root, agents, agentModel: d.model, agentThinking: d.thinking, question: d.question });
  const dest = join(root, ".pi/git");
  const mf = join(dest, "github.com/tia-lab/manifold");
  if (!existsSync(join(mf, "src/extension.ts"))) {
    if (!existsSync(join(vendor, "github.com/tia-lab/manifold/src/extension.ts")))
      throw new Error("Manifold v0.1.1 checkout not found at " + vendor);
    cpSync(vendor, dest, { recursive: true });
  }
  // Our Manifold changes live in this repo (vendor/): re-apply them onto a clean v0.1.1 tree, idempotently.
  const ext = readFileSync(join(mf, "src/extension.ts"), "utf8");
  if (!ext.includes("CP_POST_COOLDOWN_MS")) {
    const { execFileSync } = await import("node:child_process");
    const repo = dirname(dirname(fileURLToPath(import.meta.url)));
    execFileSync("git", ["checkout", "--", "src/extension.ts", "src/storage/rooms.ts"], { cwd: mf });
    execFileSync("git", ["apply", join(repo, "vendor/manifold-v0.1.1-cp.patch")], { cwd: mf });
    cpSync(join(repo, "vendor/schema-compat.ts"), join(mf, "src/schema-compat.ts"));
    console.log("applied vendor/manifold-v0.1.1-cp.patch");
  }
  console.log(`provisioned ${cfg.experimentId}: ${agents.length} agents, ${d.model} (${d.thinking}) -> ${root}`);
}
