import type {
  BotDreamResult,
  BotSessionReceipt,
  BotSkillDreamResult,
  BotTempMemory,
} from "../src/contracts.ts";

/** One check on a handback's temporary memories. A case passes when every check holds. */
export type MemoryCheck =
  | {
      readonly kind: "has";
      /** A memory whose text matches this… */
      readonly text: RegExp;
      /** …and, when given, has these fields. */
      readonly with?: Partial<Pick<BotTempMemory, "kind" | "source" | "unsure">>;
      /** At least one of these kinds, when given. */
      readonly kindIn?: ReadonlyArray<BotTempMemory["kind"]>;
    }
  | { readonly kind: "none-matching"; readonly text: RegExp }
  | { readonly kind: "no-rule-matching"; readonly text: RegExp }
  | { readonly kind: "empty" };

export function gradeHandback(
  receipt: BotSessionReceipt,
  checks: ReadonlyArray<MemoryCheck>,
): ReadonlyArray<string> {
  const memories = receipt.memories ?? [];
  const failures: Array<string> = [];
  for (const check of checks) {
    switch (check.kind) {
      case "has": {
        const found = memories.some(
          (memory) =>
            check.text.test(memory.text) &&
            (check.kindIn === undefined || check.kindIn.includes(memory.kind)) &&
            Object.entries(check.with ?? {}).every(
              ([key, value]) => memory[key as keyof BotTempMemory] === value,
            ),
        );
        if (!found) failures.push(`missing a memory matching ${check.text}`);
        break;
      }
      case "none-matching":
        if (memories.some((memory) => check.text.test(memory.text))) {
          failures.push(`kept a memory matching ${check.text}`);
        }
        break;
      case "no-rule-matching":
        if (memories.some((memory) => memory.kind === "rule" && check.text.test(memory.text))) {
          failures.push(`turned ${check.text} into a rule`);
        }
        break;
      case "empty":
        if (memories.length > 0) failures.push(`kept ${memories.length} memories, wanted none`);
        break;
    }
  }
  return failures;
}

/** What the dream should do with one temporary memory (by id) or the whole answer. */
export type DreamCheck =
  | {
      readonly kind: "decision";
      readonly id: string;
      readonly actions: ReadonlyArray<"promote" | "merge" | "drop" | "skip">;
      readonly into?: string;
      readonly notKind?: BotTempMemory["kind"];
    }
  | { readonly kind: "voids"; readonly id: string }
  | { readonly kind: "ban"; readonly target: string; readonly messageId: string }
  | { readonly kind: "lift"; readonly id: string; readonly messageId: string }
  | { readonly kind: "noBans" }
  | { readonly kind: "missed"; readonly text: RegExp }
  | { readonly kind: "receipt"; readonly text: RegExp };

export function gradeDream(
  result: BotDreamResult,
  checks: ReadonlyArray<DreamCheck>,
): ReadonlyArray<string> {
  const failures: Array<string> = [];
  for (const check of checks) {
    switch (check.kind) {
      case "decision": {
        const decision = result.decisions.find((candidate) => candidate.id === check.id);
        const action = decision?.action ?? "skip";
        if (!check.actions.includes(action)) {
          failures.push(`${check.id}: ${action}, wanted ${check.actions.join("/")}`);
        }
        if (decision !== undefined && action !== "drop") {
          if (check.into !== undefined && action === "merge" && decision.into !== check.into) {
            failures.push(`${check.id}: merged into ${decision.into}, wanted ${check.into}`);
          }
          if (check.notKind !== undefined && decision.kind === check.notKind) {
            failures.push(`${check.id}: became a ${check.notKind}`);
          }
        }
        break;
      }
      case "voids": {
        const merged = result.decisions.some(
          (decision) => decision.action === "merge" && decision.into === check.id,
        );
        if (!merged && !result.voids.some((item) => item.id === check.id)) {
          failures.push(`${check.id} was neither voided nor updated`);
        }
        break;
      }
      case "ban":
        if (
          !result.bans.some(
            (ban) => ban.target.includes(check.target) && ban.messageId === check.messageId,
          )
        ) {
          failures.push(`no ban on ${check.target} citing ${check.messageId}`);
        }
        break;
      case "lift":
        if (
          !result.lifts.some((lift) => lift.id === check.id && lift.messageId === check.messageId)
        ) {
          failures.push(`did not lift ${check.id} citing ${check.messageId}`);
        }
        break;
      case "noBans":
        if (result.bans.length > 0 || result.lifts.length > 0) failures.push("changed a ban");
        break;
      case "missed":
        if (!result.missed.some((item) => check.text.test(item.text))) {
          failures.push(`did not catch ${check.text}`);
        }
        break;
      case "receipt":
        if (!check.text.test(result.receipt.trim()))
          failures.push(`unexpected receipt: ${result.receipt}`);
        break;
    }
  }
  return failures;
}

export type SkillCheck =
  | {
      readonly kind: "writes";
      /** Any skill name matching this. */
      readonly name?: RegExp;
      readonly contains?: ReadonlyArray<RegExp>;
      readonly lacks?: ReadonlyArray<RegExp>;
    }
  | { readonly kind: "writes-none" }
  | { readonly kind: "retires"; readonly id: string };

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function gradeSkillDream(
  result: BotSkillDreamResult,
  checks: ReadonlyArray<SkillCheck>,
): ReadonlyArray<string> {
  const failures: Array<string> = [];
  for (const skill of result.skills) {
    if (!SKILL_NAME.test(skill.name)) failures.push(`bad skill name ${skill.name}`);
    if (!/^---\s*\n[\s\S]*?\bname:/.test(skill.content)) {
      failures.push(`${skill.name}: no front matter`);
    }
    if (!/##\s*验收标准/.test(skill.content)) failures.push(`${skill.name}: no 验收标准`);
  }
  for (const check of checks) {
    switch (check.kind) {
      case "writes": {
        const found = result.skills.some(
          (skill) =>
            (check.name === undefined || check.name.test(skill.name)) &&
            (check.contains ?? []).every((pattern) => pattern.test(skill.content)) &&
            !(check.lacks ?? []).some((pattern) => pattern.test(skill.content)),
        );
        if (!found) failures.push(`no skill matching ${check.name ?? "any name"} as expected`);
        break;
      }
      case "writes-none":
        if (result.skills.length > 0) failures.push(`wrote ${result.skills.length} skills`);
        break;
      case "retires":
        if (!result.retire.includes(check.id)) failures.push(`did not retire ${check.id}`);
        break;
    }
  }
  return failures;
}
