# Whereabouts

A geolocation benchmark for vision-language models. Each model sees one street-level photo
and names the country, state/province and city; 1 point per correct level (max 3 per photo).
Models are called through the Vercel AI Gateway. The website in site/ is static and shows
totals only.

## Privacy rules (never break these)
- data/ (photos + answer key), results/ (per-photo guesses and clue text) and verdicts/
  (judge verdicts, which quote guesses and answers) are private. Never commit, print in full,
  upload or share them. All three are in .gitignore; keep it that way.
- Only site/data.json (totals) is published. Never add per-photo data to it.
- Never print, log or commit .env, .env.local or the AI_GATEWAY_API_KEY.
- Before any commit, check `git status` shows nothing from data/, results/ or verdicts/.

## Judge verdicts (never break this)
- verdicts/judge-verdicts.jsonl is the permanent record of every grading decision.
  NEVER delete, clear, truncate or rewrite it. Re-judging can change published scores.
  New verdicts are only appended. Only when the user retires a prompt version are its
  verdicts moved (not deleted) to verdicts/archive/ (judge-v1 to v3: archive/judge-v1-v3.jsonl).
- Rescoring with the same judge and prompt version must make zero API calls.
- verdicts/twohop-verdicts.jsonl (two-hop track) has the same rule: NEVER delete, clear,
  truncate or rewrite it; only append. Retired two-hop prompt versions are moved, not deleted,
  to verdicts/archive/.

## Pin the judge, rescore on change
- "scoring.judges" in whereabouts.config.json holds exact gateway model IDs (check
  https://vercel.com/ai-gateway/models; no -latest / -preview / -exp, don't guess IDs).
- Any change to the judge models or "scoring.promptVersion" means: npm run rescore on every
  results file (this calls the judge for every non-exact field, so it costs money: ask first),
  then npm run site. The site won't publish a run scored with a different judge, and bench
  refuses to add answers to one.
- Current judge: anthropic/claude-haiku-5.5, prompt judge-v4.
- Judge prompt examples must never name places from any batch. Use places outside the test set.
  (judge-v4 predates this rule and keeps its examples; any new prompt version must follow it.)

## Don't change without asking
- The prompt in src/models.ts (changing it invalidates all existing results).
- Scoring in src/score.ts, the judge prompts in src/judge.ts, the "scoring" block in
  whereabouts.config.json (judge models, prompt version), and the screening settings in src/import.ts.
  A prompt change needs a new prompt version string; never edit an existing one.
- Never swap, drop or relabel photos because of how models did on them.

## Commands
- npm run import -- <batch folder>   add a batch of photos to data/
- npm run bench -- --model <id>      run a model (only runs photos it hasn't answered)
- npm run bench -- --model <id> --dry-run --limit 3   free test, no API calls
- npm run rescore                    re-score saved answers (uses saved verdicts first; new ones cost money)
- npm test                           unit tests (no API calls)
- npm run judge:live                 live judge check on known cases (costs a few cents, ask first)
- npm run validate-judge             compare the judge with the old ontology scorer's fixed baseline
                                     (results/ontology-baseline.jsonl; counts calls; --yes to run)
- npm run import-twohop -- data/twohop-questions.csv   build data/twohop.json (two-hop questions)
- npm run twohop -- --model <id>     run the two-hop track (--dry-run --limit 3 is free)
- npm run twohop -- --rescore        re-score two-hop answers (saved verdicts first)
- npm run twohop-report              two-hop totals, 2x2, by type; writes a private review file
- npm run judge-twohop:live          live check of the two-hop judge (costs a little, ask first)
- npm run site                       rebuild site/data.json from results/
- npm run dev                        preview the site locally

## Adding a model
1. Confirm the exact model ID on https://vercel.com/ai-gateway/models and that it accepts
   images. Prefer stable IDs over -latest / -preview / -exp. Don't guess IDs.
2. Ask before running (it costs money). Then: npm run bench -- --model <id>
   If photos end with ERROR, re-run the same command.
3. Add a display name in whereabouts.config.json under "models".
   Older models for the progression chart also go in the "older" list.
4. npm run site, then commit and push (ask first). It appears as a new leaderboard row.

## Adding photos
1. Photos must be screened against the criteria on site/method.html BEFORE any model runs on them.
2. New batch folder named batchN_YYYY-MM-DD, with sub-folders by region
   (0 Africa, 1 Asia & Middle East, 2 Oceania, 3 Europe, 4 North & Central America,
   5 South America), each with images and a results.txt answer key.
3. npm run import -- <folder>. It only checks the format (no empty fields, clean "(or X)"
   alternates, no duplicate IDs); check the answer key itself by hand.
4. Re-run every model on the leaderboard (only new photos are sent; ask first, it costs money).
   New guesses that aren't exact matches also go to the judge, which adds a small cost.
   Then npm run site. A model only appears on the site once it has answered every photo.
5. The ontology baseline only covers the first batch, so new batches can't be validated
   against it. Check new judge verdicts by hand (results/validation/ has the human-check setup).

## Working style
- If something fails, show the actual error. Don't make up results, model IDs or numbers.
- Keep changes small; don't refactor working code unprompted.

## Two-hop track
- Each photo also gets a question that needs the place without naming it ("Name a famous
  landmark in this city."). Questions: data/twohop-questions.csv → data/twohop.json; results:
  results/twohop/; verdicts: verdicts/twohop-verdicts.jsonl. All private; nothing per-photo
  goes into site/data.json.
- Model prompt "twohop-v1" (src/twohop.ts) never mentions the city, country or the main task.
  Judge "scoring.twohop" in whereabouts.config.json, prompt "twohop-judge-v1" (src/judge-twohop.ts).
  Same "don't change without asking" and "new version string, never edit" rules as the main track.
- Current two-hop judge: anthropic/claude-sonnet-5.5 (chosen over Haiku, which accepted made-up
  place names in the live check). Because it is the judge, Sonnet is NOT added to the leaderboard
  (it would grade its own answers). A judge must never be a model on the leaderboard.
- One score: correct = listed or valid_unlisted. There is no "listed only" score: the accepted
  list is a reference, not the only right answers. The listed / valid_unlisted split is kept as a
  diagnostic (how much rests on the judge; valid_unlisted verdicts get hand-checked).
  Excluded photos aren't scored.
- Once any model has results for a question set_version, that set is frozen: a changed set
  needs npm run import-twohop -- <csv> --set-version twohop-set-vN.
- The site publishes two-hop totals only when every leaderboard model has a complete two-hop run
  with the current question set, prompt and judge (scripts/build-site.mjs); otherwise the tab is hidden.
- It never changes the main benchmark: src/models.ts, src/score.ts, the judge-v4 prompt or
  verdicts/judge-verdicts.jsonl.
