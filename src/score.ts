// Scores a guess field by field (1 point each, max 3). Fields are independent: a wrong
// country doesn't block the state or city points. Per field:
//   1. no answer ("unknown", empty)              → wrong, no judge call
//   2. "or" offering an alternative ("A or B")   → wrong, no judge call (other hedges: judge)
//   3. normalized exact match (key or alternate) → correct, no judge call
//   4. otherwise                                 → LLM judge (src/judge.ts), saved verdicts first
// Every field is read in the context of the answer key's country, not the guessed one.

import { Judge } from "./judge";
import { isNonAnswer } from "./models";
import { normalize } from "./normalize";
import { Answer, Field, Guess, MatchVia, ModelScore } from "./types";

const HEDGE = /\bor\b/i;

export interface FieldKey {
  value: string;
  alternates: string[];
  country: string;
}

export function isExactMatch(guess: string, key: FieldKey): boolean {
  const g = normalize(guess);
  const candidates = [key.value, ...key.alternates];
  if (g) return candidates.some((c) => normalize(c) === g);
  // Non-Latin script normalizes to "": compare the raw lowercased strings instead.
  const raw = guess.trim().toLowerCase();
  return candidates.some((c) => c.trim().toLowerCase() === raw);
}

// An "or" is a hedge only when it offers an alternative to the place being graded:
// in the first place named ("Gdańsk or Gdynia"), or opening a bracket or comma part
// ("Gdańsk (or Gdynia)", "Gdańsk, or Gdynia"). An "or" inside extra detail about the
// place ("Kraków (Kazimierz or Podgórze)") isn't decided here; the judge reads it.
// "/" hedges are always left to the judge.
export function isHedge(guess: string, key: FieldKey): boolean {
  // A key that itself contains the word "or" (e.g. Israel's "Or Yehuda") isn't a hedge marker.
  if ([key.value, ...key.alternates].some((c) => HEDGE.test(c))) return false;
  const first = guess.split(/[(,]/)[0];
  if (HEDGE.test(first)) return true;
  const parts = [...guess.matchAll(/\(([^)]*)\)/g)].map((m) => m[1]).concat(guess.split(",").slice(1));
  return parts.some((p) => /^\s*or\b/i.test(p));
}

export async function scoreField(field: Field, guess: string, key: FieldKey, judge: Judge): Promise<{ correct: boolean; via: MatchVia }> {
  if (isNonAnswer(guess)) return { correct: false, via: "nonanswer" };
  if (isHedge(guess, key)) return { correct: false, via: "hedge" };
  if (isExactMatch(guess, key)) return { correct: true, via: "exact" };
  const v = await judge.judgeField({ field, country: key.country, value: key.value, alternates: key.alternates, guess: guess.trim() });
  return { correct: v.correct, via: "judge" };
}

export function fieldKeys(answer: Answer): Record<Field, FieldKey> {
  const alt = answer.alternates ?? { country: [], admin: [], city: [] };
  return {
    country: { value: answer.country, alternates: alt.country, country: answer.country },
    state_province: { value: answer.admin, alternates: alt.admin, country: answer.country },
    city: { value: answer.city, alternates: alt.city, country: answer.country },
  };
}

// `excluded` levels aren't scored for this photo (no judge call, no point, not in the maximum).
export async function scoreGuess(guess: Guess, answer: Answer, judge: Judge, excluded: Field[] = []): Promise<ModelScore> {
  const keys = fieldKeys(answer);
  const [country, state_province, city] = await Promise.all(
    (["country", "state_province", "city"] as Field[]).map((f) =>
      excluded.includes(f) ? Promise.resolve({ correct: false, via: "excluded" as const }) : scoreField(f, guess[f], keys[f], judge),
    ),
  );
  return {
    guess,
    maxPoints: 3 - excluded.length,
    points: [country, state_province, city].filter((r) => r.correct).length,
    breakdown: { country: country.correct, state_province: state_province.correct, city: city.correct },
    match: { country: country.via, state_province: state_province.via, city: city.via },
  };
}
