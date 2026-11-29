import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { MAIN_BOT_ID } from "../contracts.ts";
import { banStateMessage } from "./banMessages.ts";
import type { BanPolicyDeps } from "./banPolicy.ts";

const decodeSites = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

export function banActivation(
  deps: BanPolicyDeps,
  unguardedProjects: () => Effect.Effect<ReadonlySet<string>>,
) {
  const pendingBanProjects = Effect.gen(function* () {
    const running = yield* unguardedProjects();
    if (!running.size) return false;
    const homes = yield* deps.store.getHomesByBot();
    return [...homes.values()].some((home) => running.has(home.projectId));
  }).pipe(Effect.orDie);

  const flushPendingBans = Effect.gen(function* () {
    const memory = deps.store.memory;
    const raw = yield* memory.getSetting("pending_ban_activation");
    if (!raw || (yield* pendingBanProjects)) return;
    const sites = yield* decodeSites(raw);
    const home = yield* deps.store.getHome(MAIN_BOT_ID);
    if (!home?.homeThreadId) return;
    for (const ban of yield* memory.listBans()) {
      if (ban.action !== "open_url" || !sites.includes(ban.target)) continue;
      const message = banStateMessage("active", ban.target, ban.rule);
      yield* deps.postNotice({
        threadId: home.homeThreadId,
        clientRequestId: `bot:ban-active:${ban.id}`,
        text: message,
      });
    }
    yield* memory.setSetting("pending_ban_activation", null);
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Bot could not confirm ban activation", { cause }),
    ),
  );

  return { pendingBanProjects, flushPendingBans };
}
