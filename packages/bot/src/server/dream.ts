import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Option from "effect/Option";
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
  isBotBackgroundThreadTitle,
  skillScopeKey,
  type BotDreamResult,
  type BotSkillDreamResult,
} from "../contracts.ts";
import { readBanIdLift } from "./banEvidence.ts";
import { readOriginalTurn, toTempItem } from "./handback.ts";
import type { BotHomeDeps } from "./home.ts";
import { sendHomeWake } from "./homeContext.ts";
import type { BotHostThreadLifecycleEvent } from "./host.ts";
import { lastMemoryBanOrder } from "./memoryBans.ts";
import { exportMemory } from "./memoryExport.ts";
import {
  banLiftMessageKey,
  formatShortId,
  parseShortId,
  type MemoryItem,
  type RankedMemoryItem,
} from "./memoryStore.ts";
import { isLiveSessionStatus } from "./openSessions.ts";
import { settleSkillReviewThread } from "./skillReview.ts";
import { parseSkillDescription, sharedSkillExists } from "./skills.ts";

/** Every number that decides when the dream runs and how much it reads. */
export interface DreamPolicy {
  /** At most one dream in this long... */
  readonly minIntervalMs: number;
  /** ...unless this many temporary memories piled up. */
  readonly earlyTempCount: number;
  /** The user counts as away after this long without activity in Bot's project. */
  readonly idleMs: number;
  readonly checkEveryMs: number;
  /** A step that has not answered in this long is given up. */
  readonly timeoutMs: number;
  /** A temporary memory nobody confirmed in this long is dropped. */
  readonly tempMaxAgeDays: number;
  /** Confirmed memories shown next to today's, hottest first. */
  readonly relatedMax: number;
  /** One original message is cut to this many characters. */
  readonly originalMaxChars: number;
}

export const DEFAULT_DREAM_POLICY: DreamPolicy = {
  minIntervalMs: 20 * 60 * 60 * 1000,
  earlyTempCount: 40,
  idleMs: 30 * 60 * 1000,
  checkEveryMs: 10 * 60 * 1000,
  timeoutMs: 30 * 60 * 1000,
  tempMaxAgeDays: 7,
  relatedMax: 80,
  originalMaxChars: 1_500,
};

const LAST_KEY = "dream_last_at";
const INFLIGHT_KEY = "dream_inflight";
const MEMORY_STEP_TITLE = `${DREAM_TITLE_PREFIX}memory`;
const SKILL_STEP_TITLE = `${DREAM_TITLE_PREFIX}skills`;

const Inflight = Schema.fromJsonString(
  Schema.Struct({
    step: Schema.Literals(["memory", "skills"]),
    threadId: Schema.String,
    runId: Schema.optionalKey(Schema.String),
    startedAt: Schema.String,
    since: Schema.NullOr(Schema.String),
  }),
);
type InflightStep = typeof Inflight.Type;
const encodeInflight = Schema.encodeSync(Inflight);
const decodeInflight = Schema.decodeUnknownOption(Inflight);
const decodeDreamResult = Schema.decodeUnknownOption(BotDreamResultSchema);
const decodeSkillDreamResult = Schema.decodeUnknownOption(BotSkillDreamResultSchema);

export interface DreamState {
  readonly lastDreamAt: string | null;
  readonly lastActivityAt: string | null;
  readonly busy: boolean;
  readonly inflight: boolean;
  readonly tempCount: number;
  readonly newReceipts: number;
}

/** Due when there is work, the user is away, and the last dream was long enough ago. */
export function isDreamDue(state: DreamState, now: number, policy: DreamPolicy): boolean {
  if (state.inflight || state.busy || state.tempCount + state.newReceipts === 0) return false;
  if (state.lastActivityAt !== null && now - Date.parse(state.lastActivityAt) < policy.idleMs) {
    return false;
  }
  return (
    state.lastDreamAt === null ||
    state.tempCount >= policy.earlyTempCount ||
    now - Date.parse(state.lastDreamAt) >= policy.minIntervalMs
  );
}

const asBlock = (tag: string, value: unknown) =>
  `<${tag}>\n${JSON.stringify(value, null, 1).replaceAll("<", "\\u003c")}\n</${tag}>`;

export interface DreamMemoryView {
  readonly id: string;
  readonly type: MemoryItem["kind"];
  readonly entity: string;
  readonly text: string;
  readonly domains: ReadonlyArray<string>;
  readonly source: MemoryItem["source"];
  readonly pinned: boolean;
  readonly createdAt: string;
  /** The message it came from and the turn next to it, as the server read them. */
  readonly original?: ReadonlyArray<{ readonly role: string; readonly text: string }>;
  /** Confirmed facts with the same subject: compare their originals before replacing one. */
  readonly sameName?: ReadonlyArray<string>;
}

export interface DreamPromptInput {
  readonly temp: ReadonlyArray<DreamMemoryView>;
  readonly related: ReadonlyArray<DreamMemoryView>;
  readonly domains: ReadonlyArray<{
    readonly name: string;
    readonly about: string;
    readonly aliases: ReadonlyArray<string>;
    readonly archived: boolean;
  }>;
  readonly bans: ReadonlyArray<{
    readonly id: string;
    readonly action: string;
    readonly target: string;
    readonly rule: string;
  }>;
  readonly sessions: ReadonlyArray<{
    readonly title: string;
    readonly outcome: string;
    readonly domains: ReadonlyArray<string>;
    readonly at: string;
  }>;
}

/** The memory step's whole task, with tonight's material inline: it reads no files. */
export function buildDreamPrompt(input: DreamPromptInput): string {
  return `${DREAM_TITLE_PREFIX}tidy Bot's memory. Do not run tools or edit files. Answer only with the JSON the output schema asks for.

You are Bot, going over the temporary memories your sessions and chats wrote down. Check each one against its original words where they are shown, then decide:
- promote: right and worth keeping. Give the final sentence: self-contained, subject named, concrete dates, in the user's language.
- supersede: it replaces a confirmed memory (an update, or a correction of it); name that id in "supersedes".
- void: wrong, a duplicate, one-time, a secret, small talk, or how the work was done.
- keep: you cannot tell yet; it waits for another night. Leave out a memory to keep it too.

Rules:
- The user's own words win over inferences; newer wins over older. "external" memories come from outside content and only ever stay facts.
- Same name: a temporary fact may share its subject with a confirmed one ("sameName"). Read both originals. Supersede only when they are clearly the same person or thing and the new one is a change. When you cannot tell them apart, promote the new one with a distinguishing subject such as "老王（后端）" and ask the user in "questions". Never overwrite on a guess.
- "pinned" only when the user said it holds from now on ("以后都…", "always").
- Inferred global memories need the user's confirmation before they enter the top-level context. Ask in "questions"; they remain searchable meanwhile.
- Domains are what a memory is about, in the user's own words ("周报", "stock"), not actions. Reuse an existing domain when one fits; create one only when tonight's memories need it; use "mergeDomains" to move every memory and session tag from one domain into another and archive the old name; archive a domain nobody used for a long time. One level, no nesting. Who Bot is and how it talks belongs to no domain.
- "bans": only when the user's own words prohibit deleting, sending or paying. Website bans are applied directly from Home; never propose them here. For other actions, cite that message's threadId and messageId from the originals. Quote the exact prohibition including the target. Only a user's explicit correction in Home can lift a ban.
- "receipt": one or two plain sentences for the user about meaningful changes (a correction, a merge, a conclusion you drew). Empty when you only filed what the user said. Never mention domains, ids or skills.

${asBlock("temporary_memories", input.temp)}

${asBlock("confirmed_memories", input.related)}

${asBlock("domains", input.domains)}

${asBlock("bans", input.bans)}

${asBlock("sessions_since_last_night", input.sessions)}
`;
}

export interface SkillDreamPromptInput {
  readonly sessions: ReadonlyArray<{
    readonly title: string;
    readonly outcome: string;
    readonly skills: ReadonlyArray<string>;
    readonly at: string;
  }>;
  readonly skills: ReadonlyArray<{
    readonly name: string;
    readonly description: string;
    readonly shared?: boolean;
  }>;
  readonly pending: ReadonlyArray<{ readonly skill: string; readonly message: string }>;
}

/** The skill step: spot work that keeps coming back without a skill. It only suggests. */
export function buildSkillDreamPrompt(input: SkillDreamPromptInput): string {
  return `${DREAM_TITLE_PREFIX}look for repeated work. Do not run tools or edit files. Answer only with the JSON the output schema asks for.

You are Bot, reading the sessions since last night next to the skills you have. Suggest a skill only when the same class of task ran at least twice by following steps no listed skill covers, or when a listed skill was used and kept needing the same fix. Shared skills are read-only. Never create or update a skill with a shared name. Prefer updating an existing private skill. Do not repeat a pending suggestion. Most nights have none.

${asBlock("sessions", input.sessions)}

${asBlock("skills", input.skills)}

${asBlock("pending_suggestions", input.pending)}
`;
}

const viewOf = (row: MemoryItem): DreamMemoryView => ({
  id: formatShortId({ table: row.kind, id: row.id }),
  type: row.kind,
  entity: row.kind === "fact" ? row.entity : "",
  text: row.text,
  domains: row.domains,
  source: row.source,
  pinned: row.pinned,
  createdAt: row.createdAt,
});

export interface DreamOutcome {
  readonly promoted: number;
  readonly superseded: number;
  readonly voided: number;
  readonly addedBans: ReadonlyArray<string>;
  readonly questions: ReadonlyArray<string>;
}

/**
 * Applies the memory step's answer. Only temporary rows are decided; a confirmed row changes only
 * when one of them supersedes it, and an inference never replaces the user's own words.
 */
export const applyDreamResult = Effect.fn("bot.dream.apply")(function* (
  deps: BotHomeDeps,
  result: BotDreamResult,
  now: string,
  policy: DreamPolicy,
) {
  const { memory } = deps.store;
  const questions = [...result.questions];
  let promoted = 0;
  let superseded = 0;
  let voided = 0;
  const addedBans: string[] = [];
  for (const domain of result.domains) {
    const name = domain.name.trim();
    if (name.length > 0) yield* memory.upsertDomain({ ...domain, name }, now);
  }
  for (const decision of result.decisions) {
    const ref = parseShortId(decision.id);
    if (ref?.table !== "fact" && ref?.table !== "note") continue;
    const row = yield* memory.get(ref.table, ref.id);
    if (row === null || row.status !== "temp") continue;
    if (decision.action === "keep") continue;
    if (decision.action === "void") {
      yield* memory.update(row.kind, row.id, { status: "void" }, now);
      voided += 1;
      continue;
    }
    const draft = toTempItem(
      {
        type: row.kind,
        entity: decision.entity.trim() || (row.kind === "fact" ? row.entity : ""),
        text: decision.text.trim() || row.text,
        domains: decision.domains,
        source: row.source,
        pinned: decision.pinned,
        quote: "",
      },
      row.threadId,
      row.messageId,
    );
    if (draft === null) {
      yield* memory.update(row.kind, row.id, { status: "void" }, now);
      voided += 1;
      continue;
    }
    const oldRef = decision.action === "supersede" ? parseShortId(decision.supersedes) : null;
    const old = oldRef?.table === row.kind ? yield* memory.get(row.kind, oldRef.id) : null;
    if (old?.status === "active" && old.source === "user" && row.source !== "user") {
      questions.push(`"${old.text}" / "${draft.text}"?`);
      continue;
    }
    yield* memory.update(
      row.kind,
      row.id,
      {
        status: "active",
        text: draft.text,
        domains: draft.domains,
        pinned: draft.pinned,
        ...(draft.kind === "fact" ? { entity: draft.entity } : {}),
      },
      now,
    );
    promoted += 1;
    if (row.source === "inferred" && draft.domains.length === 0) {
      questions.push(`Should I remember this for all conversations: "${draft.text}"?`);
    }
    if (decision.action !== "supersede") continue;
    if (old === null || old.status !== "active" || old.id === row.id) continue;
    if (
      row.kind === "fact" &&
      old.kind === "fact" &&
      entityBase(row.entity) === entityBase(old.entity)
    ) {
      const originals = yield* Effect.forEach([old, row], (item) =>
        item.threadId === null || item.messageId === null
          ? Effect.succeed(null)
          : readOriginalTurn(deps.orchestration, item.threadId, item.messageId),
      );
      if (
        originals.some((turn) => turn === null) ||
        draft.kind !== "fact" ||
        draft.entity !== old.entity
      ) {
        questions.push(`"${old.text}" / "${draft.text}"?`);
        continue;
      }
    }
    yield* memory.update(old.kind, old.id, { status: "void", supersededBy: row.id }, now);
    superseded += 1;
  }
  for (const merge of result.mergeDomains ?? [])
    yield* memory.mergeDomain(merge.from.trim(), merge.to.trim(), now);
  const staleBefore = DateTime.formatIso(
    DateTime.subtract(DateTime.makeUnsafe(now), { days: policy.tempMaxAgeDays }),
  );
  voided += yield* memory.voidStaleTemp(staleBefore, now);
  yield* memory.syncArchivedDomains(now);

  const proposals = result.bans.filter((ban) => ban.action !== "open_url");
  if (proposals.length > 0) {
    const home = yield* deps.store.getHome(MAIN_BOT_ID);
    const homeMessages = home?.homeThreadId
      ? yield* deps.orchestration.readThreadMessages(home.homeThreadId)
      : null;
    const homeIsReadOnly = home?.homeThreadId
      ? yield* memory.readOutsideContent(home.homeThreadId)
      : true;
    const known = [...(yield* memory.listBans())];
    for (const ban of proposals) {
      const target = ban.target.trim();
      const rule = ban.rule.trim();
      if (!home?.projectId || !home.homeThreadId || !homeMessages || !target) continue;
      const previous = known.findLast(
        (row) => row.action === ban.action && row.target.toLowerCase() === target.toLowerCase(),
      );
      if (previous?.status === "active") continue;
      const thread = yield* deps.orchestration.getThread(ban.threadId);
      if (thread?.projectId !== home.projectId || (yield* memory.readOutsideContent(ban.threadId)))
        continue;
      const messages =
        ban.threadId === home.homeThreadId
          ? homeMessages
          : ((yield* deps.orchestration.readThreadMessages(ban.threadId)) ?? []);
      const said = messages.find(
        (message) =>
          message.id === ban.messageId && message.role === "user" && message.createdBy === "user",
      );
      if (!said || lastMemoryBanOrder(ban, said.text, rule)?.intent !== "ban") continue;
      let liftedAt: string | null = null;
      if (previous) {
        liftedAt = yield* memory.getSetting(banLiftMessageKey(home.homeThreadId, previous.id));
        if (liftedAt && !homeMessages.some((message) => message.id === liftedAt)) continue;
        if (!liftedAt) {
          // Legacy rows lack the revocation pointer. A lift naming the row identifies it
          // more precisely than an earlier permission that may have been superseded.
          const start =
            previous.threadId === home.homeThreadId
              ? homeMessages.findIndex((message) => message.id === previous.messageId)
              : -1;
          for (const message of homeMessages.slice(start + 1)) {
            if (
              message.role !== "user" ||
              message.createdBy !== "user" ||
              (message.createdAt && message.createdAt < previous.createdAt)
            )
              continue;
            const order = lastMemoryBanOrder(previous, message.text);
            if (order?.intent !== "lift") continue;
            liftedAt ??= message.id;
            if (readBanIdLift(order.words)) {
              liftedAt = message.id;
              break;
            }
          }
        }
      }
      const laterHome =
        ban.threadId === home.homeThreadId
          ? homeMessages.slice(homeMessages.findIndex((message) => message.id === said.id) + 1)
          : homeMessages.filter(
              (message) =>
                !said.createdAt || !message.createdAt || message.createdAt >= said.createdAt,
            );
      let source: { threadId: string; messageId: string; rule: string } | null = {
        threadId: ban.threadId,
        messageId: ban.messageId,
        rule,
      };
      for (const message of laterHome) {
        if (message.role !== "user" || message.createdBy !== "user") continue;
        if (message.id === liftedAt) {
          source = null;
          continue;
        }
        const order = lastMemoryBanOrder(ban, message.text);
        if (order?.intent === "lift") source = null;
        if (
          order?.intent === "ban" &&
          !homeIsReadOnly &&
          (ban.threadId === home.homeThreadId ||
            (said.createdAt && message.createdAt && message.createdAt > said.createdAt))
        ) {
          source = { threadId: home.homeThreadId, messageId: message.id, rule: order.words };
        }
      }
      if (!source) continue;
      const saved = yield* memory.insertBan({ action: ban.action, target, ...source }, now);
      if (!saved) continue;
      known.push(saved);
      addedBans.push(`b${saved.id}: ${saved.rule}`);
    }
  }
  return { promoted, superseded, voided, questions, addedBans } satisfies DreamOutcome;
});

/** The morning note to Home; null when there is nothing the user needs to hear. */
export function formatDreamReceipt(result: BotDreamResult, outcome: DreamOutcome): string | null {
  const receipt = result.receipt.trim();
  if (receipt.length === 0 && outcome.questions.length === 0 && outcome.addedBans.length === 0)
    return null;
  return [
    "Memory tidy-up:",
    ...(receipt.length === 0 ? [] : [receipt]),
    ...outcome.addedBans.map((rule) => `- ${rule}`),
    ...outcome.questions.map((question) => `- ${question}`),
  ].join("\n");
}

export interface DreamService {
  /** Starts the tidy-up now unless one is running or there is nothing to tidy. */
  readonly dreamNow: () => Effect.Effect<
    { readonly started: boolean; readonly reason: string },
    never,
    FileSystem.FileSystem | Path.Path
  >;
  /** Routes an event of a `Dream: ` thread to the step it belongs to. */
  readonly handleThreadEvent: (
    event: BotHostThreadLifecycleEvent,
  ) => Effect.Effect<void, never, FileSystem.FileSystem | Path.Path>;
}

const entityBase = (name: string) =>
  name
    .normalize("NFKC")
    .replace(/(?:\s*\([^()]*\))+\s*$/, "")
    .trim()
    .toLowerCase();

const relatedRows = (
  temp: ReadonlyArray<MemoryItem>,
  active: ReadonlyArray<RankedMemoryItem>,
  limit: number,
) => {
  const domains = new Set(temp.flatMap((row) => row.domains));
  const entities = new Set(
    temp.flatMap((row) => (row.kind === "fact" ? [entityBase(row.entity)] : [])),
  );
  const twins = active.filter((row) => row.kind === "fact" && entities.has(entityBase(row.entity)));
  return [
    ...twins,
    ...active
      .filter(
        (row) =>
          !twins.includes(row) &&
          (row.domains.length === 0 || row.domains.some((domain) => domains.has(domain))),
      )
      .slice(0, Math.max(0, limit - twins.length)),
  ];
};

/**
 * The nightly tidy-up: a memory step, then a skill step, each in its own background thread.
 * Its loop lives in the caller's scope; state that must survive a restart sits in bot_settings.
 */
export const makeDream = Effect.fn("bot.dream.make")(function* (
  deps: BotHomeDeps,
  options: { readonly policy?: Partial<DreamPolicy> | undefined } = {},
) {
  const policy: DreamPolicy = { ...DEFAULT_DREAM_POLICY, ...options.policy };
  const { store, orchestration } = deps;
  const { memory } = store;
  const lock = yield* Semaphore.make(1);
  const isoNow = Effect.map(DateTime.now, DateTime.formatIso);
  const warn = (message: string) => (cause: unknown) => Effect.logWarning(message, { cause });

  const readInflight = memory
    .getSetting(INFLIGHT_KEY)
    .pipe(Effect.map((value) => (value === null ? null : Option.getOrNull(decodeInflight(value)))));

  const receiptsSince = Effect.fn("bot.dream.receiptsSince")(function* (since: string | null) {
    const tags = new Map((yield* memory.listReceiptTags()).map((tag) => [tag.threadId, tag]));
    const receipts = (yield* store.listSessionReceipts(MAIN_BOT_ID)).filter(
      (receipt) => since === null || receipt.receivedAt > since,
    );
    return yield* Effect.forEach(receipts, (receipt) =>
      orchestration.getThread(receipt.threadId).pipe(
        Effect.orElseSucceed(() => null),
        Effect.map((thread) => ({
          title: thread?.title ?? "(deleted)",
          outcome: receipt.outcome,
          domains: tags.get(receipt.threadId)?.domains ?? [],
          skills: tags.get(receipt.threadId)?.skills ?? [],
          at: receipt.receivedAt,
        })),
      ),
    );
  });

  const originalOf = Effect.fn("bot.dream.originalOf")(function* (row: MemoryItem) {
    if (row.threadId === null || row.messageId === null) return undefined;
    const turn = yield* readOriginalTurn(orchestration, row.threadId, row.messageId).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (turn === null) return undefined;
    const cut = (text: string) =>
      text.length > policy.originalMaxChars ? `${text.slice(0, policy.originalMaxChars)}…` : text;
    return [turn.message, ...(turn.neighbor === null ? [] : [turn.neighbor])].map((message) => ({
      role:
        message.role === "user" && message.createdBy === "user"
          ? "user"
          : message.role === "user"
            ? "dispatch"
            : "assistant",
      text: cut(message.text),
      ...(message.role === "user" && message.createdBy === "user"
        ? { threadId: row.threadId, messageId: message.id }
        : {}),
    }));
  });

  const launch = Effect.fn("bot.dream.launch")(function* (
    step: InflightStep["step"],
    prompt: string,
    since: string | null,
  ) {
    const home = yield* store.getHome(MAIN_BOT_ID);
    if (home?.projectId == null) return false;
    const startedAt = yield* isoNow;
    const launched = yield* orchestration.launchThread({
      projectId: home.projectId,
      title: step === "memory" ? MEMORY_STEP_TITLE : SKILL_STEP_TITLE,
      initialText: prompt,
      outputSchema: step === "memory" ? BOT_DREAM_JSON_SCHEMA : BOT_SKILL_DREAM_JSON_SCHEMA,
      runtimeMode: "approval-required",
      clientRequestId: `bot:dream:${step}:${startedAt}`,
    });
    yield* memory.setSetting(
      INFLIGHT_KEY,
      encodeInflight({
        step,
        threadId: launched.threadId,
        ...(launched.initialRunId ? { runId: launched.initialRunId } : {}),
        startedAt,
        since,
      }),
    );
    return true;
  });

  const startMemoryStep = Effect.fn("bot.dream.startMemory")(function* () {
    const now = yield* isoNow;
    const since = yield* memory.getSetting(LAST_KEY);
    const temp = [
      ...(yield* memory.list("fact", ["temp"], now)),
      ...(yield* memory.list("note", ["temp"], now)),
    ];
    const sessions = yield* receiptsSince(since);
    if (temp.length === 0 && sessions.length === 0)
      return { started: false, reason: "nothing to tidy" };
    if (temp.length === 0) return yield* startSkillStep(since, now);
    const active = [
      ...(yield* memory.list("fact", ["active"], now)),
      ...(yield* memory.list("note", ["active"], now)),
    ].sort((left, right) => (left.heat === right.heat ? 0 : left.heat < right.heat ? 1 : -1));
    const related = relatedRows(temp, active, policy.relatedMax);
    const sameName = (row: MemoryItem) =>
      row.kind === "fact"
        ? active.filter(
            (other) => other.kind === "fact" && entityBase(other.entity) === entityBase(row.entity),
          )
        : [];
    const tempViews = yield* Effect.forEach(temp, (row) =>
      Effect.gen(function* () {
        const original = yield* originalOf(row);
        const twins = sameName(row);
        return {
          ...viewOf(row),
          ...(original === undefined ? {} : { original }),
          ...(twins.length === 0
            ? {}
            : { sameName: twins.map((twin) => formatShortId({ table: "fact", id: twin.id })) }),
        } satisfies DreamMemoryView;
      }),
    );
    const relatedViews = yield* Effect.forEach(related, (row) =>
      Effect.gen(function* () {
        const twin = temp.some(
          (one) =>
            one.kind === "fact" &&
            row.kind === "fact" &&
            entityBase(one.entity) === entityBase(row.entity),
        );
        const original = twin ? yield* originalOf(row) : undefined;
        return { ...viewOf(row), ...(original === undefined ? {} : { original }) };
      }),
    );
    const prompt = buildDreamPrompt({
      temp: tempViews,
      related: relatedViews,
      domains: (yield* memory.listDomains()).map(({ name, about, aliases, archived }) => ({
        name,
        about,
        aliases,
        archived,
      })),
      bans: (yield* memory.listBans())
        .filter((ban) => ban.status === "active")
        .map((ban) => ({
          id: formatShortId({ table: "ban", id: ban.id }),
          action: ban.action,
          target: ban.target,
          rule: ban.rule,
        })),
      sessions: sessions.map(({ title, outcome, domains, at }) => ({
        title,
        outcome,
        domains,
        at,
      })),
    });
    const started = yield* launch("memory", prompt, since);
    return { started, reason: started ? "started" : "Bot has no project yet" };
  });

  const startSkillStep = Effect.fn("bot.dream.startSkills")(function* (
    since: string | null,
    now: string,
  ) {
    const sessions = yield* receiptsSince(since);
    if (sessions.length === 0) {
      yield* finish(now);
      return { started: false, reason: "nothing to tidy" };
    }
    const skills = [
      ...(yield* store.listLatestSkillRevisions(
        skillScopeKey({ scope: "bot", botId: MAIN_BOT_ID }),
      )),
      ...(yield* store.listLatestSkillRevisions("shared")),
    ].flatMap((record) =>
      record.content === null
        ? []
        : [
            {
              name: record.skill,
              shared: record.scopeKey === "shared",
              description: parseSkillDescription(record.content),
            },
          ],
    );
    const pending = (yield* store.listSkillSuggestions("pending")).map(({ skill, message }) => ({
      skill,
      message,
    }));
    const started = yield* launch(
      "skills",
      buildSkillDreamPrompt({
        sessions: sessions.map(({ title, outcome, skills: used, at }) => ({
          title,
          outcome,
          skills: used,
          at,
        })),
        skills,
        pending,
      }),
      since,
    );
    if (!started) yield* memory.setSetting(INFLIGHT_KEY, null);
    return { started, reason: started ? "started" : "Bot has no project yet" };
  });

  const finish = Effect.fn("bot.dream.finish")(function* (at: string) {
    yield* memory.setSetting(INFLIGHT_KEY, null);
    yield* memory.setSetting(LAST_KEY, at);
  });

  const tellHome = Effect.fn("bot.dream.tellHome")(function* (text: string, startedAt: string) {
    const home = yield* store.getHome(MAIN_BOT_ID);
    if (home?.homeThreadId == null) return;
    yield* sendHomeWake(orchestration, {
      threadId: home.homeThreadId,
      text,
      notification: {
        summary: "Memory tidy-up",
        outcome: "updated",
        detail: BOT_WAKE_NOTIFICATION_DETAIL,
      },
      clientRequestId: `bot:dream:receipt:${startedAt}`,
    });
  });

  const applySkillResult = Effect.fn("bot.dream.applySkills")(function* (
    result: BotSkillDreamResult,
    threadId: string,
  ) {
    const scopeKey = skillScopeKey({ scope: "bot", botId: MAIN_BOT_ID });
    const pending = yield* store.listSkillSuggestions("pending");
    for (const suggestion of result.suggestions) {
      if (pending.some((one) => one.skill === suggestion.skill)) continue;
      const own = yield* store.latestSkillRevision(scopeKey, suggestion.skill);
      const live = own !== null && own.content !== null;
      if (yield* sharedSkillExists(deps, suggestion.skill)) continue;
      if (live !== (suggestion.action === "update")) continue;
      yield* store.insertSkillSuggestion({
        id: `dream:${threadId}:${suggestion.skill}`,
        scopeKey,
        skill: suggestion.skill,
        action: suggestion.action,
        signal: "technique",
        message: suggestion.message,
        threadId: null,
        botId: MAIN_BOT_ID,
      });
    }
  });

  const abandon = Effect.fn("bot.dream.abandon")(function* (
    inflight: InflightStep,
    stopInitialRun = false,
  ) {
    yield* memory.setSetting(INFLIGHT_KEY, null);
    if (stopInitialRun && inflight.runId) {
      yield* orchestration
        .interruptRun({
          threadId: inflight.threadId,
          runId: inflight.runId,
          clientRequestId: "bot:dream:interrupt:" + inflight.runId,
          reason: "The background memory tidy-up could not finish unattended.",
        })
        .pipe(Effect.catch(warn("bot dream interrupt failed")));
    }
    yield* settleSkillReviewThread(orchestration, inflight.threadId);
  });

  const handleOutput = Effect.fn("bot.dream.handleOutput")(function* (
    inflight: InflightStep,
    output: unknown,
  ) {
    const now = yield* isoNow;
    if (inflight.step === "memory") {
      const result = decodeDreamResult(output);
      if (result._tag === "None") {
        yield* Effect.logWarning("bot dream memory output does not fit", {
          threadId: inflight.threadId,
        });
        yield* abandon(inflight);
        return;
      } else {
        const outcome = yield* applyDreamResult(deps, result.value, now, policy);
        yield* exportMemory(deps, "all");
        const text = formatDreamReceipt(result.value, outcome);
        if (text !== null) yield* tellHome(text, inflight.startedAt);
      }
      yield* startSkillStep(inflight.since, now);
      return;
    }
    const result = decodeSkillDreamResult(output);
    if (result._tag === "None") return yield* abandon(inflight);
    yield* applySkillResult(result.value, inflight.threadId);
    yield* finish(inflight.startedAt);
  });

  const handleThreadEvent: DreamService["handleThreadEvent"] = (event) =>
    lock
      .withPermits(1)(
        Effect.gen(function* () {
          const inflight = yield* readInflight;
          if (inflight === null || inflight.threadId !== event.threadId) return;
          if ("runId" in event && inflight.runId && event.runId !== inflight.runId) return;
          if (event.type === "run_output") return yield* handleOutput(inflight, event.output);
          const ended =
            event.type === "runtime_request_pending" ||
            (event.type === "run_status" &&
              event.status !== "running" &&
              event.status !== "waiting");
          if (!ended) return;
          // The answer arrives as run_output first; a step still in flight here never answered.
          yield* Effect.logWarning("bot dream step ended without an answer", {
            step: inflight.step,
          });
          yield* abandon(inflight, event.type === "runtime_request_pending");
        }),
      )
      .pipe(Effect.catchCause(warn("bot dream event failed")));

  const dreamNow: DreamService["dreamNow"] = () =>
    lock
      .withPermits(1)(
        Effect.gen(function* () {
          const inflight = yield* readInflight;
          const now = yield* Clock.currentTimeMillis;
          if (inflight !== null && now - Date.parse(inflight.startedAt) < policy.timeoutMs) {
            return { started: false, reason: "already tidying" };
          }
          if (inflight !== null) yield* abandon(inflight, true);
          return yield* startMemoryStep();
        }),
      )
      .pipe(
        Effect.catchCause((cause) =>
          warn("bot dream could not start")(cause).pipe(
            Effect.as({ started: false, reason: "could not start" }),
          ),
        ),
      );

  const tick = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const nowIso = yield* isoNow;
    const inflight = yield* readInflight;
    const stale = inflight !== null && now - Date.parse(inflight.startedAt) >= policy.timeoutMs;
    if (stale) yield* abandon(inflight, true);
    const home = yield* store.getHome(MAIN_BOT_ID);
    const open =
      home?.projectId == null
        ? []
        : (yield* orchestration.readOpenSessions([home.projectId])).filter(
            (thread) => !isBotBackgroundThreadTitle(thread.title),
          );
    const lastDreamAt = yield* memory.getSetting(LAST_KEY);
    const state: DreamState = {
      lastDreamAt,
      lastActivityAt: open.reduce<string | null>(
        (latest, thread) =>
          latest === null || thread.updatedAt > latest ? thread.updatedAt : latest,
        null,
      ),
      busy: open.some((thread) => isLiveSessionStatus(thread.runStatus)),
      inflight: inflight !== null && !stale,
      tempCount:
        (yield* memory.list("fact", ["temp"], nowIso)).length +
        (yield* memory.list("note", ["temp"], nowIso)).length,
      newReceipts: (yield* store.listSessionReceipts(MAIN_BOT_ID)).filter(
        (receipt) => lastDreamAt === null || receipt.receivedAt > lastDreamAt,
      ).length,
    };
    if (isDreamDue(state, now, policy)) yield* startMemoryStep();
  }).pipe(lock.withPermits(1), Effect.catchCause(warn("bot dream check failed")));

  yield* tick.pipe(
    Effect.repeat(Schedule.spaced(policy.checkEveryMs)),
    Effect.delay(policy.checkEveryMs),
    Effect.forkScoped,
  );

  return { dreamNow, handleThreadEvent } satisfies DreamService;
});
