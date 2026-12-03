// @effect-diagnostics nodeBuiltinImport:off -- Shares the bot store's node:sqlite connection.
import type * as NodeSqlite from "node:sqlite";

import * as Effect from "effect/Effect";

import { MEMORY_HALF_LIFE_DAYS } from "../memoryHeat.ts";
import type { BotStoreError } from "./db.ts";

export type MemoryStatus = "temp" | "active" | "archived" | "void";
export type FactSource = "user" | "inferred" | "external";
/** Outside content may only ever become a fact, so a note's source has no `external`. */
export type NoteSource = "user" | "inferred";

interface MemoryItemBase {
  readonly id: number;
  readonly text: string;
  /** Empty means global. */
  readonly domains: ReadonlyArray<string>;
  readonly status: MemoryStatus;
  readonly supersededBy: number | null;
  readonly pinned: boolean;
  readonly uses: number;
  readonly lastUsedAt: string | null;
  readonly threadId: string | null;
  readonly messageId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface FactItem extends MemoryItemBase {
  readonly kind: "fact";
  readonly entity: string;
  readonly source: FactSource;
}

export interface NoteItem extends MemoryItemBase {
  readonly kind: "note";
  readonly source: NoteSource;
}

export type MemoryItem = FactItem | NoteItem;
export type MemoryKind = MemoryItem["kind"];

/** A row with its current heat; `Infinity` for a pinned one. */
export type RankedMemoryItem = MemoryItem & { readonly heat: number };

type NewItemFields = "text" | "domains" | "pinned" | "threadId" | "messageId";
export type NewMemoryItem =
  | (Pick<FactItem, "kind" | "entity" | "source" | NewItemFields> & {
      readonly status: "temp" | "active";
    })
  | (Pick<NoteItem, "kind" | "source" | NewItemFields> & { readonly status: "temp" | "active" });

export interface MemoryQuoteRange {
  readonly threadId: string;
  readonly messageId: string;
  readonly start: number;
  readonly end: number;
}

export interface MemoryDomain {
  readonly name: string;
  readonly about: string;
  readonly aliases: ReadonlyArray<string>;
  readonly archived: boolean;
  readonly updatedAt: string;
}

export type BanAction = "open_url" | "delete" | "send" | "pay";

export interface MemoryBan {
  readonly id: number;
  readonly action: BanAction;
  readonly target: string;
  readonly rule: string;
  readonly status: "active" | "void";
  readonly threadId: string | null;
  readonly messageId: string | null;
  readonly createdAt: string;
}

export const banLiftMessageKey = (homeThreadId: string, id: number) =>
  `memory-ban-lift:${homeThreadId}:b${id}`;

export const MEMORY_BAN_FIELDS = `action, target, rule, status, thread_id AS threadId,
  message_id AS messageId, created_at AS createdAt`;

// Old guard receipts use a UUID, and older Settings displayed that UUID with a b prefix.
export const BAN_IDS_BY_REF_SQL = `
  WITH refs(value) AS (SELECT value FROM json_each(?)),
       aliases(value) AS (SELECT value FROM refs UNION SELECT substr(value, 2) FROM refs WHERE substr(value, 1, 1) = 'b')
  SELECT b.id FROM refs JOIN bot_bans b ON b.id = CAST(substr(refs.value, 2) AS INTEGER)
    WHERE 'b' || b.id = refs.value
  UNION ALL
  SELECT CAST(substr(key, length('memory-ban-id:b') + 1) AS INTEGER)
    FROM bot_settings WHERE key GLOB 'memory-ban-id:b*' AND value IN (SELECT value FROM aliases)`;

export type NewMemoryBan = Omit<MemoryBan, "id" | "status" | "createdAt">;

export type MemorySearchHit =
  | (Pick<FactItem, "kind" | "id" | "entity" | "text" | "domains" | "threadId" | "messageId"> & {
      readonly temp: boolean;
      readonly line: string;
    })
  | (Pick<NoteItem, "kind" | "id" | "text" | "domains" | "threadId" | "messageId"> & {
      readonly temp: boolean;
      readonly line: string;
    })
  | {
      readonly kind: "receipt";
      readonly id: number;
      readonly outcome: string;
      readonly threadId: string;
      readonly receivedAt: string;
      readonly line: string;
    };

/** What one receipt says about the work: the domains it ran in and the skills it used. */
export interface ReceiptTags {
  readonly id: number;
  readonly threadId: string;
  readonly domains: ReadonlyArray<string>;
  readonly skills: ReadonlyArray<string>;
  readonly receivedAt: string;
}

/** Short ids are what agents and the user see: `f12`, `n7`, `b3`, `r5` (a receipt's rowid). */
export type MemoryRef =
  | { readonly table: "fact"; readonly id: number }
  | { readonly table: "note"; readonly id: number }
  | { readonly table: "ban"; readonly id: number }
  | { readonly table: "receipt"; readonly id: number };

const REF_PREFIX = { fact: "f", note: "n", ban: "b", receipt: "r" } as const;
const REF_TABLE = { f: "fact", n: "note", b: "ban", r: "receipt" } as const;

export function formatShortId(ref: MemoryRef): string {
  return `${REF_PREFIX[ref.table]}${ref.id}`;
}

export function parseShortId(value: string): MemoryRef | null {
  const match = /^([fnbr])([1-9][0-9]{0,15})$/.exec(value.trim());
  if (match === null) return null;
  return { table: REF_TABLE[match[1] as keyof typeof REF_TABLE], id: Number(match[2]) };
}

export const MEMORY_SEARCH_LIMIT = 10;

/**
 * The forgetting curve, the one place heat is defined. Reads a row's own `pinned`, `uses`,
 * `last_used_at` and `created_at`, and binds `:now`.
 */
export const HEAT_SQL = `(CASE WHEN pinned = 1 THEN 9e999 ELSE (1 + ln(1 + uses)) * pow(0.5, (julianday(:now) - julianday(coalesce(last_used_at, created_at))) / ${MEMORY_HALF_LIFE_DAYS}.0) END)`;

/** Search words, the same split on the server and in the workspace CLI. */
export function searchTokens(query: string): ReadonlyArray<string> {
  return query
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);
}

/**
 * The one search the server and the workspace CLI both run. Binds `:query` (the whole trimmed
 * query), `:tokens` (JSON array of `searchTokens`), `:now` and `:limit`. Facts whose entity is the
 * query or a token come first; then by how many tokens matched (three or more characters through
 * the trigram index, shorter ones by LIKE), then by heat (receipts by recency).
 */
export const MEMORY_SEARCH_SQL = `
WITH
tok(t) AS (SELECT DISTINCT value FROM json_each(:tokens) WHERE typeof(value) = 'text' AND length(value) > 0),
pat(t, p) AS (SELECT t, '"' || replace(t, '"', '""') || '"' FROM tok WHERE length(t) >= 3),
lk(t, l) AS (
  SELECT t, '%' || replace(replace(replace(t, '\\', '\\\\'), '%', '\\%'), '_', '\\_') || '%'
  FROM tok WHERE length(t) < 3
),
hit(kind, id, t) AS (
  SELECT 'f', bot_facts_fts.rowid, pat.t FROM pat CROSS JOIN bot_facts_fts WHERE bot_facts_fts MATCH pat.p
  UNION SELECT 'f', f.id, lk.t FROM lk CROSS JOIN bot_facts AS f
    WHERE f.text LIKE lk.l ESCAPE '\\' OR f.entity LIKE lk.l ESCAPE '\\'
  UNION SELECT 'n', bot_notes_fts.rowid, pat.t FROM pat CROSS JOIN bot_notes_fts WHERE bot_notes_fts MATCH pat.p
  UNION SELECT 'n', n.id, lk.t FROM lk CROSS JOIN bot_notes AS n WHERE n.text LIKE lk.l ESCAPE '\\'
  UNION SELECT 'r', bot_receipts_fts.rowid, pat.t FROM pat CROSS JOIN bot_receipts_fts WHERE bot_receipts_fts MATCH pat.p
  UNION SELECT 'r', r.rowid, lk.t FROM lk CROSS JOIN bot_session_receipts AS r WHERE r.outcome LIKE lk.l ESCAPE '\\'
),
score(kind, id, matched) AS (SELECT kind, id, count(*) FROM hit GROUP BY kind, id),
found AS (
  SELECT 'f' AS kind, id, entity, text, domains_json, status, thread_id, message_id, NULL AS received_at,
    (entity = :query OR entity IN (SELECT t FROM tok)) AS entity_hit, ${HEAT_SQL} AS rank
  FROM bot_facts WHERE status IN ('active', 'temp')
  UNION ALL
  SELECT 'n', id, NULL, text, domains_json, status, thread_id, message_id, NULL, 0, ${HEAT_SQL}
  FROM bot_notes WHERE status IN ('active', 'temp')
  UNION ALL
  SELECT 'r', rowid, NULL, outcome, '[]', 'active', thread_id, NULL, received_at, 0,
    pow(0.5, (julianday(:now) - julianday(received_at)) / ${MEMORY_HALF_LIFE_DAYS}.0)
  FROM bot_session_receipts
),
ranked AS (
  SELECT found.*, coalesce(score.matched, 0) AS matched
  FROM found LEFT JOIN score ON score.kind = found.kind AND score.id = found.id
  WHERE found.entity_hit OR score.matched IS NOT NULL
),
one_line AS (
  SELECT ranked.*, trim(replace(replace(text, char(13), ' '), char(10), ' ')) AS flat FROM ranked
)
SELECT kind, id, entity, text, domains_json, status, thread_id, message_id, received_at, entity_hit, matched,
  kind || id
  || CASE WHEN status = 'temp' THEN ' [temp]' ELSE '' END
  || ' '
  || CASE WHEN kind = 'r'
       THEN substr(received_at, 1, 10) || ' ' || CASE WHEN length(flat) > 200 THEN substr(flat, 1, 199) || '…' ELSE flat END
       ELSE flat END
  || CASE WHEN json_array_length(domains_json) > 0
       THEN ' (' || (SELECT group_concat(value, ', ') FROM json_each(domains_json)) || ')' ELSE '' END
  || CASE WHEN thread_id IS NOT NULL THEN ' thread=' || thread_id ELSE '' END
  || CASE WHEN message_id IS NOT NULL THEN ' message=' || message_id ELSE '' END AS line
FROM one_line
ORDER BY entity_hit DESC, matched DESC, rank DESC, kind, id DESC
LIMIT :limit`;

/** Counts a use: binds `:ids` (JSON array) and `:now`. An archived row that gets used is active again. */
const touchSql = (table: "bot_facts" | "bot_notes") =>
  `UPDATE ${table} SET uses = uses + 1, last_used_at = :now,
     status = CASE status WHEN 'archived' THEN 'active' ELSE status END
   WHERE status <> 'void' AND id IN (SELECT value FROM json_each(:ids))`;
export const MEMORY_TOUCH_FACTS_SQL = touchSql("bot_facts");
export const MEMORY_TOUCH_NOTES_SQL = touchSql("bot_notes");

/** Appended to the store's `MIGRATIONS`; the FTS tables are external-content trigram indexes. */
export const MEMORY_MIGRATION_SQL = `
  CREATE TABLE bot_facts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    entity TEXT NOT NULL,
    text TEXT NOT NULL,
    domains_json TEXT NOT NULL DEFAULT '[]',
    source TEXT NOT NULL CHECK (source IN ('user', 'inferred', 'external')),
    status TEXT NOT NULL CHECK (status IN ('temp', 'active', 'archived', 'void')),
    superseded_by INTEGER,
    pinned INTEGER NOT NULL DEFAULT 0,
    uses INTEGER NOT NULL DEFAULT 0,
    last_used_at TEXT,
    thread_id TEXT,
    message_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX idx_bot_facts_entity ON bot_facts (entity);

  CREATE TABLE bot_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    text TEXT NOT NULL,
    domains_json TEXT NOT NULL DEFAULT '[]',
    source TEXT NOT NULL CHECK (source IN ('user', 'inferred')),
    status TEXT NOT NULL CHECK (status IN ('temp', 'active', 'archived', 'void')),
    superseded_by INTEGER,
    pinned INTEGER NOT NULL DEFAULT 0,
    uses INTEGER NOT NULL DEFAULT 0,
    last_used_at TEXT,
    thread_id TEXT,
    message_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE bot_domains (
    name TEXT PRIMARY KEY,
    about TEXT NOT NULL,
    aliases_json TEXT NOT NULL DEFAULT '[]',
    archived INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE bot_bans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    action TEXT NOT NULL CHECK (action IN ('open_url', 'delete', 'send', 'pay')),
    target TEXT NOT NULL,
    rule TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active', 'void')),
    thread_id TEXT,
    message_id TEXT,
    created_at TEXT NOT NULL
  );

  ALTER TABLE bot_session_receipts ADD COLUMN domains_json TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE bot_session_receipts ADD COLUMN skills_json TEXT NOT NULL DEFAULT '[]';

  CREATE VIRTUAL TABLE bot_facts_fts USING fts5(
    text, entity, content = 'bot_facts', content_rowid = 'id', tokenize = 'trigram'
  );
  CREATE TRIGGER bot_facts_fts_ai AFTER INSERT ON bot_facts BEGIN
    INSERT INTO bot_facts_fts (rowid, text, entity) VALUES (new.id, new.text, new.entity);
  END;
  CREATE TRIGGER bot_facts_fts_ad AFTER DELETE ON bot_facts BEGIN
    INSERT INTO bot_facts_fts (bot_facts_fts, rowid, text, entity) VALUES ('delete', old.id, old.text, old.entity);
  END;
  CREATE TRIGGER bot_facts_fts_au AFTER UPDATE OF text, entity ON bot_facts BEGIN
    INSERT INTO bot_facts_fts (bot_facts_fts, rowid, text, entity) VALUES ('delete', old.id, old.text, old.entity);
    INSERT INTO bot_facts_fts (rowid, text, entity) VALUES (new.id, new.text, new.entity);
  END;

  CREATE VIRTUAL TABLE bot_notes_fts USING fts5(
    text, content = 'bot_notes', content_rowid = 'id', tokenize = 'trigram'
  );
  CREATE TRIGGER bot_notes_fts_ai AFTER INSERT ON bot_notes BEGIN
    INSERT INTO bot_notes_fts (rowid, text) VALUES (new.id, new.text);
  END;
  CREATE TRIGGER bot_notes_fts_ad AFTER DELETE ON bot_notes BEGIN
    INSERT INTO bot_notes_fts (bot_notes_fts, rowid, text) VALUES ('delete', old.id, old.text);
  END;
  CREATE TRIGGER bot_notes_fts_au AFTER UPDATE OF text ON bot_notes BEGIN
    INSERT INTO bot_notes_fts (bot_notes_fts, rowid, text) VALUES ('delete', old.id, old.text);
    INSERT INTO bot_notes_fts (rowid, text) VALUES (new.id, new.text);
  END;

  CREATE VIRTUAL TABLE bot_receipts_fts USING fts5(
    outcome, content = 'bot_session_receipts', content_rowid = 'rowid', tokenize = 'trigram'
  );
  INSERT INTO bot_receipts_fts (bot_receipts_fts) VALUES ('rebuild');
  CREATE TRIGGER bot_receipts_fts_ai AFTER INSERT ON bot_session_receipts BEGIN
    INSERT INTO bot_receipts_fts (rowid, outcome) VALUES (new.rowid, new.outcome);
  END;
  CREATE TRIGGER bot_receipts_fts_ad AFTER DELETE ON bot_session_receipts BEGIN
    INSERT INTO bot_receipts_fts (bot_receipts_fts, rowid, outcome) VALUES ('delete', old.rowid, old.outcome);
  END;
  CREATE TRIGGER bot_receipts_fts_au AFTER UPDATE OF outcome ON bot_session_receipts BEGIN
    INSERT INTO bot_receipts_fts (bot_receipts_fts, rowid, outcome) VALUES ('delete', old.rowid, old.outcome);
    INSERT INTO bot_receipts_fts (rowid, outcome) VALUES (new.rowid, new.outcome);
  END;
`;

const MEMORY_IMPORTED_KEY = "memory_v2_imported";

export interface MemoryStoreShape {
  /** Rows whose text already exists as an active or temp row of the same kind are skipped. */
  readonly insert: (
    items: ReadonlyArray<NewMemoryItem>,
    now: string,
  ) => Effect.Effect<ReadonlyArray<MemoryItem>, BotStoreError>;
  readonly matchingInference: (
    item: NewMemoryItem,
  ) => Effect.Effect<MemoryItem | null, BotStoreError>;
  readonly preferHomeQuote: (
    quote: MemoryQuoteRange,
    now: string,
  ) => Effect.Effect<ReadonlyArray<MemoryItem>, BotStoreError>;
  readonly insertReviewed: (
    rows: ReadonlyArray<{ readonly item: NewMemoryItem; readonly quote: MemoryQuoteRange }>,
    now: string,
  ) => Effect.Effect<ReadonlyArray<MemoryItem>, BotStoreError>;
  readonly get: (kind: MemoryKind, id: number) => Effect.Effect<MemoryItem | null, BotStoreError>;
  /** Hottest first. */
  readonly list: (
    kind: MemoryKind,
    statuses: ReadonlyArray<MemoryStatus>,
    now: string,
  ) => Effect.Effect<ReadonlyArray<RankedMemoryItem>, BotStoreError>;
  /** `touch` counts every fact and note hit as used; the Settings view passes false. */
  readonly search: (
    query: string,
    options: { readonly touch: boolean; readonly now: string },
  ) => Effect.Effect<ReadonlyArray<MemorySearchHit>, BotStoreError>;
  readonly touch: (
    refs: ReadonlyArray<{ readonly kind: MemoryKind; readonly id: number }>,
    now: string,
  ) => Effect.Effect<void, BotStoreError>;
  readonly applyHandback: (
    runId: string | undefined,
    items: ReadonlyArray<NewMemoryItem>,
    refs: ReadonlyArray<{ readonly kind: MemoryKind; readonly id: number }>,
    now: string,
  ) => Effect.Effect<ReadonlyArray<MemoryItem>, BotStoreError>;
  /** The old row becomes `void` pointing at the new one. Null when the old row is unknown or void. */
  readonly supersede: (
    kind: MemoryKind,
    id: number,
    replacement: NewMemoryItem,
    now: string,
  ) => Effect.Effect<MemoryItem | null, BotStoreError>;
  /** Soft delete: the row stays, marked `void`. Null when unknown. */
  readonly void: (
    kind: MemoryKind,
    id: number,
    now: string,
  ) => Effect.Effect<MemoryItem | null, BotStoreError>;
  readonly setPinned: (
    kind: MemoryKind,
    id: number,
    pinned: boolean,
    now: string,
  ) => Effect.Effect<MemoryItem | null, BotStoreError>;
  readonly hasSource: (
    threadId: string,
    messageId: string,
  ) => Effect.Effect<boolean, BotStoreError>;
  readonly markReadOutsideContent: (threadId: string) => Effect.Effect<void, BotStoreError>;
  readonly readOutsideContent: (threadId: string) => Effect.Effect<boolean, BotStoreError>;
  readonly applyHomeChangesOnce: (
    runId: string,
    changes: Effect.Effect<HomeChangeReport, BotStoreError>,
  ) => Effect.Effect<HomeChangeReport, BotStoreError>;
  readonly mergeDomain: (
    from: string,
    to: string,
    now: string,
  ) => Effect.Effect<void, BotStoreError>;
  readonly listDomains: () => Effect.Effect<ReadonlyArray<MemoryDomain>, BotStoreError>;
  readonly upsertDomain: (
    domain: Omit<MemoryDomain, "updatedAt">,
    now: string,
  ) => Effect.Effect<void, BotStoreError>;
  readonly getBanByRef: (ref: string) => Effect.Effect<MemoryBan | null, BotStoreError>;
  readonly listBans: () => Effect.Effect<ReadonlyArray<MemoryBan>, BotStoreError>;
  readonly insertBan: (
    ban: NewMemoryBan,
    now: string,
  ) => Effect.Effect<MemoryBan | null, BotStoreError>;
  readonly listReceiptTags: () => Effect.Effect<ReadonlyArray<ReceiptTags>, BotStoreError>;
  /**
   * The one-time move of the old memory files: inserts the lines as active user notes and marks
   * the import done in one transaction. Null when it was already done.
   */
  readonly importNotes: (
    lines: ReadonlyArray<string>,
    now: string,
  ) => Effect.Effect<number | null, BotStoreError>;
  /** Changes the given fields of one row. Null when the row is unknown. */
  readonly update: (
    kind: MemoryKind,
    id: number,
    patch: MemoryPatch,
    now: string,
  ) => Effect.Effect<MemoryItem | null, BotStoreError>;
  /** Temporary rows created before `before` become `void`; returns how many. */
  readonly voidStaleTemp: (before: string, now: string) => Effect.Effect<number, BotStoreError>;
  /** Rows whose every domain is archived become `archived`; rows with a live domain come back. */
  readonly syncArchivedDomains: (now: string) => Effect.Effect<void, BotStoreError>;
  readonly voidBan: (id: number) => Effect.Effect<void, BotStoreError>;
  readonly getSetting: (key: string) => Effect.Effect<string | null, BotStoreError>;
  readonly setSetting: (key: string, value: string | null) => Effect.Effect<void, BotStoreError>;
}

export interface HomeChangeReport {
  readonly report: ReadonlyArray<string>;
  readonly top: boolean;
  readonly domains: ReadonlyArray<string>;
}

export interface MemoryPatch {
  readonly source?: "user";
  readonly threadId?: string;
  readonly messageId?: string;
  readonly text?: string;
  readonly entity?: string;
  readonly domains?: ReadonlyArray<string>;
  readonly pinned?: boolean;
  readonly status?: MemoryStatus;
  readonly supersededBy?: number | null;
}

interface RawItemRow {
  readonly id: number;
  readonly entity?: string;
  readonly text: string;
  readonly domains_json: string;
  readonly source: string;
  readonly status: MemoryStatus;
  readonly superseded_by: number | null;
  readonly pinned: number;
  readonly uses: number;
  readonly last_used_at: string | null;
  readonly thread_id: string | null;
  readonly message_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly heat?: number;
}

interface RawSearchRow {
  readonly kind: "f" | "n" | "r";
  readonly id: number;
  readonly entity: string | null;
  readonly text: string;
  readonly domains_json: string;
  readonly status: string;
  readonly thread_id: string | null;
  readonly message_id: string | null;
  readonly received_at: string | null;
  readonly line: string;
}

const TABLE = { fact: "bot_facts", note: "bot_notes" } as const;

function decodeStrings(json: string): ReadonlyArray<string> {
  const value: unknown = JSON.parse(json);
  return Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : [];
}

function mapItem(kind: MemoryKind, row: RawItemRow): MemoryItem {
  const base = {
    id: row.id,
    text: row.text,
    domains: decodeStrings(row.domains_json),
    status: row.status,
    supersededBy: row.superseded_by,
    pinned: row.pinned === 1,
    uses: row.uses,
    lastUsedAt: row.last_used_at,
    threadId: row.thread_id,
    messageId: row.message_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  return kind === "fact"
    ? { ...base, kind, entity: row.entity ?? "", source: row.source as FactSource }
    : { ...base, kind, source: row.source as NoteSource };
}

function mapSearchRow(row: RawSearchRow): MemorySearchHit {
  if (row.kind === "r") {
    return {
      kind: "receipt",
      id: row.id,
      outcome: row.text,
      threadId: row.thread_id ?? "",
      receivedAt: row.received_at ?? "",
      line: row.line,
    };
  }
  const base = {
    id: row.id,
    text: row.text,
    domains: decodeStrings(row.domains_json),
    temp: row.status === "temp",
    threadId: row.thread_id,
    messageId: row.message_id,
    line: row.line,
  };
  return row.kind === "f"
    ? { ...base, kind: "fact", entity: row.entity ?? "" }
    : { ...base, kind: "note" };
}

export function makeMemoryStore(
  db: NodeSqlite.DatabaseSync,
  tryOp: <A>(operation: string, thunk: () => A) => Effect.Effect<A, BotStoreError>,
): MemoryStoreShape {
  const transaction = <A>(thunk: () => A): A => {
    if (db.isTransaction) return thunk();
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = thunk();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };

  const selectItem = (kind: MemoryKind, id: number): MemoryItem | null => {
    const row = db.prepare(`SELECT * FROM ${TABLE[kind]} WHERE id = ?`).get(id) as unknown as
      | RawItemRow
      | undefined;
    return row === undefined ? null : mapItem(kind, row);
  };

  const insertRow = (item: NewMemoryItem, now: string, dedupe: boolean): MemoryItem | null => {
    const table = TABLE[item.kind];
    if (dedupe) {
      const duplicate = db
        .prepare(`SELECT 1 FROM ${table} WHERE text = ? AND status IN ('active', 'temp') LIMIT 1`)
        .get(item.text);
      if (duplicate !== undefined) return null;
    }
    const values = [
      item.text,
      JSON.stringify(item.domains),
      item.source,
      item.status,
      item.pinned ? 1 : 0,
      item.threadId,
      item.messageId,
      now,
      now,
    ] as const;
    const result =
      item.kind === "fact"
        ? db
            .prepare(
              `INSERT INTO bot_facts (entity, text, domains_json, source, status, pinned, thread_id,
                 message_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(item.entity, ...values)
        : db
            .prepare(
              `INSERT INTO bot_notes (text, domains_json, source, status, pinned, thread_id,
                 message_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(...values);
    return selectItem(item.kind, Number(result.lastInsertRowid));
  };

  const touchRows = (
    refs: ReadonlyArray<{ readonly kind: MemoryKind; readonly id: number }>,
    now: string,
    recalled?: Set<string>,
  ) => {
    for (const [kind, sql] of [
      ["fact", MEMORY_TOUCH_FACTS_SQL],
      ["note", MEMORY_TOUCH_NOTES_SQL],
    ] as const) {
      const ids = refs.filter((ref) => ref.kind === kind).map((ref) => ref.id);
      if (ids.length === 0) continue;
      const params = { ids: JSON.stringify(ids), now };
      if (recalled) {
        for (const row of db.prepare(sql + " RETURNING text").all(params))
          recalled.add(String(row.text));
      } else {
        db.prepare(sql).run(params);
      }
    }
  };

  const readSetting = (key: string) =>
    db.prepare("SELECT value FROM bot_settings WHERE key = ?").get(key) as unknown as
      | { readonly value: string }
      | undefined;
  const writeSetting = (key: string, value: string) =>
    db
      .prepare(
        `INSERT INTO bot_settings (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value);

  type QuoteRange = Pick<MemoryQuoteRange, "start" | "end">;
  type ReviewedQuote = QuoteRange & Pick<MemoryItem, "kind" | "id">;
  const quoteKey = (writer: "home" | "review", quote: MemoryQuoteRange) =>
    `memory-quote-${writer}:${JSON.stringify([quote.threadId, quote.messageId])}`;
  const readQuotes = <A>(key: string): ReadonlyArray<A> =>
    JSON.parse(readSetting(key)?.value ?? "[]") as ReadonlyArray<A>;
  const homeCoversReview = (home: QuoteRange, review: QuoteRange) =>
    home.start <= review.start && review.end <= home.end;

  return {
    insert: (items, now) =>
      tryOp("memory.insert", () =>
        transaction(() => items.flatMap((item) => insertRow(item, now, true) ?? [])),
      ),

    matchingInference: (item) =>
      tryOp("memory.matchingInference", () => {
        const rows = db
          .prepare(`SELECT * FROM ${TABLE[item.kind]} WHERE text = ? AND source = 'inferred'
        AND status IN ('temp', 'active')`)
          .all(item.text) as unknown as RawItemRow[];
        const matches = rows
          .map((row) => mapItem(item.kind, row))
          .filter(
            (row) =>
              (item.kind !== "fact" || (row.kind === "fact" && row.entity === item.entity)) &&
              row.domains.length === item.domains.length &&
              row.domains.every((domain) => item.domains.includes(domain)),
          );
        return matches.length === 1 ? matches[0]! : null;
      }),

    preferHomeQuote: (quote, now) =>
      tryOp("memory.preferHomeQuote", () =>
        transaction(() => {
          const voided = readQuotes<ReviewedQuote>(quoteKey("review", quote))
            .filter((reviewed) => homeCoversReview(quote, reviewed))
            .flatMap((reviewed) => {
              const row = selectItem(reviewed.kind, reviewed.id);
              if (row?.status !== "temp") return [];
              db.prepare(
                `UPDATE ${TABLE[row.kind]} SET status = 'void', updated_at = ? WHERE id = ?`,
              ).run(now, row.id);
              return [row];
            });
          const key = quoteKey("home", quote);
          const claimed = readQuotes<QuoteRange>(key);
          if (!claimed.some(({ start, end }) => start === quote.start && end === quote.end)) {
            writeSetting(key, JSON.stringify([...claimed, { start: quote.start, end: quote.end }]));
          }
          return voided;
        }),
      ),

    insertReviewed: (rows, now) =>
      tryOp("memory.insertReviewed", () =>
        transaction(() =>
          rows.flatMap(({ item, quote }) => {
            const claimed = readQuotes<QuoteRange>(quoteKey("home", quote));
            if (claimed.some((home) => homeCoversReview(home, quote))) return [];
            const row = insertRow(item, now, true);
            if (row === null) return [];
            const key = quoteKey("review", quote);
            const reviewed: ReviewedQuote = {
              kind: row.kind,
              id: row.id,
              start: quote.start,
              end: quote.end,
            };
            writeSetting(key, JSON.stringify([...readQuotes<ReviewedQuote>(key), reviewed]));
            return [row];
          }),
        ),
      ),

    get: (kind, id) => tryOp("memory.get", () => selectItem(kind, id)),

    list: (kind, statuses, now) =>
      tryOp("memory.list", () => {
        const rows = db
          .prepare(
            `SELECT *, ${HEAT_SQL} AS heat FROM ${TABLE[kind]}
              WHERE status IN (SELECT value FROM json_each(:statuses))
              ORDER BY heat DESC, id DESC`,
          )
          .all({ statuses: JSON.stringify(statuses), now }) as unknown as ReadonlyArray<RawItemRow>;
        return rows.map((row) => ({ ...mapItem(kind, row), heat: row.heat ?? 0 }));
      }),

    search: (query, options) =>
      tryOp("memory.search", () => {
        const tokens = searchTokens(query);
        if (tokens.length === 0) return [];
        const hits = (
          db.prepare(MEMORY_SEARCH_SQL).all({
            query: query.trim(),
            tokens: JSON.stringify(tokens),
            now: options.now,
            limit: MEMORY_SEARCH_LIMIT,
          }) as unknown as ReadonlyArray<RawSearchRow>
        ).map(mapSearchRow);
        if (options.touch) {
          touchRows(
            hits.flatMap((hit) => (hit.kind === "receipt" ? [] : [{ kind: hit.kind, id: hit.id }])),
            options.now,
          );
        }
        return hits;
      }),

    touch: (refs, now) => tryOp("memory.touch", () => transaction(() => touchRows(refs, now))),
    applyHandback: (runId, items, refs, now) =>
      tryOp("memory.applyHandback", () =>
        transaction(() => {
          const key = runId && `memory-handback:${runId}`;
          if (key && readSetting(key)) return [];
          const recalled = new Set<string>();
          touchRows(refs, now, key ? recalled : undefined);
          const rows = items.flatMap((item) => insertRow(item, now, true) ?? []);
          if (key) {
            for (const row of rows) {
              const id = formatShortId({ table: row.kind, id: row.id });
              writeSetting("memory-handback-ref:" + id, key);
            }
            writeSetting(key, JSON.stringify([...recalled]));
          }
          return rows;
        }),
      ),

    supersede: (kind, id, replacement, now) =>
      tryOp("memory.supersede", () =>
        transaction(() => {
          const old = selectItem(kind, id);
          if (old === null || old.status === "void" || replacement.kind !== kind) return null;
          const next = insertRow(replacement, now, false);
          if (next === null) return null;
          db.prepare(
            `UPDATE ${TABLE[kind]} SET status = 'void', superseded_by = ?, updated_at = ? WHERE id = ?`,
          ).run(next.id, now, id);
          return next;
        }),
      ),

    void: (kind, id, now) =>
      tryOp("memory.void", () => {
        db.prepare(`UPDATE ${TABLE[kind]} SET status = 'void', updated_at = ? WHERE id = ?`).run(
          now,
          id,
        );
        return selectItem(kind, id);
      }),

    setPinned: (kind, id, pinned, now) =>
      tryOp("memory.setPinned", () => {
        db.prepare(
          `UPDATE ${TABLE[kind]} SET pinned = ?, updated_at = ? WHERE id = ? AND status <> 'void'`,
        ).run(pinned ? 1 : 0, now, id);
        return selectItem(kind, id);
      }),

    hasSource: (threadId, messageId) =>
      tryOp("memory.hasSource", () =>
        ["bot_facts", "bot_notes", "bot_bans"].some(
          (table) =>
            db
              .prepare(`SELECT 1 FROM ${table} WHERE thread_id = ? AND message_id = ? LIMIT 1`)
              .get(threadId, messageId) !== undefined,
        ),
      ),
    markReadOutsideContent: (threadId) =>
      tryOp("memory.markReadOutsideContent", () => {
        writeSetting(`memory-external:${threadId}`, "1");
      }),
    readOutsideContent: (threadId) =>
      tryOp(
        "memory.readOutsideContent",
        () =>
          readSetting(`memory-external:${threadId}`) !== undefined ||
          db
            .prepare(
              "SELECT 1 FROM bot_session_receipts WHERE thread_id = ? AND read_outside_content = 1",
            )
            .get(threadId) !== undefined,
      ),
    applyHomeChangesOnce: (runId, changes) =>
      tryOp("memory.applyHomeChangesOnce", () =>
        transaction(() => {
          const key = `memory-update:${runId}`;
          const cached = readSetting(key);
          if (cached) return JSON.parse(cached.value) as HomeChangeReport;
          const result = Effect.runSync(changes);
          writeSetting(key, JSON.stringify(result));
          return result;
        }),
      ),
    listDomains: () =>
      tryOp("memory.listDomains", () => {
        const rows = db
          .prepare("SELECT name, about, aliases_json, archived, updated_at FROM bot_domains")
          .all() as unknown as ReadonlyArray<{
          name: string;
          about: string;
          aliases_json: string;
          archived: number;
          updated_at: string;
        }>;
        return rows.map((row) => ({
          name: row.name,
          about: row.about,
          aliases: decodeStrings(row.aliases_json),
          archived: row.archived === 1,
          updatedAt: row.updated_at,
        }));
      }),

    mergeDomain: (from, to, now) =>
      tryOp("memory.mergeDomain", () =>
        transaction(() => {
          if (
            from === to ||
            !db.prepare("SELECT 1 FROM bot_domains WHERE name = ?").get(from) ||
            !db.prepare("SELECT 1 FROM bot_domains WHERE name = ? AND archived = 0").get(to)
          )
            return;
          for (const table of ["bot_facts", "bot_notes", "bot_session_receipts"]) {
            db.prepare(`UPDATE ${table} SET domains_json = (SELECT json_group_array(value) FROM
          (SELECT DISTINCT CASE WHEN value = ? THEN ? ELSE value END AS value FROM json_each(domains_json)))
          ${table === "bot_session_receipts" ? "" : ", updated_at = ?"}
          WHERE EXISTS (SELECT 1 FROM json_each(domains_json) WHERE value = ?)`).run(
              from,
              to,
              ...(table === "bot_session_receipts" ? [] : [now]),
              from,
            );
          }
          db.prepare("UPDATE bot_domains SET archived = 1, updated_at = ? WHERE name = ?").run(
            now,
            from,
          );
        }),
      ),
    upsertDomain: (domain, now) =>
      tryOp("memory.upsertDomain", () => {
        db.prepare(
          `INSERT INTO bot_domains (name, about, aliases_json, archived, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(name) DO UPDATE SET about = excluded.about,
             aliases_json = excluded.aliases_json, archived = excluded.archived,
             updated_at = excluded.updated_at`,
        ).run(
          domain.name,
          domain.about,
          JSON.stringify(domain.aliases),
          domain.archived ? 1 : 0,
          now,
        );
      }),

    getBanByRef: (ref) =>
      tryOp("memory.getBanByRef", () => {
        const row = db
          .prepare(`SELECT id, ${MEMORY_BAN_FIELDS} FROM bot_bans
          WHERE id IN (${BAN_IDS_BY_REF_SQL})`)
          .get(JSON.stringify([ref])) as unknown as MemoryBan | undefined;
        return row ?? null;
      }),

    listBans: () =>
      tryOp(
        "memory.listBans",
        () =>
          db
            .prepare(`SELECT id, ${MEMORY_BAN_FIELDS} FROM bot_bans ORDER BY id`)
            .all() as unknown as ReadonlyArray<MemoryBan>,
      ),

    insertBan: (ban, now) =>
      tryOp("memory.insertBan", () => {
        const result = db
          .prepare(`
          INSERT INTO bot_bans (action, target, rule, status, thread_id, message_id, created_at)
          SELECT :action, :target, :rule, 'active', :threadId, :messageId, :now
          WHERE NOT EXISTS (
            SELECT 1 FROM bot_bans WHERE action = :action AND target = :target COLLATE NOCASE
              AND (status = 'active' OR (thread_id = :threadId AND message_id = :messageId))
          )`)
          .run({
            action: ban.action,
            target: ban.target,
            rule: ban.rule,
            threadId: ban.threadId,
            messageId: ban.messageId,
            now,
          });
        return result.changes === 0
          ? null
          : ({
              ...ban,
              id: Number(result.lastInsertRowid),
              status: "active",
              createdAt: now,
            } satisfies MemoryBan);
      }),

    listReceiptTags: () =>
      tryOp("memory.listReceiptTags", () => {
        const rows = db
          .prepare(
            `SELECT rowid AS id, thread_id, domains_json, skills_json, received_at
               FROM bot_session_receipts ORDER BY received_at DESC`,
          )
          .all() as unknown as ReadonlyArray<{
          id: number;
          thread_id: string;
          domains_json: string;
          skills_json: string;
          received_at: string;
        }>;
        return rows.map((row) => ({
          id: row.id,
          threadId: row.thread_id,
          domains: decodeStrings(row.domains_json),
          skills: decodeStrings(row.skills_json),
          receivedAt: row.received_at,
        }));
      }),

    importNotes: (lines, now) =>
      tryOp("memory.importNotes", () =>
        transaction(() => {
          if (readSetting(MEMORY_IMPORTED_KEY) !== undefined) return null;
          const inserted = lines.flatMap(
            (text) =>
              insertRow(
                {
                  kind: "note",
                  text,
                  domains: [],
                  source: "user",
                  status: "active",
                  pinned: false,
                  threadId: null,
                  messageId: null,
                },
                now,
                true,
              ) ?? [],
          );
          writeSetting(MEMORY_IMPORTED_KEY, now);
          return inserted.length;
        }),
      ),
    update: (kind, id, patch, now) =>
      tryOp("memory.update", () => {
        const columns = [
          ["source", patch.source],
          ["thread_id", patch.threadId],
          ["message_id", patch.messageId],
          ["text", patch.text],
          ["entity", kind === "fact" ? patch.entity : undefined],
          ["domains_json", patch.domains === undefined ? undefined : JSON.stringify(patch.domains)],
          ["pinned", patch.pinned === undefined ? undefined : patch.pinned ? 1 : 0],
          ["status", patch.status],
          ["superseded_by", patch.supersededBy],
        ].filter((entry): entry is [string, string | number | null] => entry[1] !== undefined);
        db.prepare(
          `UPDATE ${TABLE[kind]} SET ${[...columns.map(([column]) => `${column} = ?`), "updated_at = ?"].join(", ")}
            WHERE id = ?`,
        ).run(...columns.map(([, value]) => value), now, id);
        return selectItem(kind, id);
      }),

    voidStaleTemp: (before, now) =>
      tryOp("memory.voidStaleTemp", () =>
        transaction(() =>
          Object.values(TABLE).reduce(
            (count, table) =>
              count +
              Number(
                db
                  .prepare(
                    `UPDATE ${table} SET status = 'void', updated_at = ?
                      WHERE status = 'temp' AND created_at < ?`,
                  )
                  .run(now, before).changes,
              ),
            0,
          ),
        ),
      ),

    syncArchivedDomains: (now) =>
      tryOp("memory.syncArchivedDomains", () =>
        transaction(() => {
          for (const table of Object.values(TABLE)) {
            const live = `EXISTS (SELECT 1 FROM json_each(${table}.domains_json) AS d
              WHERE d.value NOT IN (SELECT name FROM bot_domains WHERE archived = 1))`;
            db.prepare(
              `UPDATE ${table} SET status = 'archived', updated_at = ?
                WHERE status = 'active' AND json_array_length(domains_json) > 0 AND NOT ${live}`,
            ).run(now);
            db.prepare(
              `UPDATE ${table} SET status = 'active', updated_at = ?
                WHERE status = 'archived' AND (json_array_length(domains_json) = 0 OR ${live})`,
            ).run(now);
          }
        }),
      ),

    voidBan: (id) =>
      tryOp("memory.voidBan", () => {
        db.prepare("UPDATE bot_bans SET status = 'void' WHERE id = ?").run(id);
      }),

    getSetting: (key) => tryOp("memory.getSetting", () => readSetting(key)?.value ?? null),

    setSetting: (key, value) =>
      tryOp("memory.setSetting", () => {
        if (value === null) db.prepare("DELETE FROM bot_settings WHERE key = ?").run(key);
        else writeSetting(key, value);
      }),
  };
}
