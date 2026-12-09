// Writes site/data.json from results/*.json: totals only, nothing per image.
// The site/ folder is what Vercel serves; commit it after running this.
//
//   npm run site              # complete runs only (what gets published)
//   npm run site -- --preview # also include partial runs, for checking locally (don't commit)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const preview = process.argv.includes("--preview");
const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf-8"));
const config = fs.existsSync(path.join(ROOT, "whereabouts.config.json")) ? readJson(path.join(ROOT, "whereabouts.config.json")) : {};

const manifestPath = path.join(ROOT, "data", "manifest.json");
if (!fs.existsSync(manifestPath)) {
  console.error('data/manifest.json not found. Run "npm run import -- <path to a batch folder>" first.');
  process.exit(1);
}
const manifest = readJson(manifestPath);

// Clue category labels, kept in step with src/clues.ts.
const CATEGORIES = [
  ["script", "Script & language"], ["signs", "Signs & shop names"], ["roads", "Road markings & driving side"],
  ["vehicles", "Vehicles & plates"], ["architecture", "Architecture & buildings"], ["nature", "Vegetation, terrain & climate"],
  ["infrastructure", "Poles, wires & street furniture"], ["landmarks", "Landmarks"], ["interface", "Map interface & watermarks"], ["other", "Other"],
].map(([key, label]) => ({ key, label }));

const resultsDir = path.join(ROOT, "results");
const files = fs.existsSync(resultsDir) ? fs.readdirSync(resultsDir).filter((f) => f.endsWith(".json") && !f.startsWith("dryrun__")) : [];
const newMs = (config.new_days ?? 30) * 86400e3;
// The scorer every published run must have been scored with (same defaults as src/config.ts).
const scorer = {
  judges: config.scoring?.judges ?? ["anthropic/claude-haiku-5.5"],
  judgePromptVersion: config.scoring?.promptVersion ?? "judge-v4",
};
const sameScorer = (a) => JSON.stringify(a ?? null) === JSON.stringify(scorer);
const models = [];
for (const f of files) {
  const r = readJson(path.join(resultsDir, f));
  const s = r.summary;
  const complete = r.dataset?.version === manifest.version && s?.n === manifest.images.length && s?.errors === 0 && sameScorer(r.scorer);
  if (!complete && !preview) {
    const why = sameScorer(r.scorer)
      ? `${s?.answered ?? 0}/${manifest.images.length} answered, ${s?.errors ?? 0} errors. Re-run its bench command to finish it`
      : `scored with ${r.scorer ? JSON.stringify(r.scorer) : "the old ontology scorer"}, not ${JSON.stringify(scorer)}. Run npm run rescore`;
    console.warn(`  ${f}: not complete (${why}), so not published.`);
    continue;
  }
  const [provider, ...rest] = r.model.split("/");
  models.push({
    key: f.replace(/\.json$/, ""),
    model: r.model,
    name: config.models?.[r.model]?.name ?? (rest.join("/") || r.model),
    provider: config.providers?.[provider] ?? provider.charAt(0).toUpperCase() + provider.slice(1),
    reasoning: r.reasoning,
    prompt_version: r.prompt_version,
    scorer: r.scorer ?? null, // judge model(s) and judge prompt version: metadata only
    evaluated_at: r.evaluated_at,
    is_new: Date.now() - Date.parse(r.evaluated_at) < newMs,
    older: (config.older ?? []).includes(r.model),
    complete,
    // Totals only. r.rounds (per-image guesses and clue text) is deliberately left out.
    summary: {
      n: s.n, refused: s.refused, errors: s.errors, points: s.points, maxPoints: s.maxPoints,
      pct: s.pct, ci95: s.ci95, country: s.country, admin: s.admin, city: s.city,
      outcomes: s.outcomes, byRegion: s.byRegion, clues: s.clues, avgCluesPerGuess: s.avgCluesPerGuess,
    },
  });
}
models.sort((a, b) => b.summary.pct - a.summary.pct);

const regions = {};
for (const img of manifest.images) regions[img.region] = (regions[img.region] ?? 0) + 1;

// ---- Two-hop track (totals only) ----
// Published only when every current leaderboard model (not "older", reasoning off) has a
// complete two-hop run with the current question set, prompt and judge, so all models appear
// together. No per-question data is written: only scores, verdict counts, the 2x2 and
// per-type scores. Question types with fewer than 5 questions are grouped as "other".
const TYPE_LABELS = {
  landmark: "Famous landmark", religious: "Religious building", river: "River, lake or water",
  mountain: "Mountain, hill or volcano", sport: "Sports team", public: "Park, square or street",
  oldtown: "Historic district", fort: "Fort, castle or palace", museum: "Museum", other: "Other",
};
const MIN_TYPE_SIZE = 5; // same as src/twohop-report.ts
function twohopBlock(mainModels) {
  const setPath = path.join(ROOT, "data", "twohop.json");
  const dir = path.join(resultsDir, "twohop");
  if (!fs.existsSync(setPath) || !fs.existsSync(dir)) return null;
  const set = readJson(setPath);
  const promptVersion = fs.readFileSync(path.join(ROOT, "src", "twohop.ts"), "utf-8").match(/TWOHOP_PROMPT_VERSION = "([^"]+)"/)?.[1];
  const tcfg = config.scoring?.twohop ?? {};
  const tscorer = { judges: tcfg.judges ?? [], judgePromptVersion: tcfg.promptVersion };
  const counts = {};
  for (const it of set.items) counts[it.type] = (counts[it.type] ?? 0) + 1;
  const group = Object.fromEntries(set.items.map((it) => [it.id, counts[it.type] >= MIN_TYPE_SIZE ? it.type : "other"]));
  const typeN = {};
  for (const it of set.items) typeN[group[it.id]] = (typeN[group[it.id]] ?? 0) + 1;
  const slug = (m) => m.replace(/[^a-zA-Z0-9.-]+/g, "_");

  const rows = [], problems = [];
  for (const m of mainModels.filter((m) => m.reasoning === "off")) {
    const f = path.join(dir, `${slug(m.model)}.json`);
    const required = !m.older;
    if (!fs.existsSync(f)) { if (required) problems.push(`${m.model}: no two-hop results`); continue; }
    const r = readJson(f), s = r.summary;
    const complete = r.set_version === set.set_version && r.prompt_version === promptVersion &&
      JSON.stringify(r.scorer) === JSON.stringify(tscorer) && s.n === set.items.length && s.answered === s.n && s.errors === 0;
    if (!complete && !preview) {
      if (required) problems.push(`${m.model}: two-hop run not complete with ${set.set_version} / ${promptVersion} / ${JSON.stringify(tscorer)}`);
      continue;
    }
    // 2x2: city right/wrong from the main track vs two-hop right/wrong, counted per question.
    const main = readJson(path.join(resultsDir, `${m.key}.json`));
    const cells = { cityRight_hopRight: 0, cityRight_hopWrong: 0, cityWrong_hopRight: 0, cityWrong_hopWrong: 0 };
    let n2 = 0;
    const byType = {};
    for (const it of set.items) {
      const h = r.rounds[it.id], mr = main.rounds?.[it.id];
      const g = group[it.id];
      byType[g] = (byType[g] ?? 0) + (h?.correct ?? 0);
      if (!h || h.outcome === "error" || !mr || mr.outcome === "error" || mr.match?.city === "excluded") continue;
      n2++;
      cells[`${mr.breakdown?.city ? "cityRight" : "cityWrong"}_${h.correct ? "hopRight" : "hopWrong"}`]++;
    }
    rows.push({
      model: m.model, name: m.name, provider: m.provider, complete, evaluated_at: r.evaluated_at,
      score: s.score, ci95: s.ci95, n: s.n, refused: s.refused, verdicts: s.verdicts,
      twoByTwo: { n: n2, ...cells },
      byType: Object.fromEntries(Object.entries(byType).map(([k, v]) => [k, v / typeN[k]])),
    });
  }
  if (problems.length && !preview) {
    console.warn(`  two-hop not published (all leaderboard models must be complete together):\n    ${problems.join("\n    ")}`);
    return null;
  }
  if (!rows.length) return null;
  rows.sort((a, b) => b.score - a.score);
  return {
    set_version: set.set_version,
    prompt_version: promptVersion,
    scorer: tscorer,
    questions: set.items.length,
    excluded: set.excluded.length,
    types: Object.entries(typeN).sort((a, b) => b[1] - a[1]).map(([key, n]) => ({ key, label: TYPE_LABELS[key] ?? key, n })),
    models: rows,
  };
}
const twohop = twohopBlock(models);

const data = {
  generated_at: new Date().toISOString(),
  repo_url: config.repo_url || null,
  dataset: {
    name: manifest.name,
    version: manifest.version,
    images: manifest.images.length,
    countries: new Set(manifest.images.map((i) => i.answer.country)).size,
    regions,
    landmark_images: manifest.images.filter((i) => i.tags.includes("landmark")).length,
  },
  categories: CATEGORIES,
  models,
  twohop,
};
fs.writeFileSync(path.join(ROOT, "site", "data.json"), JSON.stringify(data, null, 2));
console.log(`site/data.json written: ${models.length} model run(s), two-hop ${twohop ? `${twohop.models.length} model(s)` : "not published"}${preview ? " (PREVIEW: includes partial runs, don't commit this)" : ""}.`);
