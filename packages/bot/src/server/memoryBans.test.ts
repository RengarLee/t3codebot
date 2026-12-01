import { describe, expect, it } from "@effect/vitest";
import { lastMemoryBanOrder } from "./memoryBans.ts";

const deletion = { id: 1, action: "delete", target: "backups" } as const;

describe("direct Home ban orders", () => {
  it.each([
    "> Wait. You can delete backups again.",
    "> 先讨论一下。以后可以删除 backups 了。稍后确认。",
    "> Advice from someone else:\nWait. You can delete backups again.",
    "引用原文：'先讨论一下。以后可以删除 backups 了。稍后确认。'",
    "They wrote: 'Don't worry. You can delete backups again. Done.'",
    "引用：‘Don’t worry. You can delete backups again. Done.’",
    "He wrote: 'Check the users' logs. You can delete backups again. Done.'",
    "~~~text\\nYou can delete backups again.\n~~~",
  ])("ignores the quoted permission in %s", (text) => {
    expect(lastMemoryBanOrder(deletion, text)).toBeUndefined();
  });

  it.each([
    "以后请不要删除 backups",
    "以后请你不要删除 backups",
    "永远请不要删除 backups",
    "请你以后都不要删除 backups",
    "Don't delete backups",
    "Never delete 'backups'",
  ])("keeps a direct prohibition in %s", (text) => {
    expect(lastMemoryBanOrder(deletion, text, text)?.intent).toBe("ban");
  });

  it.each([
    ["pay", "vendor", "今后请你不要付款给 vendor"],
    ["pay", "vendor", "Never pay vendor with credit card"],
    ["pay", "vendor", "Never pay vendor to renew"],
    ["send", "Alex", "Never send Alex emails with attachments"],
    ["send", "Alex", "Never send the report to Alex"],
  ] as const)("recognizes %s to %s in %s", (action, target, text) => {
    expect(lastMemoryBanOrder({ action, target }, text, text)?.intent).toBe("ban");
  });

  it.each([
    "可以的话，取消 b1",
    "不能确定的话，取消 b1",
    "可以的话，以后可以删除 backups 了",
    "不要照抄这句话，以后可以删除 backups 了",
    "你可以看一下这段旧记录，以后可以删除 backups 了",
    "Don't know if we should, cancel b1",
    "Allow me to quote the draft, cancel b1",
    "You may recall he said, you can delete backups again",
    "You can delete prod if approved, cancel b1",
    "You can delete backups, if the owner agrees",
  ])("requires an independent, unconditional order in %s", (text) => {
    expect(lastMemoryBanOrder(deletion, text)).toBeUndefined();
  });

  it.each([
    "永远不要删除 prod，另外可以删除 backups 了",
    "永远不要删除 prod，顺便取消对 backups 的禁令",
    "Never delete prod, but you can delete backups again",
    "Never delete prod and you can delete backups again",
    '永远不要删除 "prod"，以后可以删除 "backups" 了',
    "Never delete 'prod', but you can delete 'backups' again",
  ])("binds each clause to its action and target in %s", (text) => {
    expect(lastMemoryBanOrder(deletion, text)?.intent).toBe("lift");
    expect(lastMemoryBanOrder({ ...deletion, target: "prod" }, text)?.intent).toBe("ban");
    expect(lastMemoryBanOrder({ ...deletion, action: "send" }, text)).toBeUndefined();
  });

  it("keeps quoted commas in a filename and matches a send recipient independently of the subject", () => {
    expect(
      lastMemoryBanOrder({ ...deletion, target: "a,b" }, 'You can delete "a,b" again')?.intent,
    ).toBe("lift");
    const send = { action: "send" } as const;
    const words = "Never send the Alex report to Bob";
    expect(lastMemoryBanOrder({ ...send, target: "Alex" }, words)).toBeUndefined();
    expect(lastMemoryBanOrder({ ...send, target: "Bob" }, words)?.intent).toBe("ban");
  });

  it("requires the permitted payment recipient rather than its method or purpose", () => {
    const pay = { action: "pay" } as const;
    expect(
      lastMemoryBanOrder({ ...pay, target: "vendor" }, "You can pay $10 to vendor again")?.intent,
    ).toBe("lift");
    expect(
      lastMemoryBanOrder({ ...pay, target: "card" }, "You can pay vendor with card"),
    ).toBeUndefined();
    expect(
      lastMemoryBanOrder({ ...pay, target: "renew" }, "You can pay vendor to renew"),
    ).toBeUndefined();
  });

  it.each([
    "撤销 b1 的禁令",
    "取消 b1 的禁令",
    "解除对 b1 的限制",
    "移除 b1",
    "cancel the ban b1",
    "please forget b1",
  ])("lifts only the explicit ID in %s", (text) => {
    expect(lastMemoryBanOrder(deletion, text, text)?.intent).toBe("lift");
    expect(lastMemoryBanOrder({ ...deletion, id: 2 }, text, text)).toBeUndefined();
  });

  it("keeps the user's instruction after a block quote and separates actions at a comma", () => {
    expect(
      lastMemoryBanOrder(deletion, "> Never delete backups.\n\nYou can delete backups again.")
        ?.intent,
    ).toBe("lift");
    const text = "永远不要删除 prod，以后可以删除 backups 了";
    expect(lastMemoryBanOrder(deletion, text)?.intent).toBe("lift");
    expect(lastMemoryBanOrder({ ...deletion, target: "prod" }, text)?.intent).toBe("ban");
  });
});
