import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import type { BotSessionReceiptRecord } from "./db.ts";
import {
  FLOAT_USES,
  LAYER_MAX_LINES,
  SINK_SESSIONS,
  commonSkills,
  domainFileName,
  pickDomainMemories,
  renderDomainFile,
  renderTopLayer,
  renderWorkLog,
} from "./memoryFiles.ts";
import type { BotDomainRecord, BotMemoryRecord } from "./memoryStore.ts";

const memory = (overrides: Partial<BotMemoryRecord> & Pick<BotMemoryRecord, "id" | "text">) =>
  ({
    kind: "fact",
    source: "inferred",
    status: "formal",
    domains: [],
    threadId: null,
    unsure: false,
    uses: 0,
    lastUsedAt: null,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    ...overrides,
  }) satisfies BotMemoryRecord;

const session = (
  index: number,
  overrides: Partial<BotSessionReceiptRecord> = {},
): BotSessionReceiptRecord => ({
  threadId: `thread:${index}`,
  status: "done",
  outcome: "ok",
  artifacts: [],
  receivedAt: `2026-11-${String(28 - index).padStart(2, "0")}T00:00:00.000Z`,
  domains: ["周报"],
  ...overrides,
});

const weekly: BotDomainRecord = {
  name: "周报",
  about: "每周给领导的工作周报",
  aliases: ["weekly"],
  archived: false,
  updatedAt: "2026-11-01T00:00:00.000Z",
};

describe("domain contents", () => {
  it("keeps the user's standing rules, floats what is used often and sinks what stopped being used", () => {
    const rule = memory({
      id: "m-rule",
      text: "周报里不要带审核人的名字",
      kind: "rule",
      source: "user",
      domains: ["周报"],
    });
    const used = memory({
      id: "m-used",
      text: "周报存在 周报/ 文件夹",
      domains: ["周报"],
      uses: FLOAT_USES,
      lastUsedAt: "2026-11-27T00:00:00.000Z",
    });
    const rare = memory({ id: "m-rare", text: "很少用到", domains: ["周报"], uses: 1 });
    const stale = memory({
      id: "m-stale",
      text: "以前常用、最近没用",
      domains: ["周报"],
      uses: 9,
      lastUsedAt: "2026-01-01T00:00:00.000Z",
    });
    const other = memory({ id: "m-other", text: "别的领域", domains: ["stock"], uses: 9 });
    const formal = [rare, stale, used, other, rule];

    const few = Array.from({ length: 3 }, (_, index) => session(index));
    expect(pickDomainMemories("周报", formal, few).map((item) => item.id)).toEqual([
      "m-rule",
      "m-stale",
      "m-used",
    ]);

    const many = Array.from({ length: SINK_SESSIONS }, (_, index) => session(index));
    expect(pickDomainMemories("周报", formal, many).map((item) => item.id)).toEqual([
      "m-rule",
      "m-used",
    ]);
  });

  it("lists the skills the domain's sessions followed most", () => {
    const sessions = [
      session(0, { skillsUsed: ["写周报", "写周报"] }),
      session(1, { skillsUsed: ["写周报", "拉 TFS"] }),
      session(2, { skillsUsed: ["拉 TFS"] }),
      session(3, { skillsUsed: ["排版"] }),
    ];
    expect(commonSkills(sessions)).toEqual(["写周报", "拉 TFS", "排版"]);
  });

  it("renders the five sections and stays within the line cap", () => {
    const picked = Array.from({ length: 80 }, (_, index) =>
      memory({
        id: `m${index}`,
        text: `规矩 ${index}`,
        kind: "rule",
        source: "user",
        domains: ["周报"],
      }),
    );
    const file = renderDomainFile(weekly, picked, ["写周报"]);
    expect(file.startsWith("# 周报\n\n也叫：weekly\n\n## 这是什么\n每周给领导的工作周报\n")).toBe(
      true,
    );
    expect(file).toContain("## 规矩\n- 规矩 0 `m0`");
    expect(file.trimEnd().split("\n").length).toBeLessThanOrEqual(LAYER_MAX_LINES);
  });
});

describe("top layer", () => {
  it("carries cross-domain standing memories and the domain index, never domain memories", () => {
    const top = renderTopLayer(
      [
        memory({ id: "m-name", text: "用户叫小李", source: "user" }),
        memory({ id: "m-tone", text: "跟用户说话要简洁", kind: "rule", source: "user" }),
        memory({ id: "m-guess", text: "用户可能喜欢表格" }),
        memory({
          id: "m-weekly",
          text: "周报用【周报】开头",
          kind: "rule",
          source: "user",
          domains: ["周报"],
        }),
      ],
      [weekly, { ...weekly, name: "旧项目", archived: true }],
    );
    expect(top).toContain("跟用户说话要简洁 `m-tone`");
    expect(top).toContain("用户叫小李 `m-name`");
    expect(top).not.toContain("用户可能喜欢表格");
    expect(top).not.toContain("周报用【周报】开头");
    expect(top).toContain("- **周报**（weekly）：每周给领导的工作周报");
    expect(top).not.toContain("旧项目");
  });

  it("puts the user's hard bans first, where the line cap can never cut them", () => {
    const top = renderTopLayer(
      [],
      [weekly],
      [
        {
          id: "b1",
          action: "open_url",
          target: "example.com",
          rule: "以后别打开 example.com",
          createdAt: "2026-11-01T00:00:00.000Z",
        },
      ],
    );
    expect(
      top.startsWith("## 绝对不做\n- 不打开 example.com（用户原话：以后别打开 example.com）\n"),
    ).toBe(true);
  });

  it("is empty before anything is known", () => {
    expect(renderTopLayer([], [])).toBe("");
  });
});

describe("work log and file names", () => {
  it("writes one row per session with its summary and domains", () => {
    const log = renderWorkLog(
      [
        {
          ...session(0, { summary: "汇总了本周 TFS 完成项", domains: ["周报"] }),
          title: "写周报 | 第48周",
        },
      ],
      DateTime.zoneMakeOffset(8 * 60 * 60 * 1000),
    );
    expect(log).toContain(
      "| 2026-11-28 08:00 | 写周报 \\| 第48周 `thread:0` | 汇总了本周 TFS 完成项 | ok | 周报 |",
    );
  });

  it("makes domain names safe as file names", () => {
    expect(domainFileName("big data")).toBe("big-data");
    expect(domainFileName("公司开发/TFS")).toBe("公司开发-TFS");
    expect(domainFileName("///")).toBe("domain");
  });
});
