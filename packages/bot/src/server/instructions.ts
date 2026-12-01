import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import type { BotStoreShape } from "./db.ts";
import type { BotHostOrchestrationShape } from "./host.ts";
import { listStateDirBots } from "./registry.ts";
import { botProjectFolders } from "./workingFolders.ts";

export interface BotInstructionsDeps {
  readonly stateDir: string;
  readonly orchestration?: BotHostOrchestrationShape | undefined;
}

/**
 * Grants every bot's project the two skill folders. The main bot's instructions are rewritten by
 * `ensureMainBotInStateDir`. One failing bot never blocks the rest.
 */
export const refreshBotsForSkills = Effect.fn("bot.instructions.refreshForSkills")(function* (
  deps: BotInstructionsDeps & { readonly store: BotStoreShape },
) {
  const path = yield* Path.Path;
  const homes = yield* deps.store.getHomesByBot();
  const { bots } = yield* listStateDirBots(deps.stateDir, homes);
  const { orchestration } = deps;
  for (const bot of bots) {
    if (orchestration === undefined || bot.projectId === null) continue;
    yield* orchestration
      .syncProjectFolders({
        projectId: bot.projectId,
        folders: botProjectFolders(path, bot, bot.workingFolders),
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("bot skills folder grant failed", { botId: bot.id, cause }),
        ),
      );
  }
});
