import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "../../src/frontend/parser.ts";
import { checkSource, elaborate, hostSources, readInterface } from "../../src/frontend/check/index.ts";
import { referenceOptions } from "../../src/frontend/check/node.ts";
import { compile } from "../../src/runtime/code.ts";
import { emptyLedger, establish, evaluate, occur, settle, stop, take, type Ledger, type Reply } from "../../src/runtime/ledger.ts";
import { text, variant, type Value } from "../../src/runtime/value.ts";

const HOUR = 3_600_000;
function program(source: string) {
  const parsed = parse(source);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.diagnostics));
  return compile(parsed.program);
}
const open = (ledger: Ledger) => Object.values(ledger.requests).filter(r => r.reply === null);
const asked = (ledger: Ledger) => Object.values(ledger.requests).map(r => `${r.holder}: ${r.text}`);
const answered = (value: Value): Reply => ({ tag: "Answered", value });
const report = (body: string): Value => ({ type: "record", fields: { text: text(body) } });

const decision = `switch confirm(@alice, "Ship the probe?", ~by=1h)->wait {
| Answered(Yes) | NoReply => run(@auto, "Ship it")->wait
| Answered(No) => run(@auto, "Record: don't ship")->wait
| other => fail(other)
}`;

test("a program is a pure function of the ledger: a second pass changes nothing", () => {
  const code = program(decision), ledger = emptyLedger();
  const first = evaluate(code, ledger, 0);
  assert.equal(first.status, "waiting");
  assert.deepEqual(asked(ledger), ["@alice: Ship the probe?"]);
  assert.equal(first.nextDue, HOUR);
  const before = structuredClone(ledger);
  // A crash, a restart or a competing worker is just another pass.
  assert.deepEqual(evaluate(code, ledger, 10).opened, []);
  assert.deepEqual(ledger, before);

  const [question] = open(ledger);
  assert.ok(settle(ledger, question.id, "@alice", answered(variant("Yes")), 20));
  assert.deepEqual(evaluate(code, ledger, 20).opened.map(r => r.text), ["Ship it"]);
  const [work] = open(ledger);
  settle(ledger, work.id, "@auto", answered(report("shipped")), 30);
  const last = evaluate(code, ledger, 30);
  assert.equal(last.status, "completed");
  assert.deepEqual(open(ledger), []);
});

test("silence has the declared consequence, decided by the ledger's clock", () => {
  const code = program(decision), ledger = emptyLedger();
  evaluate(code, ledger, 0);
  assert.deepEqual(evaluate(code, ledger, HOUR - 1).opened, []);
  const pass = evaluate(code, ledger, HOUR);
  assert.deepEqual(pass.opened.map(r => r.text), ["Ship it"]);
  assert.equal(Object.values(ledger.requests)[0].reply?.tag, "NoReply");
});

test("requests that do not depend on each other are open together", () => {
  const code = program(`let api = run(@claude, "Build the API")
let client = run(@codex, "Build the client")
let a = api->wait?
let b = client->wait?
run(@grok, \`Integrate \${a.text} with \${b.text}\`)->wait`);
  const ledger = emptyLedger();
  assert.equal(evaluate(code, ledger, 0).opened.length, 2);
  const [api, client] = open(ledger);
  settle(ledger, client.id, "@codex", answered(report("client v1")), 5);
  assert.deepEqual(evaluate(code, ledger, 5).opened, []); // Still needs the API.
  settle(ledger, api.id, "@claude", answered(report("api v1")), 9);
  assert.deepEqual(evaluate(code, ledger, 9).opened.map(r => r.text), ["Integrate api v1 with client v1"]);
});

test("asking again in a loop is a new request each time when each attempt has its own key", () => {
  const code = program(`let rec until = attempt => switch ask(@alice, "Is it fixed?", ~key=\`attempt \${attempt->show}\`)->wait {
| Answered("yes") => Answered("fixed")
| _ => until(attempt + 1)
}
until(1)`);
  const ledger = emptyLedger();
  evaluate(code, ledger, 0);
  settle(ledger, open(ledger)[0].id, "@alice", answered(text("not yet")), 1);
  evaluate(code, ledger, 1);
  assert.equal(Object.keys(ledger.requests).length, 2);
  settle(ledger, open(ledger)[0].id, "@alice", answered(text("yes")), 2);
  assert.equal(evaluate(code, ledger, 2).status, "completed");
  assert.equal(Object.keys(ledger.requests).length, 2);
});

test("asking the same thing twice in a recursive loop works natively without ~key (continuation)", () => {
  const code = program(`let rec until = () => switch ask(@alice, "Is it fixed?")->wait {
| Answered("yes") => Answered("fixed")
| _ => until()
}
until()`);
  const ledger = emptyLedger();
  evaluate(code, ledger, 0);
  const firstId = open(ledger)[0].id;
  settle(ledger, firstId, "@alice", answered(text("not yet")), 1);
  const pass = evaluate(code, ledger, 1);
  assert.equal(pass.status, "waiting");
  assert.equal(pass.opened.length, 1);
  assert.notEqual(pass.opened[0]!.id, firstId);
  settle(ledger, pass.opened[0]!.id, "@alice", answered(text("yes")), 2);
  const done = evaluate(code, ledger, 2);
  assert.equal(done.status, "completed");
  assert.deepEqual(done.result, variant("Answered", text("fixed")));
});

test("legacy v2: asking the same thing twice in one scope is a program error, even one after the other", () => {
  const code = program(`let rec until = () => switch ask(@alice, "Is it fixed?")->wait {
| Answered("yes") => Answered("fixed")
| _ => until()
}
until()`);
  const ledger = emptyLedger(0, { identityScheme: 2 });
  evaluate(code, ledger, 0);
  settle(ledger, open(ledger)[0].id, "@alice", answered(text("not yet")), 1);
  const pass = evaluate(code, ledger, 1);
  assert.equal(pass.status, "failed");
  assert.match(pass.error ?? "", /give each its own ~key/u);
});

test("legacy v2: a plan edited while it runs keeps every request it still makes", () => {
  const v1 = program(`confirm(@alice, "Ship?")->wait?
run(@codex, "Ship it")->wait`);
  const ledger = emptyLedger(0, { identityScheme: 2 });
  evaluate(v1, ledger, 0);
  const question = structuredClone(open(ledger)[0]);

  const v2 = program(`let notes = run(@grok, "Draft the release notes")
confirm(@alice, "Ship?")->wait?
run(@codex, \`Ship it with \${(notes->wait?).text}\`)->wait`);
  // The preview shows who would newly be asked and who would be left behind, and writes nothing.
  const before = structuredClone(ledger);
  const preview = evaluate(v2, ledger, 50, { commit: false });
  assert.deepEqual(preview.opened.map(r => `${r.holder}: ${r.text}`), ["@grok: Draft the release notes"]);
  assert.deepEqual(preview.unreached, []);
  assert.deepEqual(ledger, before);

  evaluate(v2, ledger, 50);
  assert.deepEqual(ledger.requests[question.id], question); // Alice is not asked twice.
  assert.equal(open(ledger).length, 2);
});

test("legacy v2: an edit never cancels work in progress by itself", () => {
  const parallel = program(`let a = run(@claude, "Part one")
let b = run(@codex, "Part two")
a->wait?
b->wait`);
  const ledger = emptyLedger(0, { identityScheme: 2 });
  evaluate(parallel, ledger, 0);
  const two = structuredClone(Object.values(ledger.requests).find(r => r.holder === "@codex")!);

  const sequential = program(`let a = run(@claude, "Part one")
a->wait?
let b = run(@codex, "Part two")
b->wait`);
  const preview = evaluate(sequential, ledger, 10, { commit: false });
  assert.deepEqual(preview.unreached.map(r => r.text), ["Part two"]); // Shown to the author, who decides.
  evaluate(sequential, ledger, 10);
  assert.equal(ledger.requests[two.id].reply, null);
  assert.equal(ledger.requests[two.id].detached, true);

  settle(ledger, Object.values(ledger.requests).find(r => r.holder === "@claude")!.id, "@claude", answered(report("one")), 20);
  const pass = evaluate(sequential, ledger, 20);
  assert.deepEqual(pass.opened, []); // The program reaches part two again and finds it already open.
  assert.deepEqual(ledger.requests[two.id], two);
});

test("a change of code identity that changes no request is an empty difference", () => {
  const ledger = emptyLedger();
  const original = program(decision);
  evaluate(original, ledger, 0);
  const upgraded = program(`// Reformatted by a newer toolchain.\n${decision}\n`);
  assert.notEqual(upgraded.id, original.id);
  const pass = evaluate(upgraded, ledger, 5, { commit: false });
  assert.deepEqual([pass.opened, pass.unreached, pass.cancelled, pass.rescheduled], [[], [], [], []]);
});

test("legacy v2: moving a deadline amends the same request", () => {
  const ledger = emptyLedger(0, { identityScheme: 2 });
  evaluate(program(`confirm(@alice, "Ship?", ~by=1h)->wait`), ledger, 0);
  const pass = evaluate(program(`confirm(@alice, "Ship?", ~by=2h)->wait`), ledger, 10);
  assert.deepEqual(pass.opened, []);
  assert.deepEqual(pass.rescheduled.map(r => [r.from, r.to]), [[HOUR, 2 * HOUR]]);
});

test("a wait that runs out, a handover and a late answer from the old holder", () => {
  const code = program(`let q = ask(@codex, "Still overheating?")
let reply = switch q->waitUntil(1h) {
| Some(r) => r
| None => q->handOver(@alice)->wait
}
say(doc"ops#machines", reply?)`);
  const ledger = emptyLedger();
  evaluate(code, ledger, 0);
  const id = open(ledger)[0].id;
  evaluate(code, ledger, HOUR);
  assert.deepEqual([ledger.requests[id].holder, ledger.requests[id].epoch], ["@alice", 1]);
  assert.equal(settle(ledger, id, "@codex", answered(text("no")), HOUR + 1), false);
  assert.deepEqual(ledger.evidence.map(e => e.reason), ["Not the request's holder"]); // Kept, and settles nothing.
  assert.ok(settle(ledger, id, "@alice", answered(text("cooled down")), HOUR + 2));
  const pass = evaluate(code, ledger, HOUR + 2);
  assert.deepEqual(pass.said, [{ to: `doc"ops#machines"`, text: "cooled down" }]);
  assert.equal(pass.status, "completed");
  assert.deepEqual(evaluate(code, ledger, HOUR + 3).said, []); // Said once.
});

test("a standing duty re-arms from its continuation and reports a failed round to its author", () => {
  const code = program(`every(1d)->forEach(_ => run(@auto, "Daily round")->wait)`);
  const ledger = emptyLedger();
  const DAY = 24 * HOUR;
  assert.equal(evaluate(code, ledger, 0).nextDue, DAY);
  evaluate(code, ledger, DAY);
  settle(ledger, open(ledger)[0].id, "@auto", { tag: "Broke", reason: "no quota" }, DAY + 5);
  const pass = evaluate(code, ledger, DAY + 5);
  assert.equal(pass.status, "waiting");
  assert.equal(pass.nextDue, 2 * DAY);
  assert.equal(pass.log.filter(step => step.kind === "handlerFailed").length, 1);
  assert.equal(evaluate(code, ledger, DAY + 6).log.filter(step => step.kind === "handlerFailed").length, 0);
});

test("two deadlines at one instant: the request's own comes first, and an answer at the wait's deadline loses", () => {
  const both = emptyLedger(), same = program(`ask(@alice, "Ready?", ~by=1h)->waitUntil(1h)`);
  evaluate(same, both, 0);
  assert.equal(settle(both, open(both)[0].id, "@alice", answered(text("yes")), HOUR), false);
  assert.deepEqual(evaluate(same, both, HOUR).result, variant("Some", variant("NoReply")));

  const late = emptyLedger(), shorter = program(`let q = ask(@alice, "Ready?", ~by=2h)
switch q->waitUntil(1h) { | None => cancel(q) | Some(_) => () }`);
  evaluate(shorter, late, 0);
  const id = open(late)[0].id;
  assert.ok(settle(late, id, "@alice", answered(text("yes")), HOUR)); // Answered, but the wait had already run out.
  const pass = evaluate(shorter, late, HOUR);
  assert.equal(pass.status, "completed");
  assert.equal(late.requests[id].reply?.tag, "Answered"); // cancel on an ended request does nothing.
});

test("an answer outside the request's form is refused and the request stays open", () => {
  const ledger = emptyLedger();
  evaluate(program(`type plan = Ship | Drop
choose(@alice, "Which?", [Ship, Drop])->wait`), ledger, 0);
  const id = open(ledger)[0].id;
  assert.equal(settle(ledger, id, "@alice", answered(variant("Delay")), 1), false);
  assert.equal(ledger.requests[id].reply, null);
  assert.ok(settle(ledger, id, "@alice", answered(variant("Drop")), 2));
});

test("a fact may already hold; a stream gives the first occurrence after the wait began, with its source", () => {
  const code = program(`let pr = merged("acme/api#1")->wait
ciFailed("acme/api")->or(prActivity("acme/api#1"))->wait`);
  const ledger = emptyLedger();
  const sources = program(`(merged("acme/api#1"), ciFailed("acme/api"), prActivity("acme/api#1"))`);
  const [merged, ci, activity] = (evaluate(sources, emptyLedger(), 0).result as Extract<Value, {type: "list" | "tuple"}>).values;
  occur(ledger, ci, text("before the wait"), 1);
  establish(ledger, merged, text("abc123"), 2);
  assert.equal(evaluate(code, ledger, 3).status, "waiting");
  occur(ledger, activity, text("review"), 4);
  occur(ledger, ci, text("lint"), 5);
  assert.deepEqual(evaluate(code, ledger, 6).result, variant("Second", text("review")));
});

test("a program that never waits fails in the open", () => {
  const pass = evaluate(program(`let rec spin = n => spin(n + 1)\nspin(0)`), emptyLedger(), 0, { commit: true, steps: 50_000 });
  assert.equal(pass.status, "failed");
  assert.match(pass.error!, /too long/);
});

test("legacy v2: an identical question put in front cannot take over an answer: addresses are unique in a scope", () => {
  const ledger = emptyLedger(0, { identityScheme: 2 });
  evaluate(program(`ask(@alice, "OK?")->wait?
run(@codex, "Go")->wait`), ledger, 0);
  settle(ledger, open(ledger)[0].id, "@alice", answered(text("ok for stage one")), 1);
  const duplicate = evaluate(program(`let early = ask(@alice, "OK?")->wait?
ask(@alice, "OK?")->wait?
run(@codex, \`Go: \${early}\`)->wait`), ledger, 2, { commit: false });
  assert.equal(duplicate.status, "failed");
  // With a key, the new question is its own request and the old answer stays with its own slot.
  const keyed = evaluate(program(`let early = ask(@alice, "OK?", ~key="early")->wait?
ask(@alice, "OK?")->wait?
run(@codex, \`Go: \${early}\`)->wait`), ledger, 3);
  assert.deepEqual(keyed.opened.map(r => r.text), ["OK?"]);
  assert.equal(keyed.status, "waiting");
});

test("legacy v2: a keyed request asked on other terms is asked anew: an answer holds only for the terms it answered", () => {
  const ledger = emptyLedger(0, { identityScheme: 2 });
  evaluate(program(`confirm(@daniel, "Spend $50 on DataForSEO?", ~key="budget")->wait?`), ledger, 0);
  const first = open(ledger)[0];
  settle(ledger, first.id, "@daniel", answered(variant("Yes")), 1);
  const pass = evaluate(program(`confirm(@daniel, "Spend $50,000 on ads?", ~key="budget")->wait?`), ledger, 2);
  assert.equal(pass.status, "waiting");
  assert.deepEqual(pass.opened.map(r => r.text), ["Spend $50,000 on ads?"]);
  assert.deepEqual(pass.superseded, [{ id: first.id, by: pass.opened[0]!.id, wasOpen: false }]);
  assert.equal(ledger.requests[first.id]!.reply?.tag, "Answered");
});

test("legacy v2: an open keyed request on new terms is withdrawn and asked again, never rewritten in place", () => {
  const ledger = emptyLedger(0, { identityScheme: 2 });
  evaluate(program(`confirm(@daniel, "Spend $50?", ~key="budget")->wait?`), ledger, 0);
  const first = open(ledger)[0];
  const pass = evaluate(program(`confirm(@daniel, "Spend $50,000?", ~key="budget")->wait?`), ledger, 1);
  assert.equal(ledger.requests[first.id]!.reply?.tag, "Cancelled");
  assert.equal(ledger.requests[first.id]!.text, "Spend $50?");
  assert.deepEqual(pass.superseded, [{ id: first.id, by: pass.opened[0]!.id, wasOpen: true }]);
  assert.equal(open(ledger).length, 1);
  assert.equal(open(ledger)[0].text, "Spend $50,000?");
});

test("legacy v2: moving a keyed request's deadline amends the same request", () => {
  const ledger = emptyLedger(0, { identityScheme: 2 });
  evaluate(program(`confirm(@daniel, "Ship?", ~key="ship", ~by=1h)->wait?`), ledger, 0);
  const first = open(ledger)[0];
  const pass = evaluate(program(`confirm(@daniel, "Ship?", ~key="ship", ~by=3h)->wait?`), ledger, 1);
  assert.deepEqual(pass.opened, []);
  assert.deepEqual(pass.superseded, []);
  assert.equal(open(ledger)[0].id, first.id);
  assert.equal(open(ledger)[0].by, 3 * HOUR);
});

test("legacy v2: a ledger started before unique addresses keeps numbering repeats and reports them", () => {
  const ledger = emptyLedger(0, { identityScheme: 2 });
  delete ledger.uniqueAddresses;
  const code = program(`let rec until = () => switch ask(@alice, "Is it fixed?")->wait {
| Answered("yes") => Answered("fixed")
| _ => until()
}
until()`);
  evaluate(code, ledger, 0);
  settle(ledger, open(ledger)[0].id, "@alice", answered(text("not yet")), 1);
  const pass = evaluate(code, ledger, 1);
  assert.equal(pass.status, "waiting");
  assert.equal(pass.duplicateAddresses.length, 1);
  assert.equal(Object.keys(ledger.requests).length, 2);
});

test("legacy v2: a request recorded with a numbered address is found at its unique address", () => {
  const ledger = emptyLedger(0, { identityScheme: 2 });
  const code = program(`confirm(@alice, "Ship?")->wait?`);
  evaluate(code, ledger, 0);
  const request = open(ledger)[0];
  ledger.requests[request.id]!.address = `${request.address}#1`;
  const pass = evaluate(code, ledger, 1);
  assert.deepEqual(pass.opened, []);
  assert.equal(open(ledger)[0].id, request.id);
});

test("a run's report must have the form the program uses it as, and an earlier holding's answer does not count", () => {
  const source = `type verdict = Sound | Flawed(string)
let review = run(@codex, "Find what does not hold")
switch review->waitUntil(1h) {
| Some(Answered(Sound)) => say(@claude, "sound")
| Some(Answered(Flawed(why))) => say(@claude, why)
| Some(other) => fail(other)
| None => ignore(review->handOver(@grok)->handOver(@codex)->wait)
}`;
  const checked = checkSource(source, referenceOptions());
  assert.deepEqual(checked.diagnostics, []);
  const code = compile(elaborate(checked.program!, checked.reports));
  const ledger = emptyLedger();
  evaluate(code, ledger, 0);
  const id = open(ledger)[0].id;
  assert.equal(ledger.requests[id].form?.text, "verdict");
  assert.equal(settle(ledger, id, "@codex", answered(report("looks fine")), 1), false);
  assert.match(ledger.evidence[0].reason, /^The report must be verdict: expected one of Sound, Flawed/);
  // The request leaves @codex and comes back: an answer given under the first holding is evidence only.
  evaluate(code, ledger, HOUR);
  assert.deepEqual([ledger.requests[id].holder, ledger.requests[id].epoch], ["@codex", 2]);
  assert.equal(settle(ledger, id, "@codex", answered(variant("Sound")), HOUR + 1, 0), false);
  assert.ok(settle(ledger, id, "@codex", answered(variant("Flawed", text("no owner on failure"))), HOUR + 2, 2));
});

test("a request offered to several is taken by exactly one", () => {
  const code = program(`let round = run(anyOf([@claude, @grok, @codex], ~except=@codex), "Today's audit round")
round->wait`);
  const ledger = emptyLedger();
  evaluate(code, ledger, 0);
  const id = open(ledger)[0].id;
  assert.deepEqual(ledger.requests[id].candidates, ["@claude", "@grok"]);
  assert.equal(take(ledger, id, "@codex", 1), false); // Excepted.
  assert.ok(take(ledger, id, "@grok", 2));
  assert.equal(take(ledger, id, "@claude", 3), false); // Someone has it.
  assert.equal(settle(ledger, id, "@claude", answered(report("done too")), 4), false);
  assert.ok(settle(ledger, id, "@grok", answered(report("one PR")), 5));
  assert.equal(evaluate(code, ledger, 5).status, "completed");

  // An answer from one of the group takes the request for them.
  const direct = emptyLedger();
  evaluate(code, direct, 0);
  assert.ok(settle(direct, open(direct)[0].id, "@claude", answered(report("done")), 1));
  assert.equal(Object.values(direct.requests)[0].holder, "@claude");
});

test("first gives the earliest reply and leaves the others open; all gives every reply in order", () => {
  const std = parse(readFileSync(new URL("../../std/std.norn", import.meta.url), "utf8"));
  if (!std.ok) throw new Error("std does not parse");
  const build = (source: string) => { const parsed = parse(source); if (!parsed.ok) throw new Error(JSON.stringify(parsed.diagnostics)); return compile(parsed.program, { std: std.program }); };
  const race = build(`let a = run(@claude, "Try the rewrite")
let b = run(@codex, "Try the patch")
let (winner, reply) = first([a, b])
if winner == a { cancel(b) } else { cancel(a) }
reply`);
  const ledger = emptyLedger();
  evaluate(race, ledger, 0);
  const [a, b] = open(ledger);
  settle(ledger, b.id, "@codex", answered(report("patched")), 7);
  const pass = evaluate(race, ledger, 8);
  assert.deepEqual(pass.result, variant("Answered", report("patched")));
  assert.equal(ledger.requests[a.id].reply?.tag, "Cancelled");

  const both = build(`open Std
all([run(@claude, "Part one"), run(@codex, "Part two")])`);
  const joined = emptyLedger();
  assert.equal(evaluate(both, joined, 0).opened.length, 2);
  const [one, two] = open(joined);
  settle(joined, two.id, "@codex", answered(report("two")), 1);
  settle(joined, one.id, "@claude", { tag: "Refused", reason: "busy" }, 2);
  assert.deepEqual(evaluate(both, joined, 2).result, { type: "list", values: [variant("Refused", text("busy")), variant("Answered", report("two"))] });
});

test("a request carries what it is about and what it was given, as a message shows them", () => {
  const code = program(`let draft = "v2 of the plan"
run(@codex, "Find what does not hold", ~about=doc"plan", ~context=draft)->wait`);
  const ledger = emptyLedger();
  const [request] = evaluate(code, ledger, 0).opened;
  assert.deepEqual([request.about, request.context], [`doc"plan"`, "v2 of the plan"]);
});

test("a program stopped from outside ends failed and cancels what it left open", () => {
  const code = program(`ask(@alice, "Ship it?")->wait`);
  const ledger = emptyLedger();
  const [request] = evaluate(code, ledger, 0).opened;
  assert.deepEqual(stop(ledger, 5, "Stopped in the conversation").map(closed => closed.id), [request.id]);
  assert.deepEqual(ledger.requests[request.id].reply, { tag: "Cancelled" });
  const after = evaluate(code, ledger, 6);
  assert.deepEqual([after.status, after.error, after.opened.length], ["failed", "Stopped in the conversation", 0]);
  assert.equal(settle(ledger, request.id, "@alice", { tag: "Answered", value: text("yes") }, 7), false);
  assert.deepEqual(stop(ledger, 8, "again"), []);
});

test("a request carries the conditions the program put on its participant", () => {
  const code = program(`run(@auto(~repo="acme/app", ~effort="high"), "Audit the day's merges")->wait`);
  const [request] = evaluate(code, emptyLedger(), 0).opened;
  assert.deepEqual([request.holder, request.conditions], ["@auto", { effort: "high", repo: "acme/app" }]);
  assert.deepEqual(evaluate(program(`ask(@alice, "Ship it?")->wait`), emptyLedger(), 0).opened[0].conditions, {});
});

test("every keeps the program's beat: work between two ticks does not push the next one back, and missed ticks are not made up", () => {
  const code = program(`every(1h)->forEach(_ => run(@auto, "Sweep")->wait)`);
  const ledger = emptyLedger(0);
  const settleOpen = (at: number) => { for (const r of open(ledger)) settle(ledger, r.id, r.holder, answered(report("done")), at); };
  evaluate(code, ledger, 0);
  assert.equal(evaluate(code, ledger, HOUR).opened.length, 1);
  // The sweep takes twenty minutes: the next tick is still on the hour.
  settleOpen(HOUR + 20 * 60_000);
  assert.equal(evaluate(code, ledger, HOUR + 20 * 60_000).nextDue, 2 * HOUR);
  assert.equal(evaluate(code, ledger, 2 * HOUR).opened.length, 1);
  // This one takes two and a half hours: the ticks at three and four are gone, and five is next.
  settleOpen(4 * HOUR + 30 * 60_000);
  const after = evaluate(code, ledger, 4 * HOUR + 30 * 60_000);
  assert.deepEqual([after.opened.length, after.nextDue], [0, 5 * HOUR]);
});

test("a program waits on the facts and streams its own host declares", () => {
  const host = readInterface(`type order
external paid: (string) => event<order>
external appEvent: (string, ~feature: string=?) => stream<string>
external version: string`, "shop.norn");
  assert.deepEqual(hostSources(host), { paid: "fact", appEvent: "stream" });
  const checked = checkSource(`appEvent("sentry", ~feature="issue.created")->forEach(what => ask(@claude, what)->wait)`, { host, std: null });
  assert.deepEqual(checked.diagnostics, []);
  const code = compile(elaborate(checked.program!, checked.reports), { sources: hostSources(host) });
  const ledger = emptyLedger();
  const [target] = evaluate(code, ledger, 0).waiting!.targets;
  assert.equal(target.kind === "stream" && target.source.type === "source" && target.source.name, "appEvent");
  occur(ledger, (target as { source: Value }).source, text("Issue APP-1 was created"), 1);
  evaluate(code, ledger, 1);
  assert.deepEqual(open(ledger).map(request => request.text), ["Issue APP-1 was created"]);
  // A name another host supplies is not one of this host's.
  const other = parse(`ciFailed("acme/app")`), elsewhere = emptyLedger();
  if (!other.ok) throw new Error("the program parses");
  evaluate(compile(other.program, { sources: hostSources(host) }), elsewhere, 0);
  assert.equal(elsewhere.ended?.error, "Unbound name ciFailed");
});

test("a loop does not go back over the occurrences it has handled, whatever its text becomes", () => {
  const daily = (task: string) => program(`every(1h)->forEach(_ => run(@claude, "${task}")->wait)`);
  const ledger = emptyLedger();
  let code = daily("audit");
  evaluate(code, ledger, 0);
  for (let hour = 1; hour <= 3; hour++) {
    evaluate(code, ledger, hour * HOUR);
    const [asked] = open(ledger);
    assert.ok(settle(ledger, asked.id, "@claude", answered(report("done")), hour * HOUR + 1));
    evaluate(code, ledger, hour * HOUR + 2);
  }
  assert.equal(Object.keys(ledger.requests).length, 3);
  // The task is reworded between two rounds: nothing is asked until the next beat, and then once.
  code = daily("audit, and read the changelog");
  const reworded = evaluate(code, ledger, 3 * HOUR + 3);
  assert.deepEqual([reworded.status, reworded.opened.length, reworded.nextDue], ["waiting", 0, 4 * HOUR]);
  assert.deepEqual(evaluate(code, ledger, 4 * HOUR).opened.map(request => request.text), ["audit, and read the changelog"]);
  // Reworded while a round is out: in-flight round finishes on its pinned code undisturbed, and the next round uses the new words.
  code = daily("audit only");
  const during = evaluate(code, ledger, 4 * HOUR + 1);
  assert.deepEqual([during.opened.map(request => request.text), during.unreached.map(request => request.text)],
    [[], []]);
  const [inFlight] = open(ledger);
  assert.equal(inFlight.text, "audit, and read the changelog");
  assert.ok(settle(ledger, inFlight.id, "@claude", answered(report("done")), 4 * HOUR + 2));
  const afterSettle = evaluate(code, ledger, 4 * HOUR + 2);
  assert.equal(afterSettle.nextDue, 5 * HOUR);
  assert.deepEqual(evaluate(code, ledger, 5 * HOUR).opened.map(request => request.text), ["audit only"]);
});

test("every counts its beat from the time it is given: the first tick is at that time, and later ones a whole period after", () => {
  const DAY = 24 * HOUR, monday = Date.UTC(2026, 10, 16, 9);
  const code = program(`every(7d, ~from=2026-11-16T09:00Z)->forEach(_ => run(@auto, "Weekly round")->wait)`);
  // Started on the Friday before: the first round is on Monday at nine, not a week after the start.
  const started = monday - 3 * DAY + 5 * HOUR, ledger = emptyLedger(started);
  assert.equal(evaluate(code, ledger, started).nextDue, monday);
  assert.equal(evaluate(code, ledger, monday).opened.length, 1);
  for (const r of open(ledger)) settle(ledger, r.id, r.holder, answered(report("done")), monday + HOUR);
  assert.equal(evaluate(code, ledger, monday + HOUR).nextDue, monday + 7 * DAY);
  // Started after the time it names: the beat keeps that time of the week.
  const late = emptyLedger(monday + 2 * DAY);
  assert.equal(evaluate(code, late, monday + 2 * DAY).nextDue, monday + 7 * DAY);
  // ~from is a time, and only every takes it.
  for (const source of ["every(1d, ~from=1h)->wait", "after(1h, ~from=2026-11-16T09:00Z)->wait"]) {
    const failed = emptyLedger();
    assert.match(evaluate(program(source), failed, 0).error ?? "", /A timer needs one positional argument/);
  }
});

test("a loop misses no occurrence: what occurs while its handler works is one more round, and gather takes them all", () => {
  const failed = (repo: string): Value => ({ type: "source", kind: "stream", name: "ciFailed", args: [text(repo)], labels: {} });
  const round = (ledger: Ledger) => { const [asked] = open(ledger); settle(ledger, asked.id, asked.holder, answered(report("done")), 0); };
  // Coalesced: two more failures arrive while the first is handled; they are one more round, with the latest.
  const each = program(`ciFailed("acme/api")->forEach(what => run(@auto, what)->wait)`);
  const ledger = emptyLedger();
  evaluate(each, ledger, 0);
  occur(ledger, failed("acme/api"), text("first"), 1);
  const working = evaluate(each, ledger, 1);
  assert.deepEqual([open(ledger).map(request => request.text), working.listening.map(stream => stream.name)], [["first"], ["ciFailed"]]);
  occur(ledger, failed("acme/api"), text("second"), 2);
  occur(ledger, failed("acme/api"), text("third"), 3);
  round(ledger); evaluate(each, ledger, 4);
  assert.deepEqual(open(ledger).map(request => request.text), ["third"]);
  round(ledger);
  assert.deepEqual([evaluate(each, ledger, 5).status, open(ledger).length, Object.keys(ledger.requests).length], ["waiting", 0, 2]);

  // All of them: under gather the failures that arrived while a round ran are one occurrence carrying each, beside the beat.
  const together = program(`every(1h)->or(ciFailed("acme/api")->gather)->forEach(why => run(@auto, show(why))->wait)`);
  const batch = emptyLedger();
  evaluate(together, batch, 0);
  occur(batch, failed("acme/api"), text("first"), 1);
  evaluate(together, batch, 1);
  occur(batch, failed("acme/api"), text("second"), 2);
  occur(batch, failed("acme/api"), text("third"), 3);
  round(batch); evaluate(together, batch, 4);
  assert.deepEqual(Object.values(batch.requests).map(request => request.text), ["Second([first])", "Second([second, third])"]);
  round(batch);
  // Nothing is left of them: the next round is the beat's.
  assert.equal(evaluate(together, batch, 5).nextDue, HOUR);
  // Two repositories are taken apart: gathering one does not pass over what the other still holds.
  const two = program(`ciFailed("acme/api")->gather->or(ciFailed("acme/web")->gather)->forEach(why => run(@auto, show(why))->wait)`);
  const both = emptyLedger();
  evaluate(two, both, 0);
  occur(both, failed("acme/api"), text("a1"), 1);
  evaluate(two, both, 1);
  occur(both, failed("acme/web"), text("w1"), 2);
  occur(both, failed("acme/api"), text("a2"), 3);
  round(both); evaluate(two, both, 4);
  round(both); evaluate(two, both, 5);
  assert.deepEqual(Object.values(both.requests).map(request => request.text), ["First([a1])", "Second([w1])", "First([a2])"]);
  // gather takes a stream of the host, not one the program composed.
  const composed = emptyLedger();
  assert.match(evaluate(program(`every(1h)->gather->wait`), composed, 0).error ?? "", /gather takes a stream of the host/);
});
