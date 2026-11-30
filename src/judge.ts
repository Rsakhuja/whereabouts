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
// The judge sees text only: the field, the answer key's country, the answer (plus alternates)
// and the guess. Never the photo, which model guessed, or its clues.

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { generateObject } from "ai";
import { z } from "zod";
import { ROOT } from "./manifest";
import { providerOptions } from "./models";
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

export class JudgeError extends Error {}

// The reason comes before the verdict, so the model reasons before deciding (judge-v1 asked
// for the verdict first and once wrote "arguably correct" while returning false).
const SCHEMAS: Record<string, z.ZodType<Verdict>> = {
  "judge-v4": z.object({ reason: z.string(), correct: z.boolean() }),
};

export const gatewayCall: JudgeCall = async (model, system, prompt, promptVersion) => {
  const schema = SCHEMAS[promptVersion];
  if (!schema) throw new Error(`No output schema for judge prompt version "${promptVersion}"`);
  const { object } = await generateObject({
    model,
    schema,
    system,
    prompt,
    // No temperature: Haiku 5.5 doesn't support it (the gateway ignores it with a warning).
    // Repeatability comes from the saved verdicts instead.
    maxOutputTokens: 300,
    providerOptions: providerOptions(model, "off") as any,
    abortSignal: AbortSignal.timeout(60_000),
  });
  return object;
};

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

  const storePath = opts.storePath === undefined ? VERDICTS_PATH : opts.storePath;
  const call = opts.call ?? gatewayCall;
  const retryDelayMs = opts.retryDelayMs ?? 3000;
  const stats = { apiCalls: 0, savedVerdictsUsed: 0 };

  const saved = new Map<string, Verdict>();
  if (storePath && fs.existsSync(storePath)) {
    const lines = fs.readFileSync(storePath, "utf-8").split("\n");
    lines.forEach((line, i) => {
      if (!line.trim()) return;
      let rec: any;
      try {
        rec = JSON.parse(line);
      } catch {
        throw new Error(`${path.relative(process.cwd(), storePath)} line ${i + 1} is not valid JSON. Fix it by hand; never delete the file.`);
      }
      saved.set(rec.key, { correct: rec.correct, reason: rec.reason });
    });
  }

  // Concurrency limit across all judge calls in this process.
  let active = 0;
  const waiting: (() => void)[] = [];
  const limit = Math.max(1, opts.concurrency ?? 4);
  async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (active >= limit) await new Promise<void>((r) => waiting.push(r));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      waiting.shift()?.();
    }
  }

  const inFlight = new Map<string, Promise<Verdict>>();

  async function callWithRetry(model: string, input: JudgeInput): Promise<Verdict> {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        stats.apiCalls++;
        const v = await withSlot(() => call(model, system, judgePrompt(input), promptVersion));
        if (typeof v?.correct !== "boolean") throw new Error("judge returned no boolean verdict");
        return { correct: v.correct, reason: String(v.reason ?? "") };
      } catch (err) {
        lastErr = err;
        if (attempt < 2) await new Promise((r) => setTimeout(r, retryDelayMs * (attempt + 1)));
      }
    }
    throw new JudgeError(`Judge ${model} failed after 3 attempts on a ${input.field} field: ${String((lastErr as any)?.message ?? lastErr)}`);
  }

  async function oneJudge(model: string, input: JudgeInput): Promise<Verdict> {
    const key = verdictKey(input, model, promptVersion);
    const have = saved.get(key);
    if (have) {
      stats.savedVerdictsUsed++;
      return have;
    }
    const pending = inFlight.get(key);
    if (pending) return pending;
    const p = (async () => {
      const v = await callWithRetry(model, input);
      saved.set(key, v);
      if (storePath) {
        fs.mkdirSync(path.dirname(storePath), { recursive: true });
        const rec = { key, ...input, correct: v.correct, reason: v.reason, judge: model, promptVersion, judged_at: new Date().toISOString() };
        fs.appendFileSync(storePath, JSON.stringify(rec) + "\n");
      }
      return v;
    })();
    inFlight.set(key, p);
    try {
      return await p;
    } finally {
      inFlight.delete(key);
    }
  }

  async function judgeField(input: JudgeInput): Promise<Verdict> {
    if (opts.dryRun) return { correct: false, reason: "dry run: judge not called" };
    const verdicts = await Promise.all(judges.map((m) => oneJudge(m, input)));
    const yes = verdicts.filter((v) => v.correct).length;
    const correct = yes * 2 > verdicts.length;
    const reason = verdicts.length === 1 ? verdicts[0].reason : `${yes}/${verdicts.length} judges said correct`;
    return { correct, reason };
  }

  return { judgeField, stats, judges, promptVersion };
}
