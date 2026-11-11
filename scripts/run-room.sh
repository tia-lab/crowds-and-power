#!/usr/bin/env bash
# run-room.sh — one room, end to end: setup -> chair flow (ballots, real close) -> batch score -> freeze.
#   scripts/run-room.sh exp-2 doubt
set -euo pipefail
cd "$(dirname "$0")/.."
EXP="$1"; ARM="$2"; CFG="$EXP/config.json"
export CP_ARM="$ARM" CP_WORKSPACE="${CP_WORKSPACE:-wK}"
bun src/validate-exp.ts "$EXP"
# a fresh room per run: clear the room id so setup composes a new team + room
node -e 'const f=process.argv[1],c=JSON.parse(require("fs").readFileSync(f,"utf8"));c.platform.roomId="";c.platform.teamId="";require("fs").writeFileSync(f,JSON.stringify(c,null,2)+"\n")' "$CFG"
node src/setup-exp.ts run "$CFG" 2>&1 | grep -v -i experimental
ROOM=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).platform.roomId)' "$CFG")
mkdir -p "$EXP/logs"
node src/chair.ts flow "$CFG" > "$EXP/logs/chair-$ROOM.log" 2>&1
bun src/jev-scorer.ts "$CFG" batch
D="$EXP/results/runs/$ROOM"; mkdir -p "$D"
sqlite3 "$EXP/.pi/manifold/state/manifold.sqlite" ".backup $D/manifold.sqlite"
sqlite3 "$D/scores.sqlite" "PRAGMA wal_checkpoint(TRUNCATE);" >/dev/null; rm -f "$D"/scores.sqlite-wal "$D"/scores.sqlite-shm
mv "$EXP/results/flow-log.jsonl" "$D/flow-log.jsonl"
node -e 'const [f,arm,room]=process.argv.slice(1),c=JSON.parse(require("fs").readFileSync(f,"utf8"));const end=require("fs").readFileSync(process.argv[4],"utf8").trim().split("\n").map(JSON.parse).find(e=>e.event==="flow_end")??{};require("fs").writeFileSync(process.argv[5],JSON.stringify({experimentId:c.experimentId,room,arm,closeSeq:end.closeSeq??null,agents:c.design.agents,subjects:c.design.subjects,confederates:(c.arms.find(a=>a.id===arm)?.confederates??[]).map(x=>x.agent)},null,2)+"\n")' "$CFG" "$ARM" "$ROOM" "$D/flow-log.jsonl" "$D/run.json"
(cd "$D" && sha256sum manifold.sqlite scores.sqlite ballots.jsonl flow-log.jsonl run.json > FROZEN.sha256)
echo "room $ROOM ($ARM) frozen -> $D"
