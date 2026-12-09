import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { builtinInterface, checkSource, elaborate, type ConnectorManifest } from "../../src/frontend/check/index.ts";
import { compile } from "../../src/runtime/code.ts";
import { emptyLedger, evaluate, settle, type Ledger, type LedgerRequest, type Reply } from "../../src/runtime/ledger.ts";
import type { Value } from "../../src/runtime/value.ts";

interface Opened {
  as: string;
  verb: string;
  holder: string;
  action: string;
  input: Value;
}

interface Step {
  at: number;
  status: "waiting" | "completed";
  opened?: Opened[];
  said?: { to: string; text: string }[];
  answer?: { request: string; reply: string };
  result?: Value;
}

interface Fixture {
  version: 1;
  manifests?: ConnectorManifest[];
  initial: Step;
  replies?: Record<string, Reply>;
  scenarios: { name: string; steps: Step[] }[];
}

const directory = new URL("../conformance/", import.meta.url);
for (const file of readdirSync(directory).filter(name => name.endsWith(".json"))) {
  const fixture = JSON.parse(readFileSync(new URL(file, directory), "utf8")) as Fixture;
  assert.equal(fixture.version, 1);
  const source = readFileSync(new URL(file.replace(/\.json$/u, ".norn"), directory), "utf8");
  for (const scenario of fixture.scenarios) {
    test(`${file}: ${scenario.name}`, () => {
      const checked = checkSource(source, { host: builtinInterface(), std: null, manifests: fixture.manifests });
      assert.equal(checked.ok, true, JSON.stringify(checked.diagnostics));
      const code = compile(elaborate(checked.program!, checked.reports, checked.formEvidence));
      const requests = new Map<string, LedgerRequest>();
      let ledger = emptyLedger(fixture.initial.at);
      for (const step of [fixture.initial, ...scenario.steps]) {
        ledger = JSON.parse(JSON.stringify(ledger)) as Ledger;
        if (step.answer) {
          const request = requests.get(step.answer.request);
          const reply = fixture.replies?.[step.answer.reply];
          assert.ok(request, `request ${step.answer.request} must be open`);
          assert.ok(reply, `reply ${step.answer.reply} must be defined`);
          assert.equal(settle(ledger, request.id, request.holder, reply, step.at, request.epoch), true);
          requests.delete(step.answer.request);
        }
        const pass = evaluate(code, ledger, step.at);
        assert.equal(pass.status, step.status, pass.error ?? "");
        const opened = pass.opened.filter(request => request.verb !== "spawn");
        const expected = step.opened ?? [];
        assert.equal(opened.length, expected.length);
        for (const [index, { as, verb, holder, action, input }] of expected.entries()) {
          const request = opened[index];
          assert.deepEqual([request.verb, request.holder, request.action?.name, request.action?.input], [verb, holder, action, input]);
          assert.ok(!requests.has(as));
          requests.set(as, request);
        }
        assert.deepEqual(pass.said, step.said ?? []);
        assert.deepEqual(pass.result, step.result ?? null);
      }
      assert.equal(requests.size, 0);
    });
  }
}
