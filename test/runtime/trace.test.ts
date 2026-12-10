import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkSource, elaborate } from "../../src/frontend/check/index.ts";
import { referenceOptions } from "../../src/frontend/check/node.ts";
import { parse } from "../../src/frontend/parser.ts";
import { compile } from "../../src/runtime/code.ts";
import { appHolder, emptyLedger, evaluate, occur, settle, type Ledger } from "../../src/runtime/ledger.ts";
import { observeLedger, userNodeIds } from "../../src/runtime/trace.ts";
import { text, variant, type Value } from "../../src/runtime/value.ts";
import { HOUR, stream } from "./helpers.ts";

const stdParsed = parse(readFileSync(new URL("../../std/std.norn", import.meta.url), "utf8"));
if (!stdParsed.ok) throw new Error("Std did not parse");
const stdProgram = stdParsed.program;

function compileChecked(src: string) {
  const checked = checkSource(src, referenceOptions());
  assert.deepEqual(checked.diagnostics.filter(d => d.severity === "error"), [], `expected clean check:\n${src}`);
  return compile(elaborate(checked.program!, checked.reports), { std: stdProgram });
}

test("observeLedger traces Actions.read coroutine while waiting and after completion without mutating ledger", () => {
  const src = `open Std
type cmd = { target: string }
type readOut = { summary: string, url: option<string>, body: json }
type site = { siteUrl: string, permissionLevel: string }
type summary = { total: int, verified: int }
let readSites: Actions.action<cmd, readOut> = Actions.action("gsc", "api_read")
let res = Actions.read(readSites, { target: "/sites" }) -> wait?
let sites: list<site> = Result.withDefault(JSON.decode(res.body), [])
let verified = List.length(List.filter(sites, s => s.permissionLevel == "siteOwner"))
let total = List.length(sites)
let out: summary = { total: total, verified: verified }
Answered(out)`;
  const code = compileChecked(src);
  const startAt = Date.parse("2026-12-10T08:00:00Z");
  const ledger = emptyLedger(startAt);

  // Pass 1: suspended waiting on Actions.read
  const p1 = evaluate(code, ledger, startAt);
  assert.equal(p1.status, "waiting");
  assert.equal(p1.opened.length, 1);
  const req = p1.opened[0]!;
  assert.ok(req.site, "opened request records AST call site");
  assert.equal(code.nodes[req.site!]?.span.start.line, 7);
  assert.equal(req.callStack, undefined, "direct top-level call omits empty callStack");

  const beforeWaitJson = JSON.stringify(ledger);
  const waitingTrace = observeLedger(code, ledger, startAt + 500);
  assert.equal(JSON.stringify(ledger), beforeWaitJson, "observeLedger never mutates ledger");
  assert.equal(waitingTrace.replayed, true);
  assert.equal(waitingTrace.fibers.length, 1);
  assert.deepEqual(waitingTrace.fibers[0]!.waitingRequestIds, [req.id]);
  assert.equal(code.nodes[waitingTrace.fibers[0]!.activeSite!]?.span.start.line, 7);
  assert.ok("readSites" in waitingTrace.fibers[0]!.bindings);

  // Settle Actions.read and finish
  const replyPayload: Value = {
    type: "record",
    fields: {
      summary: text("2 sites"),
      url: variant("None"),
      body: {
        type: "list",
        values: [
          { type: "record", fields: { siteUrl: text("https://a.example"), permissionLevel: text("siteOwner") } },
          { type: "record", fields: { siteUrl: text("https://b.example"), permissionLevel: text("siteUnverifiedUser") } },
        ],
      },
    },
  };
  assert.equal(settle(ledger, req.id, appHolder("gsc"), { tag: "Answered", value: replyPayload }, startAt + 1_000), true);
  const p2 = evaluate(code, ledger, startAt + 1_000);
  assert.equal(p2.status, "completed");

  const beforeDoneJson = JSON.stringify(ledger);
  const doneTrace = observeLedger(code, ledger, startAt + 2_000);
  assert.equal(JSON.stringify(ledger), beforeDoneJson, "observeLedger never mutates completed ledger");
  assert.equal(doneTrace.replayed, true);
  assert.equal(doneTrace.fibers.length, 0);

  const userNodes = userNodeIds(code);
  const userBinds = doneTrace.events
    .filter((e): e is Extract<typeof e, { kind: "bind" }> => e.kind === "bind")
    .filter(e => userNodes.has(e.node))
    .map(e => ({
      name: (code.nodes[e.pattern] as { name: string }).name,
      line: code.nodes[e.node]!.span.start.line,
      value: e.value,
    }));

  assert.deepEqual(
    userBinds.map(b => [b.name, b.line]),
    [["readSites", 6], ["res", 7], ["sites", 8], ["verified", 9], ["total", 10], ["out", 11]],
  );
  assert.deepEqual(userBinds.find(b => b.name === "verified")?.value, { type: "int", value: "1" });
  assert.deepEqual(userBinds.find(b => b.name === "total")?.value, { type: "int", value: "2" });

  const tryEvents = doneTrace.events.filter((e): e is Extract<typeof e, { kind: "try" }> => e.kind === "try");
  assert.equal(tryEvents.length, 1);
  assert.equal(tryEvents[0]!.failed, false);
  assert.equal(code.nodes[tryEvents[0]!.node]!.span.start.line, 7);

  const endEvents = doneTrace.events.filter((e): e is Extract<typeof e, { kind: "evalEnd" }> => e.kind === "evalEnd");
  assert.equal(endEvents.length, 1);
  assert.equal(endEvents[0]!.failed, false);
  assert.equal(code.nodes[endEvents[0]!.node!]!.span.start.line, 12);
});

test("observeLedger records short-circuit failure site on ? operator", () => {
  const src = `let ans = ask(@alice, "Approve?") -> wait?
let next = ans ++ "!"
Answered(next)`;
  const code = compileChecked(src);
  const t0 = Date.parse("2026-12-10T08:00:00Z");
  const ledger = emptyLedger(t0);

  const p1 = evaluate(code, ledger, t0);
  const req = p1.opened[0]!;
  assert.equal(settle(ledger, req.id, "@alice", { tag: "Broke", reason: "offline" }, t0 + 100), true);
  const p2 = evaluate(code, ledger, t0 + 100);
  assert.equal(p2.status, "failed");

  const trace = observeLedger(code, ledger, t0 + 200);
  const failedTry = trace.events.find((e): e is Extract<typeof e, { kind: "try" }> => e.kind === "try" && e.failed);
  assert.ok(failedTry);
  assert.equal(code.nodes[failedTry.node]!.span.start.line, 1);
  const userBindNames = trace.events
    .filter((e): e is Extract<typeof e, { kind: "bind" }> => e.kind === "bind")
    .map(e => (code.nodes[e.pattern] as { name?: string }).name);
  assert.equal(userBindNames.includes("next"), false, "statements after failed ? never bind");
});

test("observeLedger records taken and skipped branches for if and switch", () => {
  const src = `let n = 2
let tag = if n > 1 {
  "big"
} else {
  "small"
}
switch tag {
| "small" => Answered("s")
| "big" if n == 2 => Answered("b2")
| _ => Answered("other")
}`;
  const code = compileChecked(src);
  const t0 = Date.parse("2026-12-10T08:00:00Z");
  const ledger = emptyLedger(t0);
  const p = evaluate(code, ledger, t0);
  assert.equal(p.status, "completed");

  const trace = observeLedger(code, ledger, t0);
  const branches = trace.events.filter((e): e is Extract<typeof e, { kind: "branch" }> => e.kind === "branch");
  assert.equal(branches.length, 2);

  // if branch: then taken (line 2), else skipped (line 4)
  assert.equal(code.nodes[branches[0]!.taken!]!.span.start.line, 2);
  assert.equal(branches[0]!.skipped.length, 1);
  assert.equal(code.nodes[branches[0]!.skipped[0]!]!.span.start.line, 4);

  // switch branch: second case taken (line 9), lines 8 and 10 skipped
  assert.equal(code.nodes[branches[1]!.taken!]!.span.start.line, 9);
  assert.deepEqual(
    branches[1]!.skipped.map(id => code.nodes[id]!.span.start.line).sort((a, b) => a - b),
    [8, 10],
  );
});

test("request callStack maps helper and Std.routine calls back to distinct caller lines", () => {
  const src = `let askOne = (q: string) => ask(@alice, q) -> wait
let a = askOne("first")?
let b = askOne("second")?
Answered(a ++ b)`;
  const code = compileChecked(src);
  const t0 = Date.parse("2026-12-10T08:00:00Z");
  const ledger = emptyLedger(t0);

  const p1 = evaluate(code, ledger, t0);
  const r0 = p1.opened[0]!;
  assert.equal(code.nodes[r0.site!]!.span.start.line, 1, "direct effect site is inside askOne");
  assert.deepEqual(r0.callStack?.map(id => code.nodes[id]!.span.start.line), [2], "callStack points to line 2");

  assert.equal(settle(ledger, r0.id, "@alice", { tag: "Answered", value: text("A") }, t0 + 100), true);
  const p2 = evaluate(code, ledger, t0 + 100);
  const r1 = p2.opened[0]!;
  assert.equal(code.nodes[r1.site!]!.span.start.line, 1);
  assert.deepEqual(r1.callStack?.map(id => code.nodes[id]!.span.start.line), [3], "second call points to line 3");
});

test("observeLedger falls back cleanly to live fiber snapshots after stream occurrence compaction", () => {
  const src = `ciFailed("acme/app") -> forEach((_ev) => {
  ignore(ask(@alice, "Check CI") -> wait)
  ()
})`;
  const code = compileChecked(src);
  const t0 = Date.parse("2026-12-10T08:00:00Z");
  const ledger: Ledger = emptyLedger(t0);
  evaluate(code, ledger, t0);

  // Trigger round 1 and finish it so occurrence compacts
  occur(ledger, stream("ciFailed", text("acme/app")), text("fail-1"), t0 + HOUR);
  const p1 = evaluate(code, ledger, t0 + HOUR);
  const r0 = p1.opened[0]!;
  assert.equal(settle(ledger, r0.id, "@alice", { tag: "Answered", value: text("ok") }, t0 + HOUR + 100), true);
  evaluate(code, ledger, t0 + HOUR + 100);

  // Trigger round 2 (now waiting on r1)
  occur(ledger, stream("ciFailed", text("acme/app")), text("fail-2"), t0 + 2 * HOUR);
  const p2 = evaluate(code, ledger, t0 + 2 * HOUR);
  const r1 = p2.opened[0]!;
  assert.ok((ledger.occurrenceOffset ?? 0) > 0, "first occurrence was compacted");

  const trace = observeLedger(code, ledger, t0 + 2 * HOUR + 50);
  assert.equal(trace.replayed, false, "compacted ledger skips replay");
  assert.equal(trace.fibers.length, 1);
  const fiber = trace.fibers[0]!;
  assert.deepEqual(fiber.waitingRequestIds, [r1.id]);
  assert.equal(code.nodes[fiber.activeSite!]!.span.start.line, 2);
  assert.equal(fiber.loops.length, 1);
  assert.equal(fiber.loops[0]!.sealedRounds, 1);
  assert.equal(code.nodes[fiber.loops[0]!.site!]!.span.start.line, 1);
});
