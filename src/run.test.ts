// Tests that bench never mixes answers scored by different scorers in one results file.
// Mocked model and judge, temporary results file. No API calls.
//   npm test

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createJudge, JudgeCall } from "./judge";
import { TestImage } from "./manifest";
import { PROMPT_VERSION } from "./models";
import { BenchArgs, ResultFile, runModel, Scorer } from "./run";

const MODEL = "mock/model";
const images: TestImage[] = [
  { id: "t_1", file: "t_1.jpg", batch: "t", region: "Europe", answer: { country: "Portugal", admin: "Porto District", city: "Porto" }, tags: [] },
];
const args: BenchArgs = { models: [MODEL], reasoning: "off", concurrency: 1, limit: undefined, fresh: false, dryRun: false };
const dataset = { name: "Test", version: "v" };

const failCall: JudgeCall = async () => assert.fail("judge should not be called");
const judge = () => createJudge({ judges: ["mock/judge"], promptVersion: "judge-v4", storePath: null, call: failCall });
const current: Scorer = { judges: ["mock/judge"], judgePromptVersion: "judge-v4" };

// A results file that has already answered every photo, stamped with `scorer`.
function resultsFile(scorer: Scorer | undefined): string {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "whereabouts-run-")), "results.json");
  const r: Partial<ResultFile> = {
    model: MODEL, reasoning: "off", prompt_version: PROMPT_VERSION, dataset: { ...dataset, images: 1 },
    evaluated_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z", dry_run: false,
    ...(scorer ? { scorer } : {}),
    rounds: {
      t_1: {
        outcome: "city", points: 3, guess: { country: "Portugal", state_province: "Porto District", city: "Porto", features: [] },
        breakdown: { country: true, state_province: true, city: true },
      },
    },
  };
  fs.writeFileSync(file, JSON.stringify(r));
  return file;
}

function countingAsk() {
  let calls = 0;
  const ask = (async () => {
    calls++;
    throw new Error("model should not be called");
  }) as any;
  return { ask, calls: () => calls };
}

test("bench refuses a results file stamped with a different judge, before calling the model", async () => {
  const file = resultsFile({ judges: ["other/judge"], judgePromptVersion: "judge-v4" });
  const before = fs.readFileSync(file, "utf-8");
  const m = countingAsk();
  await assert.rejects(runModel(MODEL, images, args, dataset, judge(), { outFile: file, ask: m.ask }), /npm run rescore/);
  assert.equal(m.calls(), 0);
  assert.equal(fs.readFileSync(file, "utf-8"), before, "results file must not be rewritten");
});

test("bench refuses a results file stamped with a different judge prompt version", async () => {
  const file = resultsFile({ judges: ["mock/judge"], judgePromptVersion: "judge-v3" });
  await assert.rejects(runModel(MODEL, images, args, dataset, judge(), { outFile: file, ask: countingAsk().ask }), /npm run rescore/);
});

test("bench refuses a results file from the old ontology scorer (no scorer block)", async () => {
  const file = resultsFile(undefined);
  await assert.rejects(runModel(MODEL, images, args, dataset, judge(), { outFile: file, ask: countingAsk().ask }), /old ontology scorer/);
});

test("bench accepts a results file stamped with the current scorer", async () => {
  const file = resultsFile(current);
  const m = countingAsk();
  await runModel(MODEL, images, args, dataset, judge(), { outFile: file, ask: m.ask });
  assert.equal(m.calls(), 0, "every photo was already answered");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf-8")).scorer, current);
});

test("a dry run is not blocked by a different scorer", async () => {
  const file = resultsFile({ judges: ["other/judge"], judgePromptVersion: "judge-v1" });
  await runModel(MODEL, images, { ...args, dryRun: true }, dataset, judge(), { outFile: file, ask: countingAsk().ask });
});

test("summaries use each photo's own maximum when a level is excluded", async () => {
  const { summarize, outcomeOf } = await import("./run");
  const imgs: TestImage[] = [
    { id: "a", file: "a.jpg", batch: "t", region: "Europe", answer: { country: "X", admin: "Y", city: "Z" }, tags: [] },
    { id: "b", file: "b.jpg", batch: "t", region: "Europe", answer: { country: "X", admin: "Y", city: "Z" }, tags: [], excluded: ["state_province"] },
  ];
  const full = { country: true, state_province: true, city: true };
  const s = summarize(imgs, {
    a: { outcome: "city", points: 3, breakdown: full },
    b: { outcome: outcomeOf({ country: true, state_province: false, city: true }, 2, 2, ["state_province"]), points: 2, breakdown: { ...full, state_province: false } },
  });
  assert.equal(s.maxPoints, 5);
  assert.equal(s.pct, 1);
  assert.equal(s.admin, 1, "state accuracy only counts photos whose state is scored");
  assert.equal(s.byRegion.Europe.pct, 1);
  assert.equal(s.outcomes.city, 2, "full marks on an excluded-state photo is a full answer");
  assert.equal(outcomeOf({ country: true, state_province: false, city: false }, 1, 2, ["state_province"]), "state");
});
