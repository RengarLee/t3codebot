// @effect-diagnostics nodeBuiltinImport:off -- File versions are content hashes from node:crypto.
import * as NodeCrypto from "node:crypto";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import {
  BOT_FILE_COMMANDS,
  BotFileReadRequestSchema,
  BotFileSaveRequestSchema,
  type BotFile,
  type BotFilePath,
  type BotFileSaveRequest,
} from "../contracts.ts";
import { BotNotFoundError } from "./home.ts";
import { BotCreateIoError, listStateDirBots } from "./registry.ts";

const BOT_FILE_MAX_BYTES = 256 * 1024;

export class BotFileValidationError extends Schema.TaggedError<
  BotFileValidationError,
  { readonly brand: unique symbol }
>()("BotFileValidationError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

export class BotFileConflictError extends Schema.TaggedError<
  BotFileConflictError,
  { readonly brand: unique symbol }
>()("BotFileConflictError", {
  path: Schema.String,
}) {
  override get message(): string {
    return `${this.path} changed since you opened it.`;
  }
}

function fileVersion(content: string): string {
  return NodeCrypto.createHash("sha256").update(content).digest("hex");
}

const asBadBody = Effect.mapError(
  () => new BotFileValidationError({ detail: "The request body is not valid for this command." }),
);
const asIoError = Effect.mapError(
  (cause: unknown) => new BotCreateIoError({ detail: String(cause) }),
);

const botFolder = Effect.fn("bot.files.botFolder")(function* (stateDir: string, botId: string) {
  const { bots } = yield* listStateDirBots(stateDir);
  const bot = bots.find((candidate) => candidate.id === botId);
  if (bot === undefined) return yield* new BotNotFoundError({ botId });
  return bot.path;
});

const resolveFile = Effect.fn("bot.files.resolve")(function* (
  stateDir: string,
  botId: string,
  file: BotFilePath,
) {
  const path = yield* Path.Path;
  return path.join(yield* botFolder(stateDir, botId), file);
});

const readFile = Effect.fn("bot.files.read")(function* (
  stateDir: string,
  botId: string,
  filePath: BotFilePath,
) {
  const fs = yield* FileSystem.FileSystem;
  const target = yield* resolveFile(stateDir, botId, filePath);
  if (!(yield* fs.exists(target).pipe(asIoError))) {
    return { path: filePath, content: "", version: null } satisfies BotFile;
  }
  const content = yield* fs.readFileString(target).pipe(asIoError);
  return { path: filePath, content, version: fileVersion(content) } satisfies BotFile;
});

/** Writes only when the file still matches what the editor loaded, so no other write is lost. */
const saveFile = Effect.fn("bot.files.save")(function* (
  stateDir: string,
  request: BotFileSaveRequest,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (Buffer.byteLength(request.content, "utf8") > BOT_FILE_MAX_BYTES) {
    return yield* new BotFileValidationError({
      detail: `${request.path} must be at most ${BOT_FILE_MAX_BYTES / 1024} KB.`,
    });
  }
  const current = yield* readFile(stateDir, request.botId, request.path);
  if (current.version !== request.expectedVersion) {
    return yield* new BotFileConflictError({ path: request.path });
  }
  const target = yield* resolveFile(stateDir, request.botId, request.path);
  yield* fs.makeDirectory(path.dirname(target), { recursive: true }).pipe(asIoError);
  yield* fs.writeFileString(target, request.content).pipe(asIoError);
  return {
    path: request.path,
    content: request.content,
    version: fileVersion(request.content),
  } satisfies BotFile;
});

const decodeReadRequest = Schema.decodeUnknownEffect(BotFileReadRequestSchema);
const decodeSaveRequest = Schema.decodeUnknownEffect(BotFileSaveRequestSchema);

/** `onChanged` runs after a save, so `AGENTS.md` picks up new custom instructions. */
export const makeBotFileService = Effect.fn("bot.files.make")(function* <E = never, R = never>(
  stateDir: string,
  onChanged: Effect.Effect<void, E, R> = Effect.void,
) {
  const lock = yield* Semaphore.make(1);
  const command = Effect.fn("bot.files.command")(function* (command: string, body: unknown) {
    switch (command) {
      case BOT_FILE_COMMANDS.read: {
        const request = yield* decodeReadRequest(body).pipe(asBadBody);
        return { file: yield* readFile(stateDir, request.botId, request.path) };
      }
      case BOT_FILE_COMMANDS.save: {
        const request = yield* decodeSaveRequest(body).pipe(asBadBody);
        const file = yield* saveFile(stateDir, request);
        yield* onChanged;
        return { file };
      }
      default:
        return yield* new BotFileValidationError({ detail: `Unknown file command: ${command}` });
    }
  });
  return {
    command: (name: string, body: unknown) => lock.withPermits(1)(command(name, body)),
  };
});

export type BotFileService = Effect.Success<ReturnType<typeof makeBotFileService>>;

/** One command on a fresh service, for callers that run a single command. */
export const runBotFileCommand = Effect.fn("bot.files.runCommand")(function* (
  stateDir: string,
  command: string,
  body: unknown,
) {
  const service = yield* makeBotFileService(stateDir);
  return yield* service.command(command, body);
});
