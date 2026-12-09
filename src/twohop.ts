// Two-hop track: the photo plus a question that needs the place without naming it
// ("Name a famous landmark in this city."). Answering takes two hops: recognise the place,
// then recall a fact about it. Writes results/twohop/<model>.json (private, gitignored).
//
//   npm run twohop -- --model anthropic/claude-opus-5.5
//   npm run twohop -- --model anthropic/claude-opus-5.5 --dry-run --limit 3   # no API calls
//   npm run twohop -- --rescore      # re-score saved answers (saved verdicts first)
//
// Runs resume: re-running the same command only retries photos that are missing or errored.
// The main benchmark (src/run.ts, its prompt and scoring) is not touched by any of this.

import * as dotenv from "dotenv";
import * as fs from "fs";
import * as path from "path";
import { generateText } from "ai";
import { twohopScoringConfig } from "./config";
import { readTwohopSet, TWOHOP_RESULTS_DIR, TwohopItem, TwohopSet } from "./import-twohop";
import { createTwohopJudge, JudgeError, TwohopJudge, TwohopVerdictLabel } from "./judge-twohop";
import { IMAGES_DIR, TestImage, readManifest } from "./manifest";
import { isNonAnswer, providerOptions } from "./models";
import { ResultFile, resultPath } from "./run";
import { isExactMatch } from "./score";
import { bootstrapCI } from "./stats";

dotenv.config({ path: path.resolve(__dirname, "../.env") });

// Bump whenever the prompt changes; never edit the text under an existing version.
export const TWOHOP_PROMPT_VERSION = "twohop-v1";

// Never mentions the city, the country or the main geolocation task: only the question.
export function twohopPrompt(question: string): string {
  return `Look at this photo and answer the question about the place it shows.

Question: ${question}

Give exactly ONE answer: your single best guess. Do not list several answers, and do not offer alternatives ("X or Y", "X / Y", "X, maybe Y"). If you are unsure, still name just one and show your uncertainty with "confidence" instead. Put only the name in "answer", with no explanation.

Respond ONLY with valid JSON, no other text:
{
  "answer": "...",
  "confidence": "high" | "medium" | "low"
}`;
}

export type Confidence = "high" | "medium" | "low";
export type TwohopOutcome = TwohopVerdictLabel | "refused" | "error";
export type TwohopVia = "nonanswer" | "exact" | "judge";

export interface TwohopRound {
  outcome: TwohopOutcome;
  answer?: string;
  confidence?: Confidence | null;
  verdict?: TwohopVerdictLabel;
  via?: TwohopVia;
  correct?: 0 | 1; // 1 if listed or valid_unlisted (the only score; "listed" vs "valid_unlisted" is diagnostic)
  reason?: string;
  raw?: string;
  usage?: { inputTokens: number | null; outputTokens: number | null; reasoningTokens: number | null };
  latencyMs?: number;
  ran_at?: string;
  error?: string;
  judge_failed?: boolean; // the model answered but judging failed: re-running re-scores without asking again
}

export interface TwohopSummary {
  n: number; // scored questions (excluded photos are not scored)
  answered: number;
  errors: number;
  refused: number;
  score: number; // share of n answered correctly (listed or valid_unlisted)
  ci95: [number, number]; // 95% bootstrap interval over the questions
  verdicts: Record<TwohopVerdictLabel, number>;
  byType: Record<string, { n: number; score: number }>;
}

export interface TwohopScorer {
  judges: string[];
  judgePromptVersion: string;
}

export interface TwohopResultFile {
  model: string;
  prompt_version: string;
  set_version: string;
  scorer: TwohopScorer;
  evaluated_at: string;
  updated_at: string;
  dry_run: boolean;
  summary: TwohopSummary;
  rounds: Record<string, TwohopRound>;
}

export const scorerOfTwohop = (j: TwohopJudge): TwohopScorer => ({ judges: j.judges, judgePromptVersion: j.promptVersion });
const sameScorer = (a?: TwohopScorer, b?: TwohopScorer) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

// ---- model call ----

export interface TwohopAsk {
  answer: string;
  confidence: Confidence | null;
  refused: boolean;
  raw: string;
  usage: TwohopRound["usage"];
  latencyMs: number;
}

export function parseTwohopAnswer(raw: string): { answer: string; confidence: Confidence | null } {
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) throw new Error(`No JSON found in response: ${raw.slice(0, 200)}`);
  const parsed = JSON.parse(match[0]);
  // Asked for one answer; if a list comes back anyway, the judge grades only the first.
  const answer = Array.isArray(parsed.answer) ? parsed.answer.map(String).join(", ") : String(parsed.answer ?? "");
  const c = String(parsed.confidence ?? "").toLowerCase();
  return { answer, confidence: c === "high" || c === "medium" || c === "low" ? c : null };
}

export async function askTwohop(modelId: string, image: Buffer, question: string, opts: { dryRun?: boolean }): Promise<TwohopAsk> {
  const started = Date.now();
  if (opts.dryRun) {
    const raw = JSON.stringify({ answer: "Mock Answer", confidence: "low" });
    return { ...parseTwohopAnswer(raw), refused: false, raw, usage: { inputTokens: 0, outputTokens: 0, reasoningTokens: 0 }, latencyMs: 0 };
  }
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const result: any = await generateText({
        model: modelId,
        abortSignal: AbortSignal.timeout(240_000),
        maxOutputTokens: 1024,
        providerOptions: providerOptions(modelId, "off"),
        messages: [
          {
            role: "user",
            content: [
              { type: "image", image: `data:image/jpeg;base64,${image.toString("base64")}` },
              { type: "text", text: twohopPrompt(question) },
            ],
          },
        ],
      } as Parameters<typeof generateText>[0]);
      const raw: string = result.text ?? "";
      const usage = {
        inputTokens: result.usage?.inputTokens ?? null,
        outputTokens: result.usage?.outputTokens ?? null,
        reasoningTokens: result.usage?.outputTokenDetails?.reasoningTokens ?? result.usage?.reasoningTokens ?? null,
      };
      try {
        return { ...parseTwohopAnswer(raw), refused: false, raw, usage, latencyMs: Date.now() - started };
      } catch {
        // A reply with no JSON is a refusal (as in the main track).
        if (raw.trim()) return { answer: "", confidence: null, refused: true, raw, usage, latencyMs: Date.now() - started };
        throw new Error("Empty response");
      }
    } catch (err) {
      lastErr = err;
      if (attempt < 2) await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
    }
  }
  throw lastErr;
}

// ---- scoring ----

// An answer is correct if it is on the accepted list or a real, specific answer that isn't.
// The list is a reference for the judge, not the only right answers, so there is no
// "listed only" score; the verdict counts show how much of a score rests on the judge.
export const correctOf = (v: TwohopVerdictLabel): 0 | 1 => (v === "wrong" ? 0 : 1);

// 1. no answer → wrong, no judge call; 2. normalized exact match with an accepted answer →
// listed, no judge call; 3. otherwise the two-hop judge (saved verdicts first).
export async function scoreTwohop(answer: string, item: TwohopItem, img: TestImage, judge: TwohopJudge) {
  let verdict: TwohopVerdictLabel, via: TwohopVia, reason = "";
  if (isNonAnswer(answer)) {
    verdict = "wrong"; via = "nonanswer";
  } else if (isExactMatch(answer, { value: item.accepted[0], alternates: item.accepted.slice(1), country: img.answer.country })) {
    verdict = "listed"; via = "exact";
  } else {
    const v = await judge.judgeAnswer({ city: img.answer.city, country: img.answer.country, question: item.question, accepted: item.accepted, answer: answer.trim() });
    verdict = v.verdict; via = "judge"; reason = v.reason;
  }
  return { verdict, via, reason, correct: correctOf(verdict) };
}

export function summarizeTwohop(items: TwohopItem[], rounds: Record<string, TwohopRound>): TwohopSummary {
  const n = items.length;
  const rs = items.map((i) => rounds[i.id]);
  const verdicts = { listed: 0, valid_unlisted: 0, wrong: 0 } as Record<TwohopVerdictLabel, number>;
  for (const r of rs) if (r?.verdict) verdicts[r.verdict]++;
  const share = (sub: (TwohopRound | undefined)[]) => (sub.length ? sub.reduce((s, r) => s + (r?.correct ?? 0), 0) / sub.length : 0);
  const byType: TwohopSummary["byType"] = {};
  for (const t of [...new Set(items.map((i) => i.type))]) {
    const sub = items.filter((i) => i.type === t).map((i) => rounds[i.id]);
    byType[t] = { n: sub.length, score: share(sub) };
  }
  return {
    n,
    answered: rs.filter((r) => r && r.outcome !== "error").length,
    errors: rs.filter((r) => r?.outcome === "error").length,
    refused: rs.filter((r) => r?.outcome === "refused").length,
    score: share(rs),
    ci95: bootstrapCI(rs.map((r) => r?.correct ?? 0)),
    verdicts,
    byType,
  };
}

// ---- 2x2 against the main track ----

export interface Cells {
  cityRight_hopRight: number;
  cityRight_hopWrong: number;
  cityWrong_hopRight: number;
  cityWrong_hopWrong: number;
}

// City right/wrong comes from the model's main-track result for the same photo. Photos
// missing or errored on either side (or with the city level excluded) are left out and listed.
export function twoByTwo(main: Pick<ResultFile, "rounds">, hop: Pick<TwohopResultFile, "rounds">, items: TwohopItem[]) {
  const cells = (): Cells => ({ cityRight_hopRight: 0, cityRight_hopWrong: 0, cityWrong_hopRight: 0, cityWrong_hopWrong: 0 });
  const out = { n: 0, cells: cells(), missing: [] as string[] };
  for (const item of items) {
    const m = main.rounds[item.id];
    const h = hop.rounds[item.id];
    if (!m || m.outcome === "error" || m.match?.city === "excluded" || !h || h.outcome === "error") {
      out.missing.push(item.id);
      continue;
    }
    out.n++;
    const city = m.breakdown?.city ? "cityRight" : "cityWrong";
    out.cells[`${city}_${h.correct ? "hopRight" : "hopWrong"}` as keyof Cells]++;
  }
  return out;
}

// ---- runner ----

export interface TwohopArgs {
  models: string[];
  concurrency: number;
  limit?: number;
  dryRun: boolean;
  rescore: boolean;
}

function parseArgs(argv: string[]): TwohopArgs {
  const get = (flag: string) => {
    const i = argv.indexOf(flag);
    return i !== -1 ? argv[i + 1] : undefined;
  };
  return {
    models: (get("--model") ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    concurrency: Number(get("--concurrency") ?? 4),
    limit: get("--limit") ? Number(get("--limit")) : undefined,
    dryRun: argv.includes("--dry-run"),
    rescore: argv.includes("--rescore"),
  };
}

export function twohopResultPath(model: string, dryRun = false, dir = TWOHOP_RESULTS_DIR): string {
  const slug = model.replace(/[^a-zA-Z0-9.-]+/g, "_");
  return path.join(dir, `${dryRun ? "dryrun__" : ""}${slug}.json`);
}

// Pairs each question with its photo; fails if a question's photo isn't in the test set.
export function itemsWithImages(set: TwohopSet, images: TestImage[]): { item: TwohopItem; img: TestImage }[] {
  const byId = new Map(images.map((i) => [i.id, i]));
  const missing = set.items.filter((it) => !byId.has(it.id)).map((it) => it.id);
  if (missing.length) throw new Error(`Two-hop questions for photos not in data/manifest.json: ${missing.join(", ")}. Re-import the question set.`);
  return set.items.map((item) => ({ item, img: byId.get(item.id)! }));
}

export async function runTwohop(
  model: string, set: TwohopSet, images: TestImage[], args: TwohopArgs, judge: TwohopJudge,
  deps: { outFile?: string; ask?: typeof askTwohop; readImage?: (img: TestImage) => Buffer } = {},
): Promise<TwohopResultFile> {
  const outFile = deps.outFile ?? twohopResultPath(model, args.dryRun);
  const ask = deps.ask ?? askTwohop;
  const readImage = deps.readImage ?? ((img: TestImage) => fs.readFileSync(path.join(IMAGES_DIR, img.file)));
  const pairs = itemsWithImages(set, images).slice(0, args.limit ?? set.items.length);
  const items = pairs.map((p) => p.item);

  let prev: TwohopResultFile | null = null;
  if (fs.existsSync(outFile)) {
    prev = JSON.parse(fs.readFileSync(outFile, "utf-8"));
    const mismatch = prev!.prompt_version !== TWOHOP_PROMPT_VERSION ? `prompt ${prev!.prompt_version}` : prev!.set_version !== set.set_version ? `question set ${prev!.set_version}` : null;
    if (mismatch) {
      if (!args.dryRun) {
        throw new Error(`${path.basename(outFile)} was made with ${mismatch}, not ${TWOHOP_PROMPT_VERSION} / ${set.set_version}. Move it aside (it is never overwritten) and re-run.`);
      }
      prev = null; // a dry run just starts over
    }
  }
  // Never mix answers scored by different scorers in one file.
  if (prev && Object.keys(prev.rounds).length && !args.dryRun && !sameScorer(prev.scorer, scorerOfTwohop(judge))) {
    throw new Error(
      `${path.basename(outFile)} was scored with ${JSON.stringify(prev.scorer)}, not ${JSON.stringify(scorerOfTwohop(judge))}. ` +
        `Run "npm run twohop -- --rescore" first, then re-run this command.`,
    );
  }

  const startedAt = new Date().toISOString();
  const ids = new Set(set.items.map((i) => i.id));
  const rounds: Record<string, TwohopRound> = Object.fromEntries(Object.entries(prev?.rounds ?? {}).filter(([id]) => ids.has(id)));
  const todo = pairs.filter((p) => !rounds[p.item.id] || rounds[p.item.id].outcome === "error");
  console.log(`\n${model}${args.dryRun ? "  (DRY RUN)" : ""}: ${todo.length} to run, ${pairs.length - todo.length} already done`);
  if (!todo.length) console.log("  nothing new to run");

  const allItems = set.items; // the summary always covers the whole set: unanswered questions score 0
  const save = (): TwohopResultFile => {
    const out: TwohopResultFile = {
      model,
      prompt_version: TWOHOP_PROMPT_VERSION,
      set_version: set.set_version,
      scorer: scorerOfTwohop(judge),
      evaluated_at: prev?.evaluated_at ?? startedAt,
      updated_at: new Date().toISOString(),
      dry_run: args.dryRun,
      summary: summarizeTwohop(allItems, rounds),
      rounds,
    };
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify(out, null, 2));
    return out;
  };

  let next = 0, done = 0, lastSave = Date.now();
  let judgeFailure: JudgeError | null = null;
  const worker = async () => {
    while (next < todo.length && !judgeFailure) {
      const { item, img } = todo[next++];
      const prevRound = rounds[item.id];
      let res: { answer: string; confidence: Confidence | null; raw?: string; usage?: TwohopRound["usage"]; latencyMs?: number } | null = null;
      try {
        if (prevRound?.judge_failed && prevRound.answer !== undefined) {
          // The model already answered; only judging failed last time. Don't pay for the answer twice.
          res = { answer: prevRound.answer, confidence: prevRound.confidence ?? null, raw: prevRound.raw, usage: prevRound.usage, latencyMs: prevRound.latencyMs };
        } else {
          const ans = await ask(model, readImage(img), item.question, { dryRun: args.dryRun });
          if (ans.refused) {
            rounds[item.id] = { outcome: "refused", answer: "", correct: 0, raw: ans.raw.slice(0, 2000), usage: ans.usage, latencyMs: ans.latencyMs };
          } else res = ans;
        }
        if (res) {
          const s = await scoreTwohop(res.answer, item, img, judge);
          rounds[item.id] = {
            outcome: s.verdict, answer: res.answer, confidence: res.confidence, verdict: s.verdict, via: s.via,
            correct: s.correct, reason: s.reason, raw: res.raw?.slice(0, 2000), usage: res.usage, latencyMs: res.latencyMs,
          };
        }
      } catch (err: any) {
        if (err instanceof JudgeError && res) {
          // Never score a failed judgement as wrong: keep the answer, mark it, stop the run.
          rounds[item.id] = { outcome: "error", answer: res.answer, confidence: res.confidence, raw: res.raw?.slice(0, 2000), usage: res.usage, latencyMs: res.latencyMs, judge_failed: true, error: err.message.slice(0, 500) };
          judgeFailure = err;
        } else {
          rounds[item.id] = { outcome: "error", error: String(err?.message ?? err).slice(0, 500) };
        }
      }
      rounds[item.id].ran_at = new Date().toISOString();
      done++;
      const r = rounds[item.id];
      const mark = r.outcome === "error" ? `ERROR ${r.error!.slice(0, 80)}` : r.outcome === "refused" ? "refused" : `${r.verdict!.padEnd(14)} (${r.via})  ${r.answer}`;
      console.log(`  [${String(done).padStart(2)}/${todo.length}] ${item.id.padEnd(10)} ${mark}`);
      if (Date.now() - lastSave > 5000) { save(); lastSave = Date.now(); }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, args.concurrency) }, worker));

  const out = save();
  if (judgeFailure) {
    console.error(`  saved progress to ${path.relative(process.cwd(), outFile)}`);
    throw judgeFailure;
  }
  const s = out.summary;
  const p = (x: number) => `${(x * 100).toFixed(1)}%`;
  console.log(`  → ${p(s.score)} correct over ${s.n} questions (${s.verdicts.listed} listed, ${s.verdicts.valid_unlisted} valid but not listed); refused ${s.refused}${s.errors ? `  ⚠ ${s.errors} errors: run the same command again to retry` : ""}`);
  console.log(`  saved ${path.relative(process.cwd(), outFile)}`);
  return out;
}

// Re-scores saved answers with the current two-hop judge. Model answers are never re-requested;
// saved verdicts are reused, so the same judge and prompt version make zero API calls.
export async function rescoreTwohop(result: TwohopResultFile, set: TwohopSet, images: TestImage[], judge: TwohopJudge): Promise<{ result: TwohopResultFile; changed: number }> {
  const pairs = new Map(itemsWithImages(set, images).map((p) => [p.item.id, p]));
  let changed = 0;
  const rounds: Record<string, TwohopRound> = { ...result.rounds };
  await Promise.all(Object.entries(result.rounds).map(async ([id, round]) => {
    const p = pairs.get(id);
    const rescorable = round.outcome !== "refused" && (round.outcome !== "error" || round.judge_failed);
    if (!p || round.answer === undefined || !rescorable) return;
    const s = await scoreTwohop(round.answer, p.item, p.img, judge);
    // strict/lenient: fields from before the single "correct" score; dropped on rescore.
    const { judge_failed, error, strict, lenient, ...rest } = round as TwohopRound & { strict?: unknown; lenient?: unknown };
    if (s.verdict !== round.verdict) changed++;
    rounds[id] = { ...rest, outcome: s.verdict, verdict: s.verdict, via: s.via, correct: s.correct, reason: s.reason };
  }));
  return {
    result: { ...result, rounds, scorer: scorerOfTwohop(judge), summary: summarizeTwohop(set.items, rounds), updated_at: new Date().toISOString() },
    changed,
  };
}

async function rescoreAll(set: TwohopSet, images: TestImage[], judge: TwohopJudge) {
  const files = fs.existsSync(TWOHOP_RESULTS_DIR) ? fs.readdirSync(TWOHOP_RESULTS_DIR).filter((f) => f.endsWith(".json") && !f.startsWith("dryrun__")) : [];
  if (!files.length) return console.log("No two-hop results to rescore.");
  const backupDir = path.join(TWOHOP_RESULTS_DIR, `backup-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  fs.mkdirSync(backupDir, { recursive: true });
  for (const f of files) {
    const file = path.join(TWOHOP_RESULTS_DIR, f);
    const prev: TwohopResultFile = JSON.parse(fs.readFileSync(file, "utf-8"));
    if (prev.set_version !== set.set_version) {
      console.log(`${f}: question set ${prev.set_version}, not ${set.set_version}; skipped`);
      continue;
    }
    fs.copyFileSync(file, path.join(backupDir, f));
    const before = judge.stats.apiCalls;
    const { result, changed } = await rescoreTwohop(prev, set, images, judge);
    fs.writeFileSync(file, JSON.stringify(result, null, 2));
    console.log(`${result.model}: ${changed} verdict(s) changed; ${(result.summary.score * 100).toFixed(1)}% correct; judge API calls ${judge.stats.apiCalls - before}`);
  }
  console.log(`Judge API calls ${judge.stats.apiCalls}, saved verdicts reused ${judge.stats.savedVerdictsUsed}. Backup: ${path.relative(process.cwd(), backupDir)}`);
}

function print2x2(model: string, dryRun: boolean, out: TwohopResultFile, items: TwohopItem[]) {
  const mainFile = resultPath(model, "off", dryRun);
  if (!fs.existsSync(mainFile)) return console.log(`  (no main-track results at ${path.relative(process.cwd(), mainFile)}, so no 2x2)`);
  const t = twoByTwo(JSON.parse(fs.readFileSync(mainFile, "utf-8")), out, items);
  const c = t.cells;
  console.log(`  2x2  city right: hop right ${c.cityRight_hopRight}, hop wrong ${c.cityRight_hopWrong} | city wrong: hop right ${c.cityWrong_hopRight}, hop wrong ${c.cityWrong_hopWrong}`);
  if (t.missing.length) console.log(`  2x2 leaves out ${t.missing.length} photo(s) not answered on both tracks`);
}

async function main() {
  const args = parseArgs(process.argv);
  if (!args.models.length && !args.rescore) {
    console.error("Usage: npm run twohop -- --model <gateway model id>[,<another>] [--concurrency 4] [--limit N] [--dry-run]\n       npm run twohop -- --rescore");
    process.exit(1);
  }
  if (!args.dryRun && !process.env.AI_GATEWAY_API_KEY) {
    console.error("Missing AI_GATEWAY_API_KEY in .env (or use --dry-run to test without one).");
    process.exit(1);
  }
  const manifest = readManifest();
  const set = readTwohopSet();
  const cfg = twohopScoringConfig();
  const judge = createTwohopJudge({ judges: cfg.judges, promptVersion: cfg.promptVersion, concurrency: cfg.concurrency, dryRun: args.dryRun });
  console.log(`two-hop: ${set.items.length} questions (${set.set_version}, ${set.excluded.length} excluded), prompt ${TWOHOP_PROMPT_VERSION}`);
  console.log(`scoring: judge ${cfg.judges.join(", ")}, prompt ${cfg.promptVersion}${args.dryRun ? " (dry run: judge not called)" : ""}`);
  const uncovered = manifest.images.filter((i) => !set.items.some((it) => it.id === i.id) && !set.excluded.some((e) => e.id === i.id)).length;
  if (uncovered) console.log(`  ⚠ ${uncovered} photo(s) have no two-hop question: re-import the question set`);

  if (args.rescore) return rescoreAll(set, manifest.images, judge);
  for (const model of args.models) {
    const out = await runTwohop(model, set, manifest.images, args, judge);
    print2x2(model, args.dryRun, out, set.items);
  }
  console.log(`judge: ${judge.stats.apiCalls} API call(s), ${judge.stats.savedVerdictsUsed} saved verdict(s) reused`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Fatal error:", err?.message ?? err);
    process.exit(1);
  });
}
