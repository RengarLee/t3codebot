import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type { BotSessionReceiptRecord, BotStoreShape } from "./db.ts";
import type { BotBanRecord, BotDomainRecord, BotMemoryRecord } from "./memoryStore.ts";

const BAN_VERBS: Readonly<Record<BotBanRecord["action"], string>> = {
  open_url: "不打开",
  delete: "不删除",
  send: "不发送给",
  pay: "不付钱给",
};

/** Each block a session reads at the start stays under this many lines (第 20、33 条). */
export const LAYER_MAX_LINES = 50;
/** A memory floats into its domain once used this often (第 20 条). */
export const FLOAT_USES = 3;
/** ...and sinks again when none of the domain's last this-many sessions used it. */
export const SINK_SESSIONS = 20;
const SKILLS_PER_DOMAIN = 5;

/** Files the bot server writes into the main bot's folder; sessions read them, nobody edits them. */
export const MEMORY_FILES = {
  /** Copied into every session's instructions. */
  top: "TOP.md",
  domains: "workspace/domains",
  /** Every formal memory with its id, for literal search. */
  formal: "workspace/memory/MEMORY.md",
  /** Today's temporary memories, marked as unverified. */
  temp: "workspace/memory/TEMP.md",
  workLog: "workspace/WORKLOG.md",
} as const;

const line = (memory: BotMemoryRecord) => `- ${memory.text} \`${memory.id}\``;

const domainKey = (name: string) => name.toLowerCase();

function belongsTo(memory: BotMemoryRecord, domain: string): boolean {
  return memory.domains.some((name) => domainKey(name) === domainKey(domain));
}

/** Always kept: what the user said as a standing rule or explicitly approved. */
const userStanding = (memory: BotMemoryRecord) =>
  memory.source === "user" && (memory.kind === "rule" || memory.kind === "approval");

/**
 * When the domain's sessions stopped using something: the `SINK_SESSIONS`-th newest of them.
 * Null while the domain has had fewer sessions than that, so nothing sinks yet.
 */
function sinkCutoff(sessions: ReadonlyArray<BotSessionReceiptRecord>): string | null {
  return sessions.length < SINK_SESSIONS
    ? null
    : (sessions.at(SINK_SESSIONS - 1)?.receivedAt ?? null);
}

/** Which formal memories sit in a domain's five sections, most important first. */
export function pickDomainMemories(
  domain: string,
  formal: ReadonlyArray<BotMemoryRecord>,
  domainSessions: ReadonlyArray<BotSessionReceiptRecord>,
): ReadonlyArray<BotMemoryRecord> {
  const cutoff = sinkCutoff(domainSessions);
  return formal
    .filter((memory) => belongsTo(memory, domain))
    .filter(
      (memory) =>
        userStanding(memory) ||
        (memory.uses >= FLOAT_USES &&
          (cutoff === null || (memory.lastUsedAt !== null && memory.lastUsedAt >= cutoff))),
    )
    .toSorted(
      (a, b) =>
        Number(userStanding(b)) - Number(userStanding(a)) ||
        b.uses - a.uses ||
        b.updatedAt.localeCompare(a.updatedAt),
    );
}

/** Skills the domain's recent sessions followed, most used first. */
export function commonSkills(domainSessions: ReadonlyArray<BotSessionReceiptRecord>) {
  const counts = new Map<string, number>();
  for (const session of domainSessions.slice(0, SINK_SESSIONS)) {
    for (const skill of new Set(session.skillsUsed ?? [])) {
      counts.set(skill, (counts.get(skill) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .toSorted(([a, x], [b, y]) => y - x || a.localeCompare(b))
    .slice(0, SKILLS_PER_DOMAIN)
    .map(([skill]) => skill);
}

/** Lines kept until `max`, dropping the least important (the tail) first. */
function capLines(sections: ReadonlyArray<readonly [string, ReadonlyArray<string>]>, max: number) {
  const out: Array<string> = [];
  let budget = max;
  for (const [heading, items] of sections) {
    if (items.length === 0 || budget <= 2) continue;
    const room = budget - 2;
    out.push(`## ${heading}`, ...items.slice(0, room), "");
    budget -= 2 + Math.min(items.length, room);
  }
  return out;
}

/** One domain as a session sees it at the start: the five sections, at most about 50 lines. */
export function renderDomainFile(
  domain: BotDomainRecord,
  picked: ReadonlyArray<BotMemoryRecord>,
  skills: ReadonlyArray<string>,
): string {
  const of = (kinds: ReadonlyArray<BotMemoryRecord["kind"]>) =>
    picked.filter((memory) => kinds.includes(memory.kind)).map(line);
  const header = [
    `# ${domain.name}`,
    "",
    domain.aliases.length > 0 ? `也叫：${domain.aliases.join("、")}` : "",
    "",
    "## 这是什么",
    domain.about,
    "",
  ].filter((text, index, all) => text !== "" || all[index - 1] !== "");
  const body = capLines(
    [
      ["规矩", of(["rule", "approval"])],
      ["教训", of(["lesson"])],
      ["现在的状态", of(["state", "fact", "decision"])],
      ["常用技能", skills.map((skill) => `- ${skill}`)],
    ],
    LAYER_MAX_LINES - header.length,
  );
  return `${[...header, ...body].join("\n").trimEnd()}\n`;
}

/**
 * The top layer every session carries: who the user is, their cross-domain standing rules, and
 * the domain index. Talking style lives only here, never in a domain (第 60 轮).
 */
export function renderTopLayer(
  formal: ReadonlyArray<BotMemoryRecord>,
  domains: ReadonlyArray<BotDomainRecord>,
  bans: ReadonlyArray<BotBanRecord> = [],
): string {
  const crossDomain = formal
    .filter((memory) => memory.domains.length === 0)
    .filter(
      (memory) => userStanding(memory) || memory.source === "user" || memory.uses >= FLOAT_USES,
    )
    .toSorted(
      (a, b) =>
        Number(userStanding(b)) - Number(userStanding(a)) ||
        b.uses - a.uses ||
        b.updatedAt.localeCompare(a.updatedAt),
    );
  const active = domains.filter((domain) => !domain.archived);
  const index = active.map(
    (domain) =>
      `- **${domain.name}**${domain.aliases.length > 0 ? `（${domain.aliases.join("、")}）` : ""}：${domain.about}`,
  );
  const banLines = bans.map(
    (ban) => `- ${BAN_VERBS[ban.action]} ${ban.target}（用户原话：${ban.rule}）`,
  );
  const lines = capLines(
    [
      // First, so the cap never cuts them.
      ["绝对不做", banLines],
      ["关于用户和长期偏好", crossDomain.map(line)],
      ["领域目录", index],
    ],
    LAYER_MAX_LINES,
  );
  return lines.length === 0 ? "" : `${lines.join("\n").trimEnd()}\n`;
}

export function renderFormalMemoryFile(formal: ReadonlyArray<BotMemoryRecord>): string {
  const rows = formal.map(
    (memory) =>
      `- ${memory.text} \`${memory.id}\` [${memory.kind}${memory.domains.length > 0 ? ` · ${memory.domains.join(", ")}` : ""}]`,
  );
  return `# 全部正式记忆\n\n由机器人整理，按字面搜。不要改这个文件。\n\n${rows.length === 0 ? "还没有。" : rows.join("\n")}\n`;
}

export function renderTempMemoryFile(temp: ReadonlyArray<BotMemoryRecord>): string {
  const rows = temp.map(
    (memory) =>
      `- （临时）${memory.text} \`${memory.id}\`${memory.unsure ? "（不确定是否长期）" : ""}`,
  );
  return `# 临时记忆\n\n会话结束时记下、还没在晚上核对过。可以用；跟正式记忆冲突时以正式记忆为准，除非这条是用户原话。\n\n${rows.length === 0 ? "没有。" : rows.join("\n")}\n`;
}

/** The work log (办事记录): one line per finished session, newest first. */
export function renderWorkLog(
  entries: ReadonlyArray<BotSessionReceiptRecord & { readonly title: string }>,
  zone: DateTime.TimeZone = DateTime.zoneMakeLocal(),
): string {
  const at = (iso: string) =>
    DateTime.formatIsoOffset(DateTime.setZone(DateTime.makeUnsafe(iso), zone))
      .slice(0, 16)
      .replace("T", " ");
  const cell = (value: string) => value.replaceAll("|", "\\|").replaceAll(/\r?\n/g, " ");
  const rows =
    entries.length === 0
      ? "还没有。"
      : [
          "| 时间 | 会话 | 干了什么 | 结果 | 领域 |",
          "| --- | --- | --- | --- | --- |",
          ...entries.map(
            (entry) =>
              `| ${at(entry.receivedAt)} | ${cell(entry.title)} \`${entry.threadId}\` | ${cell(entry.summary ?? "")} | ${cell(entry.outcome)} | ${cell((entry.domains ?? []).join("、"))} |`,
          ),
        ].join("\n");
  return `# 办事记录\n\n每个办完的会话一行，最新的在上面。开工前可以在这里找做过的类似的事来参考。不要改这个文件。\n\n${rows}\n`;
}

/** Writes only when the content changed, so an unchanged file keeps its cache-friendly bytes. */
const writeFileIfChanged = Effect.fn("bot.memoryFiles.write")(function* (
  filePath: string,
  content: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const current = yield* fs.readFileString(filePath).pipe(Effect.option);
  if (current._tag === "Some" && current.value === content) return;
  yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });
  yield* fs.writeFileString(filePath, content);
});

export interface MemoryFilesDeps {
  readonly store: BotStoreShape;
  /** The main bot's folder. */
  readonly folder: string;
  readonly botId: string;
  /** Live thread titles; a deleted thread reads as null. */
  readonly titleOf: (threadId: string) => Effect.Effect<string | null>;
}

const WORK_LOG_LIMIT = 200;

/** Rewrites only the temporary memory file and the work log: safe during the day. */
export const writeDaytimeMemoryFiles = Effect.fn("bot.memoryFiles.daytime")(function* (
  deps: MemoryFilesDeps,
) {
  const path = yield* Path.Path;
  const temp = yield* deps.store.memory.listMemories("temp");
  yield* writeFileIfChanged(path.join(deps.folder, MEMORY_FILES.temp), renderTempMemoryFile(temp));
  const receipts = (yield* deps.store.listSessionReceipts(deps.botId)).slice(0, WORK_LOG_LIMIT);
  const entries = yield* Effect.forEach(receipts, (receipt) =>
    deps
      .titleOf(receipt.threadId)
      .pipe(Effect.map((title) => ({ ...receipt, title: title ?? "(已删除)" }))),
  );
  yield* writeFileIfChanged(path.join(deps.folder, MEMORY_FILES.workLog), renderWorkLog(entries));
});

/**
 * Rewrites everything sessions read at the start. Run after the dream: changing these during the
 * day would invalidate every running session's cache.
 */
export const writeAllMemoryFiles = Effect.fn("bot.memoryFiles.all")(function* (
  deps: MemoryFilesDeps,
) {
  const path = yield* Path.Path;
  const formal = yield* deps.store.memory.listMemories("formal");
  const domains = yield* deps.store.memory.listDomains();
  const receipts = yield* deps.store.listSessionReceipts(deps.botId);
  yield* writeFileIfChanged(
    path.join(deps.folder, MEMORY_FILES.top),
    renderTopLayer(formal, domains, yield* deps.store.memory.listBans()),
  );
  yield* writeFileIfChanged(
    path.join(deps.folder, MEMORY_FILES.formal),
    renderFormalMemoryFile(formal),
  );
  for (const domain of domains.filter((candidate) => !candidate.archived)) {
    const sessions = receipts.filter((receipt) =>
      (receipt.domains ?? []).some((name) => domainKey(name) === domainKey(domain.name)),
    );
    yield* writeFileIfChanged(
      path.join(deps.folder, MEMORY_FILES.domains, `${domainFileName(domain.name)}.md`),
      renderDomainFile(
        domain,
        pickDomainMemories(domain.name, formal, sessions),
        commonSkills(sessions),
      ),
    );
  }
  yield* writeDaytimeMemoryFiles(deps);
});

/** A file name safe on every platform that still reads like the domain's name. */
export function domainFileName(name: string): string {
  return name.replaceAll(/[\\/:*?"<>|\s]+/g, "-").replaceAll(/^-+|-+$/g, "") || "domain";
}
