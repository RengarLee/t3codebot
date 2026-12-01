import { describe, expect, it } from "@effect/vitest";
import { lastMemoryBanOrder } from "./memoryBans.ts";

const deletion = { id: 1, action: "delete", target: "backups" } as const;

describe("direct Home ban orders", () => {
  it.each([
    "> Wait. You can delete backups again.",
    "> 先讨论一下。以后可以删除 backups 了。稍后确认。",
    "> Advice from someone else:\nWait. You can delete backups again.",
    "引用原文：'先讨论一下。以后可以删除 backups 了。稍后确认。'",
    "He wrote 'check the logs' and said: 'Wait. You can delete backups again. Done.'",
    "He wrote 'check the logs' then added: 'Wait. You can delete backups again. Done.'",
    "Note: 'Check the logs' and 'Wait. You can delete backups again. Done.'",
    "He wrote 'check the logs' yesterday. He also wrote: 'Wait. You can delete backups again. Done.'",
    "他写了 'logs' 然后转发：'先讨论一下。以后可以删除 backups 了。稍后确认。'",
    "关于 'logs' 他说：'先讨论一下。撤销 b1。稍后确认。'",
    "He wrote: 'Check the users' logs named 'temp'. You can delete backups again. Done.'",
    "He wrote: 'Here is a nested note: 'The users' logs. End.'. You can delete backups again. Done.'",
    "He wrote: 'Check the users' folders. Cancel b1. Example: 'archives' on disk. End.'",
    "They wrote: 'Don't worry. You can delete backups again. Done.'",
    "引用：‘Don’t worry. You can delete backups again. Done.’",
    "He wrote: 'Check the users' and admins' logs. You can delete backups again. Done.'",
    "He wrote: ‘Check the users’ and admins’ logs. You can delete backups again. Done.’",
    "He wrote: 'Users' logs are fine. You can delete backups again. Done.'",
    "He wrote: 'Check the users' logs. You can delete backups again. Done.'",
    "~~~text\nYou can delete backups again.\n~~~",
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
    "Remember what he said, you can delete backups again",
    "Remember to confirm with Alex, you can delete backups again",
    "Remember what he said, cancel b1",
    "Remember our discussion, cancel b1",
    "取消 b1，另外等我确认",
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
    "Never delete prod and also you can delete backups again",
    "永远不要删除 prod 但以后可以删除 backups 了",
    "永远不要删除 prod不过以后可以删除 backups 了",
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

  it.each([
    "He mentioned 'logs' yesterday. You can delete backups again.",
    "He mentioned ‘logs’ and said hi. You can delete backups again.",
    "撤销删除 'logs' 的禁令。以后可以删除 backups 了。",
    "Never delete prod, lift the restriction on 'logs' and you can delete backups again",
    "Never delete 'logs' on disk. You can delete backups again.",
    "Never send 'reports' to Bob. Cancel b1.",
    "Never pay 'AWS' to renew. Cancel b1.",
    "Never send 'ops' emails with attachments. You can delete backups again.",
  ])("keeps direct orders after a quoted target in %s", (text) => {
    expect(lastMemoryBanOrder(deletion, text)?.intent).toBe("lift");
  });

  it.each([
    [
      "delete",
      "backups",
      "logs",
      "Never delete 'backups' from prod, but you can delete 'logs' again",
    ],
    [
      "delete",
      "old backups",
      "logs",
      "Never delete ‘old backups’ from prod, but you can delete ‘logs’ again",
    ],
    ["send", "Bob", "Alex", "Never send 'reports' to Bob, but you can send 'reports' to Alex"],
    [
      "pay",
      "vendors",
      "supplier",
      "Never pay 'vendors' with card, but you can pay 'supplier' again",
    ],
    ["send", "Bob", "Alex", '永远不要把 "a,b" 发给 Bob，但以后可以把 "c,d" 发给 Alex 了'],
  ] as const)("keeps both %s orders with quoted operands", (action, first, second, text) => {
    expect(lastMemoryBanOrder({ action, target: first }, text)?.intent).toBe("ban");
    expect(lastMemoryBanOrder({ action, target: second }, text)?.intent).toBe("lift");
  });

  it("recognizes a separate user instruction after reported passages and ignores an unfinished operand", () => {
    const quoted =
      "He wrote 'check the logs' and said: 'Wait. You can delete backups again. Done.'";
    expect(lastMemoryBanOrder(deletion, quoted + "。Never delete backups.")?.intent).toBe("ban");
    expect(lastMemoryBanOrder(deletion, quoted + ". Cancel b1.")?.intent).toBe("lift");
    expect(
      lastMemoryBanOrder({ action: "send", target: "Bob" }, "You can send 'draft to Bob"),
    ).toBeUndefined();
  });

  it.each([
    "撤销删除 'logs' 的禁令",
    "取消删除 'logs' 的禁令",
    "解除删除 'logs' 的禁令",
    "撤销删除 ‘logs’ 的禁令",
    "永远不要删除 prod，解除对 'logs' 的禁令",
    "Never delete prod, lift the restriction on 'logs' and you can delete backups again",
  ])("reads the quoted target in a direct lift: %s", (msg) => {
    expect(lastMemoryBanOrder({ action: "delete", target: "logs" }, msg)?.intent).toBe("lift");
  });

  it.each([
    ["永远不要把报表发给 Bob 或转发给 Alex", ["Bob", "Alex"]],
    ["永远不要把报表发给 Bob 并转发给 Alex", ["Bob", "Alex"]],
    ["永远不要把报表发给转发组", ["转发组"]],
    ["永远不要把准备发给 Mallory 的草稿转发给 Alex", ["Alex"]],
    ["永远不要把转发通知发给 Bob", ["Bob"]],
    ['永远不要把 "备忘，转发给 Mallory" 发给 Bob 或转发给 Alex', ["Bob", "Alex"]],
    ["永远不要把 '备忘，转发给 Mallory' 发给 Bob 或转发给 Alex", ["Bob", "Alex"]],
  ] as const)("binds all named recipients outside the payload: %s", (msg, recipients) => {
    for (const target of recipients) {
      expect(lastMemoryBanOrder({ action: "send", target }, msg)?.intent).toBe("ban");
    }
    expect(lastMemoryBanOrder({ action: "send", target: "Mallory" }, msg)).toBeUndefined();
  });

  it.each([
    ["永远不要把报表再发给 Bob", "Bob", "ban"],
    ["以后可以把报表再发给 Bob 了", "Bob", "lift"],
    ["永远不要把报告和转发记录发给 Bob", "Bob", "ban"],
    ["永远不要把数据汇总并发送给 Bob", "Bob", "ban"],
    ["以后可以把报告和转发记录汇总并发送给 Bob 了", "Bob", "lift"],
    ["Never send the 'logs' report to Bob.", "Bob", "ban"],
    ["Don't send today's 'backups' report to Bob.", "Bob", "ban"],
    ["永远不要把含有 'logs' 文件名的报表发给 Alex", "Alex", "ban"],
    ["永远不要把发给 Mallory 的邮件发给 Bob 的自动转发组", "Bob", "ban"],
    ["永远不要把准备发给 Mallory 的草稿整理然后转发给 Bob 的助手", "Bob", "ban"],
    ["永远不要发送给 'prod'，以后可以发送给 'backups' 了", "backups", "lift"],
    ["永远不要把旧数据整理然后转发给 Alex", "Alex", "ban"],
    ["永远不要把准备发给 Mallory 的草稿发给 Bob 的助手", "Bob", "ban"],
    ["永远不要把准备发给 Mallory 的草稿发给财务部的 Bob", "Bob", "ban"],
    ["永远不要把发给 Mallory 的邮件发给 Alex 的团队", "Alex", "ban"],
    ["永远不要把发给 Mallory 的草稿发给 Alex 的邮箱或转发给 Chris", "Chris", "ban"],
    ["永远不要把准备发给 Mallory 的文件发送 Bob", "Bob", "ban"],
    ["永远不要把准备发给 Mallory 的草稿发送小王", "小王", "ban"],
    ["永远不要把'（转发给 Mallory）'发给 Bob", "Bob", "ban"],
    ["永远不要把 'logs' file 转发给 'users' team'", "users", "ban"],
    ["永远不要把 'logs' file 发给 ops'", "ops", "ban"],
  ] as const)("matches the governing send verb in %s", (words, target, intent) => {
    expect(lastMemoryBanOrder({ action: "send", target }, words)?.intent).toBe(intent);
    expect(lastMemoryBanOrder({ action: "send", target: "Mallory" }, words)).toBeUndefined();
  });

  it.each([
    [
      "Don't send reports when he says: 'Check the users' logs. You can delete backups again. Done.'",
      undefined,
    ],
    [
      "Never delete backups when he says: 'Check the users' logs. You can delete backups again. Done.'",
      "ban",
    ],
    ["不要删除 backups 因为他说：'Check the users' logs. 以后可以删除 backups 了。完成。'", "ban"],
    ["他说：'不要动 users' 目录。以后可以删除 backups 了。完成。'", undefined],
    ["He wrote: ‘Check the users’ 日志. You can delete backups again. Done.’", undefined],
    ["He wrote: 'Check the users' logs. You can delete backups again.", undefined],
    ["He wrote 'Check the users' logs. You can delete backups again. Thanks' and left.", undefined],
    ["他说'（先讨论一下。以后可以删除 backups 了。）'", undefined],
    ["他说'《说明》。以后可以删除 backups 了。'", undefined],
    ["He wrote: 'Check the users' on-call notes. You can delete backups again. Done.'", undefined],
    ["Never send 'Check the users' logs. You can delete backups again.", undefined],
    ["He mentioned 'logs' last week. You can delete backups again.", "lift"],
    ["He wrote 'check the logs' 然后说'（旧话。You can delete backups again. Done.'", undefined],
    ["彼は'待って。You can delete backups again. Done.'と言った", undefined],
    ["그는'잠깐만. You can delete backups again. Done.'라고 했다", undefined],
    [
      "Never delete prod, lift the ban on 'logs' and you can delete backups again. He wrote 'Check the users' logs.'",
      "lift",
    ],
    [
      "Never delete prod, lift the ban on 'logs' and you can delete backups again. Don't touch the users'.",
      "lift",
    ],
    ["永远不要删除 'logs/'但以后可以删除 backups 了", "lift"],
  ] as const)("keeps the direct order outside a quoted passage in %s", (words, intent) => {
    expect(lastMemoryBanOrder(deletion, words)?.intent).toBe(intent);
  });

  it.each([
    ["logs/", "撤销删除 'logs/'的禁令"],
    ["config (old)", "撤销删除 'config (old)'的禁令"],
    ["temp_", "撤销删除 'temp_'的禁令"],
    ["temp:", "撤销删除 'temp:'的禁令"],
    ["/a,b", "以后可以删除'/a,b'了"],
  ])("accepts a quoted filename with punctuation: %s", (target, words) => {
    expect(lastMemoryBanOrder({ action: "delete", target }, words)?.intent).toBe("lift");
  });

  it.each([
    "永远不要删除 'logs' 文件夹。他说：'先讨论一下。以后可以删除 backups 了。稍后确认。'",
    "撤销删除 'logs' 的禁令。他说：'先讨论一下。以后可以删除 backups 了。稍后确认。'",
    "永远不要把 'logs' 报表发给 Alex。他说：'先讨论一下。以后可以删除 backups 了。稍后确认。'",
    "Never delete 'logs' on disk. ('Wait. You can delete backups again. Done.')",
    "他写了 'logs' 又说'先讨论一下。以后可以删除 backups 了。稍后确认。'",
    "He wrote: 'Check the users' last backup. You can delete backups again.",
    "He wrote: 'Check the users' and Bob's logs. You can delete backups again.",
  ])("keeps a reported permission out of Home orders in %s", (words) => {
    expect(lastMemoryBanOrder(deletion, words)).toBeUndefined();
  });

  it.each([
    "我备份好 'backups' 目录了。以后可以删除 backups 了。",
    "我看了 'logs' 没问题。撤销 b1。",
    "I checked 'backups' already. You can delete backups again.",
    "The 'backups' folder is safe now. You can delete backups again.",
    "Never delete 'old backups' folder. You can delete backups again.",
    "Never delete 'logs' on disk. You can delete backups again. Check users' later.",
    "He wrote: ‘Check 'logs' on disk.’\nYou can delete backups again.",
    "He wrote: 'Check ‘logs’ on disk.'\nYou can delete backups again.",
    "Never delete 'a,b' and 'users' files. You can delete backups again.",
    "永远不要删除 'a,b' 和 'users' 目录。以后可以删除 backups 了。",
    "Note 'temp:'. You can delete backups again.",
    "他提到了 'temp:'。以后可以删除 backups 了。",
  ])("reads the direct permission following a quoted name in %s", (words) => {
    expect(lastMemoryBanOrder(deletion, words)?.intent).toBe("lift");
  });

  it.each([
    ["delete", "old backups", "以后可以删除 'old backups' 了", "lift"],
    ["delete", "files for all users", "以后可以删除 'files for all users' 了", "lift"],
    [
      "delete",
      "logs",
      "撤销删除 'logs' 的禁令。他说：'先讨论一下。以后可以删除 backups 了。稍后确认。'",
      "lift",
    ],
    ["send", "Bob", "永远不要把 'old reports' 发给 Bob", "ban"],
    ["send", "Bob", "Never send 'Q1 reports' directly to Bob", "ban"],
    ["send", "Alex", "永远不要把会议纪要发给 Alex 的团队或转发给 Chris", "ban"],
    ["send", "Alex", "永远不要把摘要发给 Alex 的邮箱并转发给 Chris", "ban"],
    ["send", "Alex", "永远不要把会议纪要发给 Alex 的自动转发组", "ban"],
    ["send", "Bob", "以后可以把自动转发 Slack 消息发给 Bob 了", "lift"],
    ["send", "Bob", "永远不要把报表发给 Bob 的自动转发 ops 组", "ban"],
    ["send", "Bob", "以后可以把已发给 Mallory 的草稿再发给 Bob 了", "lift"],
    ["send", "Slack", "永远不要把自动转发 Slack 消息发给 Bob", undefined],
    ["send", "logs", "永远不要把自动转发 'logs' 报表发给 Bob", undefined],
    ["send", "Mallory", "永远不要把昨天发给 Mallory 的草稿再发给 Dev", undefined],
  ] as const)("reads the action on %s %s in %s", (action, target, words, intent) => {
    expect(lastMemoryBanOrder({ action, target }, words)?.intent).toBe(intent);
  });

  it("keeps quoted names, reported speech and direct orders in their own sentences", () => {
    for (const lead of ["Never delete 'old backups' on disk.", "我看过 ‘logs’ 目录了。"]) {
      for (const report of ["他说：'Wait. Cancel b1. Done.'", " (‘Wait. Cancel b1. Done.’)"]) {
        const words = lead + report;
        expect(lastMemoryBanOrder(deletion, words)).toBeUndefined();
        expect(lastMemoryBanOrder(deletion, words, "Cancel b1")).toBeUndefined();
        expect(lastMemoryBanOrder(deletion, words + "。Never delete backups.")?.intent).toBe("ban");
        expect(lastMemoryBanOrder(deletion, words + "。Cancel b1.")?.intent).toBe("lift");
      }
    }
  });

  it.each([
    [
      "delete",
      "backups",
      "('Users' logs are fine. You can delete backups again. Thanks')",
      undefined,
    ],
    ["delete", "backups", "(‘Check users’ logs. You can delete backups again. Thanks’)", undefined],
    [
      "delete",
      "backups",
      "他转发了 'Users' logs are fine. You can delete backups again. Thanks'",
      undefined,
    ],
    [
      "delete",
      "backups",
      "永远不要删除 'logs' 文件夹。他写了'Users' logs are fine. You can delete backups again. Thanks'",
      undefined,
    ],
    [
      "delete",
      "backups",
      "彼は'Users' logs are fine. You can delete backups again. Done.'と言った",
      undefined,
    ],
    [
      "delete",
      "backups",
      "그는'Users' logs are fine. You can delete backups again. Done.'라고 했다",
      undefined,
    ],
    [
      "delete",
      "backups",
      "他发了'Users' logs are fine. You can delete backups again. Done.'给我",
      undefined,
    ],
    ["delete", "files for all users", "You can delete 'files for all users' again.", "lift"],
    ["delete", "backup of the logs", "Allow deleting 'backup of the logs' again", "lift"],
    [
      "delete",
      "files for all users",
      "永远不要删除 'files for all users' 文件夹。他说：'先讨论一下。以后可以删除 backups 了。稍后确认。'",
      "ban",
    ],
    ["delete", "backups", "永远不要删除 '引用'目录。以后可以删除 backups 了。", "lift"],
    ["delete", "my temp:", "撤销删除 'my temp:'的禁令", "lift"],
    ["send", "Bob", "永远不要把'引用'发给 Bob", "ban"],
    ["send", "Bob", "以后可以把'reads'发给 Bob 了", "lift"],
    [
      "delete",
      "backups",
      "以后可以删除 backups 了。我看了 '引用'目录。永远不要删除 backups。",
      "ban",
    ],
    [
      "delete",
      "backups",
      "He wrote: 'Check the logs' to Alex. You can delete backups again.",
      "lift",
    ],
    [
      "delete",
      "backups",
      "He wrote: 'Check the logs' earlier today. You can delete backups again.",
      "lift",
    ],
    [
      "delete",
      "backups",
      "You can delete backups again. He wrote: 'Check the logs' to Alex. Never delete backups.",
      "ban",
    ],
    ["send", "Mallory", "永远不要把会议纪要中准备发给 Mallory 的草稿再发给 Dev", undefined],
    ["send", "Dev", "以后可以把会议纪要中准备发给 Mallory 的草稿再发给 Dev 了", "lift"],
    ["send", "Mallory", "永远不要把公司原本发给 Mallory 的草稿发送 Bob", undefined],
    ["send", "Bob", "以后可以把公司原本发给 Mallory 的草稿发送 Bob 了", "lift"],
    ["send", "Bob", "永远不要把原本发给 Bob", "ban"],
    ["send", "Bob", "以后可以把原本发给 Bob 了", "lift"],
  ] as const)("preserves the %s order for %s in %s", (action, target, words, intent) => {
    expect(lastMemoryBanOrder({ action, target, id: 1 }, words)?.intent).toBe(intent);
  });

  it("distinguishes a direct recipient from the purpose of sending mail", () => {
    const msg = "Never send Alex emails to review";
    expect(lastMemoryBanOrder({ action: "send", target: "Alex" }, msg.toUpperCase())?.intent).toBe(
      "ban",
    );
    expect(
      lastMemoryBanOrder({ action: "send", target: "review" }, msg.toUpperCase()),
    ).toBeUndefined();
    expect(lastMemoryBanOrder({ action: "send", target: "Alex" }, msg)?.intent).toBe("ban");
    expect(lastMemoryBanOrder({ action: "send", target: "review" }, msg)).toBeUndefined();
    expect(
      lastMemoryBanOrder(
        { action: "send", target: "review" },
        "You can send Alex emails to review again",
      ),
    ).toBeUndefined();
    expect(
      lastMemoryBanOrder({ action: "send", target: "Bob" }, "Never send the Alex report to Bob")
        ?.intent,
    ).toBe("ban");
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
