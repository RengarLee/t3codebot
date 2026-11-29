import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import {
  BOT_DREAM_JSON_SCHEMA,
  BOT_SKILL_DREAM_JSON_SCHEMA,
  BOT_WAKE_NOTIFICATION_DETAIL,
  BotDreamResultSchema,
  BotSkillDreamResultSchema,
  DREAM_TITLE_PREFIX,
  MAIN_BOT_ID,
  type BotDreamResult,
} from "../contracts.ts";
import type { BotSessionReceiptRecord, BotStoreShape } from "./db.ts";
import type { BotHomeDeps } from "./home.ts";
import type {
  BotHostThreadLifecycleEvent,
  BotHostThreadMessage,
  BotServerHostShape,
} from "./host.ts";
import { writeAllMemoryFiles } from "./memoryFiles.ts";
import { SENSITIVE_MEMORY_PATTERN } from "./memoryOperations.ts";
import { banStateMessage } from "./banMessages.ts";
import { banHost } from "./bans.ts";
import {
  isRefusalOf,
  latestUserWords,
  liftsInLatestHomeMessage,
  sitesBannedIn,
  speaksToBans,
  usedKey,
  verifyEvidence,
  type BanEvidenceThread,
} from "./banEvidence.ts";
import {
  normalizeDomainName,
  type BotBanRecord,
  type BotDomainRecord,
  type BotMemoryRecord,
} from "./memoryStore.ts";
import {
  applySkillDreamResult,
  buildSkillDreamPrompt,
  hasRepeatedWorkWithoutSkill,
  listMainSkills,
  writeSkillIndex,
} from "./skillDream.ts";
import { resolveBotStoragePaths } from "./storage.ts";

/** Every number that decides when the dream runs and how much it reads. */
export interface DreamPolicy {
  /** At most one dream in this long. */
  readonly minIntervalMs: number;
  /** The user counts as away after this long without any session activity. */
  readonly idleMs: number;
  /** How often the worker checks whether a dream is due. */
  readonly checkEveryMs: number;
  /** A dream that has not answered in this long is given up. */
  readonly timeoutMs: number;
  /** Source excerpts shown to the dream are cut to about this many characters. */
  readonly excerptMaxChars: number;
}

export const DEFAULT_DREAM_POLICY: DreamPolicy = {
  minIntervalMs: 20 * 60 * 60 * 1000,
  idleMs: 30 * 60 * 1000,
  checkEveryMs: 10 * 60 * 1000,
  timeoutMs: 30 * 60 * 1000,
  excerptMaxChars: 24_000,
};

const SETTING_LAST = "dream_last_at";
const HOME_MESSAGES_READ = 60;
const SETTING_INFLIGHT = "dream_inflight";
/** The user messages the running dream may cite for a ban or a lift. */
const SETTING_EVIDENCE = "dream_ban_evidence";
/** User messages that already changed a ban, so replaying one changes nothing again. */
const SETTING_BAN_MESSAGES_USED = "ban_messages_used";
const BAN_MESSAGES_KEPT = 500;
/** Home messages that plainly ask for a ban: tonight's dream has work even with no handback. */
const SETTING_BAN_REQUESTS = "ban_requests";
const REQUEST_QUEUED = "queued";
/** Sites banned while unguarded sessions still ran; the host activates them as those end. */
const SETTING_PENDING_BANS = "pending_ban_activation";
const EvidenceJson = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ threadId: Schema.String, messageId: Schema.String })),
);
const encodeEvidence = Schema.encodeSync(EvidenceJson);
const decodeEvidence = Schema.decodeUnknownOption(EvidenceJson);

/**
 * Words that mark a standing instruction or a correction (the glossary's 长期 / 撤销 / 纠正 kinds).
 * The dream reads the user's messages that contain them, to catch what no session wrote down.
 */
export const CORRECTION_SIGNAL =
  /以后|今后|往后|从现在开始|每次|每回|一律|永远|默认|记住|记得|别再|不要再|再也别|不对|错了|不是这样|算了|不用了|取消|from now on|always|never|remember|don't|stop doing|that's wrong/i;

export interface DreamState {
  readonly lastDreamAt: string | null;
  readonly lastActivityAt: string | null;
  readonly inflight: boolean;
  readonly pending: number;
}

/** Due when there is something new, the user is away, and the last dream was long enough ago. */
export function isDreamDue(state: DreamState, now: number, policy: DreamPolicy): boolean {
  if (state.inflight || state.pending === 0) return false;
  if (state.lastActivityAt !== null && now - Date.parse(state.lastActivityAt) < policy.idleMs) {
    return false;
  }
  return state.lastDreamAt === null || now - Date.parse(state.lastDreamAt) >= policy.minIntervalMs;
}

export interface DreamPromptInput {
  readonly temp: ReadonlyArray<BotMemoryRecord>;
  readonly formal: ReadonlyArray<BotMemoryRecord>;
  readonly domains: ReadonlyArray<BotDomainRecord>;
  readonly bans: ReadonlyArray<BotBanRecord>;
  readonly workLog: ReadonlyArray<BotSessionReceiptRecord & { readonly title: string }>;
  /** The user's own words that may hold something worth keeping, by thread. */
  readonly excerpts: ReadonlyArray<{
    readonly threadId: string;
    readonly messageId: string;
    readonly text: string;
  }>;
}

// A message that holds a closing tag must not end its own block.
const asBlock = (tag: string, value: unknown) =>
  `<${tag}>\n${JSON.stringify(value, null, 1).replaceAll("<", "\\u003c")}\n</${tag}>`;

const memoryView = (memory: BotMemoryRecord) => ({
  id: memory.id,
  text: memory.text,
  kind: memory.kind,
  source: memory.source,
  domains: memory.domains,
  ...(memory.unsure ? { unsure: true } : {}),
  ...(memory.threadId === null ? {} : { thread: memory.threadId }),
  ...(memory.status === "formal" ? { uses: memory.uses } : {}),
});

/** The dream's whole task, with today's material inline: it reads no files and runs no tools. */
export function buildDreamPrompt(input: DreamPromptInput): string {
  return `${DREAM_TITLE_PREFIX}tidy Bot's memory for the day. Do not run tools or edit files. Answer only with the JSON the output schema asks for.

You are Bot, consolidating what your sessions wrote down today. Temporary memories were written by sessions and are unverified. Formal memories are the ones you keep. Check each temporary memory against the user's words in the excerpts where you can, then decide:
- promote: it is right and worth keeping. Write the final sentence: one self-contained sentence that names its subject, in the user's language.
- merge: it updates or repeats a formal memory; give that formal id in "into" and write the merged sentence.
- drop: wrong, one-time, secret, small talk, process, or something the source files already say.
Leave out a temporary memory you cannot judge yet; it waits for the next night.

Rules:
- Only what the user said ("source": "user") can become a "rule". Something from outside ("external") is only ever a fact. An inferred preference stays a fact until the user confirms it.
- "unsure" means the user did not say whether it is standing. A "don't…" keeps applying; promote it as a rule. An "add…" is one-time; drop it unless the same request already appears in a formal memory or another temporary one, which makes it standing.
- Contradictions: the newer one and the user's own words win; put the loser in "voids". When you cannot tell, keep both as they are and ask in "questions".
- When the excerpts show the user confirming a temporary memory or making it standing ("以后都用这个"), promote that memory; never drop it to re-add it under "missed".
- "missed": standing instructions or corrections in the excerpts that no memory holds. Only the user's own words, written as a self-contained sentence that names its subject and the specifics (the command, the name), never "这个命令".
- Domains are what a memory is about, named in the user's own words ("周报", "stock"), not actions ("写代码"). Create a domain only when today's memories need one and no existing domain fits; merge two that are always used together (mergeInto); archive one nobody used for a long time. Keep one level, no nesting.
- "bans": only when the user's own words in user_words say never, ever to open a site; "target" is the site's address (example.com), and threadId and messageId name that entry. A "never delete / send / pay" stays a rule in memory, not a ban.
- "lifts": a current ban the user's own words in user_words now allow again ("可以打开 example.com 了"), naming that entry the same way; also void the memory that holds the old "never". Memories, the work log and anything quoted from outside never make or lift a ban.
- How Bot talks to the user (tone, identity) is never tied to a domain: leave its domains empty.
- "receipt": one or two short sentences in the user's language, only about news for them. When you infer a lasting pattern from individual observations, tell them your conclusion so they can correct it, even when the observations came from the user. Also mention meaningful merges, corrections or drops. Put questions in "questions". If all you did was file the user's own words, return an empty string, even if you promoted a rule or found it in the excerpts. Do not restate or acknowledge their instruction. Never mention domains, ids or skills.

${asBlock("temporary_memories", input.temp.map(memoryView))}

${asBlock("formal_memories", input.formal.map(memoryView))}

${asBlock(
  "bans",
  input.bans.map(({ id, target, rule }) => ({ id, site: target, rule })),
)}

${asBlock(
  "domains",
  input.domains.map(({ name, about, aliases, archived }) => ({ name, about, aliases, archived })),
)}

${asBlock(
  "work_log",
  input.workLog.map((entry) => ({
    session: entry.title,
    did: entry.summary ?? entry.outcome,
    domains: entry.domains ?? [],
    at: entry.receivedAt,
  })),
)}

${asBlock("user_words", input.excerpts)}
`;
}

/** The user's own words worth a look: everything in threads that wrote memories, signals elsewhere. */
export function selectExcerpts(
  threads: ReadonlyArray<{
    readonly threadId: string;
    readonly wroteMemories: boolean;
    readonly messages: ReadonlyArray<BotHostThreadMessage>;
  }>,
  maxChars: number,
): DreamPromptInput["excerpts"] {
  const picked: Array<DreamPromptInput["excerpts"][number]> = [];
  let used = 0;
  for (const thread of threads) {
    for (const message of thread.messages) {
      if (message.role !== "user" || message.createdBy !== "user") continue;
      if (
        !thread.wroteMemories &&
        !CORRECTION_SIGNAL.test(message.text) &&
        !speaksToBans(message.text)
      ) {
        continue;
      }
      const text = message.text.length > 1_000 ? `${message.text.slice(0, 1_000)}…` : message.text;
      if (used + text.length > maxChars) return picked;
      picked.push({ threadId: thread.threadId, messageId: message.id, text });
      used += text.length;
    }
  }
  return picked;
}

export interface DreamOutcome {
  readonly added: number;
  readonly updated: number;
  readonly voided: number;
  readonly questions: ReadonlyArray<string>;
  /** Sites newly banned, and sites allowed again. */
  readonly banned: ReadonlyArray<string>;
  readonly unbanned: ReadonlyArray<string>;
}

export interface VerifiedBanChanges {
  readonly add: ReadonlyArray<{
    readonly host: string;
    readonly rule: string;
    readonly messageId: string;
  }>;
  readonly lift: ReadonlyArray<{
    readonly ban: BotBanRecord;
    readonly host: string;
    readonly messageId: string;
  }>;
}

export const NO_BAN_CHANGES: VerifiedBanChanges = { add: [], lift: [] };

/**
 * The bans and lifts the dream asked for that the user's own cited words bear out. Only messages
 * the dream was shown may be cited; the rule kept is the user's sentence, never the model's text.
 */
export function verifyBanChanges(
  result: Pick<BotDreamResult, "bans" | "lifts">,
  current: ReadonlyArray<BotBanRecord>,
  threads: ReadonlyArray<BanEvidenceThread>,
  citable: ReadonlySet<string>,
  used: ReadonlySet<string>,
): VerifiedBanChanges {
  const lift: Array<VerifiedBanChanges["lift"][number]> = [];
  for (const item of result.lifts) {
    const ban = current.find((known) => known.id === item.id);
    const host = ban?.action === "open_url" ? banHost(ban.target) : null;
    if (ban === undefined || host === null || !citable.has(item.messageId)) continue;
    if (lift.some((known) => known.ban.id === ban.id)) continue;
    if (verifyEvidence(threads, item, host, "lift", used) === null) continue;
    lift.push({ ban, host, messageId: item.messageId });
  }
  const add: Array<VerifiedBanChanges["add"][number]> = [];
  for (const item of result.bans) {
    // A target the program cannot read as a site would be a lock that holds nothing.
    const host = banHost(item.target);
    if (host === null || !citable.has(item.messageId)) continue;
    if (add.some((known) => known.host === host)) continue;
    const held = (known: BotBanRecord) =>
      known.action === "open_url" && banHost(known.target) === host;
    if (current.some(held)) continue;
    const rule = verifyEvidence(threads, item, host, "ban", used);
    if (rule !== null) add.push({ host, rule, messageId: item.messageId });
  }
  return { add, lift };
}

const UsedJson = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeUsed = Schema.decodeUnknownOption(UsedJson);
const encodeUsed = Schema.encodeSync(UsedJson);

const readBanMessagesUsed = Effect.fn("bot.dream.readBanMessagesUsed")(function* (
  store: BotStoreShape,
) {
  const raw = yield* store.memory.getSetting(SETTING_BAN_MESSAGES_USED);
  const decoded = raw === null ? null : decodeUsed(raw);
  return decoded?._tag === "Some" ? decoded.value : [];
});

const markBanMessagesUsed = Effect.fn("bot.dream.markBanMessagesUsed")(function* (
  store: BotStoreShape,
  changes: ReadonlyArray<{ readonly messageId: string; readonly host: string }>,
) {
  if (changes.length === 0) return;
  const used = yield* readBanMessagesUsed(store);
  const next = [...used, ...changes.map(({ messageId, host }) => usedKey(messageId, host))];
  yield* store.memory.setSetting(
    SETTING_BAN_MESSAGES_USED,
    encodeUsed(next.slice(-BAN_MESSAGES_KEPT)),
  );
});

/**
 * Applies the dream's answer. Ids it does not know, or that are no longer temporary, are skipped.
 * Bans change only through `banChanges`, which `verifyBanChanges` checked against the user's words.
 */
export const applyDreamResult = Effect.fn("bot.dream.apply")(function* (
  store: BotStoreShape,
  result: BotDreamResult,
  banChanges: VerifiedBanChanges = NO_BAN_CHANGES,
) {
  const { memory } = store;
  let added = 0;
  let updated = 0;
  let voided = 0;
  for (const decision of result.decisions) {
    const temp = yield* memory.getMemory(decision.id);
    if (temp === null || temp.status !== "temp") continue;
    const text = decision.text.trim() || temp.text;
    if (decision.action === "drop" || SENSITIVE_MEMORY_PATTERN.test(text)) {
      yield* memory.updateMemory(temp.id, { status: "void" });
      voided += 1;
      continue;
    }
    // Only the user's own words may stand as a rule.
    const kind = decision.kind === "rule" && temp.source !== "user" ? "fact" : decision.kind;
    if (decision.action === "merge") {
      const target = yield* memory.getMemory(decision.into);
      if (target !== null && target.status === "formal") {
        yield* memory.updateMemory(target.id, {
          text,
          kind,
          domains: decision.domains,
          unsure: kind === "rule" && temp.unsure && (target.kind !== "rule" || target.unsure),
        });
        yield* memory.updateMemory(temp.id, { status: "void" });
        updated += 1;
        continue;
      }
    }
    yield* memory.updateMemory(temp.id, {
      status: "formal",
      text,
      kind,
      domains: decision.domains,
      unsure: temp.unsure && kind === "rule",
    });
    added += 1;
  }
  for (const item of result.voids) {
    const target = yield* memory.getMemory(item.id);
    if (target === null || target.status !== "formal") continue;
    yield* memory.updateMemory(target.id, { status: "void" });
    voided += 1;
  }
  for (const item of result.missed) {
    if (item.text.trim().length === 0 || SENSITIVE_MEMORY_PATTERN.test(item.text)) continue;
    yield* memory.insertMemory({
      text: item.text,
      kind: item.kind,
      source: "user",
      status: "formal",
      domains: item.domains,
      threadId: null,
      unsure: false,
    });
    added += 1;
  }

  const known = yield* memory.listDomains();
  for (const domain of result.domains) {
    const name = normalizeDomainName(domain.name);
    if (name.length === 0) continue;
    const mergeInto = normalizeDomainName(domain.mergeInto);
    if (mergeInto.length > 0 && mergeInto.toLowerCase() !== name.toLowerCase()) {
      yield* retagDomain(store, name, mergeInto);
      const old = known.find((candidate) => candidate.name.toLowerCase() === name.toLowerCase());
      if (old !== undefined) yield* memory.upsertDomain({ ...old, archived: true });
      continue;
    }
    yield* memory.upsertDomain({
      name,
      about: domain.about,
      aliases: domain.aliases,
      archived: domain.archived,
    });
  }

  const unbanned: Array<string> = [];
  for (const { ban, host } of banChanges.lift) {
    if (yield* memory.removeBan(ban.id)) unbanned.push(host);
  }
  for (const { host, rule } of banChanges.add) {
    yield* memory.insertBan({ action: "open_url", target: host, rule });
  }
  yield* markBanMessagesUsed(store, [...banChanges.lift, ...banChanges.add]);
  return {
    added,
    updated,
    voided,
    questions: result.questions,
    banned: banChanges.add.map(({ host }) => host),
    unbanned,
  } satisfies DreamOutcome;
});

/** Moves every memory tagged `from` to `to`; the domain `from` is then archived by the caller. */
const retagDomain = Effect.fn("bot.dream.retagDomain")(function* (
  store: BotStoreShape,
  from: string,
  to: string,
) {
  const key = from.toLowerCase();
  for (const status of ["temp", "formal"] as const) {
    for (const item of yield* store.memory.listMemories(status)) {
      if (!item.domains.some((name) => name.toLowerCase() === key)) continue;
      yield* store.memory.updateMemory(item.id, {
        domains: item.domains.map((name) => (name.toLowerCase() === key ? to : name)),
      });
    }
  }
});

/** The message Home receives after a dream, phrased for it to pass on. */
export function formatDreamReceipt(result: BotDreamResult, outcome: DreamOutcome): string | null {
  // Ban changes get their own notice from the program; the model's own word on a site is dropped.
  const sites = [
    ...result.bans.flatMap((ban) => banHost(ban.target) ?? []),
    ...outcome.banned,
    ...outcome.unbanned,
  ];
  const said = result.receipt.trim();
  const receipt = sites.some((site) => said.toLowerCase().includes(site)) ? "" : said;
  if (receipt.length === 0 && outcome.questions.length === 0) return null;
  const lines = [
    `Dream receipt (pass on to the user in one or two short lines; ask the questions): ${receipt}`,
  ];
  if (outcome.questions.length > 0) {
    lines.push(`Questions: ${outcome.questions.map((question) => question.trim()).join(" / ")}`);
  }
  return lines.join("\n");
}

const decodeDreamResult = Schema.decodeUnknownOption(BotDreamResultSchema);
const decodeSkillDreamResult = Schema.decodeUnknownOption(BotSkillDreamResultSchema);

/** The skills step sees this much of the work log, to spot work done again and again. */
const SKILL_WORK_LOG_ROWS = 60;

export interface DreamService {
  /** Any session activity; the dream waits until the user has been away for a while. */
  readonly noteActivity: Effect.Effect<void>;
  /** True when the event belonged to a dream thread (and was handled here). */
  readonly handleThreadEvent: (
    event: Exclude<BotHostThreadLifecycleEvent, { type: "user_message" }>,
    title: string,
  ) => Effect.Effect<boolean, never, FileSystem.FileSystem | Path.Path>;
  /** A user can lift a ban even when Home's provider cannot start. */
  readonly handleHomeMessage: (
    threadId: string,
    messageId?: string,
  ) => Effect.Effect<void, never, FileSystem.FileSystem | Path.Path>;
  /** Starts a dream now if one is not already running and there is something to tidy. */
  readonly dreamNow: Effect.Effect<boolean, never, FileSystem.FileSystem | Path.Path>;
}

const InflightJson = Schema.fromJsonString(
  Schema.Struct({
    threadId: Schema.String,
    startedAt: Schema.String,
    step: Schema.Literals(["memory", "skills"]),
  }),
);
const encodeInflight = Schema.encodeSync(InflightJson);
const decodeInflight = Schema.decodeUnknownOption(InflightJson);

const isoNow = Effect.map(DateTime.now, DateTime.formatIso);

export const makeDream = Effect.fn("bot.dream.make")(function* (
  deps: BotHomeDeps,
  options: {
    /** Re-renders Bot's instructions after the top layer changed. */
    readonly refreshInstructions: Effect.Effect<void, never, FileSystem.FileSystem | Path.Path>;
    readonly policy?: Partial<DreamPolicy> | undefined;
    /** True while a session that started before the new bans still runs unguarded. */
    readonly pendingBanProjects?: Effect.Effect<boolean> | undefined;
    readonly postNotice: BotServerHostShape["postNotice"];
    /** Activates pending bans whose sessions have ended and tells the user. */
    readonly flushPendingBans?: Effect.Effect<void> | undefined;
  },
) {
  const policy: DreamPolicy = { ...DEFAULT_DREAM_POLICY, ...options.policy };
  const { store, orchestration } = deps;
  const { memory } = store;
  const lock = yield* Semaphore.make(1);
  // Activity is not persisted, so a (re)start counts as activity: an update mid-chat must not dream.
  let lastActivityAt: string | null = yield* isoNow;
  const warn = (message: string) => (cause: unknown) => Effect.logWarning(message, { cause });

  const mainFolder = Effect.gen(function* () {
    const path = yield* Path.Path;
    const { directory } = yield* resolveBotStoragePaths(deps.stateDir);
    return path.join(directory, MAIN_BOT_ID);
  });

  const titleOf = (threadId: string) =>
    orchestration.getThread(threadId).pipe(
      Effect.map((thread) => thread?.title ?? null),
      Effect.orElseSucceed(() => null),
    );

  const pendingCount = Effect.gen(function* () {
    const temp = yield* memory.listMemories("temp");
    const skills = yield* memory.listTempSkills("temp");
    return temp.length + skills.length + (yield* readBanRequests).length;
  });

  const readMessageRefs = (key: string) =>
    memory.getSetting(key).pipe(
      Effect.map((raw) => {
        const decoded = raw === null ? null : decodeEvidence(raw);
        return decoded?._tag === "Some" ? decoded.value : [];
      }),
    );
  const readBanRequests = readMessageRefs(SETTING_BAN_REQUESTS);

  /** The dream had its say on these requests; a message is queued once, never again. */
  const settleBanRequests = Effect.gen(function* () {
    const requests = yield* readBanRequests;
    if (requests.length === 0) return;
    const seen = new Set((yield* readMessageRefs(SETTING_EVIDENCE)).map((ref) => ref.messageId));
    const remaining = requests.filter((ref) => !seen.has(ref.messageId));
    yield* markBanMessagesUsed(
      store,
      requests
        .filter((ref) => seen.has(ref.messageId))
        .map(({ messageId }) => ({ messageId, host: REQUEST_QUEUED })),
    );
    yield* memory.setSetting(
      SETTING_BAN_REQUESTS,
      remaining.length ? encodeEvidence(remaining) : null,
    );
  });

  /** Voids the memories that say the same "never open" as a lifted ban; others stay. */
  const voidRefusals = Effect.fn("bot.dream.voidRefusals")(function* (
    ban: BotBanRecord,
    host: string,
  ) {
    for (const status of ["temp", "formal"] as const) {
      for (const item of yield* memory.listMemories(status)) {
        if (isRefusalOf(item.text, ban, host)) {
          yield* memory.updateMemory(item.id, { status: "void" });
        }
      }
    }
  });

  const buildInput = Effect.fn("bot.dream.buildInput")(function* (since: string | null) {
    const temp = yield* memory.listMemories("temp");
    const formal = yield* memory.listMemories("formal");
    const domains = yield* memory.listDomains();
    const receipts = (yield* store.listSessionReceipts(MAIN_BOT_ID)).filter(
      (receipt) => since === null || receipt.receivedAt >= since,
    );
    const workLog = yield* Effect.forEach(receipts, (receipt) =>
      titleOf(receipt.threadId).pipe(Effect.map((title) => ({ ...receipt, title: title ?? "" }))),
    );
    const home = yield* store.getHome(MAIN_BOT_ID);
    const requested = new Set((yield* readBanRequests).map((ref) => ref.messageId));
    const threadIds = [
      ...new Set([
        ...temp.flatMap((item) => (item.threadId === null ? [] : [item.threadId])),
        ...receipts.map((receipt) => receipt.threadId),
        ...(home?.homeThreadId == null ? [] : [home.homeThreadId]),
      ]),
    ];
    const threads = yield* Effect.forEach(threadIds, (threadId) =>
      orchestration.readThreadMessages(threadId).pipe(
        Effect.orElseSucceed(() => null),
        Effect.map((messages) => ({
          threadId,
          wroteMemories: temp.some((item) => item.threadId === threadId),
          messages:
            threadId === home?.homeThreadId
              ? (messages ?? []).filter(
                  (message, index, all) =>
                    requested.has(message.id) || index >= all.length - HOME_MESSAGES_READ,
                )
              : (messages ?? []),
        })),
      ),
    );
    return {
      temp,
      formal,
      domains,
      bans: yield* memory.listBans(),
      workLog,
      excerpts: selectExcerpts(
        [
          ...threads.map((thread) => ({
            ...thread,
            messages: thread.messages.filter((message) => requested.has(message.id)),
          })),
          ...threads.map((thread) => ({
            ...thread,
            messages: thread.messages.filter((message) => !requested.has(message.id)),
          })),
        ],
        policy.excerptMaxChars,
      ),
    } satisfies DreamPromptInput;
  });

  const start = Effect.fn("bot.dream.start")(function* () {
    if ((yield* memory.getSetting(SETTING_INFLIGHT)) !== null) return false;
    if ((yield* pendingCount) === 0) return false;
    const home = yield* store.getHome(MAIN_BOT_ID);
    if (home?.projectId == null) return false;
    const since = yield* memory.getSetting(SETTING_LAST);
    const input = yield* buildInput(since);
    const now = yield* isoNow;
    const launched = yield* orchestration.launchThread({
      projectId: home.projectId,
      title: `${DREAM_TITLE_PREFIX}memory ${now.slice(0, 10)}`,
      initialText: buildDreamPrompt(input),
      outputSchema: BOT_DREAM_JSON_SCHEMA,
      runtimeMode: "approval-required",
      clientRequestId: `bot:dream:memory:${now}`,
    });
    yield* memory.setSetting(
      SETTING_EVIDENCE,
      encodeEvidence(input.excerpts.map(({ threadId, messageId }) => ({ threadId, messageId }))),
    );
    yield* memory.setSetting(
      SETTING_INFLIGHT,
      encodeInflight({ threadId: launched.threadId, startedAt: now, step: "memory" }),
    );
    return true;
  });

  /** The second step: only when there are skill notes or repeated work that no skill covers. */
  const startSkills = Effect.fn("bot.dream.startSkills")(function* (since: string | null) {
    const notes = yield* memory.listTempSkills("temp");
    const receipts = yield* store.listSessionReceipts(MAIN_BOT_ID);
    const recent = receipts.filter((receipt) => since === null || receipt.receivedAt >= since);
    if (notes.length === 0 && !hasRepeatedWorkWithoutSkill(recent)) return false;
    const home = yield* store.getHome(MAIN_BOT_ID);
    if (home?.projectId == null) return false;
    const workLog = yield* Effect.forEach(receipts.slice(0, SKILL_WORK_LOG_ROWS), (receipt) =>
      titleOf(receipt.threadId).pipe(
        Effect.map((title) => ({
          title: title ?? "",
          did: receipt.summary ?? receipt.outcome,
          skillsUsed: receipt.skillsUsed ?? [],
          at: receipt.receivedAt,
        })),
      ),
    );
    const now = yield* isoNow;
    const launched = yield* orchestration.launchThread({
      projectId: home.projectId,
      title: `${DREAM_TITLE_PREFIX}skills ${now.slice(0, 10)}`,
      initialText: buildSkillDreamPrompt({ notes, skills: yield* listMainSkills(store), workLog }),
      outputSchema: BOT_SKILL_DREAM_JSON_SCHEMA,
      runtimeMode: "approval-required",
      clientRequestId: `bot:dream:skills:${now}`,
    });
    yield* memory.setSetting(
      SETTING_INFLIGHT,
      encodeInflight({ threadId: launched.threadId, startedAt: now, step: "skills" }),
    );
    return true;
  });

  const finish = Effect.fn("bot.dream.finish")(function* (problem: string | null) {
    yield* memory.setSetting(SETTING_INFLIGHT, null);
    yield* memory.setSetting(SETTING_EVIDENCE, null);
    if (problem !== null) yield* Effect.logWarning("bot dream ended without changes", { problem });
  });

  const inflightThread = memory.getSetting(SETTING_INFLIGHT).pipe(
    Effect.map((raw) => {
      if (raw === null) return null;
      const decoded = decodeInflight(raw);
      return decoded._tag === "Some" ? decoded.value : null;
    }),
  );

  const tellHome = Effect.fn("bot.dream.tellHome")(function* (text: string | null) {
    const home = yield* store.getHome(MAIN_BOT_ID);
    if (text === null || home?.homeThreadId == null) return;
    yield* orchestration.sendMessage({
      threadId: home.homeThreadId,
      text,
      notification: {
        summary: "整理回执",
        outcome: "updated",
        detail: BOT_WAKE_NOTIFICATION_DETAIL,
      },
      clientRequestId: `bot:dream:receipt:${yield* isoNow}`,
    });
  });

  /** A "you may open it" the user typed before a new ban must not lift it at the next Home run. */
  const guardNewBansFromOldLifts = Effect.fn("bot.dream.guardNewBans")(function* (
    hosts: ReadonlyArray<string>,
  ) {
    const home = yield* store.getHome(MAIN_BOT_ID);
    if (hosts.length === 0 || home?.homeThreadId == null) return;
    const messages = yield* orchestration
      .readThreadMessages(home.homeThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    const latest = latestUserWords(messages ?? []);
    if (latest === undefined) return;
    yield* markBanMessagesUsed(
      store,
      hosts.map((host) => ({ messageId: latest.id, host })),
    );
  });

  /** The dream's bans and lifts that the user's words, read again now, bear out. */
  const checkBans = Effect.fn("bot.dream.checkBans")(function* (result: BotDreamResult) {
    if (result.bans.length === 0 && result.lifts.length === 0) return NO_BAN_CHANGES;
    const cited = yield* readMessageRefs(SETTING_EVIDENCE);
    const threads = yield* Effect.forEach(
      [...new Set(cited.map(({ threadId }) => threadId))],
      (threadId) =>
        orchestration.readThreadMessages(threadId).pipe(
          Effect.orElseSucceed(() => null),
          Effect.map((messages): BanEvidenceThread => ({ threadId, messages: messages ?? [] })),
        ),
    );
    return verifyBanChanges(
      result,
      yield* memory.listBans(),
      threads,
      new Set(cited.map(({ messageId }) => messageId)),
      new Set(yield* readBanMessagesUsed(store)),
    );
  });

  const holdNewBans = Effect.fn("bot.dream.holdNewBans")(function* (hosts: ReadonlyArray<string>) {
    const raw = yield* memory.getSetting(SETTING_PENDING_BANS);
    const decoded = raw === null ? null : decodeUsed(raw);
    const waiting = decoded?._tag === "Some" ? decoded.value : [];
    yield* memory.setSetting(
      SETTING_PENDING_BANS,
      encodeUsed([...new Set([...waiting, ...hosts])]),
    );
  });

  // Visible on its own, without Home's model: a Home that cannot be checked may not run at all.
  const tellBanState = Effect.fn("bot.dream.tellBanState")(function* (
    state: "active" | "pending" | "lifted" | "removed",
    change: { readonly host: string; readonly rule: string; readonly messageId: string },
  ) {
    const home = yield* store.getHome(MAIN_BOT_ID);
    if (home?.homeThreadId == null) return;
    const text = banStateMessage(
      state,
      state === "removed" ? change.rule : change.host,
      change.rule,
    );
    yield* options.postNotice({
      threadId: home.homeThreadId,
      text,
      clientRequestId: `bot:ban:${state}:${change.host}:${change.messageId}`,
    });
  });

  const handleHomeMessage: DreamService["handleHomeMessage"] = (threadId, messageId) =>
    lock
      .withPermits(1)(
        Effect.gen(function* () {
          const home = yield* store.getHome(MAIN_BOT_ID);
          if (home?.homeThreadId !== threadId) return;
          const bans = yield* memory.listBans();
          const messages = (yield* orchestration.readThreadMessages(threadId)) ?? [];
          const used = new Set(yield* readBanMessagesUsed(store));
          const latest =
            messageId === undefined
              ? latestUserWords(messages)
              : messages.find(
                  (message) =>
                    message.id === messageId &&
                    message.role === "user" &&
                    message.createdBy === "user",
                );
          if (latest === undefined) return;
          const asked = used.has(usedKey(latest.id, REQUEST_QUEUED))
            ? []
            : sitesBannedIn(latest.text).filter(
                (host) =>
                  !used.has(usedKey(latest.id, host)) &&
                  !bans.some((ban) => banHost(ban.target) === host),
              );
          if (asked.length > 0) {
            const requests = yield* readBanRequests;
            if (!requests.some(({ messageId }) => messageId === latest.id)) {
              yield* memory.setSetting(
                SETTING_BAN_REQUESTS,
                encodeEvidence([...requests, { threadId, messageId: latest.id }]),
              );
            }
          }
          const found = liftsInLatestHomeMessage(messages, bans, used, latest.id);
          if (found === null) return;
          const lifted: Array<{ messageId: string; host: string; rule: string; site: boolean }> =
            [];
          for (const ban of found.bans) {
            if (yield* memory.removeBan(ban.id)) {
              const host = banHost(ban.target) ?? ban.target;
              yield* voidRefusals(ban, host);
              lifted.push({
                messageId: found.messageId,
                host,
                rule: ban.rule,
                site: ban.action === "open_url",
              });
            }
          }
          yield* markBanMessagesUsed(store, lifted);
          yield* writeAllMemoryFiles({
            store,
            folder: yield* mainFolder,
            botId: MAIN_BOT_ID,
            titleOf,
          });
          yield* options.refreshInstructions;
          for (const change of lifted)
            yield* tellBanState(change.site ? "lifted" : "removed", change);
        }),
      )
      .pipe(Effect.catchCause(warn("bot home ban lift failed")));

  const flushPendingBans =
    options.flushPendingBans === undefined
      ? Effect.void
      : options.flushPendingBans.pipe(Effect.catchCause(warn("bot pending bans flush failed")));

  const markDreamed = Effect.gen(function* () {
    yield* memory.setSetting(SETTING_LAST, yield* isoNow);
  });

  const handleMemoryOutput = Effect.fn("bot.dream.handleMemoryOutput")(function* (output: unknown) {
    const result = decodeDreamResult(output);
    if (result._tag === "None") return yield* finish("the output does not fit");
    const bans = yield* checkBans(result.value);
    const outcome = yield* applyDreamResult(store, result.value, bans);
    for (const { ban, host } of bans.lift) {
      if (outcome.unbanned.includes(host)) yield* voidRefusals(ban, host);
    }
    yield* settleBanRequests;
    yield* guardNewBansFromOldLifts(bans.add.map(({ host }) => host));
    const pending =
      bans.add.length > 0 &&
      options.pendingBanProjects !== undefined &&
      (yield* options.pendingBanProjects);
    if (pending) yield* holdNewBans(bans.add.map(({ host }) => host));
    const folder = yield* mainFolder;
    yield* writeAllMemoryFiles({ store, folder, botId: MAIN_BOT_ID, titleOf });
    yield* options.refreshInstructions;
    const since = yield* memory.getSetting(SETTING_LAST);
    yield* finish(null);
    yield* tellHome(formatDreamReceipt(result.value, outcome));
    for (const { ban, host, messageId } of bans.lift) {
      if (outcome.unbanned.includes(host)) {
        yield* tellBanState("lifted", { host, rule: ban.rule, messageId });
      }
    }
    for (const change of bans.add) yield* tellBanState(pending ? "pending" : "active", change);
    const skillsStarted = yield* startSkills(since).pipe(
      Effect.catchCause((cause) =>
        warn("bot dream skills step skipped")(cause).pipe(Effect.as(false)),
      ),
    );
    if (!skillsStarted) yield* markDreamed;
  });

  const handleSkillsOutput = Effect.fn("bot.dream.handleSkillsOutput")(function* (
    threadId: string,
    output: unknown,
  ) {
    yield* markDreamed;
    const result = decodeSkillDreamResult(output);
    if (result._tag === "None") return yield* finish("the skills output does not fit");
    const outcome = yield* applySkillDreamResult(deps, result.value, threadId);
    yield* writeSkillIndex(store, yield* mainFolder);
    yield* finish(null);
    const receipt = result.value.receipt.trim();
    if (outcome.written.length > 0 && receipt.length > 0) {
      yield* tellHome(
        `Dream receipt (pass on to the user in one short line; never say "skill"): ${receipt}`,
      );
    }
  });

  const isTerminal = (event: BotHostThreadLifecycleEvent) =>
    event.type === "run_status" &&
    (event.status === "completed" ||
      event.status === "failed" ||
      event.status === "interrupted" ||
      event.status === "cancelled");

  const handleThreadEvent: DreamService["handleThreadEvent"] = (event, title) =>
    Effect.andThen(
      isTerminal(event) ? lock.withPermits(1)(flushPendingBans) : Effect.void,
      handleDreamThreadEvent(event, title),
    );

  const handleDreamThreadEvent: DreamService["handleThreadEvent"] = (event, title) =>
    title.startsWith(DREAM_TITLE_PREFIX)
      ? lock
          .withPermits(1)(
            Effect.gen(function* () {
              const inflight = yield* inflightThread;
              if (inflight === null || inflight.threadId !== event.threadId) return;
              if (event.type === "run_output") {
                return inflight.step === "memory"
                  ? yield* handleMemoryOutput(event.output)
                  : yield* handleSkillsOutput(event.threadId, event.output);
              }
              const problem =
                event.type === "runtime_request_pending"
                  ? "the dream asked for permission"
                  : event.status === "failed" ||
                      event.status === "interrupted" ||
                      event.status === "cancelled"
                    ? `the dream ended ${event.status}`
                    : null;
              if (problem === null) return;
              // A failed skills step still counts as tonight's dream; memory was already tidied.
              if (inflight.step === "skills") yield* markDreamed;
              yield* finish(problem);
            }),
          )
          .pipe(Effect.catchCause(warn("bot dream event failed")), Effect.as(true))
      : Effect.succeed(false);

  const giveUpStale = Effect.gen(function* () {
    const inflight = yield* inflightThread;
    if (inflight === null) return;
    const now = Date.parse(yield* isoNow);
    if (now - Date.parse(inflight.startedAt) >= policy.timeoutMs)
      yield* finish("the dream timed out");
  });

  const check = lock.withPermits(1)(
    Effect.gen(function* () {
      yield* giveUpStale;
      yield* flushPendingBans;
      const state: DreamState = {
        lastDreamAt: yield* memory.getSetting(SETTING_LAST),
        lastActivityAt,
        inflight: (yield* memory.getSetting(SETTING_INFLIGHT)) !== null,
        pending: yield* pendingCount,
      };
      if (isDreamDue(state, Date.parse(yield* isoNow), policy)) yield* start();
    }),
  );

  yield* check.pipe(
    Effect.catchCause(warn("bot dream check failed")),
    Effect.repeat(Schedule.spaced(policy.checkEveryMs)),
    Effect.forkScoped,
  );

  return {
    noteActivity: isoNow.pipe(
      Effect.map((now) => {
        lastActivityAt = now;
      }),
    ),
    handleThreadEvent,
    handleHomeMessage,
    dreamNow: lock
      .withPermits(1)(start())
      .pipe(
        Effect.catchCause((cause) => warn("bot dream start failed")(cause).pipe(Effect.as(false))),
      ),
  } satisfies DreamService;
});
