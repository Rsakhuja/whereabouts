# Maintenance checklist

The first launch is done. These are the recurring jobs.

## Adding a model
1. Find the exact model ID on https://vercel.com/ai-gateway/models and check it accepts images.
   Prefer stable IDs over ones ending in `-latest`, `-preview` or `-exp`.
2. Free check: `npm run bench -- --model <id> --dry-run --limit 3`
3. Real run (costs money): `npm run bench -- --model <id>`. If any photos show ERROR at the end,
   run the same command again.
4. Put its display name in `whereabouts.config.json` under `"models"`.
5. `npm run site`, check it with `npm run dev`, then commit and push. Vercel redeploys on its own.

## Adding photos
1. Screen the new photos against the criteria on the Methodology page, before running any model on them.
2. Put them in a new folder named `batchN_YYYY-MM-DD` with the date you add it
   (e.g. `batch2_2026-12-15`), laid out like batch 1: sub-folders 0–5 by region
   (0 Africa, 1 Asia & Middle East, 2 Oceania, 3 Europe, 4 North & Central America,
   5 South America), each with the images and a `results.txt` answer key.
   Accepted alternate names go in brackets: `Porto District (or Porto)`.
3. `npm run import -- /path/to/batch2_2026-12-15`. It only checks the format, so check the
   answer key itself by hand.
4. Re-run the same bench command for every model on the leaderboard. Only the new photos are
   sent. Guesses that aren't exact matches also go to the place-name judge.
5. Spot-check the judge's new verdicts by hand (see `results/validation/human-check-README.md`).
6. `npm run site`, commit, push. A model only shows on the site once it has answered every
   photo, so do step 4 for all models before step 6.

## Changing the judge
Changing `scoring.judges` or `scoring.promptVersion` in `whereabouts.config.json` means
rescoring everything: `npm run rescore` (it calls the judge again for every non-exact name,
so it costs money), then `npm run site`. Add new prompt text as a new version in
`src/judge.ts`; never edit an existing one.

## Before every push
`git status` must show nothing from `data/`, `results/` or `verdicts/`. They're gitignored and
stay on your machine. `verdicts/judge-verdicts.jsonl` is the permanent record of every grading
decision: never delete it.
