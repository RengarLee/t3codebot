import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import { verifyHomeDirect } from "./homeDirectVerification.ts";
import {
  BotHostError,
  type BotHostHomeRoutingSource,
  type BotHostOrchestrationShape,
} from "./host.ts";

const source: BotHostHomeRoutingSource = {
  messageId: "original",
  text: "Hi! Translate this sentence.",
  hasAttachments: false,
  isDirectUser: true,
  senderThreadId: null,
  createdBy: "user",
  creationSource: "web",
  notification: null,
  scheduledTaskId: null,
  restartContinuationOfRunId: null,
  sourceMessageId: null,
};
const input = {
  source,
  draft: "Here is the translation.",
  runtime: { model: "home-model", cwd: "/bot/home", environment: { TEST_AUTH: "private-value" } },
};
const generate = () => vi.fn<NonNullable<BotHostOrchestrationShape["generateHomeVerification"]>>();

it.effect(
  "submits only the native user text, attachment indicator and unpublished draft as model input",
  () =>
    Effect.gen(function* () {
      const generateHomeVerification = generate().mockReturnValue(
        Effect.succeed('{"kind":"dispatch"}'),
      );
      const result = yield* verifyHomeDirect({ generateHomeVerification }, input);
      expect(result).toEqual({ kind: "dispatch" });
      expect(generateHomeVerification).toHaveBeenCalledTimes(1);
      const [request] = generateHomeVerification.mock.calls[0]!;
      expect(request.runtime).toBe(input.runtime);
      expect(JSON.parse(request.prompt)).toEqual({
        message: source.text,
        hasAttachments: false,
        draft: input.draft,
      });
      expect(request.instructions).not.toContain("private-value");
    }),
);

it.effect(
  "uses the verified permission question in the user's language when the draft contains the answer",
  () =>
    Effect.gen(function* () {
      const generateHomeVerification = generate().mockReturnValue(
        Effect.succeed(
          JSON.stringify({ kind: "reply", text: " Home 负责派单。可以开一个工作会话吗？ " }),
        ),
      );
      expect(
        yield* verifyHomeDirect(
          { generateHomeVerification },
          {
            ...input,
            source: { ...source, text: "不要派单，直接说 2+2 是多少。" },
            draft: "2+2=4。",
          },
        ),
      ).toEqual({ kind: "reply", text: "Home 负责派单。可以开一个工作会话吗？" });
    }),
);

it.effect.each([
  'Here is the decision: {"kind":"dispatch"}',
  '{"kind":"dispatch","text":"unverified answer"}',
  '{"kind":"reply","text":"  "}',
  '{"kind":"reply"}',
  '["dispatch"]',
])("fails closed on malformed verifier output %s", (raw) =>
  Effect.gen(function* () {
    const generateHomeVerification = generate().mockReturnValue(Effect.succeed(raw));
    expect(yield* verifyHomeDirect({ generateHomeVerification }, input)).toEqual({
      kind: "unresolved",
    });
    expect(generateHomeVerification).toHaveBeenCalledTimes(1);
  }),
);

it.effect("skips a source that isn't direct and never retries an unavailable verifier", () =>
  Effect.gen(function* () {
    const generateHomeVerification = generate().mockReturnValue(
      Effect.fail(new BotHostError({ operation: "verify", detail: "unavailable" })),
    );
    expect(
      yield* verifyHomeDirect(
        { generateHomeVerification },
        {
          ...input,
          source: { ...source, isDirectUser: false },
        },
      ),
    ).toEqual({ kind: "unresolved" });
    expect(generateHomeVerification).not.toHaveBeenCalled();
    expect(yield* verifyHomeDirect(undefined, input)).toEqual({ kind: "unresolved" });
    expect(yield* verifyHomeDirect({ generateHomeVerification }, input)).toEqual({
      kind: "unresolved",
    });
    expect(generateHomeVerification).toHaveBeenCalledTimes(1);
  }),
);
