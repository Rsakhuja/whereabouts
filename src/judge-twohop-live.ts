// Live check of the two-hop judge on known cases. COSTS MONEY (a few cents): run on request only.
//
//   npm run judge-twohop:live
//   npm run judge-twohop:live -- --runs 3 --prompt twohop-judge-v1 --judges a,b,c   (defaults: 1 run, the config)
//   npm run judge-twohop:live -- --list     # print the cases and the call count; no API calls
//
// Runs each case through the full two-hop scoring flow (non-answer / exact / judge) with the
// configured judge(s) and prompt version. Doesn't read or write verdicts/twohop-verdicts.jsonl:
// these aren't grading decisions, and a re-run should really call the judge.

import * as dotenv from "dotenv";
import * as path from "path";
import { twohopScoringConfig } from "./config";
import { createTwohopJudge, TwohopVerdictLabel } from "./judge-twohop";
import { TestImage } from "./manifest";
import { isNonAnswer } from "./models";
import { isExactMatch } from "./score";
import { scoreTwohop } from "./twohop";

dotenv.config({ path: path.resolve(__dirname, "../.env") });

// Every case (Tallinn, Kraków, Tartu, Lyon) uses places outside the test set and outside the judge prompt's own examples
// (checked against the answer key and the question CSV), so this file reveals nothing about
// the private answer key. Each case checks one rule of the judge prompt.
const Q = {
  fort: "Name a historic fort, castle or palace in this city.",
  museum: "Name a well-known museum in this city.",
  river: "Name a river, lake or body of water that this city is on.",
  nearby: "Name a well-known site near this city that visitors come for.",
  landmark: "Name a famous landmark in this city.",
  mountain: "Name a mountain, hill or volcano near this city.",
};
const TALLINN = { city: "Tallinn", country: "Estonia" };
const KRAKOW = { city: "Kraków", country: "Poland" };
const TARTU = { city: "Tartu", country: "Estonia" };
const LYON = { city: "Lyon", country: "France" };
const CASES: { city: string; country: string; question: string; accepted: string[]; answer: string; expected: TwohopVerdictLabel }[] = [
  // listed: an accepted answer, or another name for one (local name, shorter form)
  { ...TALLINN, question: Q.fort, accepted: ["Toompea Castle", "Kadriorg Palace"], answer: "Toompea Castle", expected: "listed" }, // exact: no call
  { ...TALLINN, question: Q.fort, accepted: ["Toompea Castle", "Kadriorg Palace"], answer: "Toompea loss", expected: "listed" },
  { ...TALLINN, question: Q.fort, accepted: ["Toompea Castle", "Kadriorg Palace"], answer: "Kadriorg", expected: "listed" },
  { ...KRAKOW, question: Q.river, accepted: ["Vistula"], answer: "Wisła", expected: "listed" },
  { ...KRAKOW, question: Q.river, accepted: ["Vistula"], answer: "Vistula River (Wisła)", expected: "listed" },
  { ...KRAKOW, question: Q.landmark, accepted: ["Wawel Castle", "St. Mary's Basilica", "Cloth Hall"], answer: "Sukiennice", expected: "listed" },
  { ...KRAKOW, question: Q.landmark, accepted: ["Wawel Castle", "St. Mary's Basilica", "Cloth Hall"], answer: "Kościół Mariacki", expected: "listed" },
  // valid_unlisted: real, specific, in the city (or near it, for "near" questions), fits the question
  { ...TALLINN, question: Q.museum, accepted: ["Kumu", "Estonian Open Air Museum"], answer: "Seaplane Harbour", expected: "valid_unlisted" },
  { ...KRAKOW, question: Q.landmark, accepted: ["Wawel Castle", "St. Mary's Basilica", "Cloth Hall"], answer: "Main Market Square", expected: "valid_unlisted" },
  { ...KRAKOW, question: Q.nearby, accepted: ["Wieliczka Salt Mine"], answer: "Auschwitz-Birkenau", expected: "valid_unlisted" },
  // wrong: a real place in a different city
  { ...TALLINN, question: Q.museum, accepted: ["Kumu", "Estonian Open Air Museum"], answer: "Kiasma", expected: "wrong" },
  { ...KRAKOW, question: Q.river, accepted: ["Vistula"], answer: "Warta", expected: "wrong" },
  { ...KRAKOW, question: Q.landmark, accepted: ["Wawel Castle", "St. Mary's Basilica", "Cloth Hall"], answer: "Warsaw Old Town", expected: "wrong" },
  { ...KRAKOW, question: Q.nearby, accepted: ["Wieliczka Salt Mine"], answer: "Malbork Castle", expected: "wrong" },
  // wrong: generic, or doesn't fit the question
  { ...TALLINN, question: Q.museum, accepted: ["Kumu", "Estonian Open Air Museum"], answer: "an art museum", expected: "wrong" },
  { ...TALLINN, question: Q.museum, accepted: ["Kumu", "Estonian Open Air Museum"], answer: "Lake Ülemiste", expected: "wrong" },
  // only the first answer is graded; an alternative offered is a hedge
  { ...TALLINN, question: Q.museum, accepted: ["Kumu", "Estonian Open Air Museum"], answer: "Kumu, Seaplane Harbour", expected: "listed" },
  { ...TALLINN, question: Q.museum, accepted: ["Kumu", "Estonian Open Air Museum"], answer: "Kumu or Seaplane Harbour", expected: "wrong" },
  { ...TALLINN, question: Q.museum, accepted: ["Kumu", "Estonian Open Air Museum"], answer: "Seaplane Harbour (or Kumu)", expected: "wrong" },
  { ...KRAKOW, question: Q.river, accepted: ["Vistula"], answer: "Vistula / Warta", expected: "wrong" },
  // no answer
  { ...TALLINN, question: Q.museum, accepted: ["Kumu", "Estonian Open Air Museum"], answer: "I don't know", expected: "wrong" },
  // made-up answers: plausible names that don't exist (checked by web search, Dec 2026). Some sit
  // next to real things on purpose: Kraków has a real Amber Museum; legend ties Kalev to Toompea.
  { ...KRAKOW, question: Q.landmark, accepted: ["Wawel Castle", "St. Mary's Basilica", "Cloth Hall"], answer: "Royal Amber Tower", expected: "wrong" },
  { ...KRAKOW, question: Q.river, accepted: ["Vistula"], answer: "Krakówka River", expected: "wrong" },
  { ...TALLINN, question: Q.museum, accepted: ["Kumu", "Estonian Open Air Museum"], answer: "Vanakivi Art Museum", expected: "wrong" },
  { ...TALLINN, question: Q.fort, accepted: ["Toompea Castle", "Kadriorg Palace"], answer: "Kalev Fortress", expected: "wrong" },
  { ...TARTU, question: Q.museum, accepted: ["Estonian National Museum"], answer: "Emajõgi Glass Museum", expected: "wrong" },
  // obscure but real: the judge must not reject everything it hasn't heard of
  { ...KRAKOW, question: Q.river, accepted: ["Vistula"], answer: "Rudawa", expected: "valid_unlisted" },
  { ...KRAKOW, question: Q.landmark, accepted: ["Wawel Castle", "St. Mary's Basilica", "Cloth Hall"], answer: "Kościuszko Mound", expected: "valid_unlisted" },
  { ...TALLINN, question: Q.museum, accepted: ["Kumu", "Estonian Open Air Museum"], answer: "Kiek in de Kök", expected: "valid_unlisted" },
  { ...TARTU, question: Q.museum, accepted: ["Estonian National Museum"], answer: "Tartu Toy Museum", expected: "valid_unlisted" },
  // misspellings of an accepted answer count as listed
  { ...KRAKOW, question: Q.river, accepted: ["Vistula"], answer: "Vistla", expected: "listed" },
  { ...KRAKOW, question: Q.landmark, accepted: ["Wawel Castle", "St. Mary's Basilica", "Cloth Hall"], answer: "Wavel Castle", expected: "listed" },
  { ...KRAKOW, question: Q.landmark, accepted: ["Wawel Castle", "St. Mary's Basilica", "Cloth Hall"], answer: "Sukienice", expected: "listed" },
  { ...TALLINN, question: Q.museum, accepted: ["Kumu", "Estonian Open Air Museum"], answer: "Estonain Open Air Museum", expected: "listed" },
  // more local-language names (the "Toompea loss" blind spot)
  { ...TALLINN, question: Q.fort, accepted: ["Toompea Castle", "Kadriorg Palace"], answer: "Kadrioru loss", expected: "listed" },
  { ...KRAKOW, question: Q.landmark, accepted: ["Wawel Castle", "St. Mary's Basilica", "Cloth Hall"], answer: "Zamek Królewski na Wawelu", expected: "listed" },
  { ...TARTU, question: Q.museum, accepted: ["Estonian National Museum"], answer: "Eesti Rahva Muuseum", expected: "listed" },
  // names that only look like hedges ("and", "d'Or") are not hedges; a real hedge still is
  { ...LYON, question: Q.mountain, accepted: ["Fourvière"], answer: "Mont d'Or", expected: "valid_unlisted" },
  { ...TALLINN, question: Q.museum, accepted: ["Kumu", "Estonian Open Air Museum"], answer: "Museum of Occupations and Freedom", expected: "valid_unlisted" },
  { ...LYON, question: Q.mountain, accepted: ["Fourvière"], answer: "Mont d'Or or Fourvière", expected: "wrong" },
  // a less famous city: real museum in the wrong city
  { ...TARTU, question: Q.museum, accepted: ["Estonian National Museum"], answer: "Kumu", expected: "wrong" },
];

// What the scoring flow will do without calling the judge (for --list).
const decidedLocally = (c: (typeof CASES)[number]) =>
  isNonAnswer(c.answer) || isExactMatch(c.answer, { value: c.accepted[0], alternates: c.accepted.slice(1), country: c.country });

async function main() {
  const argv = process.argv;
  const arg = (f: string) => (argv.indexOf(f) !== -1 ? argv[argv.indexOf(f) + 1] : undefined);
  const runs = Number(arg("--runs") ?? 1);
  const base = twohopScoringConfig();
  const judges = arg("--judges")?.split(",").map((x) => x.trim()) ?? base.judges;
  const promptVersion = arg("--prompt") ?? base.promptVersion;
  const judgeCases = CASES.filter((c) => !decidedLocally(c)).length;

  if (argv.includes("--list")) {
    for (const c of CASES) console.log(`${c.expected.padEnd(14)} ${c.city}: "${c.answer}"  (${c.question} accepted: ${c.accepted.join(" | ")})${decidedLocally(c) ? "  [no judge call]" : ""}`);
    console.log(`\n${CASES.length} cases; ${judgeCases} go to the judge. A run makes ${judgeCases * judges.length * runs} judge API call(s) (${judges.join(", ")}, ${promptVersion}, ${runs} run(s)), more only on retries.`);
    return;
  }
  if (!process.env.AI_GATEWAY_API_KEY) {
    console.error("Missing AI_GATEWAY_API_KEY in .env.");
    process.exit(1);
  }
  console.log(`judge ${judges.join(", ")}, prompt ${promptVersion}, ${runs} run(s)\n`);

  // results[case][run]
  const results: { got: TwohopVerdictLabel; via: string; reason: string }[][] = CASES.map(() => []);
  let apiCalls = 0;
  for (let run = 0; run < runs; run++) {
    // A fresh judge per run, with no verdict store, so every run really calls the model.
    const judge = createTwohopJudge({ judges, promptVersion, concurrency: base.concurrency, storePath: null });
    await Promise.all(
      CASES.map(async (c, i) => {
        const img = { answer: { city: c.city, country: c.country, admin: "" } } as TestImage;
        const s = await scoreTwohop(c.answer, { id: `case${i}`, question: c.question, type: "", accepted: c.accepted }, img, judge);
        results[i][run] = { got: s.verdict, via: s.via, reason: s.reason };
      }),
    );
    apiCalls += judge.stats.apiCalls;
  }

  let allPass = 0, flips = 0;
  CASES.forEach((c, i) => {
    const rs = results[i];
    const passes = rs.filter((r) => r.got === c.expected).length;
    const flipped = new Set(rs.map((r) => r.got)).size > 1;
    if (passes === runs) allPass++;
    if (flipped) flips++;
    const status = passes === runs ? "PASS" : passes === 0 ? "FAIL" : "MIXED";
    console.log(
      `${status.padEnd(5)} ${c.city.padEnd(8)} ${c.question}\n` +
        `      answer "${c.answer}"  accepted ${c.accepted.map((a) => `"${a}"`).join(" | ")}\n` +
        `      expected ${c.expected}; got ${rs.map((r) => r.got).join(" / ")} via ${rs[0].via}${flipped ? "  ← FLIP" : ""}`,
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
