/**
 * Formal verification runner (`norn prove`) backed by Z3 / SMT-LIB2.
 *
 * Uses `compileToSmt` to translate pure Norn code and `prop_*` theorems into
 * SMT-LIB2 refutation queries and discharges each theorem with Z3.
 */
import { spawnSync } from "node:child_process";
import type { Diagnostic } from "../frontend/index.ts";
import type { CheckDiagnostic } from "../frontend/check/index.ts";
import { compileToSmt, type SmtCompileOptions } from "./smt.ts";

export type ProofVerdict = "proved" | "refuted" | "unknown";

export interface PropertyProofResult {
  name: string;
  verdict: ProofVerdict;
  durationMs: number;
  counterexample?: string;
  detail?: string;
  smt?: string;
}

export interface ProveResult {
  ok: true;
  allProved: boolean;
  solver: string;
  results: PropertyProofResult[];
}

export interface ProveFailure {
  ok: false;
  diagnostics: (Diagnostic | CheckDiagnostic)[];
  error?: string;
}

export interface ProveOptions extends SmtCompileOptions {
  /** Path or binary name for the SMT solver (default: `"z3"`). */
  solver?: string;
  /** Per-property solver timeout in seconds (default: `10`). */
  timeoutSeconds?: number;
  /** Include generated SMT-LIB2 source in each property result. */
  includeSmt?: boolean;
}

function runZ3(smt: string, solver: string, timeoutSeconds: number): { status: ProofVerdict; raw: string; error?: string } {
  const res = spawnSync(solver, ["-in", `-T:${timeoutSeconds}`], {
    input: smt,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.error) {
    return {
      status: "unknown",
      raw: "",
      error: `Failed to execute SMT solver '${solver}': ${res.error.message}`,
    };
  }
  const stdout = (res.stdout ?? "").trim();
  const stderr = (res.stderr ?? "").trim();
  const lines = stdout.split(/\r?\n/u).map((l) => l.trim()).filter((l) => l.length > 0);
  const first = lines[0];
  if (first === "unsat") return { status: "proved", raw: stdout };
  if (first === "sat") return { status: "refuted", raw: stdout };
  if (first === "unknown" || first === "timeout") {
    return { status: "unknown", raw: stdout, error: stderr || first };
  }
  return {
    status: "unknown",
    raw: stdout,
    error: stderr || stdout || `Solver exited with status ${res.status ?? "null"}`,
  };
}

export function proveSource(source: string, options: ProveOptions = {}): ProveResult | ProveFailure {
  const compiled = compileToSmt(source, options);
  if (!compiled.ok) return compiled;

  const solver = options.solver ?? "z3";
  const timeoutSeconds = options.timeoutSeconds ?? 10;
  const results: PropertyProofResult[] = [];

  for (const prop of compiled.properties) {
    const start = Date.now();
    const check = runZ3(prop.smt, solver, timeoutSeconds);
    let counterexample: string | undefined;
    if (check.status === "refuted") {
      // Re-run with `(get-model)` to extract a concrete counterexample.
      const withModel = runZ3(`${prop.smt}(get-model)\n`, solver, timeoutSeconds);
      const modelLines = withModel.raw.split(/\r?\n/u);
      counterexample = modelLines.slice(1).join("\n").trim() || withModel.raw;
    }
    const durationMs = Date.now() - start;
    results.push({
      name: prop.name,
      verdict: check.status,
      durationMs,
      ...(counterexample !== undefined ? { counterexample } : {}),
      ...(check.error !== undefined ? { detail: check.error } : {}),
      ...(options.includeSmt ? { smt: prop.smt } : {}),
    });
  }

  return {
    ok: true,
    allProved: results.length > 0 && results.every((r) => r.verdict === "proved"),
    solver,
    results,
  };
}
