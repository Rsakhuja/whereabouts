// LLM judge: decides whether a guessed place name refers to the same place as the answer key.
//
// verdicts/judge-verdicts.jsonl is the PERMANENT RECORD of every grading decision.
// NEVER delete or clear it. Re-judging the same answer can give a different verdict and change
// published scores. New verdicts are only ever appended. The one exception: when a prompt
// version is retired, its verdicts are MOVED (never deleted) to verdicts/archive/. The file
// holds model guesses and answer keys, so it is private (gitignored) like data/ and results/.
//
// Every scoring path looks a verdict up here first and only calls the judge when there is
// none for that (answer, guess, field, country, judge model, prompt version).
//
// The generic machinery (cache, append-only store, majority vote, retries, concurrency,
// in-flight dedupe) is in src/judge-core.ts.
//
// The judge sees text only: the field, the answer key's country, the answer (plus alternates)
// and the guess. Never the photo, which model guessed, or its clues.

import * as crypto from "crypto";
import * as path from "path";
import { z } from "zod";
import { createJudgeCore, gatewayCallFor, JudgeError, majority } from "./judge-core";
import { ROOT } from "./manifest";
import { keyForm } from "./normalize";
import { Field } from "./types";

export const VERDICTS_PATH = path.join(ROOT, "verdicts", "judge-verdicts.jsonl");

// Earlier prompt versions (judge-v1 to judge-v3) are in git history; their verdicts are in
// verdicts/archive/judge-v1-v3.jsonl. Never reuse a retired version string for new text.
// judge-v4. Examples are made up or out of the test set, so they don't prime the judge on
// real answers. Rule 9 lets a state named after its main city be guessed by the bare name.
const RULES_V4 = `You are grading a geography quiz. Decide whether the GUESS names the same place as the ANSWER for the given level.

Rules:
1. Alternate names, abbreviations, local-language names, transliterations and spelling variants count as correct (e.g. "DKI Jakarta" = "Jakarta", "VIC" = "Victoria", "Bombay" = "Mumbai").
2. A different place is wrong, even if it is nearby or similar.
3. A larger or smaller administrative unit is wrong (a state given as the city, a district given as the city, "Almaty Region" for the city of Almaty).
4. A metro area counts as its main city only if the answer names that city.
5. Read the guess in the context of the answer's country (so "WA" is Washington in the USA, but Western Australia in Australia).
6. The FIRST place named in the guess is the answer being graded. Extra detail about it, in brackets or after a comma, is ignored, even if that detail itself lists several options: "Lyon (Croix-Rousse)" is the city Lyon; "Porto (Ribeira / Foz)" is the city Porto; "Tokyo, Japan" is the city Tokyo. So "Suginami-ku, Tokyo" is graded as Suginami-ku, a ward, which is not the city Tokyo.
7. The exception: a guess that offers an ALTERNATIVE TO THE PLACE BEING GRADED is a hedge and is wrong. That is "or", "/", "maybe" or "possibly" between two candidate answers, or a second place of the same level: "Porto (or Braga)", "Lyon / Grenoble", "Normandy, Brittany". A "/" or "or" inside extra detail about the first place (rule 6) is not a hedge.
8. Empty or "unknown" answers are wrong.
9. State level only: a bare name counts as the state if the state is named after its main city and that city is inside it ("Kyoto" for Kyoto Prefecture, "Fukuoka" for Fukuoka Prefecture, "Hamburg" for the state of Hamburg). It does not apply when the city is a separate unit or isn't in that state ("Kyiv" for Kyiv Oblast and "Sofia" for Sofia Province are wrong: those cities are separate units outside them).

Write "reason" first, as one or two short sentences, then set "correct" so it agrees with the reason.`;

// Prompt text (and output schema) are keyed by version so they can never change under an
// existing version string. To change the prompt, add a new version here and point the config at it.
export const JUDGE_PROMPTS: Record<string, string> = { "judge-v4": RULES_V4 };

const FIELD_LABEL: Record<Field, string> = {
  country: "country",
  state_province: "first-level administrative division (state / province / region)",
  city: "city, town or village",
};

export interface JudgeInput {
  field: Field;
  country: string; // the answer key's country: context for reading the guess
  value: string; // the answer key's value for this field
  alternates: string[];
  guess: string;
}

export interface Verdict {
  correct: boolean;
  reason: string;
}

export type JudgeCall = (model: string, system: string, prompt: string, promptVersion: string) => Promise<Verdict>;

export { JudgeError };

// The reason comes before the verdict, so the model reasons before deciding (judge-v1 asked
// for the verdict first and once wrote "arguably correct" while returning false).
const SCHEMAS: Record<string, z.ZodType<Verdict>> = {
  "judge-v4": z.object({ reason: z.string(), correct: z.boolean() }),
};

export const gatewayCall: JudgeCall = gatewayCallFor(SCHEMAS) as JudgeCall;

// What a returned verdict must look like: a boolean "correct"; a missing reason becomes "".
const RETURNED = z.preprocess(
  (v: any) => ({ ...v, reason: String(v?.reason ?? "") }),
  z.object({ correct: z.boolean(), reason: z.string() }),
) as unknown as z.ZodType<Verdict>;

export function judgePrompt(input: JudgeInput): string {
  const answers = [input.value, ...input.alternates].map((a) => `"${a}"`).join(" or ");
  return [
    `Level: ${FIELD_LABEL[input.field]}`,
    `Country (from the answer key): ${input.country}`,
    `ANSWER: ${answers}`,
    `GUESS: "${input.guess}"`,
  ].join("\n");
}

export function verdictKey(input: JudgeInput, model: string, promptVersion: string): string {
  const answer = [keyForm(input.value), ...input.alternates.map(keyForm).sort()].join(" | ");
  return crypto
    .createHash("sha256")
    .update(JSON.stringify([answer, keyForm(input.guess), input.field, keyForm(input.country), model, promptVersion]))
    .digest("hex");
}

export interface JudgeOptions {
  judges: string[];
  promptVersion: string;
  concurrency?: number;
  storePath?: string | null; // null: don't read or write a verdicts file (live tests)
  call?: JudgeCall;
  retryDelayMs?: number;
  dryRun?: boolean;
}

export interface Judge {
  judgeField(input: JudgeInput): Promise<Verdict>;
  stats: { apiCalls: number; savedVerdictsUsed: number };
  judges: string[];
  promptVersion: string;
}

export function createJudge(opts: JudgeOptions): Judge {
  const { judges, promptVersion } = opts;
  if (!judges.length || judges.length % 2 === 0) {
    throw new Error(`scoring.judges must list an odd number of judge models (got ${judges.length}), so a majority always exists.`);
  }
  const system = JUDGE_PROMPTS[promptVersion];
  if (!system) throw new Error(`Unknown judge prompt version "${promptVersion}". Known: ${Object.keys(JUDGE_PROMPTS).join(", ")}`);

  const core = createJudgeCore<JudgeInput, Verdict>({
    judges,
    promptVersion,
    system,
    buildPrompt: judgePrompt,
    schema: RETURNED,
    fields: ["correct", "reason"],
    verdictKey,
    storePath: opts.storePath === undefined ? VERDICTS_PATH : opts.storePath,
    call: opts.call ?? gatewayCall,
    describe: (input) => `a ${input.field} field`,
    configName: "scoring.judges",
    concurrency: opts.concurrency,
    retryDelayMs: opts.retryDelayMs,
  });

  async function judgeField(input: JudgeInput): Promise<Verdict> {
    if (opts.dryRun) return { correct: false, reason: "dry run: judge not called" };
    const verdicts = await core.judgeAll(input);
    const yes = verdicts.filter((v) => v.correct).length;
    const correct = majority(verdicts, (v) => v.correct);
    const reason = verdicts.length === 1 ? verdicts[0].reason : `${yes}/${verdicts.length} judges said correct`;
    return { correct, reason };
  }

  return { judgeField, stats: core.stats, judges, promptVersion };
}
