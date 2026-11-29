// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/**
 * Runs one prompt through the already authenticated Codex CLI in a read-only, ephemeral session
 * and returns its final message. `CODEX_EVAL_CLI` points at codex.js where `codex` is not on PATH.
 */
export function runCodex(input: {
  readonly prompt: string;
  readonly model: string;
  readonly workspace: string;
  readonly outputSchema?: unknown;
}): string {
  const output = NodePath.join(input.workspace, "answer.json");
  NodeFS.rmSync(output, { force: true });
  const schemaArgs: Array<string> = [];
  if (input.outputSchema !== undefined) {
    const schemaPath = NodePath.join(input.workspace, "schema.json");
    NodeFS.writeFileSync(schemaPath, JSON.stringify(input.outputSchema));
    schemaArgs.push("--output-schema", schemaPath);
  }
  const args = [
    "exec",
    "--skip-git-repo-check",
    "--ephemeral",
    "--sandbox",
    "read-only",
    "--model",
    input.model,
    "-c",
    'model_reasoning_effort="low"',
    // The user's config may ask for the paid priority tier; evals stay on the standard one.
    "-c",
    'service_tier="default"',
    ...schemaArgs,
    "--output-last-message",
    output,
    "-",
  ];
  const options = {
    input: input.prompt,
    cwd: input.workspace,
    stdio: ["pipe", "ignore", "pipe"] as NodeChildProcess.StdioOptions,
    timeout: 180_000,
  };
  const cli = process.env.CODEX_EVAL_CLI;
  if (cli) NodeChildProcess.execFileSync(process.execPath, [cli, ...args], options);
  else NodeChildProcess.execFileSync("codex", args, options);
  return NodeFS.readFileSync(output, "utf8");
}
