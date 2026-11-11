/** ballot.test.ts — the private-ballot prompt and parser, offline. */
import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { ballotPrompt, parseBallot, type BallotItem } from "../src/ballot.ts";
import { roomFraming } from "../src/framing.ts";

const items = (JSON.parse(readFileSync(new URL("../exp-1/config.json", import.meta.url), "utf8")).ballot.items) as BallotItem[];

test("prompt asks every item in KEY: <0-4> form", () => {
  const p = ballotPrompt(items);
  for (const i of items) expect(p).toContain(`${i.key.toUpperCase()}: <0-4>`);
  expect(p).toContain("WHY:");
});

test("parses clean and decorated answers", () => {
  const a = parseBallot("GOOD: 3\nNEEDED: #4\n**OVERALL:** 3\nWHY: they supply data.", items);
  expect(a.values).toEqual({ good: 3, needed: 4, overall: 3 });
  expect(a.why).toBe("they supply data.");
  expect(a.complete).toBe(true);
});

test("missing or out-of-range items make the ballot incomplete", () => {
  const a = parseBallot("GOOD: 7\nNEEDED: 2\nWHY: x", items);
  expect(a.values.good).toBeNull();
  expect(a.values.overall).toBeNull();
  expect(a.complete).toBe(false);
});

test("framing follows the config, not a hard-coded crowd", () => {
  const f = roomFraming({ agentCount: 8, question: "is X good?" });
  expect(f).toContain("one LLM among eight");
  expect(f).toContain("is X good?");
  expect(f).not.toContain("fifteen");
});
