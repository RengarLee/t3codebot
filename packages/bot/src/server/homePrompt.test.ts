import { expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { claudeHomePromptHooks } from "./homePrompt.ts";

it.effect("gives every Home prompt the local clock and supplies resumed rules once", () =>
  Effect.gen(function* () {
    const clock = yield* Clock.Clock;
    const instructions = "Home rules";
    expect(claudeHomePromptHooks("", true, clock)).toEqual([]);

    for (const resume of [false, true]) {
      const start = Date.parse("2026-12-03T06:05:00Z");
      yield* TestClock.setTime(start);
      const hooks = claudeHomePromptHooks(instructions, resume, clock);

      for (const offset of [0, 60_000]) {
        yield* TestClock.setTime(start + offset);
        const results = yield* Effect.promise(() => Promise.all(hooks.map((hook) => hook())));
        const contexts = results.flatMap(
          (result) => result.hookSpecificOutput?.additionalContext ?? [],
        );
        expect(contexts.includes(instructions)).toBe(resume && offset === 0);

        const time = contexts.at(-1) ?? "";
        const stamp = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?[+-]\d{2}:\d{2}/.exec(
          time,
        )?.[0];
        expect(Date.parse(stamp ?? "")).toBe(start + offset);
        expect(time).toContain(Intl.DateTimeFormat().resolvedOptions().timeZone);
      }
    }
  }),
);
