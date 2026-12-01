#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - Standalone CI step that patches a release checkout.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export interface RebrandEdit {
  readonly file: string;
  readonly from: string;
  readonly to: string;
}

export interface RebrandCopy {
  readonly from: string;
  readonly to: string;
}

// Release builds ship as Steward, an unofficial fork, beside the official T3 Code (TRADEMARK.md).
// The source stays upstream's so nightly syncs never conflict; CI applies these to its checkout.
export const BOT_REBRAND_EDITS: ReadonlyArray<RebrandEdit> = [
  {
    file: "scripts/build-desktop-artifact.ts",
    from: 'const DESKTOP_APP_ID = "com.t3tools.t3code";',
    to: 'const DESKTOP_APP_ID = "com.rengarlee.steward";',
  },
  {
    file: "scripts/build-desktop-artifact.ts",
    from: '? "T3 Code (Nightly)"\n    : (desktopPackageJson.productName ?? "T3 Code");',
    to: '? "Steward (Nightly)"\n    : "Steward";',
  },
  {
    file: "scripts/build-desktop-artifact.ts",
    from: 'artifactName: "T3-Code-${version}-${arch}.${ext}",',
    to: 'artifactName: "Steward-${version}-${arch}.${ext}",',
  },
  {
    // electron-builder derives the one-click install dir (%LOCALAPPDATA%\Programs\<name>),
    // APP_PACKAGE_NAME, and updater cache (%LOCALAPPDATA%\<name>-updater) from the staged name.
    file: "scripts/build-desktop-artifact.ts",
    from: '    name: "t3code",',
    to: '    name: "steward",',
  },
  {
    file: "apps/desktop/resources/installer.nsh",
    from: "'T3 Code (Alpha)', 'T3 Code (Beta)', 'T3 Code (Nightly)'",
    to: "'Steward', 'Steward (Nightly)'",
  },
  {
    file: "apps/desktop/resources/installer.nsh",
    from: '      ${If} $1 == "T3 Code (Alpha)"\n      ${OrIf} $1 == "T3 Code (Beta)"\n      ${OrIf} $1 == "T3 Code (Nightly)"',
    to: '      ${If} $1 == "Steward"\n      ${OrIf} $1 == "Steward (Nightly)"',
  },
  {
    // Earlier Steward builds installed into \t3code; move them to \steward without invoking the
    // old uninstaller's RMDir /r when official T3 Code (GUID e9197887-...) shares that directory.
    file: "apps/desktop/resources/installer.nsh",
    from: '      WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"\n    ${EndIf}\n  !endif\n!macroend',
    to: [
      '      WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"',
      "    ${EndIf}",
      "  !endif",
      "!macroend",
      "",
      "!macro customInit",
      "  Push $0",
      "  Push $1",
      "  Push $2",
      '  StrCpy $0 $INSTDIR "" -7',
      '  ${If} $0 == "\\t3code"',
      "    StrCpy $1 $INSTDIR -7",
      '    ReadRegStr $2 HKCU "Software\\e9197887-efb3-55e0-985e-d6d3b5dd594a" InstallLocation',
      "    ${If} $2 == $INSTDIR",
      '    ${OrIf} ${FileExists} "$INSTDIR\\T3 Code (Nightly).exe"',
      '    ${OrIf} ${FileExists} "$INSTDIR\\T3 Code (Beta).exe"',
      '    ${OrIf} ${FileExists} "$INSTDIR\\T3 Code (Alpha).exe"',
      '    ${OrIf} ${FileExists} "$INSTDIR\\T3 Code.exe"',
      '      Delete "$INSTDIR\\Steward.exe"',
      '      Delete "$INSTDIR\\Steward (Nightly).exe"',
      '      Delete "$INSTDIR\\Uninstall Steward.exe"',
      '      Delete "$INSTDIR\\Uninstall Steward (Nightly).exe"',
      '      DeleteRegValue SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "UninstallString"',
      '      DeleteRegValue SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "QuietUninstallString"',
      "    ${EndIf}",
      "    ClearErrors",
      '    StrCpy $INSTDIR "$1\\${APP_FILENAME}"',
      "  ${EndIf}",
      "  Pop $2",
      "  Pop $1",
      "  Pop $0",
      "!macroend",
    ].join("\n"),
  },
  {
    // Must match appId: the installer stamps APP_ID onto the Start menu shortcut.
    file: "apps/desktop/src/app/DesktopEnvironment.ts",
    from: 'isDevelopment ? "com.t3tools.t3code.dev" : "com.t3tools.t3code",',
    to: 'isDevelopment ? "com.rengarlee.steward.dev" : "com.rengarlee.steward",',
  },
  {
    // A separate Electron profile keeps the single-instance lock apart. Seeding its Local State
    // from T3 Code's shares the safeStorage key, so both apps can read the shared ~/.t3 catalog.
    file: "apps/desktop/src/app/DesktopUserData.ts",
    from: ': { current: "t3code-v2", legacy: "T3 Code (Alpha)" };',
    to: ': { current: "steward", legacy: "t3code-v2" };',
  },
  {
    file: "apps/desktop/src/app/DesktopEnvironment.ts",
    from: 'const APP_BASE_NAME = "T3 Code";',
    to: 'const APP_BASE_NAME = "Steward";',
  },
  {
    file: "apps/web/src/branding.ts",
    from: 'injectedDesktopAppBranding?.baseName ?? "T3 Code";',
    to: 'injectedDesktopAppBranding?.baseName ?? "Steward";',
  },
  {
    file: "apps/web/vite.config.ts",
    from: 'formatAppDisplayName({ baseName: "T3 Code", stageLabel });',
    to: 'formatAppDisplayName({ baseName: "Steward", stageLabel });',
  },
  {
    file: "apps/web/index.html",
    from: 'aria-label="T3 Code splash screen"',
    to: 'aria-label="Steward splash screen"',
  },
  {
    file: "apps/web/index.html",
    from: 'alt="T3 Code"',
    to: 'alt="Steward"',
  },
  {
    file: "apps/web/src/components/sidebar/SidebarChrome.tsx",
    from: '<T3Wordmark aria-label="T3" ',
    to: "<T3Wordmark aria-hidden ",
  },
  {
    file: "apps/web/src/components/sidebar/SidebarChrome.tsx",
    from: '{"Code"}',
    to: '{"Steward"}',
  },
  {
    file: "apps/web/src/components/ui/standalone-page.tsx",
    from: '<span className="text-lg font-medium tracking-tight">Code</span>',
    to: '<span className="text-lg font-medium tracking-tight">Steward</span>',
  },
  {
    // Usage analytics would otherwise report to T3's PostHog project.
    file: "apps/server/src/telemetry/AnalyticsService.ts",
    from: "const enabledAtStartup = Option.getOrElse(telemetryConfig.enabled, () => enabledByDefault);",
    to: "const enabledAtStartup = false;",
  },
];

const BRAND_DIR = "packages/bot/brand";
const brandCopies = (source: string, targets: ReadonlyArray<string>): ReadonlyArray<RebrandCopy> =>
  targets.map((to) => ({ from: `${BRAND_DIR}/${source}`, to }));

// Paths from scripts/lib/brand-assets.ts that Windows and web release builds read.
export const BOT_REBRAND_COPIES: ReadonlyArray<RebrandCopy> = [
  ...brandCopies("steward-windows.ico", [
    "assets/prod/t3-black-windows.ico",
    "assets/nightly/nightly-windows.ico",
  ]),
  ...brandCopies("steward-1024.png", [
    "assets/prod/black-macos-1024.png",
    "assets/prod/black-universal-1024.png",
    "assets/nightly/nightly-macos-1024.png",
    "assets/nightly/nightly-universal-1024.png",
  ]),
  ...brandCopies("steward-web-favicon.ico", [
    "assets/prod/t3-black-web-favicon.ico",
    "assets/nightly/nightly-web-favicon.ico",
  ]),
  ...brandCopies("steward-web-favicon-16x16.png", [
    "assets/prod/t3-black-web-favicon-16x16.png",
    "assets/nightly/nightly-web-favicon-16x16.png",
  ]),
  ...brandCopies("steward-web-favicon-32x32.png", [
    "assets/prod/t3-black-web-favicon-32x32.png",
    "assets/nightly/nightly-web-favicon-32x32.png",
  ]),
  ...brandCopies("steward-web-apple-touch-180.png", [
    "assets/prod/t3-black-web-apple-touch-180.png",
    "assets/nightly/nightly-web-apple-touch-180.png",
  ]),
  ...brandCopies("steward-web-icon-192x192.png", [
    "assets/prod/t3-black-web-icon-192x192.png",
    "assets/nightly/nightly-web-icon-192x192.png",
  ]),
  ...brandCopies("steward-web-icon-512x512.png", [
    "assets/prod/t3-black-web-icon-512x512.png",
    "assets/nightly/nightly-web-icon-512x512.png",
  ]),
  ...brandCopies("steward.svg", ["assets/prod/logo.svg"]),
  // Same export, drawing the Steward "S" in place of the T3 wordmark.
  ...brandCopies("T3Wordmark.tsx.txt", ["apps/web/src/components/T3Wordmark.tsx"]),
];

export function applyRebrandEdit(source: string, edit: RebrandEdit): string {
  const count = source.split(edit.from).length - 1;
  if (count !== 1) {
    throw new Error(
      `bot-rebrand: expected exactly one match in ${edit.file}, found ${count}: ${JSON.stringify(edit.from)}`,
    );
  }
  return source.replace(edit.from, () => edit.to);
}

export function applyRebrand(
  rootDir: string,
  edits: ReadonlyArray<RebrandEdit>,
  copies: ReadonlyArray<RebrandCopy>,
): void {
  const patched = new Map<string, string>();
  for (const edit of edits) {
    const filePath = NodePath.join(rootDir, edit.file);
    const source = patched.get(filePath) ?? NodeFS.readFileSync(filePath, "utf8");
    patched.set(filePath, applyRebrandEdit(source, edit));
  }
  for (const copy of copies) {
    // A missing target means upstream moved its brand assets; overwriting nothing would ship T3's.
    if (!NodeFS.existsSync(NodePath.join(rootDir, copy.to))) {
      throw new Error(`bot-rebrand: brand asset target ${copy.to} no longer exists`);
    }
  }
  for (const [filePath, source] of patched) {
    NodeFS.writeFileSync(filePath, source);
  }
  for (const copy of copies) {
    NodeFS.copyFileSync(NodePath.join(rootDir, copy.from), NodePath.join(rootDir, copy.to));
  }
}

if (import.meta.main) {
  const rootDir = NodePath.resolve(import.meta.dirname, "..");
  applyRebrand(rootDir, BOT_REBRAND_EDITS, BOT_REBRAND_COPIES);
  console.log(
    `bot-rebrand: applied ${BOT_REBRAND_EDITS.length} edits and ${BOT_REBRAND_COPIES.length} brand assets`,
  );
}
