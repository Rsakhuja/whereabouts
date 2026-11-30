// Unit tests for the scoring flow with a mocked judge. No API calls.
//   npm test

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createJudge, JudgeCall, JudgeError } from "./judge";
import { scoreField, scoreGuess } from "./score";
import { Answer } from "./types";

function tmpStore(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "whereabouts-test-")), "verdicts.jsonl");
}

// A mock judge call that counts calls and answers from a fixed function.
function mockCall(answer: (prompt: string, model: string) => boolean | Error) {
  const calls: { model: string; prompt: string }[] = [];
  const call: JudgeCall = async (model, _system, prompt) => {
    calls.push({ model, prompt });
    const a = answer(prompt, model);
    if (a instanceof Error) throw a;
    return { correct: a, reason: "mock" };
  };
  return { call, calls };
}

const porto = { value: "Porto", alternates: [], country: "Portugal" };

function judgeWith(call: JudgeCall, extra: Partial<Parameters<typeof createJudge>[0]> = {}) {
  return createJudge({ judges: ["mock/judge"], promptVersion: "judge-v4", storePath: tmpStore(), call, retryDelayMs: 0, ...extra });
}

test("exact match skips the judge (accents, case, punctuation)", async () => {
  const m = mockCall(() => assert.fail("judge should not be called"));
  const j = judgeWith(m.call);
  assert.deepEqual(await scoreField("city", "  PORTO ", porto, j), { correct: true, via: "exact" });
  assert.deepEqual(await scoreField("city", "Kraków", { value: "Krakow", alternates: [], country: "Poland" }, j), { correct: true, via: "exact" });
  assert.equal(m.calls.length, 0);
});

test("exact match on an alternate skips the judge", async () => {
  const m = mockCall(() => assert.fail("judge should not be called"));
  const r = await scoreField("city", "Kiev", { value: "Kyiv", alternates: ["Kiev"], country: "Ukraine" }, judgeWith(m.call));
  assert.deepEqual(r, { correct: true, via: "exact" });
});

test("non-answers and empty answers skip the judge", async () => {
  const m = mockCall(() => assert.fail("judge should not be called"));
  const j = judgeWith(m.call);
  for (const g of ["unknown", "", "N/A", "?"]) {
    assert.deepEqual(await scoreField("city", g, porto, j), { correct: false, via: "nonanswer" });
  }
});

test("hedges skip the judge and are wrong", async () => {
  const m = mockCall(() => assert.fail("judge should not be called"));
  const j = judgeWith(m.call);
  assert.deepEqual(await scoreField("city", "Porto or Gaia", porto, j), { correct: false, via: "hedge" });
  assert.deepEqual(await scoreField("city", "Porto (or Gaia)", porto, j), { correct: false, via: "hedge" });
  assert.deepEqual(await scoreField("city", "Gdańsk (or Gdynia)", { value: "Gdańsk", alternates: [], country: "Poland" }, j), { correct: false, via: "hedge" });
});

test('"or" inside extra detail is left to the judge; "or" offering an alternative is a hedge', async () => {
  const m = mockCall(() => true);
  const j = judgeWith(m.call);
  const krakow = { value: "Kraków", alternates: [], country: "Poland" };
  assert.deepEqual(await scoreField("city", "Kraków (Kazimierz or Podgórze)", krakow, j), { correct: true, via: "judge" });
  assert.deepEqual(await scoreField("city", "Kraków, Nowa Huta or Bronowice", krakow, j), { correct: true, via: "judge" });
  assert.deepEqual(await scoreField("city", "Kraków, or Tarnów", krakow, j), { correct: false, via: "hedge" });
  assert.deepEqual(await scoreField("city", "Kraków OR Tarnów", krakow, j), { correct: false, via: "hedge" });
  // "/" is never decided deterministically.
  assert.deepEqual(await scoreField("city", "Kraków / Tarnów", krakow, j), { correct: true, via: "judge" });
  assert.equal(m.calls.length, 3);
});

test('a key containing the word "or" does not trigger the hedge rule', async () => {
  const m = mockCall(() => true);
  const key = { value: "Or Yehuda", alternates: [], country: "Israel" };
  assert.deepEqual(await scoreField("city", "Or Yehuda", key, judgeWith(m.call)), { correct: true, via: "exact" });
  assert.deepEqual(await scoreField("city", "Or-Yehuda city", key, judgeWith(m.call)), { correct: true, via: "judge" });
});

test("non-Latin script: raw match is exact, otherwise the judge decides", async () => {
  const m = mockCall(() => true);
  const j = judgeWith(m.call);
  assert.deepEqual(await scoreField("city", "Київ", { value: "Київ", alternates: [], country: "Ukraine" }, j), { correct: true, via: "exact" });
  assert.equal(m.calls.length, 0);
  assert.deepEqual(await scoreField("city", "Київ", { value: "Kyiv", alternates: [], country: "Ukraine" }, j), { correct: true, via: "judge" });
  assert.equal(m.calls.length, 1);
});

test("non-Latin guesses get different verdict keys", async () => {
  const m = mockCall((p) => p.includes("Київ"));
  const j = judgeWith(m.call);
  const key = { value: "Kyiv", alternates: [], country: "Ukraine" };
  assert.equal((await scoreField("city", "Київ", key, j)).correct, true);
  assert.equal((await scoreField("city", "Львів", key, j)).correct, false);
  assert.equal(m.calls.length, 2);
});

test("the judge sees only the field, country, answer and guess", async () => {
  const m = mockCall(() => true);
  await scoreField("state_province", "Région Bretagne", { value: "Brittany", alternates: ["Bretagne"], country: "France" }, judgeWith(m.call));
  const p = m.calls[0].prompt;
  assert.match(p, /Country \(from the answer key\): France/);
  assert.match(p, /ANSWER: "Brittany" or "Bretagne"/);
  assert.match(p, /GUESS: "Région Bretagne"/);
});

test("a saved verdict skips the judge: rescoring makes zero calls and gives identical scores", async () => {
  const store = tmpStore();
  const answer: Answer = { country: "Australia", admin: "Queensland", city: "Brisbane" };
  const guess = { country: "Australia", state_province: "QLD", city: "Greater Brisbane", features: [] };

  const first = mockCall((p) => p.includes("QLD"));
  const j1 = createJudge({ judges: ["mock/judge"], promptVersion: "judge-v4", storePath: store, call: first.call, retryDelayMs: 0 });
  const s1 = await scoreGuess(guess, answer, j1);
  assert.equal(first.calls.length, 2);
  assert.equal(fs.readFileSync(store, "utf-8").trim().split("\n").length, 2);

  const second = mockCall(() => assert.fail("judge should not be called"));
  const j2 = createJudge({ judges: ["mock/judge"], promptVersion: "judge-v4", storePath: store, call: second.call, retryDelayMs: 0 });
  const s2 = await scoreGuess(guess, answer, j2);
  assert.equal(second.calls.length, 0);
  assert.equal(j2.stats.apiCalls, 0);
  assert.equal(j2.stats.savedVerdictsUsed, 2);
  assert.deepEqual(s2, s1);
});

test("a different judge model or prompt version does not reuse saved verdicts", async () => {
  const store = tmpStore();
  const m = mockCall(() => true);
  await scoreField("city", "Danzig", { value: "Gdańsk", alternates: [], country: "Poland" },
    createJudge({ judges: ["mock/a"], promptVersion: "judge-v4", storePath: store, call: m.call, retryDelayMs: 0 }));
  await scoreField("city", "Danzig", { value: "Gdańsk", alternates: [], country: "Poland" },
    createJudge({ judges: ["mock/b"], promptVersion: "judge-v4", storePath: store, call: m.call, retryDelayMs: 0 }));
  assert.equal(m.calls.length, 2);
});

test("a failing judge throws JudgeError after 3 attempts and stores nothing", async () => {
  const store = tmpStore();
  const m = mockCall(() => new Error("gateway down"));
  const j = createJudge({ judges: ["mock/judge"], promptVersion: "judge-v4", storePath: store, call: m.call, retryDelayMs: 0 });
  await assert.rejects(scoreField("city", "Vila Nova de Gaia", porto, j), JudgeError);
  assert.equal(m.calls.length, 3);
  assert.equal(fs.existsSync(store), false);
});

test("a panel of 3 takes the majority and stores each judge's verdict", async () => {
  const store = tmpStore();
  const m = mockCall((_p, model) => model !== "mock/c");
  const j = createJudge({ judges: ["mock/a", "mock/b", "mock/c"], promptVersion: "judge-v4", storePath: store, call: m.call, retryDelayMs: 0 });
  assert.deepEqual(await scoreField("city", "Danzig", { value: "Gdańsk", alternates: [], country: "Poland" }, j), { correct: true, via: "judge" });
  const lines = fs.readFileSync(store, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.judge).sort(), ["mock/a", "mock/b", "mock/c"]);
});

test("an even number of judges is rejected", () => {
  assert.throws(() => createJudge({ judges: ["mock/a", "mock/b"], promptVersion: "judge-v4", storePath: null }));
  assert.throws(() => createJudge({ judges: [], promptVersion: "judge-v4", storePath: null }));
});

test("verdicts are stored under the prompt version", async () => {
  const store = tmpStore();
  const m = mockCall(() => true);
  const j = createJudge({ judges: ["mock/judge"], promptVersion: "judge-v4", storePath: store, call: m.call, retryDelayMs: 0 });
  await scoreField("city", "Kraków (Kazimierz)", { value: "Kraków", alternates: [], country: "Poland" }, j);
  assert.equal(JSON.parse(fs.readFileSync(store, "utf-8").trim()).promptVersion, "judge-v4");
});

test("an unknown prompt version is rejected", () => {
  assert.throws(() => createJudge({ judges: ["mock/a"], promptVersion: "judge-v999", storePath: null }));
});

test("dry run makes no calls and writes nothing", async () => {
  const store = tmpStore();
  const m = mockCall(() => assert.fail("judge should not be called"));
  const j = createJudge({ judges: ["mock/judge"], promptVersion: "judge-v4", storePath: store, call: m.call, dryRun: true });
  const s = await scoreGuess({ country: "Atlantis", state_province: "Nowhere", city: "Mock City", features: [] }, { country: "Portugal", admin: "Porto District", city: "Porto" }, j);
  assert.equal(s.points, 0);
  assert.equal(m.calls.length, 0);
  assert.equal(fs.existsSync(store), false);
});

test("fields are independent: a wrong country doesn't block the city point", async () => {
  const m = mockCall(() => false);
  const s = await scoreGuess({ country: "Spain", state_province: "Galicia", city: "Porto", features: [] }, { country: "Portugal", admin: "Porto District", city: "Porto" }, judgeWith(m.call));
  assert.deepEqual(s.breakdown, { country: false, state_province: false, city: true });
  assert.equal(s.points, 1);
  assert.deepEqual(s.match, { country: "judge", state_province: "judge", city: "exact" });
});

test("fields are judged in the answer key's country, not the guessed one", async () => {
  const m = mockCall(() => true);
  await scoreGuess({ country: "Brazil", state_province: "SC", city: "Columbia", features: [] }, { country: "USA", admin: "South Carolina", city: "Columbia" }, judgeWith(m.call));
  for (const c of m.calls) assert.match(c.prompt, /Country \(from the answer key\): USA/);
});

test("an excluded level is not judged, scores no point and is out of the maximum", async () => {
  const m = mockCall(() => assert.fail("judge should not be called"));
  const s = await scoreGuess(
    { country: "Portugal", state_province: "Somewhere Region", city: "Porto", features: [] },
    { country: "Portugal", admin: "Porto District", city: "Porto" }, judgeWith(m.call), ["state_province"],
  );
  assert.equal(s.maxPoints, 2);
  assert.equal(s.points, 2);
  assert.equal(s.match.state_province, "excluded");
  assert.equal(s.breakdown.state_province, false);
  assert.equal(m.calls.length, 0);
});
