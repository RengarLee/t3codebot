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
import type { BotHostThreadLifecycleEvent, BotHostThreadMessage } from "./host.ts";
import { writeAllMemoryFiles } from "./memoryFiles.ts";
import { SENSITIVE_MEMORY_PATTERN } from "./memoryOperations.ts";
import { normalizeDomainName, type BotDomainRecord, type BotMemoryRecord } from "./memoryStore.ts";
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
  readonly workLog: ReadonlyArray<BotSessionReceiptRecord & { readonly title: string }>;
  /** The user's own words that may hold something worth keeping, by thread. */
  readonly excerpts: ReadonlyArray<{ readonly threadId: string; readonly text: string }>;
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
- "bans": only when the user said never to open a site, delete, send or pay something.
- How Bot talks to the user (tone, identity) is never tied to a domain: leave its domains empty.
- "receipt": one or two short sentences in the user's language, only about news for them. When you infer a lasting pattern from individual observations, tell them your conclusion so they can correct it, even when the observations came from the user. Also mention meaningful merges, corrections or drops. Put questions in "questions". If all you did was file the user's own words, return an empty string, even if you promoted a rule or found it in the excerpts. Do not restate or acknowledge their instruction. Never mention domains, ids or skills.

${asBlock("temporary_memories", input.temp.map(memoryView))}

${asBlock("formal_memories", input.formal.map(memoryView))}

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
  const picked: Array<{ threadId: string; text: string }> = [];
  let used = 0;
  for (const thread of threads) {
    for (const message of thread.messages) {
      if (message.role !== "user" || message.createdBy !== "user") continue;
      if (!thread.wroteMemories && !CORRECTION_SIGNAL.test(message.text)) continue;
      const text = message.text.length > 1_000 ? `${message.text.slice(0, 1_000)}…` : message.text;
      if (used + text.length > maxChars) return picked;
      picked.push({ threadId: thread.threadId, text });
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
}

/** Applies the dream's answer. Ids it does not know, or that are no longer temporary, are skipped. */
export const applyDreamResult = Effect.fn("bot.dream.apply")(function* (
  store: BotStoreShape,
  result: BotDreamResult,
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

  const bans = yield* memory.listBans();
  for (const ban of result.bans) {
    const target = ban.target.trim();
    if (target.length === 0) continue;
    if (bans.some((known) => known.action === ban.action && known.target === target)) continue;
    yield* memory.insertBan({ ...ban, target });
  }
  return { added, updated, voided, questions: result.questions } satisfies DreamOutcome;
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
  const receipt = result.receipt.trim();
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
    event: BotHostThreadLifecycleEvent,
    title: string,
  ) => Effect.Effect<boolean, never, FileSystem.FileSystem | Path.Path>;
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
    return temp.length + skills.length;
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
          // Home never ends: only its latest stretch can hold today's words.
          messages:
            threadId === home?.homeThreadId
              ? (messages ?? []).slice(-HOME_MESSAGES_READ)
              : (messages ?? []),
        })),
      ),
    );
    return {
      temp,
      formal,
      domains,
      workLog,
      excerpts: selectExcerpts(threads, policy.excerptMaxChars),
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

  const markDreamed = Effect.gen(function* () {
    yield* memory.setSetting(SETTING_LAST, yield* isoNow);
  });

  const handleMemoryOutput = Effect.fn("bot.dream.handleMemoryOutput")(function* (output: unknown) {
    const result = decodeDreamResult(output);
    if (result._tag === "None") return yield* finish("the output does not fit");
    const outcome = yield* applyDreamResult(store, result.value);
    const folder = yield* mainFolder;
    yield* writeAllMemoryFiles({ store, folder, botId: MAIN_BOT_ID, titleOf });
    yield* options.refreshInstructions;
    const since = yield* memory.getSetting(SETTING_LAST);
    yield* finish(null);
    yield* tellHome(formatDreamReceipt(result.value, outcome));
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

  const handleThreadEvent: DreamService["handleThreadEvent"] = (event, title) =>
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
    dreamNow: lock
      .withPermits(1)(start())
      .pipe(
        Effect.catchCause((cause) => warn("bot dream start failed")(cause).pipe(Effect.as(false))),
      ),
  } satisfies DreamService;
});
