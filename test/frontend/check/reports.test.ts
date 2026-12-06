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

test("two requests that ask the same participant for the same thing must be told apart", () => {
  const twice = `ignore(ask(@alice, "OK?")->wait)\nignore(ask(@alice, "OK?", ~by=1h)->wait)`;
  assert.match(message(twice, "same-request"), /the one at 1:8.*~about/);
  // What each is about, another participant, other words or a computed text tell them apart.
  reports(`let pr = merged("acme/api#1")->wait
ignore(ask(@alice, "OK?", ~about=pr)->wait)
ignore(ask(@alice, "OK?")->wait)
ignore(ask(@bob, "OK?")->wait)
ignore(confirm(@alice, "OK?")->wait)
let again = n => ask(@alice, \`OK \${n->show}?\`)->wait
ignore(again(1))
ignore(again(2))`);
});

test("same-request catches immutable let aliases, pure expressions in switch fallback, duplicate ~key, and duplicate judge", () => {
  // Exact production stability pattern: two aliases for @auto(~repo=...) and shared `task ++ why` across switch scrutinee + fallback arm.
  const stabilityBroken = `let task = "Run stability check"
let anyone = @auto(~repo="LambdaLabsHQ/xmatrix")
let fallback = @auto(~repo="LambdaLabsHQ/xmatrix")
every(1d)->forEach(~key="stability", each => {
  let why = switch each { | _ => "daily" }
  switch run(anyone, task ++ why, ~by=8h)->wait {
  | Answered(r) => Answered(r)
  | _ => run(fallback, task ++ why, ~by=8h)->wait
  }
})`;
  assert.match(message(stabilityBroken, "same-request"), /give each its own ~key/);

  // Giving each request its own ~key satisfies the static check.
  reports(`let task = "Run stability check"
let anyone = @auto(~repo="LambdaLabsHQ/xmatrix")
let fallback = @auto(~repo="LambdaLabsHQ/xmatrix")
every(1d)->forEach(~key="stability", each => {
  let why = switch each { | _ => "daily" }
  switch run(anyone, task ++ why, ~key="primary", ~by=8h)->wait {
  | Answered(r) => Answered(r)
  | _ => run(fallback, task ++ why, ~key="fallback", ~by=8h)->wait
  }
})`);

  // Duplicate ~key in the same scope is caught even when participant/text/verb differ.
  assert.match(
    message(`ignore(run(@alice, "First", ~key="step")->wait)\nignore(ask(@bob, "Second", ~key="step")->wait)`, "same-request"),
    /uses the same ~key as the one at 1:8/,
  );

  // Duplicate ~key through let aliases is caught.
  assert.match(
    message(`let k1 = "same"\nlet k2 = "same"\nignore(run(@alice, "A", ~key=k1)->wait)\nignore(run(@bob, "B", ~key=k2)->wait)`, "same-request"),
    /uses the same ~key as the one at 3:8/,
  );

  // Duplicate judge in the same scope is caught.
  assert.match(
    message(`ignore(judge("Ready?")->wait)\nignore(judge("Ready?")->wait)`, "same-request"),
    /asks the same thing as the one at 1:8.*~key/,
  );

  // Participant attribute order does not mask identical participants.
  assert.match(
    message(`ignore(run(@auto(~repo="a", ~model="m"), "Check")->wait)\nignore(run(@auto(~model="m", ~repo="a"), "Check")->wait)`, "same-request"),
    /give each its own ~key/,
  );

  // Mutually exclusive branches and separate scopes do not false-positive.
  reports(`let urgent = true
ignore(if urgent { run(@auto, "Check", ~by=1h)->wait } else { run(@auto, "Check", ~by=4h)->wait })
let mode = 1
ignore(switch mode {
| 1 => ask(@alice, "Deploy?", ~by=1h)->wait
| _ => ask(@alice, "Deploy?", ~by=4h)->wait
})
let a = () => run(@auto, "Isolated")->wait
let b = () => run(@auto, "Isolated")->wait
ignore(a)
ignore(b)`);
});
