import assert from "node:assert/strict";
import { test } from "node:test";
import { checkSource, elaborate, hostSources, readInterface } from "../../src/frontend/check/index.ts";
import { referenceOptions } from "../../src/frontend/check/node.ts";
import { compile } from "../../src/runtime/code.ts";
import { emptyLedger, evaluate, occur, settle, type Ledger } from "../../src/runtime/ledger.ts";
import { advance, collectEnvironments, resume, start } from "../../src/runtime/machine.ts";
import { text, unit, type Value } from "../../src/runtime/value.ts";
import { stream } from "./helpers.ts";

const integer = (value: number): Value => ({ type: "int", value: String(value) });
const roundTrip = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function checkedCode(source: string, options = referenceOptions()) {
  const checked = checkSource(source, options);
  assert.equal(checked.ok, true, JSON.stringify(checked.diagnostics));
  return compile(elaborate(checked.program!, checked.reports, checked.formEvidence), { sources: hostSources(options.host!) });
}

test("splitting every instruction around lexical closures gives the same effects and result", () => {
  for (const offset of [0, 3, 17]) {
    const code = checkedCode(`
let offset = ${offset}
let make = n => x => x + n + offset
let fromList = [1, 2]->List.map(make)
let fromOption = Option.map(Some(3), make)->Option.flatMap(f => Some(f))->Option.withDefault(make(0))
let fromResult = Result.map(Ok(4), make)->Result.flatMap(f => Ok(f))->Result.withDefault(make(0))
let fallback = Result.mapError(Error(5), make)
let fromError = switch fallback { | Ok(f) => f | Error(f) => f }
let functions = [fromOption, fromResult, fromError, ...fromList]
let run = fs => {
  let selected = fs->List.filter(f => f(0) > 0)->List.filterMap(f => Some(f))
  let found = selected->List.find(f => f(0) == 2 + offset)
  let foundValue = Option.map(found, f => f(0))->Option.withDefault(0)
  let subtotal = selected->List.fold(0, (acc, f) => f(acc))
  if List.some(selected, f => f(0) == 1 + offset) && List.every(selected, f => f(0) > 0) {
    subtotal + foundValue
  } else { 0 }
}
let before = run(functions)
say(@codex, show(before))
switch Some(run(functions)) {
| Some(value) if value == 0 => offset
| Some(value) => value + before
| None => 0
}`);
    const run = (steps: number, persist: boolean) => {
      let machine = start(code);
      const effects = [];
      for (let slice = 0; slice < 5_000; slice++) {
        advance(code, machine, steps);
        if (persist) {
          const restored = roundTrip(machine);
          collectEnvironments(restored);
          assert.deepEqual(roundTrip(restored), roundTrip(machine), "collection is idempotent across JSON");
          machine = restored;
        }
        if (machine.control.kind === "effect") {
          effects.push(roundTrip(machine.control.effect));
          resume(machine, unit, 10);
        } else if (machine.control.kind === "done") {
          assert.deepEqual(machine.environments, {});
          return { effects, value: machine.control.value };
        } else if (machine.control.kind === "error" || machine.control.kind === "failed") {
          assert.fail(JSON.stringify(machine.control));
        }
      }
      assert.fail("the machine did not finish");
    };
    const baseline = run(100_000, false);
    assert.equal(baseline.effects.length, 1);
    assert.deepEqual(baseline.value, integer(2 * (17 + 6 * offset)));
    for (const steps of [1, 2, 7, 1_000]) assert.deepEqual(run(steps, true), baseline);
  }
});

test("a spawned fiber returns a closure through JSON after both heaps have allocated bindings", () => {
  const code = checkedCode(`
let parentCapture = 2
let task = spawn(() => {
  after(1m)->wait
  let childCapture = 40 + parentCapture
  x => x + childCapture
})
let parentBinding = 100
let f = task->wait?
f(parentBinding)
`);
  for (const identityScheme of [1, 2, 3] as const) {
    let ledger = emptyLedger(0, { identityScheme });
    assert.equal(evaluate(code, ledger, 0).status, "waiting");
    ledger = roundTrip(ledger);
    const pass = evaluate(code, ledger, 60_000);
    assert.equal(pass.status, "completed", pass.error ?? "");
    assert.deepEqual(pass.result, integer(142));
  }
});

test("scan can keep a closure for a later occurrence after its handler suspends", () => {
  const host = readInterface("external pulse: () => stream<int>", "test-host.norn");
  const code = checkedCode(`
let bias = 3
pulse()->filter(n => n > 0)->scan(x => x, (previous, n) => {
  let captured = previous(n) + bias
  (x => x + captured, Some(captured))
})->map(n => n + bias)->filterMap(n => Some(n))->forEach(total => {
  after(1m)->wait
  say(@codex, show(total))
})
`, { host, std: null });
  for (const identityScheme of [2, 3] as const) {
    let ledger: Ledger = emptyLedger(0, { identityScheme });
    assert.equal(evaluate(code, ledger, 0).status, "waiting");
    const tick = (now: number, value?: number) => {
      ledger = roundTrip(ledger);
      if (value !== undefined) occur(ledger, stream("pulse"), integer(value), now);
      const pass = evaluate(code, ledger, now);
      assert.equal(pass.status, "waiting", pass.error ?? "");
      return pass.said.map(note => note.text);
    };
    assert.deepEqual(tick(1, -1), []);
    assert.deepEqual(tick(2, 2), []);
    assert.deepEqual(tick(60_002), ["8"]);
    assert.deepEqual(tick(60_003, 4), []);
    assert.deepEqual(tick(120_003), ["15"], `identity scheme ${identityScheme}`);
  }
});

test("JSON decoding a nominal record preserves own fields through checked access", () => {
  const code = checkedCode(`
type payload = {__proto__: string, count: int}
let original: payload = {__proto__: "  Norn  ", count: 7}
let decoded: result<payload, string> = JSON.decode(JSON.encode(original))
switch decoded {
| Ok(value) => String.trim(value.__proto__)->String.toUpperCase ++ show(value.count)
| Error(why) => why
}
`);
  const pass = evaluate(code, emptyLedger(), 0);
  assert.equal(pass.status, "completed", pass.error ?? "");
  assert.deepEqual(pass.result, text("NORN7"));
});

test("the checker rejects effects in data-module callbacks before VM evaluation", () => {
  for (const call of ["List.map([1], callback)", "List.fold([1], 1, (acc, n) => callback(acc + n))",
    "Option.map(Some(1), callback)", "Result.mapError(Error(1), callback)"]) {
    const checked = checkSource(`
let callback = n => {
  say(@codex, show(n))
  n
}
${call}
`, referenceOptions());
    assert.deepEqual(checked.diagnostics.map(diagnostic => diagnostic.code), ["impure-callback"], call);
  }
});

test("request transforms can return a closure from within a deadline scope", () => {
  const code = checkedCode(`
let first = ask(@alice, "prefix")
let second = ask(@alice, "suffix")
let f = within(2h, () =>
  first->accepting(value => Ok(String.trim(value)))->mapRequest(value => suffix => value ++ suffix)->wait
)?
let suffix = second->wait?
f(suffix)
`);
  let ledger = emptyLedger();
  const [first, second] = evaluate(code, ledger, 0).opened;
  ledger = roundTrip(ledger);
  assert.equal(settle(ledger, first.id, first.holder, { tag: "Answered", value: text("  hello  ") }, 1), true);
  assert.equal(evaluate(code, ledger, 1).status, "waiting");
  ledger = roundTrip(ledger);
  assert.equal(settle(ledger, second.id, second.holder, { tag: "Answered", value: text(" world") }, 2), true);
  const pass = evaluate(code, ledger, 2);
  assert.equal(pass.status, "completed", pass.error ?? "");
  assert.deepEqual(pass.result, text("hello world"));
});
