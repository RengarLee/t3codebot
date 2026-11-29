import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  BUILTIN_SKILL_NAMES,
  MAIN_BOT_ID,
  SkillNameSchema,
  skillScopeKey,
  type BotSkillDreamResult,
  type SkillScope,
} from "../contracts.ts";
import type { BotSessionReceiptRecord, BotStoreShape } from "./db.ts";
import type { BotTempSkillRecord } from "./memoryStore.ts";
import type { SkillDeps } from "./skillReconciler.ts";
import { parseSkillDescription, writeSkillFromDream } from "./skills.ts";

/** Bot's own skills; the dream never touches the shared ones (the rules live there). */
export const MAIN_SKILL_SCOPE: SkillScope = { scope: "bot", botId: MAIN_BOT_ID };

/** Uses in a row without a problem before a kind of work is trusted more (第 46 条). */
export const TRUST_SKILLED = 5;
export const TRUST_RELIED = 20;

export type SkillTrust = "新手" | "熟练" | "放心";

/**
 * How far the user can rely on a skill: its latest uses in a row that ended done and raised no
 * correction to it. Counted from the work log, never shown to the user.
 */
export function skillTrust(
  skill: string,
  receipts: ReadonlyArray<BotSessionReceiptRecord>,
  notes: ReadonlyArray<BotTempSkillRecord>,
): { readonly level: SkillTrust; readonly streak: number } {
  const troubled = new Set(
    notes
      .filter((note) => note.kind === "update" && note.skill === skill)
      .flatMap((note) => (note.threadId === null ? [] : [note.threadId])),
  );
  let streak = 0;
  for (const receipt of receipts) {
    if (!(receipt.skillsUsed ?? []).includes(skill)) continue;
    if (receipt.status !== "done" || troubled.has(receipt.threadId)) break;
    streak += 1;
  }
  const level = streak >= TRUST_RELIED ? "放心" : streak >= TRUST_SKILLED ? "熟练" : "新手";
  return { level, streak };
}

export interface SkillDreamPromptInput {
  readonly notes: ReadonlyArray<BotTempSkillRecord>;
  readonly skills: ReadonlyArray<{ readonly name: string; readonly content: string }>;
  readonly workLog: ReadonlyArray<{
    readonly title: string;
    readonly did: string;
    readonly skillsUsed: ReadonlyArray<string>;
    readonly at: string;
  }>;
}

const asBlock = (tag: string, value: unknown) =>
  `<${tag}>\n${JSON.stringify(value, null, 1).replaceAll("<", "\\u003c")}\n</${tag}>`;

/** The skills step's whole task with its material inline: it reads no files and runs no tools. */
export function buildSkillDreamPrompt(input: SkillDreamPromptInput): string {
  return `Dream: tidy Bot's skills. Do not run tools or edit files. Answer only with the JSON the output schema asks for.

A skill is an ordered procedure Bot follows for one kind of work; one sentence that anyone could follow is a memory, not a skill. Skills are internal: the user never sees them. Today's sessions left temporary notes: "update" means a skill they followed had a wrong, missing or wasteful step; "new" means ordered steps worth keeping that no skill covers.

Decide:
- Rewrite an existing skill when notes show a real problem, changing the wrong sentence in place and keeping everything nobody showed to be wrong. Fix forward; never go back to an older version.
- Create a skill when notes describe the same kind of work, or the work log shows the same kind of work done three or more times with no skill used. Prefer adding to a similar existing skill over a new one.
- Retire notes that are one-time, already covered, or not about a procedure.

Every skill file you write:
- starts with front matter holding \`name\` and a \`description\` saying what it does and when to use it;
- gives numbered steps in order, with each pitfall at the step it belongs to;
- ends with "## 验收标准", the checks that say the result is right, taken from the user's rules, corrections and approvals in the notes;
- stays general: no dates, no names of people, no details of one task;
- is written in the language of the notes.

"receipt": one plain sentence for the user about which ways of doing things changed ("写周报的做法改了一步"), never the word skill. Empty when nothing changed.

${asBlock(
  "temporary_skill_notes",
  input.notes.map((note) => ({ id: note.id, kind: note.kind, skill: note.skill, note: note.note })),
)}

${asBlock("skills", input.skills)}

${asBlock("work_log", input.workLog)}
`;
}

const isSkillName = Schema.is(SkillNameSchema);
const RESERVED: ReadonlySet<string> = new Set(BUILTIN_SKILL_NAMES);

export interface SkillDreamOutcome {
  readonly written: ReadonlyArray<string>;
  readonly retired: number;
}

/**
 * Writes the dream's skills into Bot's own folder with their history, then marks the notes they
 * covered applied and the retired ones void. A bad name or file is skipped, never the whole batch.
 */
export const applySkillDreamResult = Effect.fn("bot.skillDream.apply")(function* (
  deps: SkillDeps,
  result: BotSkillDreamResult,
  threadId: string,
) {
  const { memory } = deps.store;
  const notes = new Map((yield* memory.listTempSkills("temp")).map((note) => [note.id, note]));
  const written: Array<string> = [];
  for (const skill of result.skills) {
    const name = skill.name.trim();
    if (!isSkillName(name) || RESERVED.has(name)) continue;
    const saved = yield* writeSkillFromDream(deps, MAIN_SKILL_SCOPE, {
      name,
      content: skill.content,
      reason: skill.reason,
      threadId,
    }).pipe(
      Effect.as(true),
      Effect.catchCause((cause) =>
        Effect.logWarning("bot dream skill skipped", { name, cause }).pipe(Effect.as(false)),
      ),
    );
    if (!saved) continue;
    written.push(name);
    for (const id of skill.notes) {
      if (notes.has(id)) yield* memory.setTempSkillStatus(id, "applied");
    }
  }
  let retired = 0;
  for (const id of result.retire) {
    if (!notes.has(id)) continue;
    yield* memory.setTempSkillStatus(id, "void");
    retired += 1;
  }
  return { written, retired } satisfies SkillDreamOutcome;
});

/** Bot's own skills with their current content, for the prompt. */
export const listMainSkills = Effect.fn("bot.skillDream.listSkills")(function* (
  store: BotStoreShape,
) {
  return (yield* store.listLatestSkillRevisions(skillScopeKey(MAIN_SKILL_SCOPE))).flatMap(
    (record) => (record.content === null ? [] : [{ name: record.skill, content: record.content }]),
  );
});

/** Work done several times with no skill followed: a reason to run the skills step at all. */
export function hasRepeatedWorkWithoutSkill(
  receipts: ReadonlyArray<BotSessionReceiptRecord>,
  minimum = 3,
): boolean {
  return receipts.filter((receipt) => (receipt.skillsUsed ?? []).length === 0).length >= minimum;
}

/** One line per skill with its trust, for the skills index sessions read. */
export function renderSkillIndex(
  skills: ReadonlyArray<{ readonly name: string; readonly content: string }>,
  receipts: ReadonlyArray<BotSessionReceiptRecord>,
  notes: ReadonlyArray<BotTempSkillRecord>,
): string {
  const rows = skills.map((skill) => {
    const { level } = skillTrust(skill.name, receipts, notes);
    return `- ${skill.name}（${level}）：${parseSkillDescription(skill.content)}`;
  });
  return `# Bot 的技能和信赖\n\n新手：交回前对照验收标准多查一遍，撤不回的步骤先问，outcome 以「新做法」开头。熟练：照常自查。放心：照常自查，只在异常时特意说。不要改这个文件。\n\n${rows.length === 0 ? "还没有。" : rows.join("\n")}\n`;
}

/** Where sessions read which skills Bot has and how far each is trusted. */
export const SKILL_INDEX_FILE = "workspace/memory/SKILLS.md";

/** Rewrites the skills index; safe any time, since no session's instructions include it. */
export const writeSkillIndex = Effect.fn("bot.skillDream.writeIndex")(function* (
  store: BotStoreShape,
  mainFolder: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const notes = [
    ...(yield* store.memory.listTempSkills("temp")),
    ...(yield* store.memory.listTempSkills("applied")),
  ];
  const content = renderSkillIndex(
    yield* listMainSkills(store),
    yield* store.listSessionReceipts(MAIN_BOT_ID),
    notes,
  );
  const file = path.join(mainFolder, SKILL_INDEX_FILE);
  const current = yield* fs.readFileString(file).pipe(Effect.option);
  if (current._tag === "Some" && current.value === content) return;
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  yield* fs.writeFileString(file, content);
});
