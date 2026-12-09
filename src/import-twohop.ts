// Imports the two-hop question set: one question per photo that needs the place without
// naming it ("Name a famous landmark in this city.").
//
//   npm run import-twohop -- data/twohop-questions.csv
//   npm run import-twohop -- data/twohop-questions.csv --set-version twohop-set-v2
//
// CSV columns: keep, city, country, type, question, accepted_answers (pipe-separated), note.
// A row whose keep column says "exclude: <reason>" is excluded (not run, not scored); every
// other row is kept. Each row is matched to its photo by city and country against the answer
// key in data/manifest.json (same normalizer as scoring, alternates included). Fails if a row
// matches no photo or several, if two rows match one photo, or if a photo has no row.
//
// Writes data/twohop.json (private, gitignored). Once any model has results for a set version,
// that set is frozen: a changed question set needs a new --set-version.

import * as fs from "fs";
import * as path from "path";
import { DATA_DIR, RESULTS_DIR, TestImage, readManifest } from "./manifest";
import { isExactMatch } from "./score";

export const TWOHOP_SET_PATH = path.join(DATA_DIR, "twohop.json");
export const TWOHOP_RESULTS_DIR = path.join(RESULTS_DIR, "twohop");
export const DEFAULT_SET_VERSION = "twohop-set-v1";

export interface TwohopItem {
  id: string; // photo id from data/manifest.json
  question: string;
  type: string;
  accepted: string[];
}

export interface TwohopSet {
  set_version: string;
  created_at: string;
  items: TwohopItem[];
  excluded: { id: string; reason: string }[];
}

const COLUMNS = ["keep", "city", "country", "type", "question", "accepted_answers", "note"];

// RFC 4180-style: quoted fields may hold commas, newlines and "" for a quote.
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], field = "", quoted = false;
  const s = text.replace(/^﻿/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && s[i + 1] === "\n") i++;
      row.push(field); rows.push(row); row = []; field = "";
    } else field += c;
  }
  if (quoted) throw new Error("CSV ends inside a quoted field");
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((f) => f.trim()));
}

export interface CsvRow {
  line: number; // 1-based line in the CSV, for error messages
  keep: string;
  city: string;
  country: string;
  type: string;
  question: string;
  accepted: string[];
}

export function readRows(text: string): CsvRow[] {
  const [header, ...rows] = parseCsv(text);
  if (!header || header.map((h) => h.trim().toLowerCase()).join(",") !== COLUMNS.join(",")) {
    throw new Error(`CSV header must be: ${COLUMNS.join(",")} (got: ${header?.join(",") ?? "nothing"})`);
  }
  return rows.map((r, i) => ({
    line: i + 2,
    keep: (r[0] ?? "").trim(),
    city: (r[1] ?? "").trim(),
    country: (r[2] ?? "").trim(),
    type: (r[3] ?? "").trim(),
    question: (r[4] ?? "").trim(),
    accepted: (r[5] ?? "").split("|").map((a) => a.trim()).filter(Boolean),
  }));
}

// Same normalized comparison scoring uses for exact matches (key value plus alternates).
export function rowMatches(row: CsvRow, img: TestImage): boolean {
  const alt = img.answer.alternates ?? { country: [], admin: [], city: [] };
  return isExactMatch(row.city, { value: img.answer.city, alternates: alt.city, country: img.answer.country })
    && isExactMatch(row.country, { value: img.answer.country, alternates: alt.country, country: img.answer.country });
}

// Builds the set, or throws one error listing every problem found.
export function buildTwohopSet(rows: CsvRow[], images: TestImage[], setVersion: string, now = new Date()): TwohopSet {
  const errors: string[] = [];
  const byPhoto = new Map<string, CsvRow>();
  const items: TwohopItem[] = [];
  const excluded: TwohopSet["excluded"] = [];

  for (const row of rows) {
    const where = `line ${row.line} (${row.city}, ${row.country})`;
    const hits = images.filter((img) => rowMatches(row, img));
    if (hits.length === 0) { errors.push(`${where}: matches no photo`); continue; }
    if (hits.length > 1) { errors.push(`${where}: matches ${hits.length} photos (${hits.map((h) => h.id).join(", ")}); the city alone can't say which`); continue; }
    const id = hits[0].id;
    const other = byPhoto.get(id);
    if (other) { errors.push(`${where}: same photo as line ${other.line} (${id})`); continue; }
    byPhoto.set(id, row);

    const ex = row.keep.match(/^exclude\s*:\s*(.*)$/i);
    if (ex) {
      if (!ex[1].trim()) errors.push(`${where}: "exclude:" needs a reason`);
      else excluded.push({ id, reason: ex[1].trim() });
      continue;
    }
    if (/^exclude\b/i.test(row.keep)) { errors.push(`${where}: write the keep column as "exclude: <reason>"`); continue; }
    if (!row.question) errors.push(`${where}: empty question`);
    if (!row.type) errors.push(`${where}: empty type`);
    if (!row.accepted.length) errors.push(`${where}: no accepted answers`);
    items.push({ id, question: row.question, type: row.type, accepted: row.accepted });
  }
  for (const img of images) if (!byPhoto.has(img.id)) errors.push(`photo ${img.id} has no row`);
  if (errors.length) throw new Error(`Two-hop import failed (${errors.length} problem(s)):\n  ${errors.join("\n  ")}`);

  const order = new Map(images.map((img, i) => [img.id, i]));
  const byOrder = (a: { id: string }, b: { id: string }) => order.get(a.id)! - order.get(b.id)!;
  return { set_version: setVersion, created_at: now.toISOString(), items: items.sort(byOrder), excluded: excluded.sort(byOrder) };
}

// Model results files (real runs, not dry runs) made with this set version.
export function resultsForSet(setVersion: string, resultsDir = TWOHOP_RESULTS_DIR): string[] {
  if (!fs.existsSync(resultsDir)) return [];
  return fs.readdirSync(resultsDir)
    .filter((f) => f.endsWith(".json") && !f.startsWith("dryrun__"))
    .filter((f) => JSON.parse(fs.readFileSync(path.join(resultsDir, f), "utf-8")).set_version === setVersion);
}

const sameQuestions = (a: TwohopSet, b: TwohopSet) =>
  JSON.stringify([a.set_version, a.items, a.excluded]) === JSON.stringify([b.set_version, b.items, b.excluded]);

// Writes the set unless that would change a set version that already has results.
// Returns what happened.
export function writeTwohopSet(set: TwohopSet, file = TWOHOP_SET_PATH, resultsDir = TWOHOP_RESULTS_DIR): "written" | "unchanged" {
  if (fs.existsSync(file)) {
    const prev: TwohopSet = JSON.parse(fs.readFileSync(file, "utf-8"));
    if (sameQuestions(prev, set)) return "unchanged";
    const versions = new Set([prev.set_version, set.set_version]);
    const used = [...versions].flatMap((v) => resultsForSet(v, resultsDir).map((f) => `${f} (${v})`));
    if (used.length) {
      throw new Error(
        `Refusing to overwrite ${path.basename(file)}: results exist for its question set: ${used.join(", ")}.\n` +
          `A changed question set needs a new --set-version (one no results use yet).`,
      );
    }
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(set, null, 2));
  return "written";
}

export function readTwohopSet(file = TWOHOP_SET_PATH): TwohopSet {
  if (!fs.existsSync(file)) {
    throw new Error(`No two-hop question set at ${path.relative(process.cwd(), file)}. Run "npm run import-twohop -- <csv>" first.`);
  }
  return JSON.parse(fs.readFileSync(file, "utf-8"));
}

function main() {
  const argv = process.argv.slice(2);
  const i = argv.indexOf("--set-version");
  const setVersion = i !== -1 ? argv[i + 1] : DEFAULT_SET_VERSION;
  const csvPath = argv.find((a, j) => !a.startsWith("--") && (i === -1 || j !== i + 1));
  if (!csvPath || !setVersion) {
    console.error("Usage: npm run import-twohop -- <questions.csv> [--set-version twohop-set-vN]");
    process.exit(1);
  }
  const manifest = readManifest();
  const set = buildTwohopSet(readRows(fs.readFileSync(csvPath, "utf-8")), manifest.images, setVersion);
  const what = writeTwohopSet(set);
  const types = new Map<string, number>();
  for (const it of set.items) types.set(it.type, (types.get(it.type) ?? 0) + 1);
  console.log(
    `${what === "written" ? "Wrote" : "Unchanged:"} ${path.relative(process.cwd(), TWOHOP_SET_PATH)} (${set.set_version}): ` +
      `${set.items.length} question(s), ${set.excluded.length} excluded, ${manifest.images.length} photos.`,
  );
  console.log(`By type: ${[...types].sort((a, b) => b[1] - a[1]).map(([t, n]) => `${t} ${n}`).join(", ")}`);
}

if (require.main === module) {
  try {
    main();
  } catch (err: any) {
    console.error(err?.message ?? err);
    process.exit(1);
  }
}
