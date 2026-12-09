import * as fs from "fs";
import * as path from "path";
import { ROOT } from "./manifest";

export interface ScoringConfig {
  judges: string[];
  promptVersion: string;
  concurrency: number;
}

const DEFAULTS: ScoringConfig = { judges: ["anthropic/claude-haiku-5.5"], promptVersion: "judge-v4", concurrency: 4 };

export function scoringConfig(): ScoringConfig {
  const file = path.join(ROOT, "whereabouts.config.json");
  const raw = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf-8")).scoring ?? {} : {};
  return { ...DEFAULTS, ...raw };
}

// The two-hop track's judge (src/judge-twohop.ts): "scoring.twohop" in whereabouts.config.json.
export interface TwohopScoringConfig {
  judges: string[];
  promptVersion: string;
  concurrency: number;
}

export function twohopScoringConfig(): TwohopScoringConfig {
  const file = path.join(ROOT, "whereabouts.config.json");
  const raw = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf-8")).scoring?.twohop : undefined;
  if (!raw?.judges?.length || !raw?.promptVersion) {
    throw new Error(`"scoring.twohop" in whereabouts.config.json needs "judges" and "promptVersion".`);
  }
  return { concurrency: 4, ...raw };
}
