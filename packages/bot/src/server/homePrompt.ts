import type * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";

export const claudeHomeTimeContext = (now: DateTime.Zoned) =>
  `Current local time: ${DateTime.formatIsoOffset(now)} (${DateTime.zoneToString(now.zone)}).`;

export function claudeHomePromptHooks(
  instructions: string | undefined,
  resume: boolean,
  clock: Clock.Clock | undefined,
) {
  if (!instructions) return [];

  let resumeInstructions = resume ? instructions : undefined;
  const resumeHook = resume
    ? async () => {
        if (resumeInstructions === undefined) return {};
        const additionalContext = resumeInstructions;
        resumeInstructions = undefined;
        return {
          hookSpecificOutput: { hookEventName: "UserPromptSubmit" as const, additionalContext },
        };
      }
    : undefined;
  const clockHook = clock
    ? async () => ({
        hookSpecificOutput: {
          hookEventName: "UserPromptSubmit" as const,
          additionalContext: claudeHomeTimeContext(
            DateTime.makeZonedUnsafe(clock.currentTimeMillisUnsafe(), {
              timeZone: DateTime.zoneMakeLocal(),
            }),
          ),
        },
      })
    : undefined;
  return [resumeHook, clockHook].filter((hook) => hook !== undefined);
}
