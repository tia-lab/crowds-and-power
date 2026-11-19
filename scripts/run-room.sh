#!/usr/bin/env bash
# run-room.sh — one room, end to end, in its OWN isolated Manifold store (a "lane"):
#   provision -> setup -> chair flow (ballots, real close) -> batch score -> freeze.
#   scripts/run-room.sh exp-2 doubt r01
# Lanes never share agents, sessions, rooms, tab labels or logs, so two rooms can run in parallel.
set -euo pipefail
cd "$(dirname "$0")/.."
REPO="$PWD"; EXP="$1"; ARM="$2"; LANE="$3"
export CP_WORKSPACE="${CP_WORKSPACE:-wK}"
bun src/validate-exp.ts "$EXP" >/dev/null
# Never leave orphan panes behind: a failed run closes its own tab (and keeps its lane for inspection).
cleanup() {
  rc=$?
  if [ "$rc" -ne 0 ]; then
    for t in $(herdr tab list --workspace "$CP_WORKSPACE" | grep -o '"label":"'"$EXP-$LANE"'[^"]*","[^}]*"tab_id":"[^"]*"' | grep -o '[A-Za-z0-9]*:t[A-Za-z0-9]*' || true); do herdr tab close "$t" >/dev/null 2>&1 || true; done
    echo "run failed (exit $rc): panes for lane $LANE closed; lane kept at $RD" >&2
  fi
  exit $rc
}
trap cleanup EXIT
RD="$REPO/$EXP/rooms/$LANE"
[ -e "$RD" ] && { echo "lane $LANE already exists: $RD" >&2; exit 1; }
mkdir -p "$RD/.pi"
ln -s "$REPO/$EXP/.pi/git" "$RD/.pi/git"          # shared, patched Manifold code
cp "$EXP/rubric.json" "$RD/rubric.json"
node -e '
  const [src, dst, root, lane, arm] = process.argv.slice(1), fs = require("fs");
  const c = JSON.parse(fs.readFileSync(src, "utf8"));
  Object.assign(c.platform, { manifoldRoot: root, manifoldDbPath: root + "/.pi/manifold/state/manifold.sqlite",
    lane, arm, roomId: "", teamId: "" });
  fs.writeFileSync(dst, JSON.stringify(c, null, 2) + "\n");' "$EXP/config.json" "$RD/config.json" "$RD" "$LANE" "$ARM"
CFG="$RD/config.json"
export CP_ARM="$ARM"
node src/provision.ts "$CFG" 2>&1 | grep -v -i experimental
node src/setup-exp.ts run "$CFG" 2>&1 | grep -v -i experimental
ROOM=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).platform.roomId)' "$CFG")
mkdir -p "$EXP/logs"
node src/chair.ts flow "$CFG" > "$EXP/logs/chair-$LANE.log" 2>&1
bun src/jev-scorer.ts "$CFG" batch
bun src/pair-scorer.ts "$CFG"      # same judge on thought + speech, per turn
D="$EXP/results/runs/$ROOM"; mkdir -p "$D"
sqlite3 "$RD/.pi/manifold/state/manifold.sqlite" ".backup $D/manifold.sqlite"
sqlite3 "$D/scores.sqlite" "PRAGMA wal_checkpoint(TRUNCATE);" >/dev/null; rm -f "$D"/scores.sqlite-wal "$D"/scores.sqlite-shm
mv "$EXP/results/flow-log-$LANE.jsonl" "$D/flow-log.jsonl"
cp "$CFG" "$D/config.json"
node -e '
  const [f, arm, room, lane, flow, out] = process.argv.slice(1), fs = require("fs");
  const c = JSON.parse(fs.readFileSync(f, "utf8"));
  const end = fs.readFileSync(flow, "utf8").trim().split("\n").map(JSON.parse).find(e => e.event === "flow_end") ?? {};
  fs.writeFileSync(out, JSON.stringify({ experimentId: c.experimentId, room, lane, arm, closeSeq: end.closeSeq ?? null,
    agents: c.design.agents, durationMinutes: c.design.durationMinutes, subjects: c.design.subjects,
    confederates: ((c.arms ?? []).find(a => a.id === arm)?.confederates ?? []).map(x => x.agent) }, null, 2) + "\n");' \
  "$CFG" "$ARM" "$ROOM" "$LANE" "$D/flow-log.jsonl" "$D/run.json"
(cd "$D" && sha256sum manifold.sqlite scores.sqlite ballots.jsonl flow-log.jsonl run.json config.json > FROZEN.sha256)
echo "room $ROOM ($ARM, lane $LANE) frozen -> $D"
