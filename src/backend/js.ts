/**
 * Pure Norn -> JavaScript / strict erasable TypeScript compiler (`norn compile`).
 *
 * Pure module (no Node I/O) that compiles pure Norn ADTs, records, pattern
 * matching, and functions into zero-dependency ESM JS or strict TS (Node 24
 * native execution + browser bundle compatible).
 */
import type * as A from "../frontend/ast.ts";
import { parse, type Diagnostic } from "../frontend/index.ts";
import { builtinInterface, checkProgram, type CheckDiagnostic, type HostInterface } from "../frontend/check/index.ts";

export type JsTarget = "js" | "ts";

export interface JsCompileOptions {
  target?: JsTarget;
  host?: HostInterface;
  /** When true, omit `prop_*` theorem functions from emitted runtime code. */
  omitProps?: boolean;
  /** Optional source path comment placed in the generated header. */
  sourceLabel?: string;
}

export interface JsCompileResult {
  ok: true;
  code: string;
}

export interface JsCompileFailure {
  ok: false;
  diagnostics: (Diagnostic | CheckDiagnostic)[];
  error?: string;
}

const JS_RESERVED = new Set([
  "break", "case", "catch", "class", "const", "continue", "debugger", "default",
  "delete", "do", "else", "enum", "export", "extends", "false", "finally", "for",
  "function", "if", "import", "in", "instanceof", "new", "null", "return", "super",
  "switch", "this", "throw", "true", "try", "typeof", "var", "void", "while", "with",
  "yield", "let", "static", "implements", "interface", "package", "private", "protected",
  "public", "await", "arguments", "eval",
]);

function jsIdent(name: string): string {
  return JS_RESERVED.has(name) ? `_${name}` : name;
}

function tsType(expr: A.TypeExpression): string {
  switch (expr.kind) {
    case "TypeName": {
      if (expr.name === "int" || expr.name === "float") return "number";
      if (expr.name === "bool") return "boolean";
      if (expr.name === "string" || expr.name === "participant") return "string";
      if (expr.name === "unit") return "undefined";
      if (expr.name === "yesNo") return "YesNo";
      if (expr.name === "admission") return "AdmissionDecision";
      if (expr.name === "Admission.work") return "AdmissionWork";
      if (expr.name === "Admission.request") return "AdmissionRequest";
      if (expr.name === "option") return `Option<${tsType(expr.args[0]!)}>`;
      if (expr.name === "result") return `Result<${tsType(expr.args[0]!)}, ${tsType(expr.args[1]!)}>`;
      if (expr.name === "reply") return `ReplyValue<${tsType(expr.args[0]!)}>`;
      if (expr.name === "list") return `readonly (${tsType(expr.args[0]!)})[]`;
      if (expr.args.length === 0) return jsIdent(expr.name);
      return `${jsIdent(expr.name)}<${expr.args.map(tsType).join(", ")}>`;
    }
    case "TupleType":
      return `readonly [${expr.elements.map(tsType).join(", ")}]`;
    case "FunctionType": {
      const params = expr.params.map((p, i) => {
        if (p.kind === "LabelledType") return `${jsIdent(p.label)}: ${tsType(p.type)}`;
        return `_p${i}: ${tsType(p)}`;
      });
      return `(${params.join(", ")}) => ${tsType(expr.result)}`;
    }
    case "TypeVar":
      return expr.name.toUpperCase();
    case "TypeHole":
      return "unknown";
  }
}

interface CtorMeta {
  name: string;
  arity: number;
  typeName: string;
}

interface FnParamMeta {
  name: string;
  tsType?: string;
}

class JsCompiler {
  private readonly isTs: boolean;
  private readonly ctors = new Map<string, CtorMeta>();
  private readonly fnParams = new Map<string, FnParamMeta[]>();
  private freshCounter = 0;

  constructor(target: JsTarget) {
    this.isTs = target === "ts";
  }

  private fresh(prefix: string): string {
    return `__${prefix}${this.freshCounter++}`;
  }

  private collectIdentifiers(node: A.AstNode | null | undefined, out: Set<string>): void {
    if (!node || typeof node !== "object") return;
    if (node.kind === "Identifier") {
      out.add(node.name);
      return;
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const item of value) this.collectIdentifiers(item as A.AstNode, out);
      } else if (value && typeof value === "object" && "kind" in value) {
        this.collectIdentifiers(value as A.AstNode, out);
      }
    }
  }

  private reachableBindings(program: A.Program): Set<string> {
    const defs = new Map<string, A.Expression>();
    const roots: string[] = [];
    for (const item of program.body) {
      if (item.kind === "Let" && item.pattern.kind === "VarPattern") {
        const name = item.pattern.name;
        if (name.startsWith("prop_")) continue;
        defs.set(name, item.value);
        if (item.visibility === "pub") roots.push(name);
      } else if (item.kind === "LetRec") {
        for (const b of item.bindings) {
          if (b.name.startsWith("prop_")) continue;
          defs.set(b.name, b.value);
          if (item.visibility === "pub") roots.push(b.name);
        }
      }
    }
    const visited = new Set<string>();
    const queue = [...roots];
    while (queue.length > 0) {
      const name = queue.pop()!;
      if (visited.has(name)) continue;
      visited.add(name);
      const expr = defs.get(name);
      if (!expr) continue;
      const refs = new Set<string>();
      this.collectIdentifiers(expr, refs);
      for (const ref of refs) {
        if (defs.has(ref) && !visited.has(ref)) queue.push(ref);
      }
    }
    return visited;
  }

  compile(program: A.Program, options: JsCompileOptions): string {
    const omitProps = options.omitProps ?? false;
    const keep = omitProps ? this.reachableBindings(program) : null;

    // Collect constructors & function signatures first.
    for (const item of program.body) {
      if (item.kind === "TypeDecl" && item.definition?.kind === "VariantType") {
        for (const c of item.definition.constructors) {
          this.ctors.set(c.name, { name: c.name, arity: c.args.length, typeName: item.name });
        }
      } else if (item.kind === "Let" && item.pattern.kind === "VarPattern" && item.value.kind === "Lambda") {
        this.fnParams.set(item.pattern.name, this.extractParams(item.value.params));
      } else if (item.kind === "LetRec") {
        for (const b of item.bindings) {
          this.fnParams.set(b.name, this.extractParams(b.value.params));
        }
      }
    }

    const header: string[] = [];
    const headerSource = options.sourceLabel ? ` from ${options.sourceLabel}` : "";
    header.push(`// Generated by \`norn compile\`${headerSource}. Do not edit by hand.`);
    if (this.isTs) {
      header.push("");
      header.push(`export type Option<T> = { readonly tag: "None" } | { readonly tag: "Some"; readonly value: T };`);
      header.push(`export type Result<T, E> = { readonly tag: "Ok"; readonly value: T } | { readonly tag: "Error"; readonly error: E };`);
      header.push(`export type YesNo = { readonly tag: "Yes" } | { readonly tag: "No" };`);
    }
    header.push("");
    header.push(this.isTs
      ? `export const None: Option<never> = { tag: "None" };`
      : `export const None = { tag: "None" };`);
    header.push(this.isTs
      ? `export function Some<T>(value: T): Option<T> { return { tag: "Some", value }; }`
      : `export function Some(value) { return { tag: "Some", value }; }`);
    header.push(this.isTs
      ? `export function Ok<T>(value: T): Result<T, never> { return { tag: "Ok", value }; }`
      : `export function Ok(value) { return { tag: "Ok", value }; }`);
    header.push(this.isTs
      ? `export function ErrorResult<E>(error: E): Result<never, E> { return { tag: "Error", error }; }`
      : `export function ErrorResult(error) { return { tag: "Error", error }; }`);
    header.push(this.isTs
      ? `export const Yes: YesNo = { tag: "Yes" };`
      : `export const Yes = { tag: "Yes" };`);
    header.push(this.isTs
      ? `export const No: YesNo = { tag: "No" };`
      : `export const No = { tag: "No" };`);

    const out: string[] = [];

    // Emit type declarations and constructor factories.
    for (const item of program.body) {
      if (item.kind !== "TypeDecl" || item.definition === null) continue;
      const isPub = item.visibility === "pub";
      const exp = isPub ? "export " : "";
      if (item.definition.kind === "RecordType") {
        if (this.isTs) {
          out.push("");
          out.push(`${exp}interface ${jsIdent(item.name)} {`);
          for (const f of item.definition.fields) {
            out.push(`  readonly ${f.name}: ${tsType(f.type)};`);
          }
          out.push("}");
        }
      } else if (item.definition.kind === "VariantType") {
        if (this.isTs) {
          out.push("");
          const variants = item.definition.constructors.map((c) => {
            if (c.args.length === 0) return `{ readonly tag: ${JSON.stringify(c.name)} }`;
            const fields = c.args.map((arg, i) => `readonly _${i}: ${tsType(arg)}`).join("; ");
            return `{ readonly tag: ${JSON.stringify(c.name)}; ${fields} }`;
          });
          out.push(`${exp}type ${jsIdent(item.name)} =`);
          for (const v of variants) out.push(`  | ${v}`);
          out[out.length - 1] += ";";
        }
        for (const c of item.definition.constructors) {
          if (c.args.length === 0) {
            const ann = this.isTs ? `: ${jsIdent(item.name)}` : "";
            out.push(`${exp}const ${jsIdent(c.name)}${ann} = { tag: ${JSON.stringify(c.name)} };`);
          } else {
            const params = c.args.map((arg, i) => (this.isTs ? `_${i}: ${tsType(arg)}` : `_${i}`)).join(", ");
            const ret = this.isTs ? `: ${jsIdent(item.name)}` : "";
            const fields = c.args.map((_, i) => `_${i}`).join(", ");
            out.push(`${exp}function ${jsIdent(c.name)}(${params})${ret} { return { tag: ${JSON.stringify(c.name)}, ${fields} }; }`);
          }
        }
      } else if (this.isTs) {
        out.push("");
        out.push(`${exp}type ${jsIdent(item.name)} = ${tsType(item.definition)};`);
      }
    }

    // Emit functions & values.
    for (const item of program.body) {
      if (item.kind === "Let") {
        if (item.pattern.kind !== "VarPattern") {
          throw new Error("JS backend only supports named top-level `let` bindings");
        }
        const name = item.pattern.name;
        if (omitProps && (name.startsWith("prop_") || (keep !== null && !keep.has(name)))) continue;
        const exp = item.visibility === "pub" ? "export " : "";
        if (item.value.kind === "Lambda") {
          out.push("");
          out.push(this.emitFunctionDecl(exp, name, item.value));
        } else {
          const ann = this.isTs && item.annotation ? `: ${tsType(item.annotation)}` : "";
          out.push("");
          out.push(`${exp}const ${jsIdent(name)}${ann} = ${this.emitExpr(item.value)};`);
        }
      } else if (item.kind === "LetRec") {
        const exp = item.visibility === "pub" ? "export " : "";
        for (const b of item.bindings) {
          if (omitProps && (b.name.startsWith("prop_") || (keep !== null && !keep.has(b.name)))) continue;
          out.push("");
          out.push(this.emitFunctionDecl(exp, b.name, b.value));
        }
      }
    }

    const bodyText = out.join("\n");
    if (bodyText.includes("__nornEq")) {
      header.push("");
      header.push(this.emitEqHelper());
    }
    return `${header.join("\n")}\n${bodyText}\n`;
  }

  private emitEqHelper(): string {
    if (this.isTs) {
      return [
        "function __nornEq(a: unknown, b: unknown): boolean {",
        "  if (Object.is(a, b)) return true;",
        "  if (typeof a !== \"object\" || a === null || typeof b !== \"object\" || b === null) return false;",
        "  if (Array.isArray(a) || Array.isArray(b)) {",
        "    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;",
        "    for (let i = 0; i < a.length; i++) if (!__nornEq(a[i], b[i])) return false;",
        "    return true;",
        "  }",
        "  const ka = Object.keys(a as Record<string, unknown>);",
        "  const kb = Object.keys(b as Record<string, unknown>);",
        "  if (ka.length !== kb.length) return false;",
        "  for (const k of ka) {",
        "    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;",
        "    if (!__nornEq((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false;",
        "  }",
        "  return true;",
        "}",
      ].join("\n");
    }
    return [
      "function __nornEq(a, b) {",
      "  if (Object.is(a, b)) return true;",
      "  if (typeof a !== \"object\" || a === null || typeof b !== \"object\" || b === null) return false;",
      "  if (Array.isArray(a) || Array.isArray(b)) {",
      "    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;",
      "    for (let i = 0; i < a.length; i++) if (!__nornEq(a[i], b[i])) return false;",
      "    return true;",
      "  }",
      "  const ka = Object.keys(a);",
      "  const kb = Object.keys(b);",
      "  if (ka.length !== kb.length) return false;",
      "  for (const k of ka) {",
      "    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;",
      "    if (!__nornEq(a[k], b[k])) return false;",
      "  }",
      "  return true;",
      "}",
    ].join("\n");
  }

  private extractParams(params: A.Parameter[]): FnParamMeta[] {
    return params.map((p) => {
      if (p.kind === "AnnotatedParam" && p.pattern.kind === "VarPattern") {
        return { name: p.pattern.name, tsType: tsType(p.type) };
      }
      if (p.kind === "LabelledParam" && p.pattern.kind === "VarPattern") {
        return { name: p.pattern.name, ...(p.annotation ? { tsType: tsType(p.annotation) } : {}) };
      }
      if (p.kind === "VarPattern") {
        return { name: p.name };
      }
      throw new Error(`JS backend does not yet support parameter pattern '${p.kind}'`);
    });
  }

  private emitFunctionDecl(exportPrefix: string, name: string, lambda: A.Lambda): string {
    const params = this.extractParams(lambda.params);
    const paramStr = params
      .map((p) => (this.isTs && p.tsType ? `${jsIdent(p.name)}: ${p.tsType}` : jsIdent(p.name)))
      .join(", ");
    const retStr = this.isTs && lambda.returnType ? `: ${tsType(lambda.returnType)}` : "";
    const bodyLines = this.emitReturn(lambda.body, "  ");
    return `${exportPrefix}function ${jsIdent(name)}(${paramStr})${retStr} {\n${bodyLines.join("\n")}\n}`;
  }

  private emitReturn(expr: A.Expression, indent: string): string[] {
    switch (expr.kind) {
      case "Block":
        return this.emitBlockBody(expr.body, indent, true);
      case "If":
        return this.emitIfReturn(expr, indent);
      case "Switch":
        return this.emitSwitchReturn(expr, indent);
      default:
        return [`${indent}return ${this.emitExpr(expr)};`];
    }
  }

  private emitBlockBody(stmts: A.Statement[], indent: string, asReturn: boolean): string[] {
    const lines: string[] = [];
    for (let i = 0; i < stmts.length; i++) {
      const stmt = stmts[i]!;
      const isLast = i === stmts.length - 1;
      if (stmt.kind === "Let") {
        if (stmt.pattern.kind !== "VarPattern") {
          throw new Error(`JS backend does not yet support \`let\` pattern '${stmt.pattern.kind}'`);
        }
        if (stmt.value.kind === "Lambda") {
          lines.push(...this.emitFunctionDecl("", stmt.pattern.name, stmt.value).split("\n").map((l) => `${indent}${l}`));
        } else {
          const ann = this.isTs && stmt.annotation ? `: ${tsType(stmt.annotation)}` : "";
          lines.push(`${indent}const ${jsIdent(stmt.pattern.name)}${ann} = ${this.emitExpr(stmt.value)};`);
        }
        if (isLast && asReturn) lines.push(`${indent}return undefined;`);
      } else if (stmt.kind === "LetRec") {
        for (const b of stmt.bindings) {
          lines.push(...this.emitFunctionDecl("", b.name, b.value).split("\n").map((l) => `${indent}${l}`));
        }
        if (isLast && asReturn) lines.push(`${indent}return undefined;`);
      } else if (isLast && asReturn) {
        lines.push(...this.emitReturn(stmt, indent));
      } else {
        lines.push(`${indent}${this.emitExpr(stmt)};`);
      }
    }
    if (stmts.length === 0 && asReturn) lines.push(`${indent}return undefined;`);
    return lines;
  }

  private emitIfReturn(node: A.If, indent: string): string[] {
    const lines: string[] = [];
    lines.push(`${indent}if (${this.emitExpr(node.condition)}) {`);
    lines.push(...this.emitBlockBody(node.thenBranch.body, `${indent}  `, true));
    if (node.elseBranch === null) {
      lines.push(`${indent}}`);
      lines.push(`${indent}return undefined;`);
    } else if (node.elseBranch.kind === "If") {
      const nested = this.emitIfReturn(node.elseBranch, indent);
      const firstLine = nested[0]!.slice(indent.length);
      lines.push(`${indent}} else ${firstLine}`);
      lines.push(...nested.slice(1));
    } else {
      lines.push(`${indent}} else {`);
      lines.push(...this.emitBlockBody(node.elseBranch.body, `${indent}  `, true));
      lines.push(`${indent}}`);
    }
    return lines;
  }

  private emitSwitchReturn(sw: A.Switch, indent: string): string[] {
    const scrut = this.fresh("scrut");
    const lines: string[] = [`${indent}const ${scrut} = ${this.emitExpr(sw.scrutinee)};`];
    for (let i = 0; i < sw.cases.length; i++) {
      const c = sw.cases[i]!;
      const isLast = i === sw.cases.length - 1;
      const match = this.compilePattern(c.pattern, scrut);
      const unconditional = match.cond === "true" && c.guard === null;
      if (isLast && unconditional) {
        for (const b of match.bindings) lines.push(`${indent}const ${jsIdent(b.name)} = ${b.expr};`);
        lines.push(...this.emitReturn(c.body, indent));
        return lines;
      }
      if (match.cond === "true") {
        lines.push(`${indent}{`);
        for (const b of match.bindings) lines.push(`${indent}  const ${jsIdent(b.name)} = ${b.expr};`);
        if (c.guard !== null) {
          lines.push(`${indent}  if (${this.emitExpr(c.guard)}) {`);
          lines.push(...this.emitReturn(c.body, `${indent}    `));
          lines.push(`${indent}  }`);
        } else {
          lines.push(...this.emitReturn(c.body, `${indent}  `));
        }
        lines.push(`${indent}}`);
      } else {
        lines.push(`${indent}if (${match.cond}) {`);
        for (const b of match.bindings) lines.push(`${indent}  const ${jsIdent(b.name)} = ${b.expr};`);
        if (c.guard !== null) {
          lines.push(`${indent}  if (${this.emitExpr(c.guard)}) {`);
          lines.push(...this.emitReturn(c.body, `${indent}    `));
          lines.push(`${indent}  }`);
        } else {
          lines.push(...this.emitReturn(c.body, `${indent}  `));
        }
        lines.push(`${indent}}`);
      }
    }
    lines.push(`${indent}throw new Error("Non-exhaustive Norn switch");`);
    return lines;
  }

  private compilePattern(pattern: A.Pattern, scrut: string): { cond: string; bindings: { name: string; expr: string }[] } {
    switch (pattern.kind) {
      case "WildcardPattern":
        return { cond: "true", bindings: [] };
      case "VarPattern":
        return { cond: "true", bindings: [{ name: pattern.name, expr: scrut }] };
      case "LiteralPattern": {
        const lit = pattern.literal;
        const val = lit.kind === "IntLiteral" || lit.kind === "FloatLiteral" ? lit.value
          : lit.kind === "BoolLiteral" ? (lit.value ? "true" : "false")
          : lit.kind === "StringLiteral" ? JSON.stringify(lit.value)
          : "undefined";
        return { cond: `${scrut} === ${val}`, bindings: [] };
      }
      case "ConstructorPattern": {
        if (pattern.name === "None" || pattern.name === "Yes" || pattern.name === "No") {
          return { cond: `${scrut}.tag === ${JSON.stringify(pattern.name)}`, bindings: [] };
        }
        if (pattern.name === "Some") {
          const sub = this.compilePattern(pattern.args[0]!, `${scrut}.value`);
          return {
            cond: sub.cond === "true" ? `${scrut}.tag === "Some"` : `${scrut}.tag === "Some" && (${sub.cond})`,
            bindings: sub.bindings,
          };
        }
        if (pattern.name === "Ok" || pattern.name === "Error") {
          const prop = pattern.name === "Ok" ? "value" : "error";
          const sub = this.compilePattern(pattern.args[0]!, `${scrut}.${prop}`);
          return {
            cond: sub.cond === "true" ? `${scrut}.tag === ${JSON.stringify(pattern.name)}` : `${scrut}.tag === ${JSON.stringify(pattern.name)} && (${sub.cond})`,
            bindings: sub.bindings,
          };
        }
        const conds = [`${scrut}.tag === ${JSON.stringify(pattern.name)}`];
        const bindings: { name: string; expr: string }[] = [];
        for (let i = 0; i < pattern.args.length; i++) {
          const sub = this.compilePattern(pattern.args[i]!, `${scrut}._${i}`);
          if (sub.cond !== "true") conds.push(`(${sub.cond})`);
          bindings.push(...sub.bindings);
        }
        return { cond: conds.join(" && "), bindings };
      }
      case "RecordPattern": {
        const conds: string[] = [];
        const bindings: { name: string; expr: string }[] = [];
        for (const f of pattern.fields) {
          const sub = this.compilePattern(f.pattern, `${scrut}.${f.name}`);
          if (sub.cond !== "true") conds.push(`(${sub.cond})`);
          bindings.push(...sub.bindings);
        }
        return { cond: conds.length === 0 ? "true" : conds.join(" && "), bindings };
      }
      case "TuplePattern": {
        const conds: string[] = [];
        const bindings: { name: string; expr: string }[] = [];
        for (let i = 0; i < pattern.elements.length; i++) {
          const sub = this.compilePattern(pattern.elements[i]!, `${scrut}[${i}]`);
          if (sub.cond !== "true") conds.push(`(${sub.cond})`);
          bindings.push(...sub.bindings);
        }
        return { cond: conds.length === 0 ? "true" : conds.join(" && "), bindings };
      }
      case "OrPattern": {
        const alts = pattern.alternatives.map((alt) => this.compilePattern(alt, scrut));
        if (alts.some((a) => a.bindings.length > 0)) {
          throw new Error("Or-patterns with bindings are not yet supported in JS backend");
        }
        return { cond: alts.map((a) => `(${a.cond})`).join(" || "), bindings: [] };
      }
      default:
        throw new Error(`Unsupported pattern '${pattern.kind}' in JS backend`);
    }
  }

  private emitExpr(expr: A.Expression): string {
    switch (expr.kind) {
      case "IntLiteral":
      case "FloatLiteral":
        return String(expr.value);
      case "BoolLiteral":
        return expr.value ? "true" : "false";
      case "StringLiteral":
        return JSON.stringify(expr.value);
      case "ParticipantLiteral":
        return JSON.stringify(`@${expr.name}${expr.instance !== null ? `:${expr.instance}` : ""}`);
      case "UnitLiteral":
        return "undefined";
      case "Identifier":
        return jsIdent(expr.name);
      case "Constructor": {
        if (expr.name === "None") return "None";
        if (expr.name === "Some") return `Some(${this.emitExpr(expr.args[0]!)})`;
        if (expr.name === "Ok") return `Ok(${this.emitExpr(expr.args[0]!)})`;
        if (expr.name === "Error") return `ErrorResult(${this.emitExpr(expr.args[0]!)})`;
        if (expr.name === "Yes") return "Yes";
        if (expr.name === "No") return "No";
        if (expr.args.length === 0) return jsIdent(expr.name);
        return `${jsIdent(expr.name)}(${expr.args.map((a) => this.emitExpr(a)).join(", ")})`;
      }
      case "TupleLiteral":
        return `[${expr.elements.map((e) => this.emitExpr(e)).join(", ")}]`;
      case "ListLiteral": {
        const items = expr.elements.map((e) => this.emitExpr(e));
        if (expr.rest !== null) items.push(`...${this.emitExpr(expr.rest)}`);
        return `[${items.join(", ")}]`;
      }
      case "RecordLiteral": {
        const parts: string[] = [];
        if (expr.spread !== null) parts.push(`...${this.emitExpr(expr.spread)}`);
        for (const f of expr.fields) parts.push(`${f.name}: ${this.emitExpr(f.value)}`);
        return `({ ${parts.join(", ")} })`;
      }
      case "FieldAccess":
        return `${this.emitExpr(expr.record)}.${expr.field}`;
      case "Pipe": {
        const desugared: A.Call = {
          kind: "Call",
          callee: expr.callee,
          args: [expr.left, ...expr.args],
          span: expr.span,
        };
        return this.emitExpr(desugared);
      }
      case "Call": {
        if (expr.callee.kind === "QualifiedIdentifier") {
          const key = `${expr.callee.module}.${expr.callee.name}`;
          const posArgs = expr.args.map((a) => (a.kind === "LabelledArg" ? a.value : a));
          if (key === "String.length") return `${this.emitExpr(posArgs[0]!)}.length`;
          if (key === "String.startsWith") return `${this.emitExpr(posArgs[0]!)}.startsWith(${this.emitExpr(posArgs[1]!)})`;
          if (key === "String.endsWith") return `${this.emitExpr(posArgs[0]!)}.endsWith(${this.emitExpr(posArgs[1]!)})`;
          if (key === "String.includes") return `${this.emitExpr(posArgs[0]!)}.includes(${this.emitExpr(posArgs[1]!)})`;
          if (key === "List.length") return `${this.emitExpr(posArgs[0]!)}.length`;
          if (key === "List.includes") return `${this.emitExpr(posArgs[0]!)}.some((__el) => __nornEq(__el, ${this.emitExpr(posArgs[1]!)}))`;
          if (key === "List.concat") return `[...${this.emitExpr(posArgs[0]!)}, ...${this.emitExpr(posArgs[1]!)}]`;
          if (key === "Option.isSome") return `(${this.emitExpr(posArgs[0]!)}.tag === "Some")`;
          if (key === "Option.isNone") return `(${this.emitExpr(posArgs[0]!)}.tag === "None")`;
          if (key === "Option.withDefault") {
            const v = this.fresh("opt");
            return `((${v}) => ${v}.tag === "Some" ? ${v}.value : ${this.emitExpr(posArgs[1]!)})(${this.emitExpr(posArgs[0]!)})`;
          }
          throw new Error(`Unsupported builtin '${key}' in JS backend`);
        }
        const callee = this.emitExpr(expr.callee);
        let orderedArgs: A.Expression[];
        if (expr.callee.kind === "Identifier" && this.fnParams.has(expr.callee.name)) {
          const params = this.fnParams.get(expr.callee.name)!;
          const positional: A.Expression[] = [];
          const labelled = new Map<string, A.Expression>();
          for (const a of expr.args) {
            if (a.kind === "LabelledArg") labelled.set(a.label, a.value);
            else positional.push(a);
          }
          let pos = 0;
          orderedArgs = params.map((p) => labelled.get(p.name) ?? positional[pos++]!);
        } else {
          orderedArgs = expr.args.map((a) => (a.kind === "LabelledArg" ? a.value : a));
        }
        return `${callee}(${orderedArgs.map((a) => this.emitExpr(a)).join(", ")})`;
      }
      case "Unary": {
        const op = expr.op === "-." ? "-" : expr.op;
        return `(${op}${this.emitExpr(expr.operand)})`;
      }
      case "Binary": {
        const l = this.emitExpr(expr.left);
        const r = this.emitExpr(expr.right);
        if (expr.op === "==") return `__nornEq(${l}, ${r})`;
        if (expr.op === "!=") return `!__nornEq(${l}, ${r})`;
        if (expr.op === "++") return `(${l} + ${r})`;
        if (expr.op === "/") return `Math.trunc(${l} / ${r})`;
        const op = expr.op.endsWith(".") ? expr.op.slice(0, -1) : expr.op;
        return `(${l} ${op} ${r})`;
      }
      case "Lambda": {
        const params = this.extractParams(expr.params);
        const paramStr = params
          .map((p) => (this.isTs && p.tsType ? `${jsIdent(p.name)}: ${p.tsType}` : jsIdent(p.name)))
          .join(", ");
        const retStr = this.isTs && expr.returnType ? `: ${tsType(expr.returnType)}` : "";
        return `((${paramStr})${retStr} => {\n${this.emitReturn(expr.body, "  ").join("\n")}\n})`;
      }
      case "If": {
        if (expr.thenBranch.body.length === 1 && expr.elseBranch !== null && expr.elseBranch.kind === "Block" && expr.elseBranch.body.length === 1) {
          const thenOnly = expr.thenBranch.body[0]!;
          const elseOnly = expr.elseBranch.body[0]!;
          if (thenOnly.kind !== "Let" && thenOnly.kind !== "LetRec" && elseOnly.kind !== "Let" && elseOnly.kind !== "LetRec") {
            return `(${this.emitExpr(expr.condition)} ? ${this.emitExpr(thenOnly)} : ${this.emitExpr(elseOnly)})`;
          }
        }
        return `(() => {\n${this.emitIfReturn(expr, "  ").join("\n")}\n})()`;
      }
      case "Block":
        return `(() => {\n${this.emitBlockBody(expr.body, "  ", true).join("\n")}\n})()`;
      case "Switch":
        return `(() => {\n${this.emitSwitchReturn(expr, "  ").join("\n")}\n})()`;
      default:
        throw new Error(`Unsupported expression '${expr.kind}' in JS backend`);
    }
  }
}

export function compileToJs(source: string, options: JsCompileOptions = {}): JsCompileResult | JsCompileFailure {
  const parsed = parse(source);
  if (!parsed.ok) return { ok: false, diagnostics: parsed.diagnostics };

  const host = options.host ?? builtinInterface();
  const checked = checkProgram(parsed.program, { host, std: null });
  const errors = checked.diagnostics.filter((d) => d.severity === "error");
  if (errors.length > 0) return { ok: false, diagnostics: checked.diagnostics };

  try {
    const compiler = new JsCompiler(options.target ?? "js");
    const code = compiler.compile(parsed.program, options);
    return { ok: true, code };
  } catch (error) {
    return {
      ok: false,
      diagnostics: checked.diagnostics,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
