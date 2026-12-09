# Whereabouts

A geolocation benchmark for vision-language models. Each model sees one street-level
photo at a time and names the **country**, **state or province**, and **city**. It earns a
point for each part it gets right.

**Leaderboard:** _add your Vercel URL here_

The test set (76 photos, one per city, 48 countries) is kept private so it can't leak into
training data. Only aggregate scores are published. The code (runner, scoring and
the place-name judge) is open, so you can run it on your own photos.

## Results

| # | Model | Score (95% range) | Country | State | City |
|---|---|---|---|---|---|
| 1 | Claude Opus 5.5 | 96.9% (93%–100%) | 99% | 96% | 96% |
| 2 | GPT-6.2 Astra | 96.5% (93%–100%) | 99% | 96% | 95% |
| 3 | Gemini 3.8 Flash | 93.8% (89%–98%) | 97% | 92% | 92% |
| 4 | Grok 4.7 | 77.5% (70%–86%) | 91% | 69% | 72% |

76 photos, test set version `c3b96648`, prompt v1, place names judged by Claude Haiku 5.5, reasoning off (Grok 4.7 can't turn reasoning off, so it runs at its lowest setting, "low"). Run November 2026. Models whose ranges overlap are effectively tied. One photo is scored on country and city only (its state level couldn't be determined), so the maximum is 227 points. The place-name judge matched blind human labels on 122 of 124 decided questions (both disagreements were labelling mistakes; 1 unsure, excluded); see the Methodology page.

## Two-hop track

The same photos, a different question. Instead of naming the place, the model answers a
question that needs it, such as "Name a famous landmark in this city." It has to recognise
the place, then use what it knows about it.

| # | Model | Correct (95% range) | On our list | Another real answer | Wrong |
|---|---|---|---|---|---|
| 1 | Claude Opus 5.5 | 97.4% (93%–100%) | 71 | 3 | 2 |
| 2 | GPT-6.2 Astra | 94.7% (89%–99%) | 67 | 5 | 4 |
| 3 | Gemini 3.8 Flash | 93.4% (87%–99%) | 68 | 3 | 5 |
| 4 | Grok 4.7 | 81.6% (72%–89%) | 61 | 1 | 14 |

76 questions (question set `twohop-set-v1`), prompt `twohop-v1`, answers judged by Claude
Sonnet 5.5 (`twohop-judge-v1`). Run December 2026. An answer is correct if it is on the
accepted list or is another real, specific answer in that city; the list is a reference, not
the only right answers. Comparing each photo's two results:

| Model | Right city, answered | Right city, missed | Wrong city, still answered | Wrong city, missed |
|---|---|---|---|---|
| Claude Opus 5.5 | 73 | 0 | 1 | 2 |
| GPT-6.2 Astra | 68 | 4 | 4 | 0 |
| Gemini 3.8 Flash | 70 | 0 | 1 | 5 |
| Grok 4.7 | 54 | 1 | 8 | 13 |

## How it works

- **Prompt:** one fixed prompt (`src/models.ts`, versioned with `PROMPT_VERSION`), with reasoning off unless a run says otherwise.
- **Scoring:** 1 point each for country, state and city (`src/score.ts`). An exact match (ignoring case, accents and punctuation) counts straight away; any other name goes to an LLM judge (`src/judge.ts`, model and prompt version in `whereabouts.config.json`), which sees only the answer key and the guess. Every verdict is saved in `verdicts/` and reused, so rescoring is free and repeatable.
- **Uncertainty:** each score comes with a 95% bootstrap confidence interval over the photos.
- **Refusals** score zero and are reported separately.
- **Two-hop:** one question per photo (`data/twohop.json`, private), asked in a fresh call that never mentions the place (`src/twohop.ts`). Answers that aren't an exact match go to a separate judge (`src/judge-twohop.ts`, `scoring.twohop` in `whereabouts.config.json`) that decides listed / another real answer / wrong. Its verdicts are saved in `verdicts/twohop-verdicts.jsonl`.
- **Features:** each model lists the visual features (clues) it says it used. `src/clues.ts` sorts them into types with keyword rules, and the site reports which types each model cites and how often they go with a correct answer.

Full details: `site/method.html`, or the Methodology page on the site. Planned work is in `ROADMAP.md`.

## Running it

```bash
npm install
cp .env.example .env          # add AI_GATEWAY_API_KEY
npm run import -- /path/to/batch1_2026-11-22   # adds a batch of photos to data/ (gitignored)
npm run bench -- --model anthropic/claude-opus-5.5 --dry-run --limit 3   # free check
npm run bench -- --model anthropic/claude-opus-5.5,openai/gpt-6.2-astra --concurrency 6
npm run rescore                     # re-score saved answers with the judge (reuses saved verdicts)
npm test                            # unit tests, no API calls
npm run judge:live                  # live check of the judge on known cases (a few cents)
npm run validate-judge              # compare the judge with the old alias-list scorer's verdicts
npm run import-twohop -- data/twohop-questions.csv   # two-hop questions → data/twohop.json
npm run twohop -- --model anthropic/claude-opus-5.5 --dry-run --limit 3   # free check
npm run twohop -- --model anthropic/claude-opus-5.5   # run the two-hop track
npm run twohop-report               # two-hop totals, 2x2, by type; private review file
npm run judge-twohop:live           # live check of the two-hop judge (costs a little)
npm run site                        # writes site/data.json (totals only)
npm run dev                         # preview the site locally
```

Place names that aren't an exact match go to the judge set in `whereabouts.config.json`
(`scoring.judges`, `scoring.promptVersion`). Every verdict is kept in
`verdicts/judge-verdicts.jsonl`; never delete that file, since re-judging can change scores.
Pin the judge to an exact model ID, and rescore every result after any change to it.

To add photos, import another batch folder (same layout) and re-run each model: only the new
photos are sent. See `LAUNCH.md`.

Any [Vercel AI Gateway](https://vercel.com/ai-gateway) model ID works. Runs resume: if
some calls fail, run the same command again and only the failed photos are retried.
Display names live in `whereabouts.config.json`.

## Project layout

```
src/import.ts     adds a batch of photos to the private test set in data/
src/run.ts        runs models, scores answers, writes results/ (gitignored)
src/models.ts     prompt + model calls via the AI Gateway
src/score.ts      three-level scoring
src/judge.ts      LLM judge for place names
src/judge-core.ts shared judge machinery: saved-verdict store, majority vote, retries
src/import-twohop.ts  two-hop questions CSV → data/twohop.json
src/twohop.ts     two-hop runner, scoring and the 2x2 with the Urban track
src/judge-twohop.ts   two-hop judge (listed / another real answer / wrong)
src/twohop-report.ts  two-hop report + private review file
src/normalize.ts  name normalization for exact matches
src/clues.ts      clue categories
scripts/build-site.mjs   results/ → site/data.json (totals only)
site/             the static website Vercel serves
```

## What's private

`data/` (photos, answer key, two-hop questions), `results/` (per-photo guesses, clue text and
two-hop answers) and `verdicts/` (judge verdicts on those) are gitignored. Only `site/data.json`, which holds totals, is committed and published.

## Licence

Code: MIT.
