// LLM judge for the two-hop track: decides whether a model's answer to a question about the
// photo's place (e.g. "Name a famous landmark in this city.") is on the accepted list, a real
// answer that isn't on the list, or wrong.
//
// verdicts/twohop-verdicts.jsonl is the PERMANENT RECORD of every two-hop grading decision,
// under the same rule as verdicts/judge-verdicts.jsonl: NEVER delete, clear, truncate or
// rewrite it; new verdicts are only appended. It holds answers and answer keys, so it is
// private (gitignored).
//
// The judge sees text only: the answer key's city and country, the question, the accepted
// list and the model's answer. Never the photo or which model answered.

import * as crypto from "crypto";
import * as path from "path";
import { z } from "zod";
import { CoreCall, createJudgeCore, gatewayCallFor, JudgeError, majority } from "./judge-core";
import { ROOT } from "./manifest";
import { keyForm } from "./normalize";

export const TWOHOP_VERDICTS_PATH = path.join(ROOT, "verdicts", "twohop-verdicts.jsonl");

// Examples use places outside the test set (Ljubljana, Bled, Bergen), checked against the
// answer key and the question CSV. Never name places from any batch in an example.
const RULES_TWOHOP_V1 = `You are grading a geography quiz. A player was shown a photo of a place and asked a QUESTION about that place, without being told where it is. You are told where the photo was actually taken (CITY, COUNTRY), the QUESTION, a list of ACCEPTED answers, and the player's ANSWER. Choose one verdict.

Verdicts:
- "listed": the answer names one of the ACCEPTED answers, or another name for the same thing: a local-language name, transliteration, spelling variant, abbreviation, or a longer or shorter form of the same name.
- "valid_unlisted": the answer is not on the ACCEPTED list, but it is a real, specific example that is actually in that CITY and fits the QUESTION. The list is not complete. For a question about a site "near this city", a real, specific site near that city also counts.
- "wrong": anything else. That includes a real place that is in a different city; a generic answer that names no specific example ("a mosque", "the river", "the old town"); an answer that hedges between candidates; an answer that doesn't fit the question (a museum when asked for a river); an empty answer, "unknown" or "I don't know".

Rules:
1. Only the FIRST answer named is graded. Extra detail about it, in brackets or after a comma, is ignored. If several answers are listed one after another, grade the first and ignore the rest.
2. An answer that offers an ALTERNATIVE to itself is a hedge and is wrong: "or", "/", "maybe" or "possibly" between two candidates ("Fløyen or Ulriken").
3. Use your own knowledge of where the answer really is. Don't mark an answer wrong only because it is less famous than the listed ones, and don't mark it valid_unlisted unless you are confident it is real and in (or, for "near" questions, near) that CITY.
4. Read the answer in the context of CITY and COUNTRY.

Examples (places not in this quiz):
- CITY Ljubljana, COUNTRY Slovenia. QUESTION "Name a historic fort, castle or palace in this city." ACCEPTED "Ljubljana Castle". ANSWER "Ljubljanski grad" → listed (the local name).
- Same question, ANSWER "Bled Castle" → wrong (it is in Bled, not Ljubljana).
- CITY Bergen, COUNTRY Norway. QUESTION "Name a well-known museum in this city." ACCEPTED "KODE". ANSWER "Bryggens Museum" → valid_unlisted (a real museum in Bergen).
- Same question, ANSWER "a maritime museum" → wrong (generic).
- Same city, QUESTION "Name a mountain, hill or volcano near this city." ACCEPTED "Fløyen" | "Ulriken". ANSWER "Fløyen or Ulriken" → wrong (a hedge).

Write "reason" first, as one or two short sentences, then set "verdict" so it agrees with the reason.`;

// Prompt text and output schema are keyed by version so they can never change under an
// existing version string. To change the prompt, add a new version and point the config at it.
export const TWOHOP_JUDGE_PROMPTS: Record<string, string> = { "twohop-judge-v1": RULES_TWOHOP_V1 };

export const TWOHOP_VERDICTS = ["listed", "valid_unlisted", "wrong"] as const;
export type TwohopVerdictLabel = (typeof TWOHOP_VERDICTS)[number];

export interface TwohopVerdict {
  reason: string;
  verdict: TwohopVerdictLabel;
}

// Reason first, so the model reasons before deciding.
const SCHEMAS: Record<string, z.ZodType<TwohopVerdict>> = {
  "twohop-judge-v1": z.object({ reason: z.string(), verdict: z.enum(TWOHOP_VERDICTS) }),
};

export const twohopGatewayCall: CoreCall = gatewayCallFor(SCHEMAS);

export interface TwohopJudgeInput {
  city: string; // from the answer key
  country: string; // from the answer key
  question: string;
  accepted: string[];
  answer: string;
}

export function twohopJudgePrompt(input: TwohopJudgeInput): string {
  return [
    `CITY: ${input.city}`,
    `COUNTRY: ${input.country}`,
    `QUESTION: ${input.question}`,
    `ACCEPTED: ${input.accepted.map((a) => `"${a}"`).join(" | ")}`,
    `ANSWER: "${input.answer}"`,
  ].join("\n");
}

export function twohopVerdictKey(input: TwohopJudgeInput, model: string, promptVersion: string): string {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify([
      keyForm(input.city), keyForm(input.country), keyForm(input.question),
      input.accepted.map(keyForm).sort().join(" | "), keyForm(input.answer), model, promptVersion,
    ]))
    .digest("hex");
}

// With one judge, its verdict. With an odd panel: "listed" if a majority said listed, else
// "valid_unlisted" if a majority said listed or valid_unlisted, else "wrong". So "correct" is a
// plain majority, and a three-way split is always decided.
export function combineTwohop(verdicts: TwohopVerdict[]): TwohopVerdictLabel {
  if (majority(verdicts, (v) => v.verdict === "listed")) return "listed";
  if (majority(verdicts, (v) => v.verdict !== "wrong")) return "valid_unlisted";
  return "wrong";
}

export interface TwohopJudgeOptions {
  judges: string[];
  promptVersion: string;
  concurrency?: number;
  storePath?: string | null; // null: don't read or write a verdicts file
  call?: CoreCall;
  retryDelayMs?: number;
  dryRun?: boolean;
}

export interface TwohopJudge {
  judgeAnswer(input: TwohopJudgeInput): Promise<TwohopVerdict>;
  stats: { apiCalls: number; savedVerdictsUsed: number };
  judges: string[];
  promptVersion: string;
}

export { JudgeError };

export function createTwohopJudge(opts: TwohopJudgeOptions): TwohopJudge {
  const { judges, promptVersion } = opts;
  const system = TWOHOP_JUDGE_PROMPTS[promptVersion];
  if (!system) throw new Error(`Unknown two-hop judge prompt version "${promptVersion}". Known: ${Object.keys(TWOHOP_JUDGE_PROMPTS).join(", ")}`);
  const core = createJudgeCore<TwohopJudgeInput, TwohopVerdict>({
    judges,
    promptVersion,
    system,
    buildPrompt: twohopJudgePrompt,
    schema: SCHEMAS[promptVersion],
    fields: ["reason", "verdict"],
    verdictKey: twohopVerdictKey,
    storePath: opts.storePath === undefined ? TWOHOP_VERDICTS_PATH : opts.storePath,
    call: opts.call ?? twohopGatewayCall,
    describe: () => "a two-hop answer",
    configName: "scoring.twohop.judges",
    concurrency: opts.concurrency,
    retryDelayMs: opts.retryDelayMs,
  });

  async function judgeAnswer(input: TwohopJudgeInput): Promise<TwohopVerdict> {
    if (opts.dryRun) return { reason: "dry run: judge not called", verdict: "wrong" };
    const verdicts = await core.judgeAll(input);
    const verdict = combineTwohop(verdicts);
    const reason = verdicts.length === 1 ? verdicts[0].reason : verdicts.map((v) => v.verdict).join(", ");
    return { reason, verdict };
  }

  return { judgeAnswer, stats: core.stats, judges, promptVersion };
}
