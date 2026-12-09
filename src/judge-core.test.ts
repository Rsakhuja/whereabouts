// Guards the move of the generic judge code into src/judge-core.ts. Saved verdicts are looked
// up by verdictKey, so if a key changed, every saved verdict would be missed and re-judged
// (costing money and possibly changing published scores). No API calls.
//   npm test

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createJudge, JudgeInput, verdictKey } from "./judge";

// Expected keys were computed with src/judge.ts as it was before judge-core.ts existed (commit aca5dd8).
const GOLDEN: [JudgeInput, string, string, string][] = [
  [{ field: "city", country: "Portugal", value: "Porto", alternates: [], guess: "Vila Nova de Gaia" },
    "anthropic/claude-haiku-5.5", "judge-v4", "fcaa4e7fd02ebfd7a0133ee60a9151ed2339c273fc994d4b7de41afde18062ab"],
  [{ field: "state_province", country: "France", value: "Brittany", alternates: ["Bretagne", "BZH"], guess: "Région Bretagne" },
    "anthropic/claude-haiku-5.5", "judge-v4", "187a049d0cbdae49cbd5d064132da862bc485958be57b1a935d7e83f5fbb1188"],
  [{ field: "city", country: "Ukraine", value: "Kyiv", alternates: ["Kiev"], guess: "Київ" },
    "mock/judge", "judge-v4", "3dc1e7f1f00bca6b30218ec3b1d019dd3ddfc86fa178af371fc07ec7f8676dbb"],
  [{ field: "country", country: "USA", value: "United States", alternates: ["USA", "America"], guess: "  U.S.A. " },
    "anthropic/claude-haiku-5.5", "judge-v3", "b52bb36de74b35b90a9eb6ab980c3ab82715f9f4e797a572f8277bbd6d8459aa"],
];

test("verdictKey output is byte-identical to the pre-refactor keys", () => {
  for (const [input, model, version, expected] of GOLDEN) assert.equal(verdictKey(input, model, version), expected);
});

test("main judge stores lines with the same fields in the same order as before", async () => {
  const store = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "whereabouts-core-")), "verdicts.jsonl");
  const j = createJudge({ judges: ["mock/judge"], promptVersion: "judge-v4", storePath: store, retryDelayMs: 0, call: async () => ({ correct: true, reason: "r" }) });
  const input = GOLDEN[0][0];
  await j.judgeField(input);
  const rec = JSON.parse(fs.readFileSync(store, "utf-8").trim());
  assert.deepEqual(Object.keys(rec), ["key", "field", "country", "value", "alternates", "guess", "correct", "reason", "judge", "promptVersion", "judged_at"]);
  assert.equal(rec.key, verdictKey(input, "mock/judge", "judge-v4"));
});

test("a reply without a reason is still accepted, as before (reason becomes empty)", async () => {
  const j = createJudge({ judges: ["mock/judge"], promptVersion: "judge-v4", storePath: null, retryDelayMs: 0, call: async () => ({ correct: false }) as any });
  assert.deepEqual(await j.judgeField(GOLDEN[0][0]), { correct: false, reason: "" });
});
