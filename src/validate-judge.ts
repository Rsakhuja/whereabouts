// Validates the judge-based scorer against the old ontology scorer's saved verdicts.
//
//   npm run validate-judge            # counts how many judge calls are needed, makes none
//   npm run validate-judge -- --yes   # runs them (costs money unless all verdicts are saved)
//   options: --prompt judge-v2   --judges a,b,c   (default: the config)
//            --tag NAME          (output files get __NAME; default: none)
//
// Scores every field in results/ontology-baseline.jsonl with the current flow (no answer /
// hedge / exact / judge), using the CURRENT answer key from data/manifest.json (including
// alternates), and compares with the ontology verdict. Judge verdicts go to the permanent
// verdicts/judge-verdicts.jsonl like every other scoring path, so a later rescore reuses them.
//
// Writes every disagreement to results/judge-disagreements.csv (private: quotes answers and
// guesses). Prints aggregate numbers only.

import * as dotenv from "dotenv";
import * as fs from "fs";
import * as path from "path";
import { scoringConfig } from "./config";
import { createJudge, JudgeError, VERDICTS_PATH, verdictKey } from "./judge";
import { readManifest, RESULTS_DIR } from "./manifest";
import { fieldKeys, isExactMatch, isHedge, scoreField } from "./score";
import { isNonAnswer } from "./models";
import { Field, MatchVia } from "./types";

dotenv.config({ path: path.resolve(__dirname, "../.env") });

const BASELINE = path.join(RESULTS_DIR, "ontology-baseline.jsonl");
const FIELDS: Field[] = ["country", "state_province", "city"];

interface BaselineLine {
  photo: string;
  model: string;
  field: Field;
  answer: string;
  guess: string | null;
  ontology: boolean;
  unresolved: boolean;
}

interface Row extends BaselineLine {
  key: string;
  keyChanged: boolean; // the answer key for this field changed since the baseline was taken
  judge: boolean;
  via: MatchVia;
  reason: string;
}

// 2×2 table: o = ontology, j = new scorer. Returns agreement and Cohen's kappa.
export function agreement(rows: { ontology: boolean; judge: boolean }[]) {
  const t = { oc_jc: 0, oc_jw: 0, ow_jc: 0, ow_jw: 0 };
  for (const r of rows) {
    if (r.ontology && r.judge) t.oc_jc++;
    else if (r.ontology) t.oc_jw++;
    else if (r.judge) t.ow_jc++;
    else t.ow_jw++;
  }
  const n = rows.length;
  const po = n ? (t.oc_jc + t.ow_jw) / n : NaN;
  const oC = (t.oc_jc + t.oc_jw) / n, jC = (t.oc_jc + t.ow_jc) / n;
  const pe = oC * jC + (1 - oC) * (1 - jC);
  const kappa = pe === 1 ? NaN : (po - pe) / (1 - pe);
  return { n, table: t, agreement: po, kappa };
}

const csv = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;

async function main() {
  const argv = process.argv;
  const go = argv.includes("--yes");
  const arg = (f: string) => (argv.indexOf(f) !== -1 ? argv[argv.indexOf(f) + 1] : undefined);
  const tag = arg("--tag");
  const OUT_CSV = path.join(RESULTS_DIR, "validation", `judge-disagreements${tag ? `__${tag}` : ""}.csv`);
  const OUT_JSON = path.join(RESULTS_DIR, "validation", `judge-validation${tag ? `__${tag}` : ""}.json`);
  if (!fs.existsSync(BASELINE)) {
    console.error(`${path.relative(process.cwd(), BASELINE)} not found. It's a fixed record of the old ontology scorer's verdicts and can't be regenerated.`);
    process.exit(1);
  }
  // Lines starting with "#" are notes (the file's header), not data.
  const baseline: BaselineLine[] = fs.readFileSync(BASELINE, "utf-8").split("\n").filter((l) => l.trim() && !l.startsWith("#")).map((l) => JSON.parse(l));
  const manifest = readManifest();
  const byId = new Map(manifest.images.map((i) => [i.id, i]));
  const missing = baseline.filter((b) => !byId.has(b.photo));
  if (missing.length) {
    console.error(`${missing.length} baseline line(s) refer to photos no longer in the test set.`);
    process.exit(1);
  }

  const base = scoringConfig();
  const cfg = { ...base, judges: arg("--judges")?.split(",").map((s) => s.trim()) ?? base.judges, promptVersion: arg("--prompt") ?? base.promptVersion };
  const judge = createJudge({ judges: cfg.judges, promptVersion: cfg.promptVersion, concurrency: cfg.concurrency });
  console.log(`judge ${cfg.judges.join(", ")}, prompt ${cfg.promptVersion}; ${baseline.length} baseline fields\n`);

  // How many fields need the judge, and how many of those already have a saved verdict.
  const saved = new Set<string>();
  if (fs.existsSync(VERDICTS_PATH)) {
    for (const l of fs.readFileSync(VERDICTS_PATH, "utf-8").split("\n")) if (l.trim()) saved.add(JSON.parse(l).key);
  }
  const needJudge = new Set<string>();
  const newCalls = new Set<string>();
  for (const b of baseline) {
    const k = fieldKeys(byId.get(b.photo)!.answer)[b.field];
    const g = b.guess ?? "";
    if (isNonAnswer(g) || isHedge(g, k) || isExactMatch(g, k)) continue;
    for (const m of cfg.judges) {
      const vk = verdictKey({ field: b.field, country: k.country, value: k.value, alternates: k.alternates, guess: g.trim() }, m, cfg.promptVersion);
      needJudge.add(vk);
      if (!saved.has(vk)) newCalls.add(vk);
    }
  }
  console.log(`fields needing the judge: ${needJudge.size} unique (judge × answer × guess); already saved: ${needJudge.size - newCalls.size}; new judge calls needed: ${newCalls.size}`);
  if (newCalls.size && !go) {
    console.log(`\nNo calls made. Re-run with "npm run validate-judge -- --yes" to make the ${newCalls.size} call(s).`);
    return;
  }

  // Capture the judge's reason for each judged field.
  const reasons = new Map<string, string>();
  const inner = judge.judgeField;
  judge.judgeField = async (input) => {
    const v = await inner(input);
    reasons.set(`${input.field}|${input.country}|${input.value}|${input.guess}`, v.reason);
    return v;
  };

  let rows: Row[];
  try {
    rows = await Promise.all(
      baseline.map(async (b) => {
        const k = fieldKeys(byId.get(b.photo)!.answer)[b.field];
        const g = b.guess ?? "";
        const r = await scoreField(b.field, g, k, judge);
        const reason =
          r.via === "judge" ? reasons.get(`${b.field}|${k.country}|${k.value}|${g.trim()}`) ?? ""
          : r.via === "exact" ? "exact match" : r.via === "hedge" ? "hedge: names several places" : "no answer";
        const key = [k.value, ...k.alternates].join(" | ");
        const keyChanged = b.answer !== k.value || k.alternates.length > 0;
        return { ...b, key, keyChanged, judge: r.correct, via: r.via, reason };
      }),
    );
  } catch (err) {
    if (err instanceof JudgeError) {
      console.error(`\n${err.message}\nVerdicts saved so far are kept; re-run to continue.`);
      process.exit(1);
    }
    throw err;
  }

  const pct = (x: number) => (Number.isNaN(x) ? "n/a" : `${(x * 100).toFixed(1)}%`);
  const k3 = (x: number) => (Number.isNaN(x) ? "n/a" : x.toFixed(3));
  const summary: Record<string, ReturnType<typeof agreement>> = {};
  const report = (label: string, rs: Row[]) => {
    const a = agreement(rs);
    summary[label] = a;
    const t = a.table;
    console.log(`\n${label}: n=${a.n}, agreement ${pct(a.agreement)}, kappa ${k3(a.kappa)}`);
    console.log(`                     judge correct   judge wrong`);
    console.log(`  ontology correct   ${String(t.oc_jc).padStart(13)}   ${String(t.oc_jw).padStart(11)}`);
    console.log(`  ontology wrong     ${String(t.ow_jc).padStart(13)}   ${String(t.ow_jw).padStart(11)}`);
  };
  report("Overall", rows);
  for (const f of FIELDS) report(f, rows.filter((r) => r.field === f));

  const dis = rows.filter((r) => r.ontology !== r.judge);
  fs.mkdirSync(path.dirname(OUT_CSV), { recursive: true });
  fs.writeFileSync(
    OUT_CSV,
    ["photo,model,field,key,guess,ontology,judge,via,ontology_unresolved,key_changed,reason"]
      .concat(dis.map((r) => [r.photo, r.model, r.field, r.key, r.guess, r.ontology ? "correct" : "wrong", r.judge ? "correct" : "wrong", r.via, r.unresolved, r.keyChanged, r.reason].map(csv).join(",")))
      .join("\n") + "\n",
  );

  // Aggregate summary of the disagreements (no names printed).
  console.log(`\nDisagreements: ${dis.length}`);
  const group = (label: string, keyOf: (r: Row) => string) => {
    const c: Record<string, number> = {};
    for (const r of dis) c[keyOf(r)] = (c[keyOf(r)] ?? 0) + 1;
    console.log(`  by ${label}: ${Object.entries(c).map(([k, v]) => `${k} ${v}`).join(", ") || "none"}`);
  };
  group("direction", (r) => (r.ontology ? "ontology✓/judge✗" : "ontology✗/judge✓"));
  group("decided by", (r) => r.via);
  group("field", (r) => r.field);
  group("model", (r) => r.model);
  group("ontology had it unresolved", (r) => String(r.unresolved));
  group("answer key changed since baseline", (r) => String(r.keyChanged));
  const same = dis.filter((r) => !r.keyChanged);
  console.log(`  disagreements on fields whose key did NOT change: ${same.length}`);

  // Aggregates only (no names), for the methodology write-up.
  fs.writeFileSync(OUT_JSON, JSON.stringify({
    judges: cfg.judges, promptVersion: cfg.promptVersion, dataset: manifest.version, run_at: new Date().toISOString(),
    summary, disagreements: dis.length, disagreementsKeyUnchanged: same.length,
    keyChangedFields: rows.filter((r) => r.keyChanged).length,
  }, null, 2));
  console.log(`\nJudge API calls ${judge.stats.apiCalls}, saved verdicts reused ${judge.stats.savedVerdictsUsed}.`);
  console.log(`Disagreements written to ${path.relative(process.cwd(), OUT_CSV)}, aggregates to ${path.relative(process.cwd(), OUT_JSON)} (both private).`);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
