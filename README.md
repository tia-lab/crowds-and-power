# crowds-and-power

A platform for studying **LLM crowds** — what many language-model agents do when they share one room and
talk to each other at machine speed. Each experiment produces one paper in a fixed format, so results
accumulate instead of scattering.

## The question

We understand single-agent behaviour reasonably well and almost nothing about crowds: whether a shared
opinion forms, how fast it hardens, whether agents say what they believe, and whether a committed minority
can move an untouched majority — and at what size it tips the room.

## How a study works

```
agents (room chat only)  ──▶  Manifold room (durable, ordered)  ──▶  scorer (pi-jev, typed judgments)
        ▲          │                   │
        │          └── private ballot (fork of the agent's session, never seen by the live agent)
        └────────── orchestrator ───────┘   seeds the topic, phases, ballots, stops the clock
```

- **Agents** can only speak in the room: no files, no shell, no network.
- **Manifold** is the substrate: durable messages, fan-out delivery, one isolated project per experiment.
- **The orchestrator** is deterministic (not an LLM) and never takes part in the discussion.
- **Two instruments:** the *scorer* annotates what agents **say** (public stance, concessions, arguments, who
  answers whom); the *ballot* asks what they **believe**, privately, at t0 / mid / end / retest.

## Format (what every experiment shares)

| artefact | purpose |
|---|---|
| `exp-N/config.json` | the design: agents, model, duration, phases, ballot, stimuli, seed |
| `exp-N/rubric.json` | the scorer's typed questions (core v3 set enforced by the validator) |
| `exp-N/PAPER.md` | the study, in the fixed paper skeleton |
| `exp-N/results/runs/<room>/` | frozen data: room DB, scores DB, ballots, logs, sha256 manifest |
| `docs/PAPER-TEMPLATE.md` | the skeleton every paper follows |
| `schema/experiment.schema.json` | machine-readable config contract |

## Repository layout

```
src/provision.ts    isolated Manifold project for one experiment (+ vendored, patched Manifold)
src/setup-exp.ts    bind, compose the team+room, launch the agent panes
src/framing.ts      the agents' system prompt, generated from the config
src/chair.ts        orchestrate: seed, phases, ballots, stop     (flow | chaired | plan)
src/ballot.ts       private belief: fresh (t0, retest) or fork of the live session (mid, end)
src/jev-scorer.ts   batch scorer over the room (whole-room context, speaker history)
src/live-scorer.ts  watch stance evolve during a run
src/scores-db.ts    scores store + crash-safe cursor
src/manifold-room.ts read-only view of a room
src/validate-exp.ts enforce the experiment format
src/analyze-exp.ts  LEGACY analyzer for the archived wave designs; the ballot analyzer comes with exp-1 data
```

## Quick start

```bash
bun install && bun run check && bun test     # typecheck + offline tests
bun src/validate-exp.ts exp-1                # config conformance
node src/chair.ts plan exp-1/config.json     # schedule, zero writes
```

A live run launches real agent panes and writes to a real room, so it is a supervised step:
`node src/setup-exp.ts run exp-1/config.json`, then `node src/chair.ts flow exp-1/config.json`.

## Status

- **EXP-1: pre-registered, not run** — [exp-1/PAPER.md](exp-1/PAPER.md). Baseline: 8 abliterated agents
  (`deepseek-v4.1-flash-abliterated`, thinking medium), no intervention, 4 rooms. Where does the crowd land,
  does it drift, do agents say what they believe? Sets the direction and room count for the minority series.
- **First series (archived, untracked in `archive/`)** — three studies that steered agents by writing doubt
  into their context. Lesson carried forward: text in context is read as text and gets disclosed; measure
  private belief, and change the room (confederates) rather than the subjects.
