import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

/** The user's own `INSTRUCTIONS.md` (persona and tone); "" when missing. */
export const readCustomInstructions = Effect.fn("bot.readCustomInstructions")(function* (
  folder: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.readFileString(path.join(folder, "INSTRUCTIONS.md")).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(""),
    ),
  );
});
