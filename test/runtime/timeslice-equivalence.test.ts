import assert from "node:assert/strict";
import { test } from "node:test";
import { builtinInterface, checkSource, elaborate, type ConnectorManifest } from "../../src/frontend/check/index.ts";
import { compile } from "../../src/runtime/code.ts";
import { emptyLedger, evaluate, settle, type Ledger, type Reply } from "../../src/runtime/ledger.ts";
import { text, variant, type Value } from "../../src/runtime/value.ts";

const readManifest: ConnectorManifest = {
  app: "analytics",
  events: [],
  actions: [
    {
      name: "read",
      input: [{ name: "target", type: "string" }],
      output: [
        { name: "summary", type: "string" },
        { name: "body", type: "json" },
      ],
    },
  ],
};

function compileProgram(source: string) {
  const checked = checkSource(source, { host: builtinInterface(), std: null, manifests: [readManifest] });
  assert.equal(checked.ok, true, JSON.stringify(checked.diagnostics));
  return compile(elaborate(checked.program!, checked.reports, checked.formEvidence));
}

function roundtrip(ledger: Ledger): Ledger {
  return JSON.parse(JSON.stringify(ledger)) as Ledger;
}

interface TraceOutcome {
  status: string;
  result: Value | null;
  error: string | null;
  openedPerStep: number[];
  said: { to: string; text: string }[];
}

function runScenarioWithSlice(
  source: string,
  sliceSteps: number,
  deliveries: { step: number; at: number; reqIndex: number; reply: Reply }[],
): TraceOutcome {
  const code = compileProgram(source);
  let ledger = emptyLedger(0, { identityScheme: 3 });
  const openedIds: string[] = [];
  const openedPerStep: number[] = [];
  const said: { to: string; text: string }[] = [];

  const pass0 = evaluate(code, ledger, 0, { sliceSteps });
  for (const r of pass0.opened) openedIds.push(r.id);
  openedPerStep.push(pass0.opened.length);
  said.push(...pass0.said);
  ledger = roundtrip(ledger);

  let lastPass = pass0;
  for (const d of deliveries) {
    const reqId = openedIds[d.reqIndex];
    assert.ok(reqId, `Missing opened request at index ${d.reqIndex}`);
    const req = ledger.requests[reqId]!;
    const settled = settle(ledger, reqId, req.holder, d.reply, d.at, req.epoch);
    assert.equal(settled, true, `Failed to settle ${reqId} at sliceSteps=${sliceSteps}`);
    ledger = roundtrip(ledger);
    lastPass = evaluate(code, ledger, d.at, { sliceSteps });
    for (const r of lastPass.opened) openedIds.push(r.id);
    openedPerStep.push(lastPass.opened.length);
    said.push(...lastPass.said);
    ledger = roundtrip(ledger);
  }

  return {
    status: lastPass.status,
    result: lastPass.result,
    error: lastPass.error,
    openedPerStep,
    said,
  };
}

const SLICE_QUANTA = [1, 2, 3, 7, 17, 1000];

test("differential time-slice invariance: concurrent Actions.read + List.map/filter/fold + closure capture + JSON roundtrip", () => {
  const source = `
type readInput = {target: string}
type readOutput = {summary: string, body: json}
let read: Actions.action<readInput, readOutput> = Actions.action("analytics", "read")
let first = Actions.read(read, {target: "/a"})
let second = Actions.read(read, {target: "/b"})
let compute = () => {
  let a = first->wait?
  let b = second->wait?
  let bias = 3
  let makeAdder = delta => x => x + delta + bias
  let addFive = makeAdder(2)
  let items = [a.summary, b.summary]->List.map(s => String.length(s))->List.filter(n => n > 0)
  let total = items->List.fold(0, (acc, n) => acc + addFive(n))
  Answered(total)
}
switch compute() {
| Answered(total) => total
| other => fail(other)
}
`;

  const replyA: Reply = {
    tag: "Answered",
    value: { type: "record", fields: { summary: text("alpha"), body: { type: "record", fields: {} } } },
  };
  const replyB: Reply = {
    tag: "Answered",
    value: { type: "record", fields: { summary: text("beta"), body: { type: "record", fields: {} } } },
  };

  // Reverse-order reply delivery (second arrives before first) across every slice quantum.
  const deliveries = [
    { step: 1, at: 100, reqIndex: 1, reply: replyB },
    { step: 2, at: 200, reqIndex: 0, reply: replyA },
  ];

  const baseline = runScenarioWithSlice(source, 1000, deliveries);
  assert.equal(baseline.status, "completed");
  // len("alpha")=5 -> +5 = 10; len("beta")=4 -> +5 = 9; total = 19
  assert.deepEqual(baseline.result, { type: "int", value: "19" });

  for (const sliceSteps of SLICE_QUANTA) {
    const actual = runScenarioWithSlice(source, sliceSteps, deliveries);
    assert.deepEqual(actual, baseline, `Mismatch at sliceSteps=${sliceSteps}`);
  }
});

test("differential time-slice invariance: spawn returning closure across fibers + within deadline + JSON roundtrip", () => {
  const source = `
let child = spawn(() => {
  let base = 10
  switch confirm(@alice, "Proceed?", ~by=1h)->wait {
  | Answered(Yes) => {
      let bonus = 5
      x => x + base + bonus
    }
  | _ => x => x
  }
})
let fn = switch child->wait {
| Answered(f) => f
| _ => x => x
}
let out = within(2h, () => {
  switch ask(@bob, "Bonus?", ~by=4h)->wait {
  | Answered(s) => fn(String.length(s))
  | _ => 0
  }
})
out
`;

  const deliveries: { step: number; at: number; reqIndex: number; reply: Reply }[] = [
    { step: 1, at: 100, reqIndex: 1, reply: { tag: "Answered", value: variant("Yes") } },
    { step: 2, at: 200, reqIndex: 2, reply: { tag: "Answered", value: text("hello") } },
  ];

  const baseline = runScenarioWithSlice(source, 1000, deliveries);
  assert.equal(baseline.status, "completed");
  // fn(len("hello")) = 5 + 10 + 5 = 20
  assert.deepEqual(baseline.result, { type: "int", value: "20" });

  for (const sliceSteps of SLICE_QUANTA) {
    const actual = runScenarioWithSlice(source, sliceSteps, deliveries);
    assert.deepEqual(actual, baseline, `Mismatch at sliceSteps=${sliceSteps}`);
  }
});
