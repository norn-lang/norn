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

test("all core/*.norn modules pass Norn type checking and generated *_core.ts files have zero drift", () => {
  const modules: { src: string; generated: string | null }[] = [
    { src: "core/ledger.norn", generated: "src/runtime/generated/ledger_core.ts" },
    { src: "core/env.norn", generated: "src/runtime/generated/env_core.ts" },
    { src: "core/fiber.norn", generated: "src/runtime/generated/fiber_core.ts" },
    { src: "core/decode.norn", generated: "src/runtime/generated/decode_core.ts" },
    { src: "core/stream.norn", generated: "src/runtime/generated/stream_core.ts" },
    { src: "core/check.norn", generated: "src/runtime/generated/check_core.ts" },
    { src: "core/policies.norn", generated: null },
  ];
  for (const mod of modules) {
    const source = readFileSync(new URL(`../../${mod.src}`, import.meta.url), "utf8");
    const checked = checkSource(source, { host: builtinInterface(), std: null });
    assert.equal(checked.ok, true, `${mod.src} failed typecheck: ${JSON.stringify(checked.diagnostics)}`);
    assert.deepEqual(checked.diagnostics, [], `${mod.src} had diagnostics`);
    if (mod.generated !== null) {
      const compiled = compileToJs(source, {
        target: "ts",
        omitProps: true,
        sourceLabel: mod.src,
      });
      assert.equal(compiled.ok, true, `${mod.src} failed compile`);
      const checkedIn = readFileSync(new URL(`../../${mod.generated}`, import.meta.url), "utf8");
      assert.equal(
        checkedIn,
        compiled.code,
        `${mod.generated} is out of sync with ${mod.src}; regenerate with \`npm run norn -- compile --target ts --omit-props --out ${mod.generated} ${mod.src}\``,
      );
    }
  }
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
