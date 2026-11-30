// Re-scores the saved guesses in results/ with the current scorer (exact match + LLM judge).
// Model answers are never re-requested. Judge verdicts already in verdicts/judge-verdicts.jsonl
// are reused, so re-running with the same judge and prompt version makes zero API calls.
//
//   npm run rescore
//
// Use after changing the judge config, the feature rules in src/clues.ts, or fixing an answer
// key and re-importing the batch: the new test-set version is recorded for each model that has
// answered every photo. Refusals and model errors are left as they are (npm run bench retries
// errors). A copy of each file is kept in results/backup-<timestamp>/ before it is rewritten.

import * as dotenv from "dotenv";
import * as fs from "fs";
import * as path from "path";
import { scoringConfig } from "./config";
import { createJudge, JudgeError } from "./judge";
import { RESULTS_DIR, readManifest } from "./manifest";
import { outcomeOf, ResultFile, Round, scorerOf, summarize } from "./run";
import { categoriesForGuess } from "./clues";
import { scoreGuess } from "./score";
import { MatchVia } from "./types";

dotenv.config({ path: path.resolve(__dirname, "../.env") });

async function main() {
  const files = fs.existsSync(RESULTS_DIR)
    ? fs.readdirSync(RESULTS_DIR).filter((f) => f.endsWith(".json") && !f.startsWith("dryrun__"))
    : [];
  if (!files.length) {
    console.log("No results to rescore.");
    return;
  }

  const cfg = scoringConfig();
  const judge = createJudge({ judges: cfg.judges, promptVersion: cfg.promptVersion, concurrency: cfg.concurrency });
  console.log(`scoring: judge ${cfg.judges.join(", ")}, prompt ${cfg.promptVersion}`);

  const manifest = readManifest();
  const byId = new Map(manifest.images.map((i) => [i.id, i]));
  const backupDir = path.join(RESULTS_DIR, `backup-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  fs.mkdirSync(backupDir, { recursive: true });

  const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
  let totalChanged = 0;
  for (const f of files) {
    const file = path.join(RESULTS_DIR, f);
    const result: ResultFile = JSON.parse(fs.readFileSync(file, "utf-8"));
    fs.copyFileSync(file, path.join(backupDir, f));

    let changed = 0;
    let recategorised = 0;
    const via: Record<MatchVia, number> = { nonanswer: 0, hedge: 0, exact: 0, judge: 0, excluded: 0 };
    const callsBefore = judge.stats.apiCalls;
    const reusedBefore = judge.stats.savedVerdictsUsed;
    const entries = Object.entries(result.rounds);
    const scored = await Promise.all(
      entries.map(async ([id, round]) => {
        const img = byId.get(id);
        const rescorable = round.outcome !== "refused" && (round.outcome !== "error" || round.judge_failed);
        if (!img || !round.guess || !rescorable) return [id, round] as const;
        const s = await scoreGuess(round.guess, img.answer, judge, img.excluded);
        const { judge_failed, error, ...rest } = round;
        const updated: Round = {
          ...rest,
          outcome: outcomeOf(s.breakdown, s.points, s.maxPoints, img.excluded),
          points: s.points,
          breakdown: s.breakdown,
          match: s.match,
          clue_categories: categoriesForGuess(round.guess.features),
        };
        return [id, updated] as const;
      }),
    ).catch((err) => {
      if (err instanceof JudgeError) {
        console.error(`\n${err.message}\n${f} was NOT rewritten. Verdicts saved so far are kept; re-run npm run rescore.`);
        process.exit(1);
      }
      throw err;
    });

    for (const [id, updated] of scored) {
      const round = result.rounds[id];
      if (updated === round) continue;
      for (const v of Object.values(updated.match ?? {})) via[v]++;
      if (JSON.stringify(updated.clue_categories) !== JSON.stringify(round.clue_categories)) recategorised++;
      if (updated.points !== round.points || JSON.stringify(updated.breakdown) !== JSON.stringify(round.breakdown)) {
        changed++;
        console.log(`  ${result.model}  ${id}: ${round.points ?? "-"} → ${updated.points} (out of ${3 - (byId.get(id)?.excluded?.length ?? 0)})`);
      }
      result.rounds[id] = updated;
    }

    const before = result.summary.pct;
    // Same as the bench: every photo in the test set counts, unanswered ones score 0.
    result.summary = summarize(manifest.images, result.rounds);
    result.scorer = scorerOf(judge);
    // Re-importing a batch (e.g. an answer-key fix) changes the test-set version. The saved
    // answers are now scored against that version, so record it, but only if this model has
    // answered every photo; otherwise npm run site must keep treating the run as incomplete.
    const answeredAll = manifest.images.every((i) => result.rounds[i.id] && result.rounds[i.id].outcome !== "error");
    if (answeredAll) result.dataset = { name: manifest.name, version: manifest.version, images: manifest.images.length };
    fs.writeFileSync(file, JSON.stringify(result, null, 2));
    totalChanged += changed;
    console.log(
      `${result.model}: ${changed} answer(s) changed, score ${pct(before)} → ${pct(result.summary.pct)}; ` +
        `fields by exact ${via.exact}, judge ${via.judge}, hedge ${via.hedge}, no answer ${via.nonanswer}, excluded ${via.excluded}; ` +
        `judge API calls ${judge.stats.apiCalls - callsBefore}, saved verdicts reused ${judge.stats.savedVerdictsUsed - reusedBefore}; ` +
        `feature types re-sorted on ${recategorised}`,
    );
  }
  console.log(
    `\nDone: ${totalChanged} answer(s) changed across ${files.length} file(s). ` +
      `Judge API calls ${judge.stats.apiCalls}, saved verdicts reused ${judge.stats.savedVerdictsUsed}. Backup: ${path.relative(process.cwd(), backupDir)}`,
  );
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
