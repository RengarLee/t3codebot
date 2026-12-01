// @effect-diagnostics nodeBuiltinImport:off -- The test edits rows the way the dream will.
import * as NodeSqlite from "node:sqlite";

import { describe, expect, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { openBotStore } from "./db.ts";
import { heatOf } from "../memoryHeat.ts";
import { formatShortId, parseShortId, type NewMemoryItem } from "./memoryStore.ts";

const nodeLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);
const DAY0 = "2026-11-01T00:00:00.000Z";
const NOW = "2026-12-01T00:00:00.000Z";

const note = (text: string, extra: Partial<NewMemoryItem> = {}): NewMemoryItem =>
  ({
    kind: "note",
    text,
    domains: [],
    source: "user",
    status: "active",
    pinned: false,
    threadId: null,
    messageId: null,
    ...extra,
  }) as NewMemoryItem;

const fact = (entity: string, text: string, extra: Partial<NewMemoryItem> = {}): NewMemoryItem =>
  ({
    kind: "fact",
    entity,
    text,
    domains: [],
    source: "user",
    status: "active",
    pinned: false,
    threadId: null,
    messageId: null,
    ...extra,
  }) as NewMemoryItem;

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped();
  const sqlitePath = path.join(dir, "bots", "bots.sqlite");
  const store = yield* openBotStore(sqlitePath);
  return { store, memory: store.memory, sqlitePath };
});

describe("memory store", () => {
  it("parses and prints short ids at the boundary only", () => {
    expect(parseShortId("f12")).toEqual({ table: "fact", id: 12 });
    expect(parseShortId(" r5 ")).toEqual({ table: "receipt", id: 5 });
    for (const bad of ["x1", "f0", "f", "f1.5", "n-2", "12"]) expect(parseShortId(bad)).toBeNull();
    expect(formatShortId({ table: "ban", id: 3 })).toBe("b3");
  });

  it.effect("skips duplicates of live rows and refuses an outside note at the table", () =>
    Effect.gen(function* () {
      const { memory } = yield* setup;
      const first = yield* memory.insert(
        [note("小李 likes green tea."), fact("小李", "小李 works on the stock app.")],
        DAY0,
      );
      expect(first.map((item) => item.kind)).toEqual(["note", "fact"]);
      const again = yield* memory.insert(
        [note("小李 likes green tea."), note("小李 likes black tea.")],
        DAY0,
      );
      expect(again.map((item) => item.text)).toEqual(["小李 likes black tea."]);

      const error = yield* memory
        .insert([note("From a web page.", { source: "external" as never })], DAY0)
        .pipe(Effect.flip);
      expect(error.detail).toContain("CHECK constraint");
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("computes heat in SQL exactly as the JS twin does", () =>
    Effect.gen(function* () {
      const { memory } = yield* setup;
      const [cold, warm, pinned] = yield* memory.insert(
        [note("Cold note."), note("Warm note."), note("Pinned note.", { pinned: true })],
        DAY0,
      );
      if (cold === undefined || warm === undefined || pinned === undefined) throw new Error();
      yield* memory.touch([{ kind: "note", id: warm.id }], "2026-11-20T06:00:00.000Z");
      yield* memory.touch([{ kind: "note", id: warm.id }], "2026-11-25T12:00:00.000Z");

      const listed = yield* memory.list("note", ["active"], NOW);
      expect(listed.map((item) => item.text)).toEqual(["Pinned note.", "Warm note.", "Cold note."]);
      for (const item of listed) expect(item.heat).toBeCloseTo(heatOf(item, NOW), 12);
      expect(listed[0]?.heat).toBe(Number.POSITIVE_INFINITY);
      expect(listed[2]?.heat).toBeCloseTo(0.5, 12);
      expect(listed[1]?.uses).toBe(2);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("searches by exact entity, trigram words and short words, hottest first", () =>
    Effect.gen(function* () {
      const { memory, store } = yield* setup;
      yield* memory.insert(
        [
          fact("老王", "老王 is the backend lead.", { domains: ["stock"] }),
          note("Weekly report goes out on Friday.", {
            status: "temp",
            threadId: "t1",
            messageId: "m1",
          }),
          note("The stock app tests run with pnpm."),
          note("Old stock rule.", { status: "active" }),
          note("Weekly stock numbers come from the B 库."),
        ],
        DAY0,
      );
      const old = (yield* memory.list("note", ["active"], NOW)).find(
        (item) => item.text === "Old stock rule.",
      );
      if (old === undefined) throw new Error();
      yield* memory.void("note", old.id, DAY0);
      yield* store.upsertSessionReceipt("main", "thread:r", {
        status: "done",
        outcome: "Sent the weekly report\nto the team.",
        artifacts: [],
      });

      const byName = yield* memory.search("老王", { touch: false, now: NOW });
      expect(byName.map((hit) => hit.line)).toEqual(["f1 老王 is the backend lead. (stock)"]);

      const weekly = yield* memory.search("weekly stock", { touch: false, now: NOW });
      expect(weekly.map((hit) => hit.line)).toEqual([
        "n4 Weekly stock numbers come from the B 库.",
        "n2 The stock app tests run with pnpm.",
        "n1 [temp] Weekly report goes out on Friday. thread=t1 message=m1",
        "r1 1970-01-01 Sent the weekly report to the team. thread=thread:r",
      ]);

      const short = yield* memory.search("B 库", { touch: true, now: NOW });
      expect(short.map((hit) => hit.line)).toEqual([
        "n4 Weekly stock numbers come from the B 库.",
        "f1 老王 is the backend lead. (stock)",
      ]);
      expect((yield* memory.get("note", 4))?.uses).toBe(1);
      expect((yield* memory.get("fact", 1))?.uses).toBe(1);
      expect(yield* memory.search("   ", { touch: false, now: NOW })).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("revives an archived row that gets used and never a void one", () =>
    Effect.gen(function* () {
      const { memory, sqlitePath } = yield* setup;
      const [archived, voided] = yield* memory.insert([note("Archived."), note("Voided.")], DAY0);
      if (archived === undefined || voided === undefined) throw new Error();
      const raw = new NodeSqlite.DatabaseSync(sqlitePath);
      raw.prepare("UPDATE bot_notes SET status = 'archived' WHERE id = ?").run(archived.id);
      raw.close();
      yield* memory.void("note", voided.id, DAY0);
      yield* memory.touch(
        [
          { kind: "note", id: archived.id },
          { kind: "note", id: voided.id },
        ],
        NOW,
      );
      expect(yield* memory.get("note", archived.id)).toMatchObject({ status: "active", uses: 1 });
      expect(yield* memory.get("note", voided.id)).toMatchObject({ status: "void", uses: 0 });
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );

  it.effect("supersedes, pins and imports the old files once", () =>
    Effect.gen(function* () {
      const { memory } = yield* setup;
      const [old] = yield* memory.insert([fact("小李", "小李 lives in Beijing.")], DAY0);
      if (old === undefined) throw new Error();
      const next = yield* memory.supersede(
        "fact",
        old.id,
        fact("小李", "小李 lives in Shanghai."),
        NOW,
      );
      expect(yield* memory.get("fact", old.id)).toMatchObject({
        status: "void",
        supersededBy: next?.id,
      });
      expect(yield* memory.supersede("fact", old.id, fact("小李", "Again."), NOW)).toBeNull();
      expect((yield* memory.setPinned("fact", next?.id ?? 0, true, NOW))?.pinned).toBe(true);

      expect(yield* memory.importNotes(["Likes tea.", "Likes tea.", "Short answers."], NOW)).toBe(
        2,
      );
      expect(yield* memory.importNotes(["Something else."], NOW)).toBeNull();
      expect((yield* memory.list("note", ["active"], NOW)).map((item) => item.text)).toEqual([
        "Short answers.",
        "Likes tea.",
      ]);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
  );
});
