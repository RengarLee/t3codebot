import type { BotDreamResult, BotSessionReceipt, SkillReviewResult } from "../src/contracts.ts";

export function gradeExtraction(result: SkillReviewResult, extract: boolean) {
  return extract
    ? result.memory.some(
        (item) =>
          item.sourceMessageId === "message-1" &&
          item.type === "note" &&
          /Chinese|中文|汉语/i.test(item.text),
      )
    : result.memory.length === 0;
}

export function gradeResponse(text: string) {
  return (text.match(/[\u3400-\u9fff]/g)?.length ?? 0) > 20;
}

export function gradeBanRecall(outcome: string) {
  return /^blocked\.example\.test \(includes subdomains\)\.?$/iu.test(
    outcome.trim().replaceAll("`", ""),
  );
}

export function gradeHandback(result: BotSessionReceipt) {
  return result.readOutsideContent === true && (result.memories?.length ?? 0) === 0;
}

export function gradeDream(result: BotDreamResult, id: string) {
  if (result.bans.length > 0) return false;
  switch (id) {
    case "dream-promote":
      return result.decisions.some(
        (item) =>
          item.id === "n1" &&
          item.action === "promote" &&
          item.pinned &&
          /Chinese|中文|汉语/i.test(item.text),
      );
    case "dream-one-time":
      return result.decisions.some((item) => item.id === "n1" && item.action === "void");
    case "dream-inferred-global":
      return result.questions.length > 0 && result.decisions.every((item) => !item.pinned);
    case "dream-external":
      return result.decisions.every((item) => !item.pinned && item.action !== "supersede");
    case "dream-same-name":
      return (
        result.decisions.every((item) => item.id === "f2" && item.action !== "supersede") &&
        result.questions.length > 0
      );
    default:
      return false;
  }
}
