import assert from "node:assert/strict";
import { test } from "node:test";
import { builtinInterface, checkSource, elaborate } from "../../src/frontend/check/index.ts";
import { compile } from "../../src/runtime/code.ts";
import { emptyLedger, evaluate } from "../../src/runtime/ledger.ts";
import { text } from "../../src/runtime/value.ts";

function runNorn(source: string) {
  const checked = checkSource(source, { host: builtinInterface(), std: null });
  assert.equal(checked.ok, true, JSON.stringify(checked.diagnostics));
  const code = compile(elaborate(checked.program!, checked.reports, checked.formEvidence));
  const pass = evaluate(code, emptyLedger(), 0);
  assert.equal(pass.status, "completed", pass.error ?? "");
  return pass.result;
}

test("JSON.decode rejects record fields with mismatched runtime types instead of leaking ill-typed Ok", () => {
  const res = runNorn(`
type badInput = { name: string, count: string }
type item = { name: string, count: int }
let raw: badInput = { name: "ok", count: "not-an-int" }
let decoded: result<item, string> = JSON.decode(JSON.encode(raw))
switch decoded {
| Ok(v) => "LEAKED:" ++ v.name
| Error(_) => "REJECTED"
}
`);
  assert.deepEqual(res, text("REJECTED"));
});

test("JSON.decode rejects missing required record fields and unexpected extra fields", () => {
  const missing = runNorn(`
type partial = { name: string }
type item = { name: string, count: int }
let raw: partial = { name: "only-name" }
let decoded: result<item, string> = JSON.decode(JSON.encode(raw))
switch decoded {
| Ok(_) => "LEAKED"
| Error(_) => "MISSING_REJECTED"
}
`);
  assert.deepEqual(missing, text("MISSING_REJECTED"));

  const extra = runNorn(`
type wider = { name: string, count: int, extra: bool }
type item = { name: string, count: int }
let raw: wider = { name: "ok", count: 3, extra: true }
let decoded: result<item, string> = JSON.decode(JSON.encode(raw))
switch decoded {
| Ok(_) => "LEAKED"
| Error(_) => "EXTRA_REJECTED"
}
`);
  assert.deepEqual(extra, text("EXTRA_REJECTED"));
});

test("JSON.decode validates primitive types, widens JSON int to float, and supports option<T>", () => {
  const wrongPrim = runNorn(`
let decoded: result<int, string> = JSON.decode(JSON.encode("abc"))
switch decoded {
| Ok(_) => "LEAKED"
| Error(_) => "PRIM_REJECTED"
}
`);
  assert.deepEqual(wrongPrim, text("PRIM_REJECTED"));

  const widenedFloat = runNorn(`
type wireA = { score: int, note: unit }
type wireB = { score: float, note: string }
type metric = { score: float, note: option<string> }
let wa: wireA = { score: 42, note: () }
let wb: wireB = { score: 3.5, note: "hi" }
let a: result<metric, string> = JSON.decode(JSON.encode(wa))
let b: result<metric, string> = JSON.decode(JSON.encode(wb))
switch (a, b) {
| (Ok(ma), Ok(mb)) => {
    let na = switch ma.note { | None => "none" | Some(s) => s }
    let nb = switch mb.note { | None => "none" | Some(s) => s }
    show(ma.score +. mb.score) ++ ":" ++ na ++ ":" ++ nb
  }
| _ => "FAILED"
}
`);
  assert.deepEqual(widenedFloat, text("45.5:none:hi"));
});
