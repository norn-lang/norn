import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { compileToJs } from "../../src/backend/index.ts";
import { builtinInterface, checkSource } from "../../src/frontend/check/index.ts";
import * as generatedLedgerCore from "../../src/runtime/generated/ledger_core.ts";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const ledgerCoreSource = readFileSync(new URL("../../core/ledger.norn", import.meta.url), "utf8");
const generatedSource = readFileSync(new URL("../../src/runtime/generated/ledger_core.ts", import.meta.url), "utf8");

test("core/ledger.norn passes Norn type checking with zero diagnostics", () => {
  const checked = checkSource(ledgerCoreSource, { host: builtinInterface(), std: null });
  assert.equal(checked.ok, true);
  assert.deepEqual(checked.diagnostics, []);
});

test("src/runtime/generated/ledger_core.ts matches compiled core/ledger.norn with zero drift", () => {
  const compiled = compileToJs(ledgerCoreSource, {
    target: "ts",
    omitProps: true,
    sourceLabel: "core/ledger.norn",
  });
  assert.equal(compiled.ok, true);
  assert.equal(
    generatedSource,
    compiled.code,
    "src/runtime/generated/ledger_core.ts is out of sync with core/ledger.norn; regenerate with `npm run norn -- compile --target ts --omit-props --out src/runtime/generated/ledger_core.ts core/ledger.norn`",
  );
});

test("compileToJs emits runnable standalone ESM JavaScript matching TS behavior", async () => {
  const compiled = compileToJs(ledgerCoreSource, {
    target: "js",
    omitProps: true,
    sourceLabel: "core/ledger.norn",
  });
  assert.equal(compiled.ok, true);
  const dataUrl = `data:text/javascript;base64,${Buffer.from(compiled.code, "utf8").toString("base64")}`;
  const jsMod = await import(dataUrl) as typeof generatedLedgerCore;

  const openReq: generatedLedgerCore.requestState = {
    reply: jsMod.ReplyOpen,
    holder: "@alice",
    epoch: 0,
    hasCandidates: false,
    delegatedBy: jsMod.None,
    by: jsMod.Some(1000),
    settledAt: jsMod.None,
    takenAt: jsMod.None,
    isJudge: false,
    isAction: false,
  };

  // Delegate -> refuse returns to @alice under epoch 2 -> stale epoch 1 rejected.
  const delJs = jsMod.delegate(openReq, "@alice", "@bob", 100, jsMod.Some(0), true, false);
  const delTs = generatedLedgerCore.delegate(openReq, "@alice", "@bob", 100, generatedLedgerCore.Some(0), true, false);
  assert.deepEqual(delJs, delTs);
  assert.equal(delJs.tag, "Delegated");

  const retJs = jsMod.settle(delJs._0, "@bob", jsMod.ReplyRefused, jsMod.None, 200, jsMod.Some(1), false);
  const retTs = generatedLedgerCore.settle(delTs._0, "@bob", generatedLedgerCore.ReplyRefused, generatedLedgerCore.None, 200, generatedLedgerCore.Some(1), false);
  assert.deepEqual(retJs, retTs);
  assert.equal(retJs.tag, "SettleReturned");
  assert.equal(retJs._0.holder, "@alice");
  assert.equal(retJs._0.epoch, 2);

  const staleJs = jsMod.settle(retJs._0, "@bob", jsMod.ReplyAnswered, jsMod.None, 300, jsMod.Some(1), false);
  assert.equal(staleJs.tag, "SettleRejected");
});

test("CLI `norn compile --target js` prints standalone JavaScript", () => {
  const cliPath = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
  const run = spawnSync(process.execPath, [cliPath, "compile", "--target", "js", "--omit-props", "core/ledger.norn"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /export function settle\(/);
  assert.doesNotMatch(run.stdout, /prop_settled_immutable/);
});
