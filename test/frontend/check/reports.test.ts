import assert from "node:assert/strict";
import { test } from "node:test";
import { elaborate } from "../../../src/frontend/check/index.ts";
import { check, describe, message, types } from "./helpers.ts";

const verdict = `type verdict = Sound | Flawed(string)\n`;

function reports(source: string) {
  const result = check(source);
  assert.deepEqual(result.diagnostics, [], describe(result.diagnostics));
  return result.reports.map(({ form }) => form);
}

test("a run reports the type the program uses its report as", () => {
  const [form] = reports(`${verdict}switch run(@codex, "Review")->wait {
| Answered(Sound) => ()
| Answered(Flawed(why)) => say(@claude, why)
| other => fail(other)
}`);
  assert.equal(form!.text, "verdict");
  assert.deepEqual(form!.form, { kind: "named", name: "verdict" });
  assert.deepEqual(form!.definitions.verdict, {
    kind: "variant",
    constructors: [{ name: "Sound", args: [] }, { name: "Flawed", args: [{ kind: "base", name: "string" }] }],
  });
});

test("where nothing decides it, a run reports the host's report, and so does run passed as a value", () => {
  assert.deepEqual(reports(`run(@auto, "Task")->wait`).map((form) => form.text), ["report"]);
  assert.deepEqual(types(`let start = run\nlet r = start(@auto, "Task")\nignore(r->wait)`).r, "request<report>");
});

test("generic helpers pass each call site's report form via evidence passing", () => {
  const helper = `${verdict}let review = who => run(who, "Review")->wait\n`;
  const one = check(`${helper}switch review(@codex) { | Answered(Sound) => () | _ => () }`);
  assert.deepEqual(one.diagnostics, [], describe(one.diagnostics));
  assert.deepEqual(one.formEvidence?.callSites.map((s) => s.form.text), ["verdict"]);

  const two = check(`${helper}switch review(@codex) { | Answered(Sound) => () | _ => () }\nswitch review(@grok) { | Answered("ok") => () | _ => () }`);
  assert.deepEqual(two.diagnostics, [], describe(two.diagnostics));
  assert.deepEqual(two.formEvidence?.callSites.map((s) => s.form.text), ["verdict", "string"]);
});

test("a report is data: lists, tuples, records and the host's own types, never a function or a request", () => {
  const [form] = reports(`type finding = {file: string, lines: list<int>}
switch run(@codex, "Audit")->wait {
| Answered(([first, ..._], Some(pr))) =>
  say(@claude, first.file)
  ignore(released(Beta, ~containing=pr)->wait)
| _ => ()
}`);
  assert.equal(form!.text, "(list<finding>, option<pr>)");
  assert.deepEqual(form!.definitions.pr, { kind: "host" });
  assert.deepEqual(form!.definitions.finding, {
    kind: "record",
    fields: [{ name: "file", form: { kind: "base", name: "string" } }, { name: "lines", form: { kind: "list", element: { kind: "base", name: "int" } } }],
  });
  assert.match(message(`switch run(@codex, "Audit")->wait { | Answered(f) => ignore(f(1)) | _ => () }`, "report-form"), /holds a function/);
  // A part the program never looks at is left to the holder.
  assert.deepEqual(reports(`switch run(@codex, "List them")->wait { | Answered([]) => () | _ => () }`)[0]!.form, { kind: "list", element: { kind: "any" } });
});

test("~about takes any value on every request to a participant; ~form is not for programs to write", () => {
  reports(`let pr = merged("acme/api#1")->wait
ignore(ask(@a, "Why?", ~about=pr)->wait)
ignore(confirm(@a, "Ship?", ~about=pr)->wait)
ignore(run(@a, "Verify", ~about=pr)->wait)`);
  assert.match(message(`ignore(run(@a, "x", ~form="y")->wait)`, "unknown-label"), /no labelled argument ~form/);
});

test("elaborate writes each run's form into a copy of the program", () => {
  const source = `${verdict}let v = run(@codex, "Review")->wait\nswitch v { | Answered(Sound) => () | _ => () }`;
  const result = check(source);
  const program = result.program!;
  const before = JSON.stringify(program);
  const elaborated = JSON.stringify(elaborate(program, result.reports));
  assert.equal(JSON.stringify(program), before);
  assert.match(elaborated, /"label":"form"/);
  assert.match(elaborated, /Flawed/);
});

test("repeated identical requests in one scope check cleanly without ~key", () => {
  reports(`ignore(ask(@alice, "OK?")->wait)
ignore(ask(@alice, "OK?", ~by=1h)->wait)
ignore(judge("Ready?")->wait)
ignore(judge("Ready?")->wait)`);

  // Exact production stability fallback pattern: same @auto participant and shared `task ++ why` check cleanly with no ~key.
  reports(`let task = "Run stability check"
let anyone = @auto(~repo="LambdaLabsHQ/xmatrix")
let fallback = @auto(~repo="LambdaLabsHQ/xmatrix")
every(1d)->forEach(each => {
  let why = switch each { | _ => "daily" }
  switch run(anyone, task ++ why, ~by=8h)->wait {
  | Answered(r) => Answered(r)
  | _ => run(fallback, task ++ why, ~by=8h)->wait
  }
})`);

  // Pure functional helper invoked twice in one scope checks cleanly with no ~key.
  reports(`let tryOnce = () => run(@auto, "Check")->wait
switch tryOnce() {
| Answered(r) => Answered(r)
| _ => tryOnce()
}`);
});

test("~key is rejected as removed with a continuation hint unless legacyKey is enabled", () => {
  assert.match(
    message(`ignore(run(@alice, "First", ~key="step")->wait)`, "unknown-label"),
    /~key was removed: Norn suspends continuations directly/u,
  );
  assert.match(
    message(`every(1d)->forEach(~key="daily", _ => ())`, "unknown-label"),
    /~key was removed/u,
  );
  assert.match(
    message(`ignore(spawn(~key="bg", () => ())->wait)`, "unknown-label"),
    /~key was removed/u,
  );
});
