// Generic parts of an LLM judge panel, shared by the main-track judge (src/judge.ts) and the
// two-hop judge (src/judge-twohop.ts):
//   - saved-verdict cache, loaded from an append-only JSONL store
//   - append-only store: new verdicts are appended, never rewritten or removed
//   - odd-number panel check (so a majority always exists) and majority vote helper
//   - retries, a concurrency limit, and in-flight dedupe of identical requests
//
// What a judge asks and how its verdicts look are parameters: the system prompt, a prompt
// builder, a zod output schema, a verdict key function and the store path.
//
// A verdicts store is a PERMANENT RECORD. Never delete, clear, truncate or rewrite one.

import * as fs from "fs";
import * as path from "path";
import { generateObject } from "ai";
import { z } from "zod";
import { providerOptions } from "./models";

// One judge model call: returns the raw object, which the core validates with the schema.
export type CoreCall = (model: string, system: string, prompt: string, promptVersion: string) => Promise<unknown>;

export class JudgeError extends Error {}

// A gateway call that picks the output schema by prompt version, so a prompt version's
// schema can never change under it.
export function gatewayCallFor(schemas: Record<string, z.ZodTypeAny>): CoreCall {
  return async (model, system, prompt, promptVersion) => {
    const schema = schemas[promptVersion];
    if (!schema) throw new Error(`No output schema for judge prompt version "${promptVersion}"`);
    const { object } = await generateObject({
      model,
      schema,
      system,
      prompt,
      // No temperature: Haiku 5.5 doesn't support it (the gateway ignores it with a warning).
      // Repeatability comes from the saved verdicts instead.
      maxOutputTokens: 300,
      providerOptions: providerOptions(model, "off") as any,
      abortSignal: AbortSignal.timeout(60_000),
    });
    return object;
  };
}

export interface CoreOptions<I extends object, V extends object> {
  judges: string[];
  promptVersion: string;
  system: string;
  buildPrompt(input: I): string;
  schema: z.ZodType<V>;
  // The verdict's fields, in the order they are stored and returned.
  fields: (keyof V)[];
  verdictKey(input: I, model: string, promptVersion: string): string;
  storePath: string | null; // null: don't read or write a verdicts file (live tests)
  call: CoreCall;
  describe(input: I): string; // for error messages, e.g. "a city field"
  configName: string; // for error messages, e.g. "scoring.judges"
  concurrency?: number;
  retryDelayMs?: number;
}

export interface JudgeStats {
  apiCalls: number;
  savedVerdictsUsed: number;
}

export interface JudgeCore<I, V> {
  // Every panel member's verdict for this input (saved ones first, then the API).
  judgeAll(input: I): Promise<V[]>;
  stats: JudgeStats;
  judges: string[];
  promptVersion: string;
}

// Strict majority: true when more than half the verdicts satisfy `pred`.
export function majority<V>(verdicts: V[], pred: (v: V) => boolean): boolean {
  return verdicts.filter(pred).length * 2 > verdicts.length;
}

function pick<V extends object>(obj: any, fields: (keyof V)[]): V {
  const out: any = {};
  for (const f of fields) out[f] = obj[f];
  return out;
}

export function createJudgeCore<I extends object, V extends object>(opts: CoreOptions<I, V>): JudgeCore<I, V> {
  const { judges, promptVersion, system, storePath, call, fields } = opts;
  if (!judges.length || judges.length % 2 === 0) {
    throw new Error(`${opts.configName} must list an odd number of judge models (got ${judges.length}), so a majority always exists.`);
  }
  const retryDelayMs = opts.retryDelayMs ?? 3000;
  const stats: JudgeStats = { apiCalls: 0, savedVerdictsUsed: 0 };

  const saved = new Map<string, V>();
  if (storePath && fs.existsSync(storePath)) {
    const lines = fs.readFileSync(storePath, "utf-8").split("\n");
    lines.forEach((line, i) => {
      if (!line.trim()) return;
      let rec: any;
      try {
        rec = JSON.parse(line);
      } catch {
        throw new Error(`${path.relative(process.cwd(), storePath)} line ${i + 1} is not valid JSON. Fix it by hand; never delete the file.`);
      }
      saved.set(rec.key, pick<V>(rec, fields));
    });
  }

  // Concurrency limit across all judge calls made through this panel.
  let active = 0;
  const waiting: (() => void)[] = [];
  const limit = Math.max(1, opts.concurrency ?? 4);
  async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (active >= limit) await new Promise<void>((r) => waiting.push(r));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      waiting.shift()?.();
    }
  }

  const inFlight = new Map<string, Promise<V>>();

  async function callWithRetry(model: string, input: I): Promise<V> {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        stats.apiCalls++;
        const raw = await withSlot(() => call(model, system, opts.buildPrompt(input), promptVersion));
        return pick<V>(opts.schema.parse(raw), fields);
      } catch (err) {
        lastErr = err;
        if (attempt < 2) await new Promise((r) => setTimeout(r, retryDelayMs * (attempt + 1)));
      }
    }
    throw new JudgeError(`Judge ${model} failed after 3 attempts on ${opts.describe(input)}: ${String((lastErr as any)?.message ?? lastErr)}`);
  }

  async function oneJudge(model: string, input: I): Promise<V> {
    const key = opts.verdictKey(input, model, promptVersion);
    const have = saved.get(key);
    if (have) {
      stats.savedVerdictsUsed++;
      return have;
    }
    const pending = inFlight.get(key);
    if (pending) return pending;
    const p = (async () => {
      const v = await callWithRetry(model, input);
      saved.set(key, v);
      if (storePath) {
        fs.mkdirSync(path.dirname(storePath), { recursive: true });
        const rec = { key, ...input, ...v, judge: model, promptVersion, judged_at: new Date().toISOString() };
        fs.appendFileSync(storePath, JSON.stringify(rec) + "\n");
      }
      return v;
    })();
    inFlight.set(key, p);
    try {
      return await p;
    } finally {
      inFlight.delete(key);
    }
  }

  return {
    judgeAll: (input) => Promise.all(judges.map((m) => oneJudge(m, input))),
    stats,
    judges,
    promptVersion,
  };
}
