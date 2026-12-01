// "Polyglot Tutor: Set Up Runtimes": checks Python and Deno, and installs the
// missing ones into the extension's storage after the user confirms each download.
// It also reports the optional Rust kernel (evcxr), which it doesn't install:
// that needs rustup and a cargo build of several minutes. For the optional Go
// kernel it builds GoNB, goimports and gopls with `go install` when Go is
// installed (about a minute); Go itself it only locates, and says where to get it.

import * as vscode from "vscode";
import {
  EVCXR_INSTALL_HELP,
  GONB_INSTALL_COMMANDS,
  GONB_INSTALL_HELP,
  GO_MIN_VERSION,
  checkDeno,
  checkEvcxr,
  checkGonb,
  checkPython,
  findGoBin,
  versionAtLeast,
  type EvcxrCheck,
  type GonbCheck,
  type PythonCheck,
} from "@polyglot-tutor/core";
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { SECTION } from "./config.ts";
import { DENO_VERSION, PYTHON_PACKAGES, PYTHON_VERSION, installDeno, installGonb, installPython, managedGoBin, type InstallContext } from "./installers.ts";
import { managedPaths, resolveRuntimes } from "./runtimeHost.ts";

export interface RuntimeStatus {
  python: { path?: string; source: string; check: PythonCheck | null };
  deno: { path?: string; source: string; version: string | null };
  rust: { path?: string; source: string; check: EvcxrCheck | null };
  go: { path?: string; source: string; check: GonbCheck | null; goBin?: string; goVersion?: string };
}

/** `go env GOVERSION` ("go1.24.7"), or undefined when Go doesn't run. */
async function goVersion(goBin: string | undefined): Promise<string | undefined> {
  if (!goBin) return undefined;
  try {
    const { stdout } = await promisify(execFile)(path.join(goBin, process.platform === "win32" ? "go.exe" : "go"), ["env", "GOVERSION"], { timeout: 30_000, windowsHide: true });
    return stdout.trim();
  } catch {
    return undefined;
  }
}

/** What Python and Deno would be used now (re-resolved: an install may have just finished). */
export async function runtimeStatus(storage: vscode.Uri): Promise<RuntimeStatus> {
  const r = resolveRuntimes(storage);
  const goBin = findGoBin();
  return {
    python: { path: r.python, source: r.pythonSource, check: r.python ? await checkPython(r.python) : null },
    deno: { path: r.deno, source: r.denoSource, version: r.deno ? await checkDeno(r.deno) : null },
    rust: { path: r.evcxr, source: r.evcxrSource, check: r.evcxr ? await checkEvcxr(r.evcxr) : null },
    go: { path: r.gonb, source: r.gonbSource, check: r.gonb ? await checkGonb(r.gonb) : null, goBin, goVersion: await goVersion(goBin) },
  };
}

async function confirm(message: string, detail: string, action: string): Promise<boolean> {
  return (await vscode.window.showInformationMessage(message, { modal: true, detail }, action)) === action;
}

/** A misconfigured explicit setting wins over the managed install, so offer to clear it. */
async function clearBrokenSetting(key: "pythonPath" | "denoPath" | "gonbPath", value: string, problem: string): Promise<boolean> {
  const choice = await vscode.window.showWarningMessage(
    `polyglotTutor.${key} is set to ${value}, but ${problem}.`,
    { modal: true, detail: "Clear the setting to let Polyglot Tutor install and use its own copy, or fix the setting yourself." },
    "Clear Setting and Install",
  );
  if (choice !== "Clear Setting and Install") return false;
  for (const target of [vscode.ConfigurationTarget.Global, vscode.ConfigurationTarget.Workspace, vscode.ConfigurationTarget.WorkspaceFolder]) {
    await vscode.workspace.getConfiguration(SECTION).update(key, undefined, target).then(undefined, () => {});
  }
  return true;
}

export async function setupRuntimes(context: vscode.ExtensionContext, log: vscode.LogOutputChannel, onChanged: () => Promise<void>): Promise<void> {
  const storage = context.globalStorageUri;
  const root = managedPaths(storage).root;
  let status = await runtimeStatus(storage);
  let changed = false;

  const install = (title: string, work: (ctx: InstallContext) => Promise<string>) =>
    vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: true }, async (progress, token) => {
      const abort = new AbortController();
      token.onCancellationRequested(() => abort.abort());
      log.show(true);
      const result = await work({ root, log: (l) => log.info(l), progress: (message) => progress.report({ message }), signal: abort.signal });
      changed = true;
      return result;
    });

  try {
    // ---- Python ----
    const py = status.python;
    if (!py.check?.ok) {
      const problem = py.check ? (py.check.error ?? `it lacks ${py.check.missing.join(", ")}`) : "";
      const proceed =
        py.source === "setting"
          ? await clearBrokenSetting("pythonPath", py.path!, problem)
          : await confirm(
              "Install Python for Polyglot Tutor?",
              `Python and SQL cells need Python ${PYTHON_VERSION} with Jupyter, pandas, DuckDB and Delta Lake.\n\nThis downloads uv (if not installed) from github.com/astral-sh/uv, Python ${PYTHON_VERSION} via uv, and these packages from PyPI (about 300 MB):\n${PYTHON_PACKAGES.join(", ")}\n\nEverything goes into ${root} and doesn't change your other Python installations.`,
              "Install Python",
            );
      if (proceed) await install("Polyglot Tutor: installing Python", installPython);
    }

    // ---- Deno ----
    status = changed ? await runtimeStatus(storage) : status;
    const deno = status.deno;
    if (!deno.version) {
      const proceed =
        deno.source === "setting"
          ? await clearBrokenSetting("denoPath", deno.path!, "it doesn't run")
          : await confirm(
              "Install Deno for Polyglot Tutor?",
              `TypeScript cells run on Deno. This downloads Deno ${DENO_VERSION} (about 45 MB) from github.com/denoland/deno, checks its SHA-256, and puts it in ${root}.`,
              "Install Deno",
            );
      if (proceed) await install("Polyglot Tutor: installing Deno", installDeno);
    }

    // ---- Go (optional): GoNB and its tools, built with the user's Go ----
    status = changed ? await runtimeStatus(storage) : status;
    const go = status.go;
    const goNumber = /^go(\d+(?:\.\d+)*)/.exec(go.goVersion ?? "")?.[1];
    const goUsable = !!go.goBin && !!go.goVersion && (!goNumber || versionAtLeast(goNumber, GO_MIN_VERSION));
    if (!go.check?.ok && goUsable) {
      const proceed =
        go.source === "setting"
          ? await clearBrokenSetting("gonbPath", go.path!, go.check?.error ?? "it doesn't run")
          : await confirm(
              "Build GoNB for Go cells?",
              `Go cells (optional) run on GoNB. Polyglot Tutor found ${go.goVersion} and can build GoNB and the tools it uses with it (about a minute; the modules come from proxy.golang.org):\n${GONB_INSTALL_COMMANDS.join("\n")}\n\nThe programs go into ${managedGoBin(root)}.`,
              "Build GoNB",
            );
      if (proceed) await install("Polyglot Tutor: building GoNB", (ctx) => installGonb(ctx, go.goBin!));
    }
  } catch (e) {
    const message = (e as Error).name === "AbortError" ? "Setup cancelled." : `Setup failed: ${(e as Error).message}`;
    log.error(message);
    void vscode.window.showErrorMessage(`Polyglot Tutor: ${message}`, "Show Log").then((c) => c && log.show());
  }

  if (changed) await onChanged();
  status = await runtimeStatus(storage);
  const pyLine = status.python.check?.ok ? `Python ${status.python.check.version} ✓` : "Python ✗";
  const denoLine = status.deno.version ? `Deno ${status.deno.version} ✓` : "Deno ✗";
  // Rust is optional and never installed here, so it doesn't count against "ready".
  const rust = status.rust.check;
  const rustLine = rust?.ok ? `Rust ✓` : "Rust (optional) ✗";
  if (!rust?.ok) log.info(`Rust cells: ${rust?.error ?? "evcxr_jupyter not found"}. ${EVCXR_INSTALL_HELP}`);
  // Go is optional too: GoNB is built here only when Go is installed, so say what's missing.
  const goLine = goSummary(status.go);
  if (!status.go.check?.ok) log.info(`Go cells: ${goLine.detail}`);
  const ready = status.python.check?.ok && status.deno.version;
  const choice = await vscode.window.showInformationMessage(
    `Polyglot Tutor runtimes: ${pyLine} · ${denoLine} · ${rustLine} · ${goLine.short}${ready ? "" : " (run setup again to install what's missing)"}`,
    ...(ready ? ["Open Welcome Tour"] : ["Show Log"]),
  );
  if (choice === "Open Welcome Tour") await vscode.commands.executeCommand("polyglotTutor.openWelcome");
  if (choice === "Show Log") log.show();
}

/** The Go part of Set Up Runtimes' summary, and what to do about it (for the log). */
export function goSummary(go: RuntimeStatus["go"]): { short: string; detail: string } {
  if (go.check?.ok) return { short: "Go ✓", detail: `${go.check.go}, GoNB ${go.check.gonb}` };
  if (!go.goBin || !go.goVersion)
    return {
      short: "Go (optional) ✗ install Go first",
      detail: `Go isn't installed (or doesn't run). Install Go ${GO_MIN_VERSION} or later from https://go.dev/dl, then run Set Up Runtimes again: it builds GoNB with it.`,
    };
  const n = /^go(\d+(?:\.\d+)*)/.exec(go.goVersion)?.[1];
  if (n && !versionAtLeast(n, GO_MIN_VERSION))
    return { short: `Go (optional) ✗ ${go.goVersion} is too old`, detail: `GoNB needs Go ${GO_MIN_VERSION} or later; ${go.goVersion} is installed. Update it from https://go.dev/dl, then run Set Up Runtimes again.` };
  return { short: "Go (optional) ✗", detail: `${go.check?.error ?? "GoNB isn't installed"}. ${GONB_INSTALL_HELP}` };
}
