import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { compileToSmt, proveSource } from "../../src/backend/index.ts";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const ledgerCoreSource = readFileSync(new URL("../../core/ledger.norn", import.meta.url), "utf8");
const envCoreSource = readFileSync(new URL("../../core/env.norn", import.meta.url), "utf8");
const fiberCoreSource = readFileSync(new URL("../../core/fiber.norn", import.meta.url), "utf8");
const policiesSource = readFileSync(new URL("../../core/policies.norn", import.meta.url), "utf8");

function hasZ3(): boolean {
  const probe = spawnSync("z3", ["--version"], { encoding: "utf8" });
  return !probe.error && probe.status === 0;
}

const z3Available = hasZ3();

test("compileToSmt translates core/ledger.norn into 13 SMT-LIB2 property queries", () => {
  const compiled = compileToSmt(ledgerCoreSource);
  assert.equal(compiled.ok, true);
  assert.equal(compiled.properties.length, 13);
  assert.match(compiled.preamble, /\(declare-datatype requestState/);
  assert.match(compiled.preamble, /\(define-fun settle /);
  for (const prop of compiled.properties) {
    assert.match(prop.smt, /\(assert \(not /);
    assert.match(prop.smt, /\(check-sat\)/);
  }
});

test("proveSource reports unknown honestly when solver binary is unavailable", () => {
  const res = proveSource(ledgerCoreSource, {
    solver: "norn-nonexistent-smt-solver-binary",
    only: ["prop_settled_immutable_cancel"],
  });
  assert.equal(res.ok, true);
  assert.equal(res.allProved, false);
  assert.equal(res.results.length, 1);
  assert.equal(res.results[0]!.verdict, "unknown");
});

test("Z3 proves all 13 core/ledger.norn invariants universally", { skip: !z3Available && !process.env.CI }, () => {
  assert.equal(z3Available, true, "Z3 must be installed in CI to run formal proofs");
  const res = proveSource(ledgerCoreSource);
  assert.equal(res.ok, true);
  assert.equal(res.results.length, 13);
  for (const r of res.results) {
    assert.equal(
      r.verdict,
      "proved",
      `Expected ${r.name} to be proved, got ${r.verdict}${r.counterexample ? `\n${r.counterexample}` : ""}${r.detail ? `\n${r.detail}` : ""}`,
    );
  }
  assert.equal(res.allProved, true);
});

test("Z3 refutes mutated ledger core bugs with concrete counterexamples", { skip: !z3Available && !process.env.CI }, () => {
  const mutations: { label: string; find: string; replace: string; prop: string }[] = [
    {
      label: "dropping stale epoch check in settle",
      find: `else if current.holder != actor || !epochMatches(effectiveEpoch, current.epoch)`,
      replace: `else if current.holder != actor`,
      prop: "prop_stale_epoch_rejected",
    },
    {
      label: "allowing participants to submit NoReply directly in settle",
      find: `if kind == ReplyNoReply || kind == ReplyOpen {`,
      replace: `if kind == ReplyOpen {`,
      prop: "prop_noreply_only_by_clock",
    },
    {
      label: "allowing second-hop delegation",
      find: `else if current.delegatedBy != None {`,
      replace: `else if false {`,
      prop: "prop_delegate_guards",
    },
    {
      label: "forgetting to increment epoch on delegation",
      find: `      delegatedBy: Some(from),\n      epoch: current.epoch + 1,`,
      replace: `      delegatedBy: Some(from),\n      epoch: current.epoch,`,
      prop: "prop_epoch_monotonic_and_holder_fenced",
    },
  ];

  for (const m of mutations) {
    assert.ok(ledgerCoreSource.includes(m.find), `Mutation target missing for ${m.label}`);
    const mutated = ledgerCoreSource.replace(m.find, m.replace);
    const res = proveSource(mutated, { only: [m.prop] });
    assert.equal(res.ok, true, `Failed to compile mutated source for ${m.label}`);
    assert.equal(res.allProved, false, `Expected mutation (${m.label}) to be refuted`);
    assert.equal(res.results[0]!.verdict, "refuted", `Expected ${m.prop} to be refuted for ${m.label}`);
    assert.ok((res.results[0]!.counterexample ?? "").length > 0, `Expected counterexample model for ${m.label}`);
  }
});

test("norn prove verifies user-written pure Norn admission policies and catches policy leaks", { skip: !z3Available && !process.env.CI }, () => {
  const safePolicy = `
pub type policyOutcome =
  | PolicyAllow
  | PolicyDeny(string)
  | PolicyAskAdmin

pub type secretRequest = {
  alias: string,
  programApproved: bool,
  actorIsAdmin: bool,
}

pub let decide = (req: secretRequest): policyOutcome =>
  if req.alias == "prod-db-password" {
    if req.actorIsAdmin { PolicyAskAdmin } else { PolicyDeny("restricted") }
  } else if req.programApproved {
    PolicyAllow
  } else {
    PolicyAskAdmin
  }

pub let prop_prod_secret_never_auto_allowed = (req: secretRequest): bool =>
  if req.alias != "prod-db-password" {
    true
  } else {
    decide(req) != PolicyAllow
  }
`;

  const okRes = proveSource(safePolicy);
  assert.equal(okRes.ok, true);
  assert.equal(okRes.allProved, true);
  assert.equal(okRes.results[0]!.verdict, "proved");

  // Mutate the policy so an admin accidentally gets auto-Allow on prod-db-password.
  const leakyPolicy = safePolicy.replace(`if req.actorIsAdmin { PolicyAskAdmin }`, `if req.actorIsAdmin { PolicyAllow }`);
  const badRes = proveSource(leakyPolicy);
  assert.equal(badRes.ok, true);
  assert.equal(badRes.allProved, false);
  assert.equal(badRes.results[0]!.verdict, "refuted");
  assert.match(badRes.results[0]!.counterexample ?? "", /prod-db-password/);
});

test("CLI `norn prove` verifies core/ledger.norn in text and JSON modes", { skip: !z3Available && !process.env.CI }, () => {
  const cliPath = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
  const textRun = spawnSync(process.execPath, [cliPath, "prove", "core/ledger.norn"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.equal(textRun.status, 0, textRun.stderr || textRun.stdout);
  assert.match(textRun.stdout, /PROVED\s+prop_settled_immutable_settle/);
  assert.match(textRun.stdout, /PROVED\s+prop_cancelled_rejects_late_reply/);

  const jsonRun = spawnSync(process.execPath, [cliPath, "prove", "--json", "core/ledger.norn"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.equal(jsonRun.status, 0, jsonRun.stderr || jsonRun.stdout);
  const parsed = JSON.parse(jsonRun.stdout) as { allProved: boolean; results: { name: string; verdict: string }[] };
  assert.equal(parsed.allProved, true);
  assert.equal(parsed.results.length, 13);
});

test("Z3 proves all 8 core/env.norn, 10 core/fiber.norn, and 6 core/policies.norn invariants universally", { skip: !z3Available && !process.env.CI }, () => {
  const suites: { name: string; source: string; expectedCount: number }[] = [
    { name: "core/env.norn", source: envCoreSource, expectedCount: 8 },
    { name: "core/fiber.norn", source: fiberCoreSource, expectedCount: 10 },
    { name: "core/policies.norn", source: policiesSource, expectedCount: 6 },
  ];
  for (const s of suites) {
    const res = proveSource(s.source);
    assert.equal(res.ok, true, `SMT compile failed for ${s.name}`);
    assert.equal(res.results.length, s.expectedCount, `Unexpected theorem count in ${s.name}`);
    for (const r of res.results) {
      assert.equal(
        r.verdict,
        "proved",
        `${s.name}:${r.name} expected proved, got ${r.verdict}${r.counterexample ? `\n${r.counterexample}` : ""}${r.detail ? `\n${r.detail}` : ""}`,
      );
    }
    assert.equal(res.allProved, true, `Not all proved in ${s.name}`);
  }
});

test("Z3 refutes mutated env, fiber, and real Admission policy bugs with counterexamples", { skip: !z3Available && !process.env.CI }, () => {
  // 1. Mutate core/env.norn so sub-machine overwrites caller-owned env (< parentNext).
  const badEnv = envCoreSource.replace(`if envIndex >= parentNext {`, `if envIndex >= 0 {`);
  const envRes = proveSource(badEnv, { only: ["prop_submachine_never_overwrites_caller"] });
  assert.equal(envRes.ok, true);
  assert.equal(envRes.results[0]!.verdict, "refuted");

  // 2. Mutate core/fiber.norn so inScope omits "/" delimiter (classic sibling-prefix collision bug).
  const badFiber = fiberCoreSource.replace(
    `targetScope == scopePrefix || String.startsWith(targetScope, scopePrefix ++ "/")`,
    `String.startsWith(targetScope, scopePrefix)`,
  );
  const fiberRes = proveSource(badFiber, { only: ["prop_in_scope_no_sibling_collision"] });
  assert.equal(fiberRes.ok, true);
  assert.equal(fiberRes.results[0]!.verdict, "refuted");

  // 3. Mutate core/policies.norn so @Daniel accidentally gets auto-Allow on prod-* secrets.
  const badPolicy = policiesSource.replace(`if req.owner == "@Daniel" {\n      AlsoAsk(@Daniel)`, `if req.owner == "@Daniel" {\n      Allow`);
  const policyRes = proveSource(badPolicy, { only: ["prop_prod_secret_never_auto_allowed"] });
  assert.equal(policyRes.ok, true);
  assert.equal(policyRes.results[0]!.verdict, "refuted");
  assert.match(policyRes.results[0]!.counterexample ?? "", /prod-/);
});
