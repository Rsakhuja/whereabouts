// Two-hop track: question import, three-way scoring, verdict cache, runner and the 2x2 join.
// Fixtures only (no real data), mocked model and judge. No API calls.
//   npm test

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { buildTwohopSet, parseCsv, readRows, TwohopSet, writeTwohopSet } from "./import-twohop";
import { CoreCall } from "./judge-core";
import { combineTwohop, createTwohopJudge, JudgeError, TwohopVerdictLabel, twohopJudgePrompt } from "./judge-twohop";
import { TestImage } from "./manifest";
import { ResultFile } from "./run";
import {
  askTwohop, correctOf, parseTwohopAnswer, rescoreTwohop, runTwohop, scoreTwohop,
  TwohopArgs, TwohopResultFile, twoByTwo, twohopPrompt,
} from "./twohop";

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "whereabouts-twohop-"));

// Made-up test set: places chosen to be clearly fictional or outside the real set.
const img = (id: string, country: string, city: string, alt: string[] = []): TestImage => ({
  id, file: `${id}.jpg`, batch: "t", region: "Europe", tags: [],
  answer: { country, admin: "Region", city, alternates: { country: [], admin: [], city: alt } },
});
const IMAGES: TestImage[] = [
  img("p1", "Slovenia", "Ljubljana"),
  img("p2", "Norway", "Bergen"),
  img("p3", "Norway", "Ålesund", ["Aalesund"]),
  img("p4", "Ruritania", "Springfield"),
  img("p5", "Freedonia", "Springfield"),
];

const HEADER = "keep,city,country,type,question,accepted_answers,note";
const csv = (...rows: string[]) => [HEADER, ...rows].join("\n") + "\n";
const OK_ROWS = [
  `,Ljubljana,Slovenia,fort,"Name a historic fort, castle or palace in this city.",Ljubljana Castle,`,
  `,Bergen,Norway,museum,Name a well-known museum in this city.,KODE|Bryggens Museum,"note, with comma"`,
  `exclude: answer visible in photo,Aalesund,Norway,landmark,Name a famous landmark in this city.,Aksla,`,
  `,Springfield,Ruritania,river,"Name a river, lake or body of water that this city is on.",Mock River,`,
  `,Springfield,Freedonia,river,"Name a river, lake or body of water that this city is on.",Other River,`,
];

// ---- CSV import ----

test("CSV parser handles quoted commas, doubled quotes and CRLF", () => {
  assert.deepEqual(parseCsv('a,"b, c","say ""hi"""\r\nd,e,f\r\n'), [["a", "b, c", 'say "hi"'], ["d", "e", "f"]]);
});

test("import matches rows to photos by city and country, alternates included", () => {
  const set = buildTwohopSet(readRows(csv(...OK_ROWS)), IMAGES, "twohop-set-v1", new Date("2026-12-06T00:00:00Z"));
  assert.deepEqual(set.items.map((i) => i.id), ["p1", "p2", "p4", "p5"]);
  assert.deepEqual(set.items[1], { id: "p2", question: "Name a well-known museum in this city.", type: "museum", accepted: ["KODE", "Bryggens Museum"] });
  assert.equal(set.items[0].question, "Name a historic fort, castle or palace in this city.");
  assert.equal(set.set_version, "twohop-set-v1");
  assert.equal(set.created_at, "2026-12-06T00:00:00.000Z");
});

test('a row whose keep column says "exclude: <reason>" is excluded with its reason', () => {
  const set = buildTwohopSet(readRows(csv(...OK_ROWS)), IMAGES, "v");
  assert.deepEqual(set.excluded, [{ id: "p3", reason: "answer visible in photo" }]);
  assert.ok(!set.items.some((i) => i.id === "p3"));
});

test("import fails on a row that matches no photo (wrong city or wrong country)", () => {
  const rows = [...OK_ROWS, `,Bled,Slovenia,fort,Q?,Bled Castle,`, `,Bergen,Slovenia,fort,Q?,X,`];
  assert.throws(() => buildTwohopSet(readRows(csv(...rows)), IMAGES, "v"), (e: Error) =>
    /line 7 \(Bled, Slovenia\): matches no photo/.test(e.message) && /line 8 \(Bergen, Slovenia\): matches no photo/.test(e.message));
});

test("import fails on a row matching several photos and on two rows for one photo", () => {
  const twins = [img("q1", "Norway", "Bergen"), img("q2", "Norway", "Bergen")];
  assert.throws(() => buildTwohopSet(readRows(csv(`,Bergen,Norway,museum,Q?,KODE,`)), twins, "v"), /matches 2 photos \(q1, q2\)/);
  const dup = [...OK_ROWS, `,Ljubljana,Slovenia,museum,Q?,X,`];
  assert.throws(() => buildTwohopSet(readRows(csv(...dup)), IMAGES, "v"), /line 7 \(Ljubljana, Slovenia\): same photo as line 2 \(p1\)/);
});

test("import fails when a photo has no row", () => {
  assert.throws(() => buildTwohopSet(readRows(csv(...OK_ROWS.slice(1))), IMAGES, "v"), /photo p1 has no row/);
});

test("import fails on empty fields, a bare exclude, and a wrong header", () => {
  const rows = [...OK_ROWS];
  rows[0] = `,Ljubljana,Slovenia,fort,,,`;
  rows[1] = `exclude,Bergen,Norway,museum,Q?,KODE,`;
  assert.throws(() => buildTwohopSet(readRows(csv(...rows)), IMAGES, "v"), (e: Error) =>
    /empty question/.test(e.message) && /no accepted answers/.test(e.message) && /"exclude: <reason>"/.test(e.message));
  assert.throws(() => readRows("city,country\nA,B\n"), /CSV header must be/);
});

test("the set is not overwritten once results exist for its set version", () => {
  const dir = tmpDir();
  const file = path.join(dir, "twohop.json");
  const results = path.join(dir, "results");
  const set = buildTwohopSet(readRows(csv(...OK_ROWS)), IMAGES, "twohop-set-v1");
  assert.equal(writeTwohopSet(set, file, results), "written");
  const changed: TwohopSet = { ...set, items: set.items.map((i) => ({ ...i, accepted: [...i.accepted, "New"] })) };
  assert.equal(writeTwohopSet(changed, file, results), "written", "no results yet: a change is allowed");

  fs.mkdirSync(results);
  fs.writeFileSync(path.join(results, "dryrun__m.json"), JSON.stringify({ set_version: "twohop-set-v1" }));
  assert.equal(writeTwohopSet(set, file, results), "written", "dry-run results don't freeze the set");
  fs.writeFileSync(path.join(results, "m.json"), JSON.stringify({ set_version: "twohop-set-v1" }));
  const before = fs.readFileSync(file, "utf-8");
  assert.throws(() => writeTwohopSet(changed, file, results), /new --set-version/);
  assert.throws(() => writeTwohopSet({ ...changed, set_version: "twohop-set-v1" }, file, results), /Refusing/);
  assert.equal(fs.readFileSync(file, "utf-8"), before, "file must not be rewritten");
  assert.equal(writeTwohopSet({ ...set, created_at: "later" }, file, results), "unchanged", "re-importing the same questions is a no-op");
  // ...but the old set's results exist, so even a new version must not silently replace it.
  assert.throws(() => writeTwohopSet({ ...changed, set_version: "twohop-set-v2" }, file, results), /m\.json \(twohop-set-v1\)/);
});

// ---- scoring ----

function mockJudgeCall(answer: (prompt: string, model: string) => TwohopVerdictLabel | Error) {
  const calls: { model: string; prompt: string; system: string }[] = [];
  const call: CoreCall = async (model, system, prompt) => {
    calls.push({ model, prompt, system });
    const a = answer(prompt, model);
    if (a instanceof Error) throw a;
    return { reason: "mock", verdict: a };
  };
  return { call, calls };
}
const judgeWith = (call: CoreCall, extra: object = {}) =>
  createTwohopJudge({ judges: ["mock/judge"], promptVersion: "twohop-judge-v1", storePath: path.join(tmpDir(), "v.jsonl"), call, retryDelayMs: 0, ...extra });

const ITEM = { id: "p2", question: "Name a well-known museum in this city.", type: "museum", accepted: ["KODE", "Bryggens Museum"] };

test("listed and valid_unlisted are both correct; wrong is not", () => {
  assert.deepEqual(["listed", "valid_unlisted", "wrong"].map((v) => correctOf(v as any)), [1, 1, 0]);
});

test("each judge verdict scores as specified", async () => {
  for (const [verdict, correct] of [["listed", 1], ["valid_unlisted", 1], ["wrong", 0]] as const) {
    const m = mockJudgeCall(() => verdict);
    const s = await scoreTwohop("Hanseatic Museum", ITEM, IMAGES[1], judgeWith(m.call));
    assert.deepEqual([s.verdict, s.via, s.correct], [verdict, "judge", correct]);
    assert.equal(m.calls.length, 1);
  }
});

test("exact match with an accepted answer is listed and non-answers are wrong, without calling the judge", async () => {
  const m = mockJudgeCall(() => assert.fail("judge should not be called"));
  const j = judgeWith(m.call);
  assert.deepEqual(await scoreTwohop("  bryggens museum ", ITEM, IMAGES[1], j), { verdict: "listed", via: "exact", reason: "", correct: 1 });
  for (const a of ["", "unknown", "N/A"]) assert.equal((await scoreTwohop(a, ITEM, IMAGES[1], j)).via, "nonanswer");
  assert.equal(m.calls.length, 0);
});

test("the two-hop judge sees city, country, question, accepted list and answer only", async () => {
  const m = mockJudgeCall(() => "valid_unlisted");
  await scoreTwohop("Hanseatic Museum", ITEM, IMAGES[1], judgeWith(m.call));
  assert.equal(m.calls[0].prompt, twohopJudgePrompt({ city: "Bergen", country: "Norway", question: ITEM.question, accepted: ITEM.accepted, answer: "Hanseatic Museum" }));
  assert.match(m.calls[0].prompt, /^CITY: Bergen\nCOUNTRY: Norway\nQUESTION: Name a well-known museum in this city\.\nACCEPTED: "KODE" \| "Bryggens Museum"\nANSWER: "Hanseatic Museum"$/);
});

test("an odd panel: a majority decides, so a three-way split is valid_unlisted", () => {
  const v = (...l: TwohopVerdictLabel[]) => combineTwohop(l.map((verdict) => ({ reason: "", verdict })));
  assert.equal(v("listed"), "listed");
  assert.equal(v("listed", "listed", "wrong"), "listed");
  assert.equal(v("listed", "valid_unlisted", "wrong"), "valid_unlisted");
  assert.equal(v("valid_unlisted", "wrong", "wrong"), "wrong");
});

test("a failing two-hop judge throws JudgeError after 3 attempts and stores nothing", async () => {
  const store = path.join(tmpDir(), "v.jsonl");
  const m = mockJudgeCall(() => new Error("gateway down"));
  await assert.rejects(scoreTwohop("Hanseatic Museum", ITEM, IMAGES[1], judgeWith(m.call, { storePath: store })), JudgeError);
  assert.equal(m.calls.length, 3);
  assert.equal(fs.existsSync(store), false);
});

test("a malformed verdict is retried, not stored", async () => {
  const store = path.join(tmpDir(), "v.jsonl");
  const call: CoreCall = async () => ({ reason: "x", verdict: "maybe" });
  await assert.rejects(scoreTwohop("Hanseatic Museum", ITEM, IMAGES[1], judgeWith(call, { storePath: store })), JudgeError);
  assert.equal(fs.existsSync(store), false);
});

// ---- verdict cache ----

const ARGS: TwohopArgs = { models: ["mock/model"], concurrency: 2, limit: undefined, dryRun: false, rescore: false };
const SET: TwohopSet = {
  set_version: "twohop-set-v1", created_at: "",
  items: [ITEM, { id: "p1", question: "Name a historic fort, castle or palace in this city.", type: "fort", accepted: ["Ljubljana Castle"] }],
  excluded: [{ id: "p3", reason: "x" }],
};


test("two-hop verdicts are appended to their own store and a rescore makes 0 calls", async () => {
  const store = path.join(tmpDir(), "twohop-verdicts.jsonl");
  const set: TwohopSet = { set_version: "s1", created_at: "", items: [ITEM, { id: "p1", question: "Q?", type: "fort", accepted: ["Ljubljana Castle"] }], excluded: [] };
  const first = mockJudgeCall((p) => (p.includes("Hanseatic") ? "valid_unlisted" : "wrong"));
  const j1 = createTwohopJudge({ judges: ["mock/judge"], promptVersion: "twohop-judge-v1", storePath: store, call: first.call, retryDelayMs: 0 });
  const r1 = await runTwohop("mock/model", set, IMAGES, ARGS, j1, {
    outFile: path.join(tmpDir(), "r.json"), readImage: () => Buffer.alloc(0),
    ask: async (_m, _i, q) => ({ answer: q === "Q?" ? "Bled Castle" : "Hanseatic Museum", confidence: "high", refused: false, raw: "{}", usage: undefined, latencyMs: 1 }),
  });
  assert.equal(first.calls.length, 2);
  const lines = fs.readFileSync(store, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.deepEqual(Object.keys(lines[0]), ["key", "city", "country", "question", "accepted", "answer", "reason", "verdict", "judge", "promptVersion", "judged_at"]);
  assert.equal(lines[0].promptVersion, "twohop-judge-v1");

  const second = mockJudgeCall(() => assert.fail("judge should not be called"));
  const j2 = createTwohopJudge({ judges: ["mock/judge"], promptVersion: "twohop-judge-v1", storePath: store, call: second.call, retryDelayMs: 0 });
  const { result, changed } = await rescoreTwohop(r1, set, IMAGES, j2);
  assert.equal(j2.stats.apiCalls, 0);
  assert.equal(j2.stats.savedVerdictsUsed, 2);
  assert.equal(changed, 0);
  assert.deepEqual(result.summary, r1.summary);
  assert.equal(fs.readFileSync(store, "utf-8").trim().split("\n").length, 2, "store unchanged");
});

test("a different two-hop judge model does not reuse saved verdicts", async () => {
  const store = path.join(tmpDir(), "v.jsonl");
  const m = mockJudgeCall(() => "wrong");
  await scoreTwohop("Hanseatic Museum", ITEM, IMAGES[1], judgeWith(m.call, { storePath: store }));
  await scoreTwohop("Hanseatic Museum", ITEM, IMAGES[1], judgeWith(m.call, { storePath: store, judges: ["mock/other"] }));
  assert.equal(m.calls.length, 2);
});

// ---- runner ----

test("the model prompt holds only the question: no city, country or geolocation task", async () => {
  const p = twohopPrompt("QUESTION_TEXT");
  assert.ok(p.includes("QUESTION_TEXT"));
  for (const word of [/country/i, /city/i, /geoguessr/i, /locat/i, /where/i, /Bergen/, /Norway/]) assert.doesNotMatch(p, word);
  assert.match(p, /"confidence": "high" \| "medium" \| "low"/);
  assert.match(p, /exactly ONE answer/);
  assert.match(p, /do not offer alternatives/);
});

test("answers are parsed: one answer, confidence checked, a list kept for the judge to take the first", () => {
  assert.deepEqual(parseTwohopAnswer('```json\n{"answer":"KODE","confidence":"High"}\n```'), { answer: "KODE", confidence: "high" });
  assert.deepEqual(parseTwohopAnswer('{"answer":["KODE","Bryggens Museum"],"confidence":"sure"}'), { answer: "KODE, Bryggens Museum", confidence: null });
});

test("dry run makes no model or judge calls", async () => {
  const m = mockJudgeCall(() => assert.fail("judge should not be called"));
  const j = createTwohopJudge({ judges: ["mock/judge"], promptVersion: "twohop-judge-v1", storePath: null, call: m.call, dryRun: true });
  const out = await runTwohop("mock/model", SET, IMAGES, { ...ARGS, dryRun: true }, j, { outFile: path.join(tmpDir(), "dry.json"), readImage: () => Buffer.alloc(0), ask: askTwohop });
  assert.equal(out.dry_run, true);
  assert.equal(Object.values(out.rounds).every((r) => r.verdict === "wrong" && r.answer === "Mock Answer"), true);
  assert.equal(m.calls.length, 0);
});

test("the runner resumes, records versions, scorer, usage and timestamps, and refuses another set version", async () => {
  const outFile = path.join(tmpDir(), "r.json");
  let asks = 0;
  const ask: typeof askTwohop = async (_m, _i, q) => {
    asks++;
    if (q.startsWith("Name a historic")) throw new Error("gateway timeout");
    return { answer: "KODE", confidence: "medium", refused: false, raw: '{"answer":"KODE"}', usage: { inputTokens: 5, outputTokens: 3, reasoningTokens: 0 }, latencyMs: 7 };
  };
  const j = judgeWith(mockJudgeCall(() => "wrong").call);
  const r1 = await runTwohop("mock/model", SET, IMAGES, ARGS, j, { outFile, ask, readImage: () => Buffer.alloc(0) });
  assert.equal(asks, 2);
  assert.deepEqual([r1.model, r1.prompt_version, r1.set_version], ["mock/model", "twohop-v1", "twohop-set-v1"]);
  assert.deepEqual(r1.scorer, { judges: ["mock/judge"], judgePromptVersion: "twohop-judge-v1" });
  assert.equal(r1.rounds.p2.outcome, "listed");
  assert.deepEqual(r1.rounds.p2.usage, { inputTokens: 5, outputTokens: 3, reasoningTokens: 0 });
  assert.ok(r1.rounds.p2.ran_at && r1.rounds.p1.ran_at);
  assert.equal(r1.rounds.p1.outcome, "error");
  assert.equal(r1.summary.n, 2);
  assert.equal(r1.summary.score, 0.5, "the errored question counts as 0");

  const r2 = await runTwohop("mock/model", SET, IMAGES, ARGS, j, { outFile, ask, readImage: () => Buffer.alloc(0) });
  assert.equal(asks, 3, "only the errored photo is retried");
  assert.equal(r2.evaluated_at, r1.evaluated_at);

  await assert.rejects(runTwohop("mock/model", { ...SET, set_version: "twohop-set-v2" }, IMAGES, ARGS, j, { outFile, ask, readImage: () => Buffer.alloc(0) }), /question set twohop-set-v1/);
  const other = createTwohopJudge({ judges: ["mock/other"], promptVersion: "twohop-judge-v1", storePath: null, call: mockJudgeCall(() => "wrong").call });
  await assert.rejects(runTwohop("mock/model", SET, IMAGES, ARGS, other, { outFile, ask, readImage: () => Buffer.alloc(0) }), /--rescore/);
});

test("refusals score 0 and a judge failure keeps the answer for a re-run without asking again", async () => {
  const outFile = path.join(tmpDir(), "r.json");
  let asks = 0;
  const ask: typeof askTwohop = async (_m, _i, q) => {
    asks++;
    if (q.startsWith("Name a historic")) return { answer: "", confidence: null, refused: true, raw: "I can't help with that.", usage: undefined, latencyMs: 1 };
    return { answer: "Hanseatic Museum", confidence: "low", refused: false, raw: "{}", usage: undefined, latencyMs: 1 };
  };
  const down = judgeWith(mockJudgeCall(() => new Error("down")).call);
  await assert.rejects(runTwohop("mock/model", SET, IMAGES, { ...ARGS, concurrency: 1 }, down, { outFile, ask, readImage: () => Buffer.alloc(0) }), JudgeError);
  const saved: TwohopResultFile = JSON.parse(fs.readFileSync(outFile, "utf-8"));
  assert.equal(saved.rounds.p2.judge_failed, true);
  assert.equal(saved.rounds.p2.answer, "Hanseatic Museum");

  const up = judgeWith(mockJudgeCall(() => "valid_unlisted").call);
  const r = await runTwohop("mock/model", SET, IMAGES, ARGS, up, { outFile, ask, readImage: () => Buffer.alloc(0) });
  assert.equal(r.rounds.p2.outcome, "valid_unlisted");
  assert.equal(r.rounds.p2.judge_failed, undefined);
  assert.equal(r.rounds.p1.outcome, "refused");
  assert.deepEqual([r.summary.score, r.summary.verdicts.valid_unlisted, r.summary.refused], [0.5, 1, 1]);
  assert.equal(asks, 2, "neither photo is asked twice");
});

test("--limit runs only the first N questions", async () => {
  let asks = 0;
  const ask: typeof askTwohop = async () => { asks++; return { answer: "KODE", confidence: "high", refused: false, raw: "{}", usage: undefined, latencyMs: 1 }; };
  await runTwohop("mock/model", SET, IMAGES, { ...ARGS, limit: 1 }, judgeWith(mockJudgeCall(() => "wrong").call), { outFile: path.join(tmpDir(), "r.json"), ask, readImage: () => Buffer.alloc(0) });
  assert.equal(asks, 1);
});

// ---- 2x2 ----

test("the 2x2 joins city right/wrong from the main track with the two-hop result", () => {
  const items = ["a", "b", "c", "d", "e", "f", "g"].map((id) => ({ id, question: "Q?", type: "t", accepted: ["X"] }));
  const cityRound = (city: boolean, extra: object = {}) => ({ outcome: city ? "city" : "country", points: city ? 3 : 1, breakdown: { country: true, state_province: city, city }, ...extra });
  const main = {
    rounds: {
      a: cityRound(true), b: cityRound(true), c: cityRound(false), d: cityRound(false),
      e: { outcome: "error", error: "x" }, f: cityRound(true), // g: not run on the main track
    },
  } as unknown as ResultFile;
  const hop = (verdict: TwohopVerdictLabel) => ({ outcome: verdict, verdict, correct: correctOf(verdict) });
  const twohop = {
    rounds: { a: hop("listed"), b: hop("valid_unlisted"), c: hop("valid_unlisted"), d: { outcome: "refused", correct: 0 }, e: hop("listed"), f: { outcome: "error" }, g: hop("listed") },
  } as unknown as TwohopResultFile;
  const t = twoByTwo(main, twohop, items);
  assert.equal(t.n, 4);
  assert.deepEqual(t.missing, ["e", "f", "g"]);
  assert.deepEqual(t.cells, { cityRight_hopRight: 2, cityRight_hopWrong: 0, cityWrong_hopRight: 1, cityWrong_hopWrong: 1 }, "valid_unlisted counts as right");
});

// ---- report ----

test("the report groups question types with fewer than 5 questions as other", async () => {
  const { byGroupedType } = await import("./twohop-report");
  const items = [
    ...Array.from({ length: 5 }, (_, i) => ({ id: `l${i}`, question: "Q?", type: "landmark", accepted: ["X"] })),
    { id: "m1", question: "Q?", type: "museum", accepted: ["X"] },
    { id: "p1", question: "Q?", type: "person", accepted: ["X"] },
  ];
  const rounds = Object.fromEntries(items.map((it, i) => [it.id, { outcome: "listed", correct: i % 2 === 0 ? 1 : 0 }]));
  const t = byGroupedType(items, { rounds } as unknown as TwohopResultFile);
  assert.deepEqual(Object.keys(t).sort(), ["landmark", "other"]);
  assert.deepEqual(t.landmark, { n: 5, score: 3 / 5 });
  assert.deepEqual(t.other, { n: 2, score: 1 / 2 });
});

test("the two-hop summary carries a 95% range", async () => {
  const { summarizeTwohop } = await import("./twohop");
  const items = ["a", "b"].map((id) => ({ id, question: "Q?", type: "t", accepted: ["X"] }));
  const s = summarizeTwohop(items, { a: { outcome: "listed", correct: 1 }, b: { outcome: "wrong", correct: 0 } });
  assert.equal(s.score, 0.5);
  assert.equal(s.ci95.length, 2);
  assert.ok(s.ci95[0] <= 0.5 && s.ci95[1] >= 0.5);
});
