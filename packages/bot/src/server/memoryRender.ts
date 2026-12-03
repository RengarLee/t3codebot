// @effect-diagnostics nodeBuiltinImport:off -- Domain exports use portable filenames.
import * as NodeCrypto from "node:crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { banHost } from "./bans.ts";
import {
  formatShortId,
  type MemoryBan,
  type MemoryDomain,
  type MemoryItem,
  type MemoryStoreShape,
  type RankedMemoryItem,
  type ReceiptTags,
} from "./memoryStore.ts";

export const isPendingRule = (row: MemoryItem) =>
  row.status === "temp" && row.pinned && row.source === "user";

export const readActiveMemory = Effect.fn("bot.memory.readActive")(function* (
  memory: MemoryStoreShape,
) {
  const now = DateTime.formatIso(yield* DateTime.now);
  const temp = [
    ...(yield* memory.list("note", ["temp"], now)),
    ...(yield* memory.list("fact", ["temp"], now)),
  ];
  return {
    facts: yield* memory.list("fact", ["active"], now),
    notes: yield* memory.list("note", ["active"], now),
    domains: yield* memory.listDomains(),
    pending: temp.filter(isPendingRule),
  };
});
type ActiveMemory = Effect.Success<ReturnType<typeof readActiveMemory>>;

/** Each exported view holds about this many lines; the coldest rows are cut first. */
export const MEMORY_VIEW_MAX_LINES = 50;
const DOMAIN_SKILLS_MAX = 5;

const BAN_VERBS = { open_url: "open", delete: "delete", send: "send to", pay: "pay" } as const;

const flat = (text: string) => text.replace(/\s+/g, " ").trim();
const itemLine = (item: RankedMemoryItem) =>
  `- ${flat(item.text)} \`${formatShortId({ table: item.kind, id: item.id })}\``;

/** The hottest `limit` rows of both kinds together, so cutting drops the coldest of either. */
function hottest(
  items: ReadonlyArray<RankedMemoryItem>,
  limit: number,
): ReadonlySet<RankedMemoryItem> {
  return new Set(
    // Pinned rows have infinite heat, so subtracting two of them would give NaN.
    [...items]
      .sort((left, right) => (left.heat === right.heat ? 0 : left.heat < right.heat ? 1 : -1))
      .slice(0, Math.max(0, limit)),
  );
}

const section = (title: string, lines: ReadonlyArray<string>) =>
  lines.length === 0 ? [] : ["", title, ...lines];

export function renderMemorySection(
  { pending = [], ...data }: Omit<ActiveMemory, "pending"> & Partial<Pick<ActiveMemory, "pending">>,
  bans: ReadonlyArray<MemoryBan>,
): string {
  const filenames = domainFileNames(data.domains);
  const activeBans = bans.filter((ban) => ban.status === "active");
  const banLines = activeBans.map((ban) => {
    const host = ban.action === "open_url" ? banHost(ban.target) : null;
    const instruction = host
      ? `Never open ${host} or its subdomains.`
      : `Never ${BAN_VERBS[ban.action]} ${flat(ban.target)}.`;
    const id = formatShortId({ table: "ban", id: ban.id });
    return `- ${instruction} The user said: "${flat(ban.rule)}" \`${id}\``;
  });
  const domains = data.domains
    .filter((domain) => !domain.archived)
    .sort((left, right) => left.name.localeCompare(right.name))
    .map(
      (domain) =>
        `- ${domain.name}${domain.aliases.length > 0 ? ` (also: ${domain.aliases.join(", ")})` : ""}: ${flat(domain.about)} (\`domains/${filenames.get(domain.name)}\`)`,
    );
  const global = (items: ReadonlyArray<RankedMemoryItem>) =>
    items.filter((item) => item.domains.length === 0 && item.source !== "inferred");
  const kept = hottest(
    [...pending, ...global(data.notes), ...global(data.facts)],
    MEMORY_VIEW_MAX_LINES - banLines.length - domains.length,
  );
  const pendingLines = pending
    .filter((item) => kept.has(item))
    .map((item) =>
      itemLine(
        item.domains.length === 0
          ? item
          : { ...item, text: `${item.text} (${item.domains.join(", ")})` },
      ),
    );
  const notes = global(data.notes).filter((item) => kept.has(item));
  const facts = global(data.facts).filter((item) => kept.has(item));
  const body = [
    ...(banLines.length === 0 ? [] : ["", "### Hard bans", "", ...banLines]),
    ...(activeBans.some((ban) => ban.action === "open_url" && banHost(ban.target) !== null)
      ? [
          "",
          "The bot server enforces website bans before tools run. It records and lifts them from the user's own words in Home. Only report a change after the server confirms it.",
        ]
      : []),
    ...section("The user pinned these rules. Follow them now:", pendingLines),
    ...section("Rules and preferences:", notes.map(itemLine)),
    ...section("Facts:", facts.map(itemLine)),
    ...section("Domains (the file holds that domain's rules, lessons and state):", domains),
  ];
  return [
    "## Memory",
    "",
    "The bot server writes this from its memory store; do not edit it. The id after each line works with the memory CLI.",
    ...(body.length === 0 ? ["", "Nothing yet."] : body),
  ].join("\n");
}

/** `workspace/domains/<file>`: Windows-reserved characters and names never reach the disk. */
function domainFileName(name: string): string {
  const cleaned = name
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .trim()
    .replace(/[. ]+$/, "");
  const safe = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(cleaned)
    ? `_${cleaned}`
    : cleaned;
  return `${safe.length === 0 ? "_" : safe}.md`;
}

export function domainFileNames(domains: ReadonlyArray<MemoryDomain>): Map<string, string> {
  const names = new Map<string, string>();
  const counts = new Map<string, number>();
  for (const { name } of domains) {
    const file = domainFileName(name);
    const key = file.normalize("NFC").toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
    names.set(name, file);
  }
  for (const [name, file] of names) {
    if (
      (counts.get(file.normalize("NFC").toLowerCase()) ?? 0) > 1 ||
      file.includes("~") ||
      Buffer.byteLength(file) > 220
    ) {
      names.set(
        name,
        Array.from(file.slice(0, -3)).slice(0, 40).join("") +
          "~" +
          NodeCrypto.createHash("sha256").update(name).digest("hex") +
          ".md",
      );
    }
  }
  return names;
}

/** One domain's file: what it is, rules, lessons, current state, and the skills its work used. */
export function renderDomainFile(
  domain: MemoryDomain,
  data: ActiveMemory,
  receipts: ReadonlyArray<ReceiptTags>,
): string {
  const inDomain = (items: ReadonlyArray<RankedMemoryItem>) =>
    items.filter((item) => item.domains.includes(domain.name));
  const counts = new Map<string, number>();
  for (const receipt of receipts) {
    if (!receipt.domains.includes(domain.name)) continue;
    for (const skill of new Set(receipt.skills)) counts.set(skill, (counts.get(skill) ?? 0) + 1);
  }
  const skills = [...counts]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, DOMAIN_SKILLS_MAX)
    .map(([skill, count]) => `- ${skill} (${count} ${count === 1 ? "session" : "sessions"})`);
  const kept = hottest(
    [...inDomain(data.notes), ...inDomain(data.facts)],
    MEMORY_VIEW_MAX_LINES - skills.length,
  );
  const notes = inDomain(data.notes).filter((item) => kept.has(item));
  return [
    `# ${domain.name}`,
    ...(domain.aliases.length > 0 ? ["", `Also called: ${domain.aliases.join(", ")}`] : []),
    "",
    "The bot server writes this from its memory store; do not edit it.",
    "",
    "## What this is",
    "",
    flat(domain.about),
    "",
    "## Rules",
    ...notes.filter((item) => item.pinned).map(itemLine),
    "",
    "## Lessons",
    ...notes.filter((item) => !item.pinned).map(itemLine),
    "",
    "## Current state",
    ...inDomain(data.facts)
      .filter((item) => kept.has(item))
      .map(itemLine),
    "",
    "## Common skills",
    ...skills,
    "",
  ].join("\n");
}
