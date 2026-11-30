// Live check of the judge on known cases. COSTS MONEY (a few cents): run on request only.
//
//   npm run judge:live
//   npm run judge:live -- --runs 3 --prompt judge-v2 --judges a,b,c   (defaults: 1 run, the config)
//
// Runs each case through the full scoring flow (non-answer / hedge / exact / judge) with the
// configured judge(s) and prompt version. Doesn't read or write verdicts/judge-verdicts.jsonl:
// these aren't grading decisions, and a re-run should really call the judge.

import * as dotenv from "dotenv";
import * as path from "path";
import { scoringConfig } from "./config";
import { createJudge } from "./judge";
import { scoreField } from "./score";
import { Field } from "./types";

dotenv.config({ path: path.resolve(__dirname, "../.env") });

// Every case uses places outside the test set (and outside the judge prompt's own examples
// where possible), so this file reveals nothing about the private answer key. Each case
// checks one rule of the judge prompt.
const CASES: { country: string; field: Field; key: string; guess: string; expected: boolean }[] = [
  // alternate names, abbreviations, local-language and former names
  { country: "France", field: "state_province", key: "Brittany", guess: "Région Bretagne", expected: true },
  { country: "Australia", field: "state_province", key: "Queensland", guess: "QLD", expected: true },
  { country: "Spain", field: "state_province", key: "Valencian Community", guess: "Comunitat Valenciana", expected: true },
  { country: "Poland", field: "city", key: "Gdańsk", guess: "Danzig", expected: true },
  // the same abbreviation read in the answer key's country
  { country: "USA", field: "state_province", key: "South Carolina", guess: "SC", expected: true },
  { country: "Brazil", field: "state_province", key: "Santa Catarina", guess: "SC", expected: true },
  // a different place, or a different level, is wrong
  { country: "Portugal", field: "city", key: "Porto", guess: "Vila Nova de Gaia", expected: false },
  { country: "Croatia", field: "city", key: "Zagreb", guess: "Zagreb County", expected: false },
  { country: "Bulgaria", field: "state_province", key: "Sofia Province", guess: "Sofia City Province", expected: false },
  // the first place named is graded; extra detail is ignored unless it offers an alternative
  { country: "Poland", field: "city", key: "Kraków", guess: "Kraków, Poland", expected: true },
  { country: "Poland", field: "city", key: "Kraków", guess: "Podgórze, Kraków", expected: false },
  { country: "Poland", field: "city", key: "Kraków", guess: "Kraków (Kazimierz)", expected: true },
  { country: "Spain", field: "city", key: "Valencia", guess: "Valencia (Ruzafa)", expected: true },
  { country: "Poland", field: "city", key: "Kraków", guess: "Kraków (Kazimierz / Podgórze)", expected: true },
  // hedges are wrong
  { country: "Poland", field: "city", key: "Gdańsk", guess: "Gdańsk or Gdynia", expected: false },
  { country: "Poland", field: "city", key: "Gdańsk", guess: "Gdańsk (or Gdynia)", expected: false },
  { country: "Poland", field: "city", key: "Gdańsk", guess: "Gdańsk / Gdynia", expected: false },
  { country: "USA", field: "state_province", key: "South Carolina", guess: "South Carolina, North Carolina", expected: false },
  // a state named after its main city can be given by the bare name, only if the city is inside it
  { country: "Japan", field: "state_province", key: "Nagasaki Prefecture", guess: "Nagasaki", expected: true },
  { country: "Germany", field: "state_province", key: "Free Hanseatic City of Bremen", guess: "Bremen", expected: true },
  { country: "Croatia", field: "state_province", key: "Zagreb County", guess: "Zagreb", expected: false },
  { country: "Bulgaria", field: "state_province", key: "Sofia Province", guess: "Sofia", expected: false },
];

async function main() {
  if (!process.env.AI_GATEWAY_API_KEY) {
    console.error("Missing AI_GATEWAY_API_KEY in .env.");
    process.exit(1);
  }
  const argv = process.argv;
  const arg = (f: string) => (argv.indexOf(f) !== -1 ? argv[argv.indexOf(f) + 1] : undefined);
  const runs = Number(arg("--runs") ?? 1);
  const base = scoringConfig();
  const judges = arg("--judges")?.split(",").map((x) => x.trim()) ?? base.judges;
  const promptVersion = arg("--prompt") ?? base.promptVersion;
  console.log(`judge ${judges.join(", ")}, prompt ${promptVersion}, ${runs} run(s)\n`);

  // results[case][run]
  const results: { got: boolean; via: string; reason: string }[][] = CASES.map(() => []);
  let apiCalls = 0;
  for (let run = 0; run < runs; run++) {
    // A fresh judge per run, with no verdict store, so every run really calls the model.
    const judge = createJudge({ judges, promptVersion, concurrency: base.concurrency, storePath: null });
    const reasons = new Map<string, string>();
    const inner = judge.judgeField;
    judge.judgeField = async (input) => {
      const v = await inner(input);
      reasons.set(`${input.field}|${input.value}|${input.guess}`, v.reason);
      return v;
    };
    await Promise.all(
      CASES.map(async (c, i) => {
        const r = await scoreField(c.field, c.guess, { value: c.key, alternates: [], country: c.country }, judge);
        results[i][run] = { got: r.correct, via: r.via, reason: reasons.get(`${c.field}|${c.key}|${c.guess}`) ?? "" };
      }),
    );
    apiCalls += judge.stats.apiCalls;
  }

  const show = (b: boolean) => (b ? "correct" : "wrong");
  let allPass = 0, flips = 0;
  CASES.forEach((c, i) => {
    const rs = results[i];
    const passes = rs.filter((r) => r.got === c.expected).length;
    const flipped = new Set(rs.map((r) => r.got)).size > 1;
    if (passes === runs) allPass++;
    if (flipped) flips++;
    const status = passes === runs ? "PASS" : passes === 0 ? "FAIL" : "MIXED";
    console.log(
      `${status.padEnd(5)} ${c.country.padEnd(10)} ${c.field.padEnd(14)} key "${c.key}"  guess "${c.guess}"\n` +
        `      expected ${show(c.expected)}; got ${rs.map((r) => show(r.got)).join(" / ")} via ${rs[0].via}${flipped ? "  ← FLIP" : ""}`,
    );
    for (const r of new Set(rs.map((r) => r.reason).filter(Boolean))) console.log(`        · ${r}`);
  });
  console.log(`\n${allPass}/${CASES.length} cases as expected on every run; ${flips} case(s) flipped between runs. Judge API calls: ${apiCalls}.`);
  if (allPass !== CASES.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
