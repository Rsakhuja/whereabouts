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
