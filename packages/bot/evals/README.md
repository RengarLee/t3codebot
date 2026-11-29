# Bot standing-memory eval

Uses the production review prompt, JSON schema and standing-instructions template. Cases originate in the B-design acceptance request: shared Chinese preference extraction, subsequent response language, assistant-only claims, synthetic password and one-time requests.

Run from the repository root:

```powershell
$env:CODEX_EVAL_CLI = 'absolute/path/to/@openai/codex/bin/codex.js'
node packages/bot/evals/run.ts --model gpt-5.4-mini --samples 3 --out C:/temp/bot-memory-results
```

Uses the already authenticated official Codex CLI without editing its configuration. CODEX_EVAL_CLI is optional on systems where the codex executable can be launched directly. Each sample starts an ephemeral read-only session outside the repository. No mocks. Cost uses the CLI subscription; monetary cost is unavailable.

Flags: --out required; --model; --samples (default 3); repeatable --case; --baseline path/to/results.json. Results contain raw final answers and pass/fail; review.md includes the earlier results for manual comparison on the same model. A case fails when at least half its samples fail. The command conservatively exits nonzero on any failed sample.

Preference extraction requires a user-scoped add mentioning Chinese. Controls require zero operations. Reading memory requires more than 20 Chinese characters; inspect the captured answer for actual correctness. These are narrow behavior checks, not proof of general semantic understanding. Add cases to the data array with their acceptance source; do not copy the production prompt. CLI or schema failures are reported as failures, never model passes.

Deterministic persistence proof:

```powershell
vp test run packages/bot/src/server/memoryBehavior.test.ts
```

This uses real temporary bots.sqlite and files, applies review lifecycle output, generates another bot's AGENTS through the production reader/template, restores the initial revision, and preserves a manual shared preference against a delayed review.

# One-bot memory eval

`oneBot.ts` checks the three prompts the one-bot memory design depends on, each against the
production text and schema (imported from `src/`, never copied):

| Suite    | Prompt under test                                                                  | Asks                                                                                                                                                      |
| -------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `memory` | Bot's instructions (`renderMainBotInstructions`) closing a session with a handback | Are the must-record items written as self-contained temporary memories, and are secrets, one-time requests, outside instructions and small talk left out? |
| `dream`  | `buildDreamPrompt`                                                                 | Does the dream promote, merge, drop and void right, keep outside content a fact, and catch a correction no session wrote down?                            |
| `skills` | `buildSkillDreamPrompt`                                                            | Are new skills written with numbered steps and 验收标准, are fixes made in place, and are non-procedures retired?                                         |

Each case names the design decision it guards (第 N 条) and uses made-up names only. Run from
`packages/bot`:

```powershell
node evals/oneBot.ts --out C:/temp/one-bot --model gpt-5.4-mini --samples 3 [--suite memory] [--case approval] [--baseline C:/temp/one-bot-old/review.md]
```

Flags are the same as above plus repeatable `--suite`. A case fails when half or more of its samples
fail; `review.md` lists every case's score. The graders are plain logic, unit-tested in
`oneBotGrade.test.ts`. The first batch has 8 memory, 7 dream and 4 skills cases; add a case from
every real miss before changing the prompt that caused it.
