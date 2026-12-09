/**
 * Pure Norn -> SMT-LIB2 compiler for formal verification (`norn prove`).
 *
 * Pure module (no Node I/O) so SMT generation can run in both CLI and browser.
 * Translates Norn ADTs, records, pure functions, pattern matching, and
 * `prop_*` boolean properties into SMT-LIB2 queries discharged by Z3 / CVC5.
 */
import type * as A from "../frontend/ast.ts";
import { parse, type Diagnostic } from "../frontend/index.ts";
import { builtinInterface, checkProgram, type CheckDiagnostic, type HostInterface } from "../frontend/check/index.ts";

export type SmtType =
  | { kind: "int" }
  | { kind: "bool" }
  | { kind: "string" }
  | { kind: "unit" }
  | { kind: "option"; inner: SmtType }
  | { kind: "result"; ok: SmtType; err: SmtType }
  | { kind: "yesNo" }
  | { kind: "named"; name: string };

interface VariantCtorInfo {
  name: string;
  typeName: string;
  args: SmtType[];
}

interface RecordFieldInfo {
  name: string;
  type: SmtType;
}

interface NamedTypeInfo {
  name: string;
  kind: "variant" | "record";
  ctors?: VariantCtorInfo[];
  fields?: RecordFieldInfo[];
}

interface FnSignature {
  name: string;
  params: { name: string; type: SmtType }[];
  returnType: SmtType;
  body: A.Expression;
  recursive: boolean;
}

interface LocalLambda {
  params: { name: string; type: SmtType }[];
  returnType: SmtType;
  body: A.Expression;
}

export interface SmtPropertyQuery {
  name: string;
  params: { name: string; smtType: string }[];
  smt: string;
}

export interface SmtCompileResult {
  ok: true;
  preamble: string;
  properties: SmtPropertyQuery[];
}

export interface SmtCompileFailure {
  ok: false;
  diagnostics: (Diagnostic | CheckDiagnostic)[];
  error?: string;
}

export interface SmtCompileOptions {
  host?: HostInterface;
  /** Restrict output to specific `prop_*` property names. */
  only?: readonly string[];
  /** Custom property predicate; defaults to `name.startsWith("prop_")`. */
  isProperty?: (name: string) => boolean;
}

export function formatSmtType(t: SmtType): string {
  switch (t.kind) {
    case "int": return "Int";
    case "bool": return "Bool";
    case "string": return "String";
    case "unit": return "Unit";
    case "yesNo": return "YesNo";
    case "option": return `(Option ${formatSmtType(t.inner)})`;
    case "result": return `(Result ${formatSmtType(t.ok)} ${formatSmtType(t.err)})`;
    case "named": return smtIdent(t.name);
  }
}

function smtIdent(name: string): string {
  // Prefix with `n_` if it collides with an SMT-LIB2 reserved keyword.
  if (SMT_RESERVED.has(name)) return `n_${name}`;
  return name;
}

const SMT_RESERVED = new Set([
  "assert", "check-sat", "declare-const", "declare-datatype", "declare-datatypes",
  "declare-fun", "define-fun", "define-fun-rec", "exists", "forall", "get-model",
  "ite", "let", "match", "not", "and", "or", "true", "false", "as", "par",
  "Int", "Bool", "String", "Real", "Option", "Result", "Unit", "YesNo",
  "None", "Some", "Ok", "Error", "Yes", "No", "val", "ok_val", "err_val",
  "set-logic", "set-option", "push", "pop", "exit", "select", "store", "mod", "div", "abs",
]);

function escapeSmtString(value: string): string {
  let out = '"';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    const code = value.charCodeAt(i);
    if (ch === '"') out += '""';
    else if (code < 0x20 || code > 0x7e) {
      out += `\\u{${code.toString(16)}}`;
    } else {
      out += ch;
    }
  }
  return `${out}"`;
}

function recordCtorName(typeName: string): string {
  return `mk_${typeName}`;
}

function recordFieldAccessor(typeName: string, fieldName: string): string {
  return `${typeName}__${fieldName}`;
}

function variantArgAccessor(typeName: string, ctorName: string, index: number): string {
  return `${typeName}__${ctorName}__${index}`;
}

class SmtCompiler {
  private readonly aliases = new Map<string, A.TypeExpression>();
  private readonly types = new Map<string, NamedTypeInfo>();
  private readonly ctors = new Map<string, VariantCtorInfo>();
  private readonly fns = new Map<string, FnSignature>();
  private readonly fnOrder: string[] = [];
  private freshCounter = 0;

  private fresh(prefix: string): string {
    return `__${prefix}_${this.freshCounter++}`;
  }

  compile(program: A.Program, options: SmtCompileOptions): { preamble: string; properties: SmtPropertyQuery[] } {
    const isProperty = options.isProperty ?? ((name: string) => name.startsWith("prop_"));

    // 1. Collect type aliases first.
    for (const item of program.body) {
      if (item.kind === "TypeDecl" && item.definition !== null) {
        if (item.params.length > 0) {
          throw new Error(`SMT backend does not yet support polymorphic user type '${item.name}'`);
        }
        if (item.definition.kind !== "VariantType" && item.definition.kind !== "RecordType") {
          this.aliases.set(item.name, item.definition);
        }
      }
    }

    // 2. Register all named record and variant types.
    const declOrder: string[] = [];
    for (const item of program.body) {
      if (item.kind !== "TypeDecl" || item.definition === null) continue;
      if (item.definition.kind === "VariantType") {
        const ctors: VariantCtorInfo[] = item.definition.constructors.map((c) => ({
          name: c.name,
          typeName: item.name,
          args: c.args.map((arg) => this.resolveTypeExpr(arg)),
        }));
        this.types.set(item.name, { name: item.name, kind: "variant", ctors });
        for (const c of ctors) this.ctors.set(c.name, c);
        declOrder.push(item.name);
      } else if (item.definition.kind === "RecordType") {
        const fields: RecordFieldInfo[] = item.definition.fields.map((f) => ({
          name: f.name,
          type: this.resolveTypeExpr(f.type),
        }));
        this.types.set(item.name, { name: item.name, kind: "record", fields });
        declOrder.push(item.name);
      }
    }

    // 3. Collect top-level functions (Let and LetRec).
    for (const item of program.body) {
      if (item.kind === "Let") {
        if (item.pattern.kind !== "VarPattern") {
          throw new Error("SMT backend only supports named top-level `let` bindings");
        }
        if (item.value.kind !== "Lambda") {
          throw new Error(`SMT backend requires top-level '${item.pattern.name}' to be a function`);
        }
        const sig = this.extractFnSignature(item.pattern.name, item.value, false);
        this.fns.set(sig.name, sig);
        this.fnOrder.push(sig.name);
      } else if (item.kind === "LetRec") {
        for (const binding of item.bindings) {
          const sig = this.extractFnSignature(binding.name, binding.value, true);
          this.fns.set(sig.name, sig);
          this.fnOrder.push(sig.name);
        }
      }
    }

    // 4. Emit SMT-LIB2 preamble (built-in datatypes + user datatypes + helper functions).
    const lines: string[] = [
      "; Generated by `norn prove` (Pure Norn -> SMT-LIB2)",
      "(set-option :produce-models true)",
      "(declare-datatype Unit ((mk_Unit)))",
      "(declare-datatype YesNo ((Yes) (No)))",
      "(declare-datatype Option (par (T) ((None) (Some (val T)))))",
      "(declare-datatype Result (par (T E) ((Ok (ok_val T)) (Error (err_val E)))))",
    ];

    for (const name of declOrder) {
      const info = this.types.get(name)!;
      if (info.kind === "variant") {
        const ctorSpecs = info.ctors!.map((c) => {
          if (c.args.length === 0) return `(${smtIdent(c.name)})`;
          const fields = c.args
            .map((arg, idx) => `(${variantArgAccessor(info.name, c.name, idx)} ${formatSmtType(arg)})`)
            .join(" ");
          return `(${smtIdent(c.name)} ${fields})`;
        });
        lines.push(`(declare-datatype ${smtIdent(info.name)} (${ctorSpecs.join(" ")}))`);
      } else {
        const fieldSpecs = info.fields!
          .map((f) => `(${recordFieldAccessor(info.name, f.name)} ${formatSmtType(f.type)})`)
          .join(" ");
        lines.push(`(declare-datatype ${smtIdent(info.name)} ((${recordCtorName(info.name)} ${fieldSpecs})))`);
      }
    }

    for (const fnName of this.fnOrder) {
      const sig = this.fns.get(fnName)!;
      const env = new Map<string, SmtType>();
      const locals = new Map<string, LocalLambda>();
      for (const p of sig.params) env.set(p.name, p.type);
      const paramStr = sig.params.map((p) => `(${smtIdent(p.name)} ${formatSmtType(p.type)})`).join(" ");
      const bodySmt = this.emitExpr(sig.body, env, locals, sig.returnType);
      const defKw = sig.recursive ? "define-fun-rec" : "define-fun";
      lines.push(`(${defKw} ${smtIdent(sig.name)} (${paramStr}) ${formatSmtType(sig.returnType)} ${bodySmt})`);
    }

    const preamble = lines.join("\n");

    // 5. Build one self-contained SMT-LIB2 refutation query per property.
    const onlySet = options.only && options.only.length > 0 ? new Set(options.only) : null;
    const properties: SmtPropertyQuery[] = [];
    for (const fnName of this.fnOrder) {
      if (!isProperty(fnName)) continue;
      if (onlySet !== null && !onlySet.has(fnName)) continue;
      const sig = this.fns.get(fnName)!;
      if (sig.returnType.kind !== "bool") {
        throw new Error(`Property '${fnName}' must return bool, found ${formatSmtType(sig.returnType)}`);
      }
      const queryLines = [preamble, `; Property: ${fnName}`];
      const constNames: string[] = [];
      const params: { name: string; smtType: string }[] = [];
      for (const p of sig.params) {
        const cName = `arg_${p.name}`;
        const smtType = formatSmtType(p.type);
        constNames.push(cName);
        params.push({ name: p.name, smtType });
        queryLines.push(`(declare-const ${cName} ${smtType})`);
      }
      const call = constNames.length === 0
        ? smtIdent(fnName)
        : `(${smtIdent(fnName)} ${constNames.join(" ")})`;
      queryLines.push(`(assert (not ${call}))`);
      queryLines.push("(check-sat)");
      properties.push({
        name: fnName,
        params,
        smt: `${queryLines.join("\n")}\n`,
      });
    }

    return { preamble, properties };
  }

  private extractFnSignature(name: string, lambda: A.Lambda, recursive: boolean): FnSignature {
    const params: { name: string; type: SmtType }[] = [];
    for (const p of lambda.params) {
      if (p.kind === "AnnotatedParam" && p.pattern.kind === "VarPattern") {
        params.push({ name: p.pattern.name, type: this.resolveTypeExpr(p.type) });
      } else if (p.kind === "LabelledParam" && p.pattern.kind === "VarPattern" && p.annotation !== undefined) {
        params.push({ name: p.pattern.name, type: this.resolveTypeExpr(p.annotation) });
      } else {
        throw new Error(`SMT backend requires explicit type annotations on parameters of '${name}'`);
      }
    }
    if (lambda.returnType === undefined) {
      throw new Error(`SMT backend requires an explicit return type annotation on '${name}'`);
    }
    return {
      name,
      params,
      returnType: this.resolveTypeExpr(lambda.returnType),
      body: lambda.body,
      recursive,
    };
  }

  private resolveTypeExpr(expr: A.TypeExpression): SmtType {
    if (expr.kind !== "TypeName") {
      throw new Error(`Unsupported type expression '${expr.kind}' in SMT backend`);
    }
    if (expr.name === "int") return { kind: "int" };
    if (expr.name === "bool") return { kind: "bool" };
    if (expr.name === "string") return { kind: "string" };
    if (expr.name === "unit") return { kind: "unit" };
    if (expr.name === "yesNo") return { kind: "yesNo" };
    if (expr.name === "option") {
      if (expr.args.length !== 1) throw new Error("option expects 1 type argument");
      return { kind: "option", inner: this.resolveTypeExpr(expr.args[0]!) };
    }
    if (expr.name === "result") {
      if (expr.args.length !== 2) throw new Error("result expects 2 type arguments");
      return {
        kind: "result",
        ok: this.resolveTypeExpr(expr.args[0]!),
        err: this.resolveTypeExpr(expr.args[1]!),
      };
    }
    const alias = this.aliases.get(expr.name);
    if (alias !== undefined) return this.resolveTypeExpr(alias);
    return { kind: "named", name: expr.name };
  }

  private inferType(expr: A.Expression, env: Map<string, SmtType>, locals: Map<string, LocalLambda>, expected?: SmtType): SmtType {
    switch (expr.kind) {
      case "IntLiteral": return { kind: "int" };
      case "BoolLiteral": return { kind: "bool" };
      case "StringLiteral": return { kind: "string" };
      case "UnitLiteral": return { kind: "unit" };
      case "Identifier": {
        const t = env.get(expr.name);
        if (t !== undefined) return t;
        throw new Error(`Unknown identifier '${expr.name}' during SMT type resolution`);
      }
      case "Constructor": {
        if (expr.name === "None") {
          if (expected?.kind === "option") return expected;
          throw new Error("Cannot infer type of bare `None` without context");
        }
        if (expr.name === "Some") {
          const innerExpected = expected?.kind === "option" ? expected.inner : undefined;
          const arg0 = expr.args[0];
          if (!arg0) throw new Error("Some expects one argument");
          return { kind: "option", inner: this.inferType(arg0, env, locals, innerExpected) };
        }
        if (expr.name === "Ok" || expr.name === "Error") {
          if (expected?.kind === "result") return expected;
          throw new Error(`Cannot infer full result type for ${expr.name} without context`);
        }
        if (expr.name === "Yes" || expr.name === "No") return { kind: "yesNo" };
        const info = this.ctors.get(expr.name);
        if (info !== undefined) return { kind: "named", name: info.typeName };
        throw new Error(`Unknown constructor '${expr.name}'`);
      }
      case "FieldAccess": {
        const recType = this.inferType(expr.record, env, locals);
        if (recType.kind !== "named") throw new Error(`Field access on non-record type '${formatSmtType(recType)}'`);
        const recInfo = this.types.get(recType.name);
        if (recInfo?.kind !== "record") throw new Error(`Type '${recType.name}' is not a record`);
        const field = recInfo.fields!.find((f) => f.name === expr.field);
        if (!field) throw new Error(`Unknown field '${expr.field}' on record '${recType.name}'`);
        return field.type;
      }
      case "RecordLiteral": {
        if (expr.spread !== null) return this.inferType(expr.spread, env, locals, expected);
        if (expected?.kind === "named") return expected;
        const fieldNames = new Set(expr.fields.map((f) => f.name));
        for (const info of this.types.values()) {
          if (info.kind === "record" && info.fields!.length === fieldNames.size && info.fields!.every((f) => fieldNames.has(f.name))) {
            return { kind: "named", name: info.name };
          }
        }
        throw new Error("Cannot resolve record type for literal in SMT backend");
      }
      case "Call": {
        if (expr.callee.kind === "Constructor") {
          if (expr.callee.name === "Some") {
            const innerExpected = expected?.kind === "option" ? expected.inner : undefined;
            const arg0 = expr.args[0];
            if (!arg0 || arg0.kind === "LabelledArg") throw new Error("Some expects one positional argument");
            return { kind: "option", inner: this.inferType(arg0, env, locals, innerExpected) };
          }
          if (expr.callee.name === "Ok" || expr.callee.name === "Error") {
            if (expected?.kind === "result") return expected;
            throw new Error(`Cannot infer full result type for ${expr.callee.name} without context`);
          }
          const info = this.ctors.get(expr.callee.name);
          if (info !== undefined) return { kind: "named", name: info.typeName };
        }
        if (expr.callee.kind === "Identifier") {
          const local = locals.get(expr.callee.name);
          if (local !== undefined) return local.returnType;
          const fn = this.fns.get(expr.callee.name);
          if (fn !== undefined) return fn.returnType;
        }
        if (expected !== undefined) return expected;
        throw new Error("Cannot infer call return type in SMT backend");
      }
      case "Pipe": {
        const desugared: A.Call = {
          kind: "Call",
          callee: expr.callee,
          args: [expr.left, ...expr.args],
          span: expr.span,
        };
        return this.inferType(desugared, env, locals, expected);
      }
      case "Unary": {
        if (expr.op === "!") return { kind: "bool" };
        if (expr.op === "-") return { kind: "int" };
        throw new Error(`Unsupported unary operator '${expr.op}' in SMT backend`);
      }
      case "Binary": {
        if (["&&", "||", "==", "!=", "<", "<=", ">", ">="].includes(expr.op)) return { kind: "bool" };
        if (["+", "-", "*", "/"].includes(expr.op)) return { kind: "int" };
        if (expr.op === "++") return { kind: "string" };
        throw new Error(`Unsupported binary operator '${expr.op}' in SMT backend`);
      }
      case "If": {
        return this.inferBlockType(expr.thenBranch, env, locals, expected);
      }
      case "Block": {
        return this.inferBlockType(expr, env, locals, expected);
      }
      case "Switch": {
        if (expected !== undefined) return expected;
        const scrutType = this.inferType(expr.scrutinee, env, locals);
        for (const c of expr.cases) {
          const caseEnv = new Map(env);
          this.bindPatternTypes(c.pattern, scrutType, caseEnv);
          try {
            return this.inferType(c.body, caseEnv, locals, expected);
          } catch {
            // Try next case
          }
        }
        throw new Error("Cannot infer switch result type in SMT backend");
      }
      default:
        if (expected !== undefined) return expected;
        throw new Error(`Unsupported expression '${expr.kind}' in SMT backend`);
    }
  }

  private inferBlockType(block: A.Block, env: Map<string, SmtType>, locals: Map<string, LocalLambda>, expected?: SmtType): SmtType {
    const innerEnv = new Map(env);
    const innerLocals = new Map(locals);
    for (let i = 0; i < block.body.length; i++) {
      const stmt = block.body[i]!;
      const isLast = i === block.body.length - 1;
      if (stmt.kind === "Let") {
        if (stmt.pattern.kind === "VarPattern" && stmt.value.kind === "Lambda") {
          const sig = this.extractFnSignature(stmt.pattern.name, stmt.value, false);
          innerLocals.set(stmt.pattern.name, { params: sig.params, returnType: sig.returnType, body: sig.body });
        } else if (stmt.pattern.kind === "VarPattern") {
          const ann = stmt.annotation ? this.resolveTypeExpr(stmt.annotation) : undefined;
          innerEnv.set(stmt.pattern.name, this.inferType(stmt.value, innerEnv, innerLocals, ann));
        }
      } else if (isLast && stmt.kind !== "LetRec") {
        return this.inferType(stmt, innerEnv, innerLocals, expected);
      }
    }
    return { kind: "unit" };
  }

  private bindPatternTypes(pattern: A.Pattern, type: SmtType, env: Map<string, SmtType>): void {
    switch (pattern.kind) {
      case "WildcardPattern":
      case "LiteralPattern":
        return;
      case "VarPattern":
        env.set(pattern.name, type);
        return;
      case "ConstructorPattern": {
        if (pattern.name === "None" || pattern.name === "Yes" || pattern.name === "No") return;
        if (pattern.name === "Some") {
          if (type.kind !== "option") throw new Error("Some pattern against non-option type");
          if (pattern.args[0]) this.bindPatternTypes(pattern.args[0], type.inner, env);
          return;
        }
        if (pattern.name === "Ok" || pattern.name === "Error") {
          if (type.kind !== "result") throw new Error(`${pattern.name} pattern against non-result type`);
          if (pattern.args[0]) this.bindPatternTypes(pattern.args[0], pattern.name === "Ok" ? type.ok : type.err, env);
          return;
        }
        const ctor = this.ctors.get(pattern.name);
        if (!ctor) throw new Error(`Unknown constructor pattern '${pattern.name}'`);
        for (let i = 0; i < pattern.args.length; i++) {
          this.bindPatternTypes(pattern.args[i]!, ctor.args[i]!, env);
        }
        return;
      }
      case "RecordPattern": {
        if (type.kind !== "named") throw new Error("Record pattern against non-record type");
        const rec = this.types.get(type.name);
        if (rec?.kind !== "record") throw new Error(`Type '${type.name}' is not a record`);
        for (const f of pattern.fields) {
          const fieldInfo = rec.fields!.find((rf) => rf.name === f.name);
          if (!fieldInfo) throw new Error(`Unknown field '${f.name}' on '${type.name}'`);
          this.bindPatternTypes(f.pattern, fieldInfo.type, env);
        }
        return;
      }
      case "OrPattern":
        return;
      default:
        throw new Error(`Unsupported pattern '${pattern.kind}' in SMT backend`);
    }
  }

  private emitExpr(expr: A.Expression, env: Map<string, SmtType>, locals: Map<string, LocalLambda>, expected?: SmtType): string {
    switch (expr.kind) {
      case "IntLiteral":
        return expr.value;
      case "BoolLiteral":
        return expr.value ? "true" : "false";
      case "StringLiteral":
        return escapeSmtString(expr.value);
      case "UnitLiteral":
        return "mk_Unit";
      case "Identifier":
        return smtIdent(expr.name);
      case "Constructor": {
        if (expr.name === "None") {
          if (expected?.kind !== "option") {
            throw new Error("Cannot determine type for `None` in SMT emission");
          }
          return `(as None ${formatSmtType(expected)})`;
        }
        if (expr.name === "Some") {
          const innerExpected = expected?.kind === "option" ? expected.inner : undefined;
          const arg0 = expr.args[0];
          if (!arg0) throw new Error("Some expects one argument");
          return `(Some ${this.emitExpr(arg0, env, locals, innerExpected)})`;
        }
        if (expr.name === "Ok" || expr.name === "Error") {
          if (expected?.kind !== "result") throw new Error(`${expr.name} requires result expected type`);
          const arg0 = expr.args[0];
          if (!arg0) throw new Error(`${expr.name} expects one argument`);
          const innerType = expr.name === "Ok" ? expected.ok : expected.err;
          return `((as ${expr.name} ${formatSmtType(expected)}) ${this.emitExpr(arg0, env, locals, innerType)})`;
        }
        if (expr.name === "Yes" || expr.name === "No") return expr.name;
        const ctor = this.ctors.get(expr.name);
        if (!ctor) throw new Error(`Unknown constructor '${expr.name}'`);
        if (expr.args.length === 0) return smtIdent(ctor.name);
        const argSmts = expr.args.map((arg, idx) => this.emitExpr(arg, env, locals, ctor.args[idx]));
        return `(${smtIdent(ctor.name)} ${argSmts.join(" ")})`;
      }
      case "FieldAccess": {
        const recType = this.inferType(expr.record, env, locals);
        if (recType.kind !== "named") {
          throw new Error(`Field access on non-record '${formatSmtType(recType)}'`);
        }
        const recSmt = this.emitExpr(expr.record, env, locals, recType);
        return `(${recordFieldAccessor(recType.name, expr.field)} ${recSmt})`;
      }
      case "RecordLiteral": {
        const recType = this.inferType(expr, env, locals, expected);
        if (recType.kind !== "named") throw new Error("Record literal did not resolve to named record type");
        const recInfo = this.types.get(recType.name);
        if (recInfo?.kind !== "record") throw new Error(`'${recType.name}' is not a record type`);
        const overrides = new Map<string, A.Expression>();
        for (const f of expr.fields) overrides.set(f.name, f.value);
        if (expr.spread !== null) {
          const baseVar = this.fresh("base");
          const baseSmt = this.emitExpr(expr.spread, env, locals, recType);
          const fieldVals = recInfo.fields!.map((f) => {
            const ov = overrides.get(f.name);
            return ov !== undefined
              ? this.emitExpr(ov, env, locals, f.type)
              : `(${recordFieldAccessor(recInfo.name, f.name)} ${baseVar})`;
          });
          return `(let ((${baseVar} ${baseSmt})) (${recordCtorName(recInfo.name)} ${fieldVals.join(" ")}))`;
        }
        const fieldVals = recInfo.fields!.map((f) => {
          const ov = overrides.get(f.name);
          if (ov === undefined) throw new Error(`Missing field '${f.name}' in record '${recInfo.name}'`);
          return this.emitExpr(ov, env, locals, f.type);
        });
        return `(${recordCtorName(recInfo.name)} ${fieldVals.join(" ")})`;
      }
      case "Pipe": {
        const desugared: A.Call = {
          kind: "Call",
          callee: expr.callee,
          args: [expr.left, ...expr.args],
          span: expr.span,
        };
        return this.emitExpr(desugared, env, locals, expected);
      }
      case "Call": {
        if (expr.callee.kind === "Constructor") {
          if (expr.callee.name === "Some") {
            const innerExpected = expected?.kind === "option" ? expected.inner : undefined;
            const arg0 = expr.args[0];
            if (!arg0 || arg0.kind === "LabelledArg") throw new Error("Some expects one positional argument");
            return `(Some ${this.emitExpr(arg0, env, locals, innerExpected)})`;
          }
          if (expr.callee.name === "Ok" || expr.callee.name === "Error") {
            if (expected?.kind !== "result") throw new Error(`${expr.callee.name} requires result expected type`);
            const arg0 = expr.args[0];
            if (!arg0 || arg0.kind === "LabelledArg") throw new Error(`${expr.callee.name} expects one argument`);
            const innerType = expr.callee.name === "Ok" ? expected.ok : expected.err;
            return `((as ${expr.callee.name} ${formatSmtType(expected)}) ${this.emitExpr(arg0, env, locals, innerType)})`;
          }
          const ctor = this.ctors.get(expr.callee.name);
          if (!ctor) throw new Error(`Unknown constructor '${expr.callee.name}'`);
          const argSmts = expr.args.map((arg, idx) => {
            if (arg.kind === "LabelledArg") throw new Error("Constructors do not accept labelled arguments");
            return this.emitExpr(arg, env, locals, ctor.args[idx]);
          });
          return `(${smtIdent(ctor.name)} ${argSmts.join(" ")})`;
        }
        if (expr.callee.kind === "Identifier") {
          const local = locals.get(expr.callee.name);
          if (local !== undefined) {
            return this.inlineLocalCall(local, expr.args, env, locals);
          }
          const fn = this.fns.get(expr.callee.name);
          if (fn !== undefined) {
            const orderedArgs = this.orderArgs(fn.params, expr.args);
            const argSmts = orderedArgs.map((arg, idx) => this.emitExpr(arg, env, locals, fn.params[idx]!.type));
            return argSmts.length === 0 ? smtIdent(fn.name) : `(${smtIdent(fn.name)} ${argSmts.join(" ")})`;
          }
        }
        throw new Error(`Unsupported call target in SMT backend`);
      }
      case "Unary": {
        if (expr.op === "!") return `(not ${this.emitExpr(expr.operand, env, locals, { kind: "bool" })})`;
        if (expr.op === "-") return `(- ${this.emitExpr(expr.operand, env, locals, { kind: "int" })})`;
        throw new Error(`Unsupported unary operator '${expr.op}' in SMT backend`);
      }
      case "Binary": {
        if (expr.op === "==" || expr.op === "!=") {
          let sideType: SmtType | undefined;
          try {
            sideType = this.inferType(expr.left, env, locals);
          } catch {
            sideType = this.inferType(expr.right, env, locals);
          }
          const l = this.emitExpr(expr.left, env, locals, sideType);
          const r = this.emitExpr(expr.right, env, locals, sideType);
          return expr.op === "==" ? `(= ${l} ${r})` : `(not (= ${l} ${r}))`;
        }
        if (expr.op === "&&") {
          return `(and ${this.emitExpr(expr.left, env, locals, { kind: "bool" })} ${this.emitExpr(expr.right, env, locals, { kind: "bool" })})`;
        }
        if (expr.op === "||") {
          return `(or ${this.emitExpr(expr.left, env, locals, { kind: "bool" })} ${this.emitExpr(expr.right, env, locals, { kind: "bool" })})`;
        }
        if (expr.op === "++") {
          return `(str.++ ${this.emitExpr(expr.left, env, locals, { kind: "string" })} ${this.emitExpr(expr.right, env, locals, { kind: "string" })})`;
        }
        if (["<", "<=", ">", ">=", "+", "-", "*", "/"].includes(expr.op)) {
          const op = expr.op === "/" ? "div" : expr.op;
          return `(${op} ${this.emitExpr(expr.left, env, locals, { kind: "int" })} ${this.emitExpr(expr.right, env, locals, { kind: "int" })})`;
        }
        throw new Error(`Unsupported binary operator '${expr.op}' in SMT backend`);
      }
      case "If": {
        const cond = this.emitExpr(expr.condition, env, locals, { kind: "bool" });
        const branchType = expected ?? this.inferBlockType(expr.thenBranch, env, locals);
        const thenSmt = this.emitBlock(expr.thenBranch, env, locals, branchType);
        const elseSmt = expr.elseBranch === null
          ? "mk_Unit"
          : expr.elseBranch.kind === "If"
            ? this.emitExpr(expr.elseBranch, env, locals, branchType)
            : this.emitBlock(expr.elseBranch, env, locals, branchType);
        return `(ite ${cond} ${thenSmt} ${elseSmt})`;
      }
      case "Block":
        return this.emitBlock(expr, env, locals, expected);
      case "Switch":
        return this.emitSwitch(expr, env, locals, expected);
      default:
        throw new Error(`Unsupported expression '${expr.kind}' in SMT backend`);
    }
  }

  private orderArgs(params: { name: string; type: SmtType }[], args: A.Argument[]): A.Expression[] {
    const positional: A.Expression[] = [];
    const labelled = new Map<string, A.Expression>();
    for (const a of args) {
      if (a.kind === "LabelledArg") labelled.set(a.label, a.value);
      else positional.push(a);
    }
    let posIdx = 0;
    return params.map((p) => {
      const byLabel = labelled.get(p.name);
      if (byLabel !== undefined) return byLabel;
      const byPos = positional[posIdx++];
      if (byPos === undefined) throw new Error(`Missing argument for parameter '${p.name}'`);
      return byPos;
    });
  }

  private inlineLocalCall(local: LocalLambda, args: A.Argument[], env: Map<string, SmtType>, locals: Map<string, LocalLambda>): string {
    const ordered = this.orderArgs(local.params, args);
    const bindings: string[] = [];
    const bodyEnv = new Map(env);
    for (let i = 0; i < local.params.length; i++) {
      const p = local.params[i]!;
      const argSmt = this.emitExpr(ordered[i]!, env, locals, p.type);
      bindings.push(`(${smtIdent(p.name)} ${argSmt})`);
      bodyEnv.set(p.name, p.type);
    }
    const bodySmt = this.emitExpr(local.body, bodyEnv, locals, local.returnType);
    return bindings.length === 0 ? bodySmt : `(let (${bindings.join(" ")}) ${bodySmt})`;
  }

  private emitBlock(block: A.Block, env: Map<string, SmtType>, locals: Map<string, LocalLambda>, expected?: SmtType): string {
    return this.emitStatements(block.body, 0, new Map(env), new Map(locals), expected);
  }

  private emitStatements(
    stmts: A.Statement[],
    index: number,
    env: Map<string, SmtType>,
    locals: Map<string, LocalLambda>,
    expected?: SmtType,
  ): string {
    if (index >= stmts.length) return "mk_Unit";
    const stmt = stmts[index]!;
    if (stmt.kind === "Let") {
      if (stmt.pattern.kind !== "VarPattern") {
        throw new Error("SMT backend only supports variable patterns in `let` bindings");
      }
      if (stmt.value.kind === "Lambda") {
        const sig = this.extractFnSignature(stmt.pattern.name, stmt.value, false);
        const nextLocals = new Map(locals);
        nextLocals.set(stmt.pattern.name, { params: sig.params, returnType: sig.returnType, body: sig.body });
        return this.emitStatements(stmts, index + 1, env, nextLocals, expected);
      }
      const ann = stmt.annotation ? this.resolveTypeExpr(stmt.annotation) : undefined;
      const valType = this.inferType(stmt.value, env, locals, ann);
      const valSmt = this.emitExpr(stmt.value, env, locals, valType);
      const nextEnv = new Map(env);
      nextEnv.set(stmt.pattern.name, valType);
      const restSmt = this.emitStatements(stmts, index + 1, nextEnv, locals, expected);
      return `(let ((${smtIdent(stmt.pattern.name)} ${valSmt})) ${restSmt})`;
    }
    if (stmt.kind === "LetRec") {
      throw new Error("Local `let rec` inside function bodies is not supported in SMT backend");
    }
    if (index === stmts.length - 1) {
      return this.emitExpr(stmt, env, locals, expected);
    }
    // Pure statement before last: evaluate and discard.
    const tmp = this.fresh("seq");
    const exprSmt = this.emitExpr(stmt, env, locals);
    const restSmt = this.emitStatements(stmts, index + 1, env, locals, expected);
    return `(let ((${tmp} ${exprSmt})) ${restSmt})`;
  }

  private emitSwitch(sw: A.Switch, env: Map<string, SmtType>, locals: Map<string, LocalLambda>, expected?: SmtType): string {
    const scrutType = this.inferType(sw.scrutinee, env, locals);
    const scrutVar = this.fresh("scrut");
    const scrutSmt = this.emitExpr(sw.scrutinee, env, locals, scrutType);
    const resultType = expected ?? this.inferType(sw, env, locals);

    const buildChain = (caseIdx: number): string => {
      const c = sw.cases[caseIdx]!;
      const isLast = caseIdx === sw.cases.length - 1;
      const match = this.compilePattern(c.pattern, scrutVar, scrutType);
      const caseEnv = new Map(env);
      for (const b of match.bindings) caseEnv.set(b.name, b.type);
      const bodySmt = this.emitExpr(c.body, caseEnv, locals, resultType);

      const wrapBindings = (inner: string): string =>
        match.bindings.length === 0
          ? inner
          : `(let (${match.bindings.map((b) => `(${smtIdent(b.name)} ${b.expr})`).join(" ")}) ${inner})`;

      if (isLast && c.guard === null) {
        return wrapBindings(bodySmt);
      }

      const fallback = isLast ? bodySmt : buildChain(caseIdx + 1);
      const innerWithGuard = c.guard === null
        ? wrapBindings(bodySmt)
        : wrapBindings(`(ite ${this.emitExpr(c.guard, caseEnv, locals, { kind: "bool" })} ${bodySmt} ${fallback})`);

      if (match.cond === "true") return innerWithGuard;
      return `(ite ${match.cond} ${innerWithGuard} ${fallback})`;
    };

    return `(let ((${scrutVar} ${scrutSmt})) ${buildChain(0)})`;
  }

  private compilePattern(
    pattern: A.Pattern,
    scrut: string,
    type: SmtType,
  ): { cond: string; bindings: { name: string; expr: string; type: SmtType }[] } {
    switch (pattern.kind) {
      case "WildcardPattern":
        return { cond: "true", bindings: [] };
      case "VarPattern":
        return { cond: "true", bindings: [{ name: pattern.name, expr: scrut, type }] };
      case "LiteralPattern": {
        const lit = pattern.literal;
        const litSmt = lit.kind === "IntLiteral" ? lit.value
          : lit.kind === "BoolLiteral" ? (lit.value ? "true" : "false")
          : lit.kind === "StringLiteral" ? escapeSmtString(lit.value)
          : lit.kind === "UnitLiteral" ? "mk_Unit"
          : (() => { throw new Error(`Unsupported literal pattern '${lit.kind}'`); })();
        return { cond: `(= ${scrut} ${litSmt})`, bindings: [] };
      }
      case "ConstructorPattern": {
        if (pattern.name === "None") {
          if (type.kind !== "option") throw new Error("None pattern on non-option type");
          return { cond: `(= ${scrut} (as None ${formatSmtType(type)}))`, bindings: [] };
        }
        if (pattern.name === "Some") {
          if (type.kind !== "option") throw new Error("Some pattern on non-option type");
          const isSome = `(not (= ${scrut} (as None ${formatSmtType(type)})))`;
          const sub = this.compilePattern(pattern.args[0]!, `(val ${scrut})`, type.inner);
          return {
            cond: sub.cond === "true" ? isSome : `(and ${isSome} ${sub.cond})`,
            bindings: sub.bindings,
          };
        }
        if (pattern.name === "Yes" || pattern.name === "No") {
          return { cond: `((_ is ${pattern.name}) ${scrut})`, bindings: [] };
        }
        if (pattern.name === "Ok" || pattern.name === "Error") {
          if (type.kind !== "result") throw new Error(`${pattern.name} pattern on non-result type`);
          const acc = pattern.name === "Ok" ? "ok_val" : "err_val";
          const innerType = pattern.name === "Ok" ? type.ok : type.err;
          const sub = this.compilePattern(pattern.args[0]!, `(${acc} ${scrut})`, innerType);
          return {
            cond: sub.cond === "true" ? `((_ is ${pattern.name}) ${scrut})` : `(and ((_ is ${pattern.name}) ${scrut}) ${sub.cond})`,
            bindings: sub.bindings,
          };
        }
        const ctor = this.ctors.get(pattern.name);
        if (!ctor) throw new Error(`Unknown constructor '${pattern.name}'`);
        const conds = [`((_ is ${smtIdent(ctor.name)}) ${scrut})`];
        const bindings: { name: string; expr: string; type: SmtType }[] = [];
        for (let i = 0; i < pattern.args.length; i++) {
          const acc = `(${variantArgAccessor(ctor.typeName, ctor.name, i)} ${scrut})`;
          const sub = this.compilePattern(pattern.args[i]!, acc, ctor.args[i]!);
          if (sub.cond !== "true") conds.push(sub.cond);
          bindings.push(...sub.bindings);
        }
        return {
          cond: conds.length === 1 ? conds[0]! : `(and ${conds.join(" ")})`,
          bindings,
        };
      }
      case "RecordPattern": {
        if (type.kind !== "named") throw new Error("Record pattern on non-record type");
        const rec = this.types.get(type.name);
        if (rec?.kind !== "record") throw new Error(`Type '${type.name}' is not a record`);
        const conds: string[] = [];
        const bindings: { name: string; expr: string; type: SmtType }[] = [];
        for (const f of pattern.fields) {
          const fieldInfo = rec.fields!.find((rf) => rf.name === f.name);
          if (!fieldInfo) throw new Error(`Unknown field '${f.name}' on '${type.name}'`);
          const acc = `(${recordFieldAccessor(rec.name, f.name)} ${scrut})`;
          const sub = this.compilePattern(f.pattern, acc, fieldInfo.type);
          if (sub.cond !== "true") conds.push(sub.cond);
          bindings.push(...sub.bindings);
        }
        return {
          cond: conds.length === 0 ? "true" : conds.length === 1 ? conds[0]! : `(and ${conds.join(" ")})`,
          bindings,
        };
      }
      case "OrPattern": {
        const alts = pattern.alternatives.map((alt) => this.compilePattern(alt, scrut, type));
        if (alts.some((a) => a.bindings.length > 0)) {
          throw new Error("Or-patterns with bindings are not yet supported in SMT backend");
        }
        return {
          cond: alts.length === 1 ? alts[0]!.cond : `(or ${alts.map((a) => a.cond).join(" ")})`,
          bindings: [],
        };
      }
      default:
        throw new Error(`Unsupported pattern '${pattern.kind}' in SMT backend`);
    }
  }
}

export function compileToSmt(source: string, options: SmtCompileOptions = {}): SmtCompileResult | SmtCompileFailure {
  const parsed = parse(source);
  if (!parsed.ok) return { ok: false, diagnostics: parsed.diagnostics };

  const host = options.host ?? builtinInterface();
  const checked = checkProgram(parsed.program, { host, std: null });
  const errors = checked.diagnostics.filter((d) => d.severity === "error");
  if (errors.length > 0) return { ok: false, diagnostics: checked.diagnostics };

  try {
    const compiler = new SmtCompiler();
    const { preamble, properties } = compiler.compile(parsed.program, options);
    return { ok: true, preamble, properties };
  } catch (error) {
    return {
      ok: false,
      diagnostics: checked.diagnostics,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
