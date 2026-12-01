import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import {
  MEMORY_SEARCH_LIMIT,
  MEMORY_SEARCH_SQL,
  MEMORY_TOUCH_FACTS_SQL,
  MEMORY_TOUCH_NOTES_SQL,
} from "./memoryStore.ts";
import { writeFileIfChanged } from "./registry.ts";

/** Where the CLI lives, relative to the main bot's workspace; `bots.sqlite` is three folders up. */
export const MEMORY_CLI_PATH = ".bot/memory.mjs";

/**
 * Agents cannot reach the bot server, so they search memory with this script. It runs the server's
 * own search statement against `bots.sqlite`, so both always return the same hits.
 */
export const MEMORY_CLI_SOURCE = `// Written by the bot server on startup; edits are overwritten.
// Usage: node ${MEMORY_CLI_PATH} search <words...> | show <id...>
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const DB_PATH = fileURLToPath(new URL("../../../bots.sqlite", import.meta.url));
const SEARCH_SQL = ${JSON.stringify(MEMORY_SEARCH_SQL)};
const TOUCH_SQL = { f: ${JSON.stringify(MEMORY_TOUCH_FACTS_SQL)}, n: ${JSON.stringify(MEMORY_TOUCH_NOTES_SQL)} };
const LIMIT = ${MEMORY_SEARCH_LIMIT};
const SHOW_SQL = {
  f: "SELECT * FROM bot_facts WHERE id = ?",
  n: "SELECT * FROM bot_notes WHERE id = ?",
  b: "SELECT * FROM bot_bans WHERE id = ?",
  r: "SELECT rowid AS id, thread_id, status, outcome, artifacts_json, domains_json, skills_json, received_at FROM bot_session_receipts WHERE rowid = ?",
};

const [command, ...args] = process.argv.slice(2);

function search(query) {
  const tokens = query.trim().split(/\\s+/).filter((token) => token.length > 0);
  if (tokens.length === 0) return usage();
  const now = new Date().toISOString();
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  const rows = db.prepare(SEARCH_SQL).all({ query: query.trim(), tokens: JSON.stringify(tokens), now, limit: LIMIT });
  db.close();
  console.log(rows.length === 0 ? "No matches." : rows.map((row) => row.line).join("\\n"));
  try {
    const writer = new DatabaseSync(DB_PATH);
    writer.exec("PRAGMA busy_timeout = 2000");
    for (const kind of ["f", "n"]) {
      const ids = rows.filter((row) => row.kind === kind).map((row) => row.id);
      if (ids.length > 0) writer.prepare(TOUCH_SQL[kind]).run({ ids: JSON.stringify(ids), now });
    }
    writer.close();
  } catch {
    // Read-only sandboxes cannot count the use; the search itself already answered.
  }
}

function show(ids) {
  if (ids.length === 0) return usage();
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  for (const id of ids) {
    const match = /^([fnbr])([0-9]+)$/.exec(id.trim());
    const row = match ? db.prepare(SHOW_SQL[match[1]]).get(Number(match[2])) : undefined;
    console.log(row === undefined ? id + " not found" : id.trim() + " " + JSON.stringify(row));
  }
  db.close();
}

function usage() {
  console.error("Usage: node ${MEMORY_CLI_PATH} search <words...> | show <id...>");
  process.exitCode = 1;
}

if (command === "search") search(args.join(" "));
else if (command === "show") show(args);
else usage();
`;

/** `workspace` is the main bot's workspace folder. */
export const writeMemoryCli = Effect.fn("bot.memory.writeCli")(function* (workspace: string) {
  const path = yield* Path.Path;
  yield* writeFileIfChanged(path.join(workspace, MEMORY_CLI_PATH), MEMORY_CLI_SOURCE);
});
