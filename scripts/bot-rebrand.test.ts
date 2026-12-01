// @effect-diagnostics nodeBuiltinImport:off - Reads the real sources the release patches.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { applyRebrandEdit, BOT_REBRAND_COPIES, BOT_REBRAND_EDITS } from "./bot-rebrand.ts";

const repoRoot = NodePath.resolve(import.meta.dirname, "..");

function applyFileRebrand(relativePath: string): string {
  let source = NodeFS.readFileSync(NodePath.join(repoRoot, relativePath), "utf8");
  for (const edit of BOT_REBRAND_EDITS) {
    if (edit.file === relativePath) {
      source = applyRebrandEdit(source, edit);
    }
  }
  return source;
}

describe("bot-rebrand", () => {
  // Fails on the upstream sync that moves an anchor, instead of at release time.
  it.each(BOT_REBRAND_EDITS)("finds exactly one anchor in $file", (edit) => {
    const source = NodeFS.readFileSync(NodePath.join(repoRoot, edit.file), "utf8");
    expect(applyRebrandEdit(source, edit)).toContain(edit.to);
  });

  it.each(BOT_REBRAND_COPIES)("replaces existing asset $to", (copy) => {
    expect(NodeFS.existsSync(NodePath.join(repoRoot, copy.from))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(repoRoot, copy.to))).toBe(true);
  });

  it("gives Steward its own Windows install directory and updater cache name", () => {
    const patched = applyFileRebrand("scripts/build-desktop-artifact.ts");
    const stageNameMatch = patched.match(
      /const stagePackageJson: StagePackageJson = \{[\s\S]*?\bname:\s*"([^"]+)"/,
    );
    expect(stageNameMatch?.[1]).toBe("steward");
    expect(patched).toContain('const DESKTOP_APP_ID = "com.rengarlee.steward";');
    expect(patched).toContain('artifactName: "Steward-${version}-${arch}.${ext}",');
  });

  it("migrates legacy Steward installs out of \\t3code without removing T3 Code", () => {
    const patched = applyFileRebrand("apps/desktop/resources/installer.nsh");
    expect(patched).toContain("'Steward', 'Steward (Nightly)'");
    expect(patched).not.toContain("'T3 Code (Nightly)'");
    expect(patched).toContain("!macro customInit");
    expect(patched).toContain('StrCpy $0 $INSTDIR "" -7');
    expect(patched).toContain('${If} $0 == "\\t3code"');
    expect(patched).toContain(
      'ReadRegStr $2 HKCU "Software\\e9197887-efb3-55e0-985e-d6d3b5dd594a" InstallLocation',
    );
    expect(patched).toContain(
      'DeleteRegValue SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "UninstallString"',
    );
    expect(patched).toContain('StrCpy $INSTDIR "$1\\${APP_FILENAME}"');
  });

  it("rejects un-rebranded T3-Code installers when collecting Windows release assets", () => {
    const workflow = NodeFS.readFileSync(
      NodePath.join(repoRoot, ".github/workflows/bot-release-win.yml"),
      "utf8",
    );
    expect(workflow).toContain("release-publish/Steward-*.exe");
    expect(workflow).toContain("release-publish/T3-Code-*.exe");
  });

  it("refuses a missing or repeated anchor", () => {
    const edit = { file: "x.ts", from: "a", to: "b" };
    expect(() => applyRebrandEdit("c", edit)).toThrow("found 0");
    expect(() => applyRebrandEdit("a a", edit)).toThrow("found 2");
  });

  it("inserts the replacement literally", () => {
    expect(applyRebrandEdit("x", { file: "x.ts", from: "x", to: "$&-${a}" })).toBe("$&-${a}");
  });
});
