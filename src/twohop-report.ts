// Two-hop report: per model, the score (correct = listed or valid_unlisted) with a 95% range,
// the listed / valid_unlisted split, the 2x2 against main-track city results, and a breakdown by
// question type. Also writes a PRIVATE review file of every valid_unlisted verdict, for checking
// by hand. No API calls.
//
//   npm run twohop-report
//
// Prints to the terminal only totals; the review file goes to results/twohop/ (gitignored).

import * as fs from "fs";
import * as path from "path";
import { readTwohopSet, TWOHOP_RESULTS_DIR, TwohopItem } from "./import-twohop";
import { readManifest, RESULTS_DIR } from "./manifest";
import { ResultFile } from "./run";
import { TwohopResultFile, twoByTwo } from "./twohop";

export const REVIEW_PATH = path.join(TWOHOP_RESULTS_DIR, "valid-unlisted-review.md");

// Question types with fewer questions than this are reported together as "other".
export const MIN_TYPE_SIZE = 5;

export function groupedTypes(items: TwohopItem[]): Map<string, string> {
  const counts = new Map<string, number>();
  for (const it of items) counts.set(it.type, (counts.get(it.type) ?? 0) + 1);
  return new Map(items.map((it) => [it.id, (counts.get(it.type) ?? 0) >= MIN_TYPE_SIZE ? it.type : "other"]));
}

export function byGroupedType(items: TwohopItem[], result: TwohopResultFile): Record<string, { n: number; score: number }> {
  const group = groupedTypes(items);
  const out: Record<string, { n: number; correct: number }> = {};
  for (const it of items) {
    const g = group.get(it.id)!;
    out[g] ??= { n: 0, correct: 0 };
    out[g].n++;
    out[g].correct += result.rounds[it.id]?.correct ?? 0;
  }
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, { n: v.n, score: v.correct / v.n }]));
}

function readResults(dir: string): TwohopResultFile[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((f) => f.endsWith(".json") && !f.startsWith("dryrun__"))
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf-8")));
}

function main() {
  const set = readTwohopSet();
  const manifest = readManifest();
  const img = new Map(manifest.images.map((i) => [i.id, i]));
  const item = new Map(set.items.map((i) => [i.id, i]));
  const results = readResults(TWOHOP_RESULTS_DIR).filter((r) => r.set_version === set.set_version)
    .sort((a, b) => b.summary.score - a.summary.score);
  if (!results.length) return console.log(`No two-hop results for ${set.set_version}. Run npm run twohop -- --model <id> first.`);

  const p = (x: number) => `${(x * 100).toFixed(1)}%`;
  console.log(`Two-hop report: ${set.set_version}, ${set.items.length} questions (${set.excluded.length} excluded)\n`);
  for (const r of results) {
    const s = r.summary;
    const done = s.answered === s.n && s.errors === 0;
    console.log(`${r.model}  ${p(s.score)} correct (95% range ${p(s.ci95?.[0] ?? 0)}–${p(s.ci95?.[1] ?? 0)})${done ? "" : `  ⚠ incomplete: ${s.answered}/${s.n} answered, ${s.errors} errors`}`);
    console.log(`  verdicts: ${s.verdicts.listed} listed, ${s.verdicts.valid_unlisted} valid but not listed, ${s.verdicts.wrong} wrong, ${s.refused} refused`);
    console.log(`  judge: ${r.scorer.judges.join(", ")} (${r.scorer.judgePromptVersion}); prompt ${r.prompt_version}`);
    const mainFile = path.join(RESULTS_DIR, `${r.model.replace(/[^a-zA-Z0-9.-]+/g, "_")}.json`);
    if (fs.existsSync(mainFile)) {
      const t = twoByTwo(JSON.parse(fs.readFileSync(mainFile, "utf-8")) as ResultFile, r, set.items);
      const c = t.cells;
      console.log(`  2x2: city right → hop right ${c.cityRight_hopRight}, hop wrong ${c.cityRight_hopWrong}; city wrong → hop right ${c.cityWrong_hopRight}, hop wrong ${c.cityWrong_hopWrong}${t.missing.length ? ` (${t.missing.length} not on both tracks)` : ""}`);
    }
    const types = Object.entries(byGroupedType(set.items, r)).sort((a, b) => b[1].n - a[1].n);
    console.log(`  by type: ${types.map(([k, v]) => `${k} ${p(v.score)} (n=${v.n})`).join(", ")}\n`);
  }

  // Private review file: every valid_unlisted verdict, one entry per distinct (photo, answer).
  const seen = new Map<string, { id: string; answer: string; reason: string; models: string[] }>();
  for (const r of results) {
    for (const [id, round] of Object.entries(r.rounds)) {
      if (round.verdict !== "valid_unlisted") continue;
      const k = `${id}|${(round.answer ?? "").trim().toLowerCase()}`;
      if (!seen.has(k)) seen.set(k, { id, answer: round.answer ?? "", reason: round.reason ?? "", models: [] });
      seen.get(k)!.models.push(r.model);
    }
  }
  const lines = [
    `# Valid but not listed: every such verdict (${set.set_version})`,
    "",
    "PRIVATE (results/ is gitignored). Check each answer is real and in (or near) the city.",
    "",
  ];
  for (const v of seen.values()) {
    const a = img.get(v.id)?.answer;
    const it = item.get(v.id);
    lines.push(
      `## ${v.id}`,
      `- place: ${a?.city}, ${a?.country}`,
      `- question: ${it?.question}`,
      `- accepted: ${it?.accepted.join(" | ")}`,
      `- answer: ${v.answer}  (by ${v.models.join(", ")})`,
      `- judge: ${v.reason}`,
      "- check: ",
      "",
    );
  }
  fs.mkdirSync(path.dirname(REVIEW_PATH), { recursive: true });
  fs.writeFileSync(REVIEW_PATH, lines.join("\n"));
  console.log(`${seen.size} distinct valid-but-not-listed answer(s) written to ${path.relative(process.cwd(), REVIEW_PATH)} (private).`);
}

if (require.main === module) main();
