import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkSource, elaborate } from "../../src/frontend/check/index.ts";
import { referenceOptions } from "../../src/frontend/check/node.ts";
import { parse } from "../../src/frontend/parser.ts";
import { compile } from "../../src/runtime/code.ts";
import { compactConsumedOccurrences, emptyLedger, evaluate, hold, holdKind, occur, settle, type Ledger } from "../../src/runtime/ledger.ts";
import { text, variant, type Value } from "../../src/runtime/value.ts";
import { HOUR, stream } from "./helpers.ts";

const DAY = 24 * HOUR;
const stdParsed = parse(readFileSync(new URL("../../std/std.norn", import.meta.url), "utf8"));
if (!stdParsed.ok) throw new Error("Std did not parse");
const stdProgram = stdParsed.program;

function compileChecked(src: string, legacyKey = false) {
  const checked = checkSource(src, { ...referenceOptions(), ...(legacyKey ? { legacyKey: true } : {}) });
  assert.deepEqual(checked.diagnostics.filter(d => d.severity === "error"), [], `expected clean check:\n${src}`);
  return compile(elaborate(checked.program!, checked.reports), { std: stdProgram });
}

const report = (body: string): Value => ({ type: "record", fields: { text: text(body) } });
const restart = (ledger: Ledger): Ledger => JSON.parse(JSON.stringify(ledger)) as Ledger;
const openRequests = (ledger: Ledger) => Object.values(ledger.requests).filter(r => r.reply === null && r.verb !== "spawn");

test("Std.routine with identical ~who and ~otherwise falls back cleanly without ~key", () => {
  const code = compileChecked(`open Std
routine(~every=1d, ~from=2026-12-06T09:00Z, ~who=@auto(~repo="LambdaLabsHQ/xmatrix"), ~otherwise=@auto(~repo="LambdaLabsHQ/xmatrix"), "Run stability check")`);
  const startAt = Date.parse("2026-12-06T08:00Z");
  const tick1 = Date.parse("2026-12-06T09:00Z");
  let ledger = emptyLedger(startAt);

  const p0 = evaluate(code, ledger, startAt);
  assert.equal(p0.status, "waiting");
  assert.equal(p0.nextDue, tick1);

  ledger = restart(ledger);
  const p1 = evaluate(code, ledger, tick1);
  assert.equal(p1.opened.length, 1);
  const first = p1.opened[0]!;
  assert.equal(first.holder, "@auto");
  assert.equal(first.text, "Run stability check");

  // First attempt fails (e.g. Agent ended turn without replying) -> fallback asks the exact same @auto participant!
  assert.equal(settle(ledger, first.id, "@auto", { tag: "Broke", reason: "turn ended without answer" }, tick1 + 1_000), true);
  ledger = restart(ledger);
  const p2 = evaluate(code, ledger, tick1 + 1_000);
  assert.equal(p2.status, "waiting");
  assert.equal(p2.error, null);
  assert.equal(p2.opened.length, 1);
  const second = p2.opened[0]!;
  assert.notEqual(second.id, first.id);
  assert.equal(second.holder, "@auto");
  assert.equal(second.text, "Run stability check");

  // Fallback succeeds -> round seals cleanly and schedules next day.
  assert.equal(settle(ledger, second.id, "@auto", { tag: "Answered", value: report("fixed") }, tick1 + 2_000), true);
  ledger = restart(ledger);
  const p3 = evaluate(code, ledger, tick1 + 2_000);
  assert.equal(p3.status, "waiting");
  assert.equal(p3.nextDue, tick1 + DAY);
  assert.equal(Object.keys(ledger.requests).length, 2);
});

test("functional composability: higher-order retry combinator calls identical requests without ~key", () => {
  const code = compileChecked(`let rec retry = (attempts, f) =>
  switch f() {
  | Answered(v) => Answered(v)
  | other => if attempts <= 1 { other } else { retry(attempts - 1, f) }
  }
let tryOnce = () => run(@auto, "Check deployment")->wait
retry(3, tryOnce)`);
  let ledger = emptyLedger(0);

  evaluate(code, ledger, 0);
  assert.equal(openRequests(ledger).length, 1);
  const r1 = openRequests(ledger)[0]!;
  settle(ledger, r1.id, "@auto", { tag: "Broke", reason: "attempt 1 failed" }, 10);

  ledger = restart(ledger);
  const p2 = evaluate(code, ledger, 10);
  assert.equal(p2.status, "waiting");
  assert.equal(p2.opened.length, 1);
  const r2 = p2.opened[0]!;
  assert.notEqual(r2.id, r1.id);
  settle(ledger, r2.id, "@auto", { tag: "Refused", reason: "busy" }, 20);

  ledger = restart(ledger);
  const p3 = evaluate(code, ledger, 20);
  assert.equal(p3.status, "waiting");
  assert.equal(p3.opened.length, 1);
  const r3 = p3.opened[0]!;
  assert.notEqual(r3.id, r2.id);
  settle(ledger, r3.id, "@auto", { tag: "Answered", value: report("green") }, 30);

  ledger = restart(ledger);
  const done = evaluate(code, ledger, 30);
  assert.equal(done.status, "completed");
  assert.deepEqual(done.result, variant("Answered", report("green")));
  assert.equal(Object.keys(ledger.requests).length, 3);
});

test("effects execute once at suspended continuation: prior say/status never replay across restarts", () => {
  const code = compileChecked(`say(@alice, "starting")
let a = ask(@alice, "step 1")->wait?
say(@alice, "between")
let b = ask(@alice, "step 1")->wait?
a ++ "+" ++ b`);
  let ledger = emptyLedger(0);
  const p0 = evaluate(code, ledger, 0);
  assert.deepEqual(p0.said, [{ to: "@alice", text: "starting" }]);
  assert.equal(p0.opened.length, 1);

  ledger = restart(ledger);
  const pIdle = evaluate(code, ledger, 5);
  assert.deepEqual(pIdle.said, []);
  assert.deepEqual(pIdle.opened, []);

  settle(ledger, p0.opened[0]!.id, "@alice", { tag: "Answered", value: text("one") }, 10);
  ledger = restart(ledger);
  const p1 = evaluate(code, ledger, 10);
  assert.deepEqual(p1.said, [{ to: "@alice", text: "between" }]);
  assert.equal(p1.opened.length, 1);
  assert.notEqual(p1.opened[0]!.id, p0.opened[0]!.id);

  settle(ledger, p1.opened[0]!.id, "@alice", { tag: "Answered", value: text("two") }, 20);
  ledger = restart(ledger);
  const p2 = evaluate(code, ledger, 20);
  assert.equal(p2.status, "completed");
  assert.deepEqual(p2.said, []);
  assert.deepEqual(p2.result, text("one+two"));
});

test("version-boundary code upgrade: finishes in-flight round on pinned code then upgrades for next round", () => {
  const v1 = compileChecked(`every(1h)->forEach(_ => {
  switch run(@auto, "Old task")->wait {
  | Answered(r) => Answered(r)
  | _ => run(@auto, "Old fallback")->wait
  }
})`);
  const v2 = compileChecked(`every(1h)->forEach(_ => {
  switch run(@auto, "New task")->wait {
  | Answered(r) => Answered(r)
  | _ => run(@auto, "New fallback")->wait
  }
})`);
  let ledger = emptyLedger(0);
  evaluate(v1, ledger, 0);
  // Hour 1 opens "Old task".
  evaluate(v1, ledger, HOUR);
  const r1 = openRequests(ledger)[0]!;
  assert.equal(r1.text, "Old task");

  // Edit to v2 mid-round: r1 stays open and untouched; if r1 fails, pinned v1 still runs "Old fallback"!
  ledger = restart(ledger);
  const midEdit = evaluate(v2, ledger, HOUR + 10);
  assert.deepEqual(midEdit.opened, []);
  assert.deepEqual(midEdit.cancelled, []);
  assert.equal(ledger.requests[r1.id]!.reply, null);

  settle(ledger, r1.id, "@auto", { tag: "Broke", reason: "retry" }, HOUR + 20);
  ledger = restart(ledger);
  const fallbackPass = evaluate(v2, ledger, HOUR + 20);
  assert.deepEqual(fallbackPass.opened.map(r => r.text), ["Old fallback"]);

  // Once "Old fallback" succeeds, the round completes -> runtime transitions to v2 immediately!
  const r2 = fallbackPass.opened[0]!;
  settle(ledger, r2.id, "@auto", { tag: "Answered", value: report("ok") }, HOUR + 30);
  ledger = restart(ledger);
  const upgraded = evaluate(v2, ledger, HOUR + 30);
  assert.equal(upgraded.status, "waiting");
  assert.equal(upgraded.nextDue, 2 * HOUR);
  assert.equal(ledger.continuation?.codeId, v2.id);

  // Hour 2 runs on v2 ("New task")!
  const nextRound = evaluate(v2, ledger, 2 * HOUR);
  assert.deepEqual(nextRound.opened.map(r => r.text), ["New task"]);
});

test("Std.each + nested spawn + Holds.sample works cleanly across restarts without ~key", () => {
  const code = compileChecked(`open Std
type svc = {name: string}
each(Holds.kind("page", "svc"), h => switch Holds.sample(h) {
| Some(init) =>
  every(1d)->forEach(_ => switch Holds.sample(h) {
  | Some(cur) => ignore(run(@auto, cur.name)->wait)
  | None => ()
  })
| None => ()
})`);
  const SVC = holdKind("page", "svc");
  let ledger = emptyLedger(0);
  hold(ledger, SVC, "p1", { type: "record", fields: { name: text("alpha-v1") } }, 0);
  hold(ledger, SVC, "p2", { type: "record", fields: { name: text("beta-v1") } }, 0);

  const p0 = evaluate(code, ledger, 0);
  assert.equal(p0.status, "waiting");
  assert.equal(p0.branches.length, 2);
  assert.equal(p0.holding.includes("page:svc"), true);

  // Update p1 before day 1 -> round 1 picks up alpha-v2!
  hold(ledger, SVC, "p1", { type: "record", fields: { name: text("alpha-v2") } }, 1_000);
  ledger = restart(ledger);
  const p1 = evaluate(code, ledger, DAY);
  assert.deepEqual(p1.opened.map(r => r.text).sort(), ["alpha-v2", "beta-v1"]);

  // Retract p2 -> cancels beta-v1 immediately while alpha-v2 stays open.
  hold(ledger, SVC, "p2", null, DAY + 100);
  ledger = restart(ledger);
  const p2 = evaluate(code, ledger, DAY + 100);
  assert.equal(p2.branches.length, 1);
  assert.deepEqual(openRequests(ledger).map(r => r.text), ["alpha-v2"]);
});

test("stream ~each=Restart unwinds continuation frames cleanly and restarts on newer event", () => {
  const code = compileChecked(`ciFailed("acme/api")->forEach(~each=Restart, msg => {
  let a = ask(@alice, "triage:" ++ msg)->wait?
  ask(@bob, "fix:" ++ a)->wait
})`);
  const ci = stream("ciFailed", text("acme/api"));
  let ledger = emptyLedger(0);
  evaluate(code, ledger, 0);

  occur(ledger, ci, text("e1"), 10);
  const p1 = evaluate(code, ledger, 10);
  assert.deepEqual(p1.opened.map(r => r.text), ["triage:e1"]);
  const firstId = p1.opened[0]!.id;

  // Newer event arrives mid-round -> cancels firstId and opens triage:e2!
  occur(ledger, ci, text("e2"), 20);
  ledger = restart(ledger);
  const p2 = evaluate(code, ledger, 20);
  assert.equal(ledger.requests[firstId]!.reply?.tag, "Cancelled");
  assert.deepEqual(p2.opened.map(r => r.text), ["triage:e2"]);
});

test("continuation v3 forEach compacts filter-rejected and consumed occurrences while buffering mid-round arrivals", () => {
  const code = compileChecked(`ciFailed("acme/api")
  ->filterMap(msg => if String.startsWith(msg, "prod:") { Some(msg) } else { None })
  ->forEach(~each=Latest, msg => ask(@alice, "handle " ++ msg)->wait)`);
  const ci = stream("ciFailed", text("acme/api"));
  let ledger = emptyLedger(0);
  evaluate(code, ledger, 0);

  // 10 rejected events are compacted immediately.
  for (let i = 1; i <= 10; i++) {
    occur(ledger, ci, text(`dev:${i}`), i * 10);
    const p = evaluate(code, ledger, i * 10);
    assert.equal(p.opened.length, 0);
    assert.equal(ledger.occurrences.length, 0);
    assert.equal(ledger.occurrenceOffset, i);
  }

  // Matching event opens a round and compacts itself once consumed by the active round.
  occur(ledger, ci, text("prod:1"), 200);
  const p1 = evaluate(code, ledger, 200);
  assert.deepEqual(p1.opened.map(r => r.text), ["handle prod:1"]);
  assert.equal(ledger.occurrences.length, 0);
  assert.equal(ledger.occurrenceOffset, 11);

  // Events arriving mid-round stay buffered until the round settles.
  occur(ledger, ci, text("dev:11"), 210);
  evaluate(code, ledger, 210);
  occur(ledger, ci, text("prod:2"), 220);
  evaluate(code, ledger, 220);
  assert.equal(ledger.occurrences.length, 2);
  assert.equal(ledger.occurrenceOffset, 11);

  // Settling round 1 consumes prod:2 and compacts both buffered events.
  ledger = restart(ledger);
  assert.equal(settle(ledger, p1.opened[0]!.id, "@alice", { tag: "Answered", value: text("done") }, 250), true);
  const p2 = evaluate(code, ledger, 250);
  assert.deepEqual(p2.opened.map(r => r.text), ["handle prod:2"]);
  assert.equal(ledger.occurrences.length, 0);
  assert.equal(ledger.occurrenceOffset, 13);

  // Non-committed preview leaves occurrences untouched.
  occur(ledger, ci, text("dev:12"), 300);
  evaluate(code, ledger, 300, { commit: false });
  assert.equal(ledger.occurrences.length, 1);
  assert.equal(ledger.occurrenceOffset, 13);

  // compactConsumedOccurrences respects Holds.members barrier.
  const holdBarrierLedger = emptyLedger(0);
  const k = '{"kind":"stream","name":"Events.events"}';
  const holdsKey = '{"kind":"stream","name":"Holds.members"}';
  holdBarrierLedger.occurrences.push(
    { key: k, at: 1, value: text("a") },
    { key: holdsKey, at: 2, value: text("h") },
    { key: k, at: 3, value: text("b") },
  );
  assert.equal(compactConsumedOccurrences(holdBarrierLedger, new Map([[k, 3], [holdsKey, 3]])), 1);
  assert.equal(holdBarrierLedger.occurrenceOffset, 1);
  assert.equal(holdBarrierLedger.occurrences.length, 2);
});
