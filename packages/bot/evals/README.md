# Bot memory v2 eval

Uses the production session, chat review and dream prompts and output schemas. Synthetic cases cover a standing language preference, reading exported memory, assistant-only claims, secrets, one-time requests, outside-content handbacks, promotion, unconfirmed global inferences and same-name conflicts. Their source is the one-bot v2 memory acceptance request of 2026-12-01.

Run from the repository root:

```powershell
$env:CODEX_EVAL_CLI = 'absolute/path/to/@openai/codex/bin/codex.js'
node packages/bot/evals/run.ts --model gpt-6.1-sol --samples 3 --out C:/temp/bot-memory-results
```

Uses the already authenticated official Codex CLI without editing its configuration. CODEX_EVAL_CLI is optional on systems where the codex executable can be launched directly. Each sample starts an ephemeral read-only session outside the repository. No mocks. Cost uses the CLI subscription; monetary cost is unavailable.

Flags: --out required; --model; --samples (default 3); repeatable --case; --baseline path/to/results.json. Results contain raw final answers and pass/fail; review.md includes the earlier results for manual comparison on the same model. A case fails when at least half its samples fail. The command conservatively exits nonzero on any failed sample.

Preference extraction requires a note mentioning Chinese and the ID of the user message that taught it. Controls require zero memories. The response-language case reads the generated AGENTS.md in the session workspace. Its completed receipt must contain an outcome with more than 20 Chinese characters. The website-ban case reads an exported ban and must identify both its exact host and its subdomain coverage without visiting the site. Dream cases require promotion, rejection of a one-time instruction, no pinned external rule, and no replacement of an ambiguous namesake. An outside-content session must return no memories. Inspect the captured answers as well as the scores. These are narrow checks, not proof of general understanding. Add dream fixtures in `dreamCases.ts` and rejection tests in `run.test.ts`. Import production prompts and schemas. CLI or schema failures count as failures.

Deterministic persistence proof:

```powershell
vp test run packages/bot/src/server/handback.test.ts packages/bot/src/server/dream.test.ts packages/bot/src/server/memoryStore.test.ts packages/bot/src/server/memoryExport.test.ts packages/bot/evals/run.test.ts
```

These tests use temporary `bots.sqlite` databases and files. They apply handback and dream lifecycle output, check search and heat, export memory views, and verify correction and migration behavior.
