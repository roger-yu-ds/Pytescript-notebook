// Locating and checking the Python, Deno, Rust (evcxr) and Go (GoNB) runtimes the kernels run on.

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const isWindows = process.platform === "win32";

/** The Python executable inside a virtual environment. */
export const venvPython = (venv: string) => (isWindows ? path.join(venv, "Scripts", "python.exe") : path.join(venv, "bin", "python"));

/** Deno's default install location (the official install script). */
export const defaultDeno = () => path.join(os.homedir(), ".deno", "bin", isWindows ? "deno.exe" : "deno");

/** Python packages the kernels need (import names). */
export const REQUIRED_PYTHON_MODULES = ["jupyter_server", "ipykernel", "pandas", "duckdb", "pyarrow", "deltalake"] as const;

export interface PythonCheck {
  ok: boolean;
  version?: string;
  missing: string[];
  error?: string;
}

/** Can this Python run our kernels? Reports which modules are missing. */
export async function checkPython(python: string): Promise<PythonCheck> {
  if (!existsSync(python)) return { ok: false, missing: [...REQUIRED_PYTHON_MODULES], error: `${python} does not exist` };
  const probe = `import importlib.util, json, sys
print(json.dumps({"version": sys.version.split()[0], "missing": [m for m in ${JSON.stringify(REQUIRED_PYTHON_MODULES)} if importlib.util.find_spec(m) is None]}))`;
  try {
    const { stdout } = await run(python, ["-c", probe], { timeout: 30_000, windowsHide: true });
    const r = JSON.parse(stdout.trim().split("\n").pop()!) as { version: string; missing: string[] };
    return { ok: r.missing.length === 0, version: r.version, missing: r.missing };
  } catch (e) {
    return { ok: false, missing: [...REQUIRED_PYTHON_MODULES], error: (e as Error).message };
  }
}

/** Deno's version, or null if it can't run. */
export async function checkDeno(deno: string): Promise<string | null> {
  try {
    const { stdout } = await run(deno, ["--version"], { timeout: 30_000, windowsHide: true });
    return /deno (\S+)/.exec(stdout)?.[1] ?? null;
  } catch {
    return null;
  }
}

/** Name of the kernel spec we write for Deno (kept apart from a global `deno jupyter --install`). */
export const DENO_KERNEL = "polyglot-tutor-deno";

/**
 * Write a Jupyter kernel spec for Deno into `<jupyterDir>/kernels/`, so the
 * server (with `jupyterDir` on JUPYTER_PATH) can start it without a global
 * `deno jupyter --install`.
 */
export function writeDenoKernelSpec(jupyterDir: string, deno: string): void {
  const dir = path.join(jupyterDir, "kernels", DENO_KERNEL);
  mkdirSync(dir, { recursive: true });
  const spec = { argv: [deno, "jupyter", "--kernel", "--conn", "{connection_file}"], display_name: "Deno (Polyglot Tutor)", language: "typescript" };
  writeFileSync(path.join(dir, "kernel.json"), JSON.stringify(spec, null, 2));
}

/**
 * Deno's runtime type declarations (`deno types`), with the lib references
 * stripped so they can be added to any TypeScript program.
 */
export async function denoTypes(deno: string): Promise<string> {
  const { stdout } = await run(deno, ["types"], { maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  return stdout.replace(/^\/\/\/ <reference (no-default-lib|lib)=.*$/gm, "");
}

/** Where `cargo install evcxr_jupyter` puts the Rust kernel (rustup's ~/.cargo/bin, or $CARGO_HOME/bin). */
export const defaultEvcxr = (env = process.env) =>
  path.join(env.CARGO_HOME || path.join(os.homedir(), ".cargo"), "bin", isWindows ? "evcxr_jupyter.exe" : "evcxr_jupyter");

/** The evcxr_jupyter release we test against and tell people to install. */
export const EVCXR_VERSION = "0.22.0";

/** How to get the Rust kernel, for error messages and docs. */
export const EVCXR_INSTALL_HELP = `Rust cells run on evcxr_jupyter. Install Rust from https://rustup.rs, then run \`cargo install evcxr_jupyter --locked --version ${EVCXR_VERSION}\` (it builds for a few minutes).`;

export interface EvcxrCheck {
  ok: boolean;
  /** `rustc --version`, from the toolchain evcxr compiles cells with. */
  rustc?: string;
  error?: string;
}

/**
 * Can this evcxr_jupyter run Rust cells? It has no --version flag, so `--help`
 * proves it starts; evcxr compiles every cell with cargo and rustc, so they
 * must run too (looked up next to evcxr first, as the kernel's PATH has them).
 */
export async function checkEvcxr(evcxr: string): Promise<EvcxrCheck> {
  try {
    const { stdout } = await run(evcxr, ["--help"], { timeout: 30_000, windowsHide: true });
    if (!/--install/.test(stdout)) return { ok: false, error: `${evcxr} doesn't look like evcxr_jupyter` };
  } catch (e) {
    return { ok: false, error: `${evcxr} doesn't run: ${(e as Error).message.split("\n")[0]}` };
  }
  const env = { ...process.env, PATH: prependPath([path.dirname(evcxr)]) };
  try {
    const { stdout } = await run("rustc", ["--version"], { timeout: 30_000, windowsHide: true, env });
    await run("cargo", ["--version"], { timeout: 30_000, windowsHide: true, env });
    return { ok: true, rustc: stdout.trim() };
  } catch (e) {
    return { ok: false, error: `evcxr is installed, but Rust's cargo and rustc don't run (install Rust from https://rustup.rs): ${(e as Error).message.split("\n")[0]}` };
  }
}

/** PATH with `dirs` in front (a Rust kernel needs cargo and rustc, which rustup puts next to evcxr_jupyter). */
export const prependPath = (dirs: string[], base = process.env.PATH) => [...dirs.filter((d) => path.isAbsolute(d)), base].filter(Boolean).join(path.delimiter);

/** Name of the kernel spec we write for evcxr (kept apart from a global `evcxr_jupyter --install`, which is "rust"). */
export const RUST_KERNEL = "polyglot-tutor-rust";

/**
 * Write a Jupyter kernel spec for evcxr_jupyter into `<jupyterDir>/kernels/`,
 * so no global `evcxr_jupyter --install` is needed. evcxr interrupts by message
 * (it kills the process running the cell, so the cell's variables are lost).
 */
export function writeEvcxrKernelSpec(jupyterDir: string, evcxr: string): void {
  const dir = path.join(jupyterDir, "kernels", RUST_KERNEL);
  mkdirSync(dir, { recursive: true });
  const spec = { argv: [evcxr, "--control_file", "{connection_file}"], display_name: "Rust (Polyglot Tutor)", language: "rust", interrupt_mode: "message" };
  writeFileSync(path.join(dir, "kernel.json"), JSON.stringify(spec, null, 2));
}

/** The GoNB release we test against and tell people to install, and the Go tools it runs (goimports and gopls, from golang.org/x/tools). */
export const GONB_VERSION = "0.11.5";
export const GOIMPORTS_VERSION = "0.40.0";
export const GOPLS_VERSION = "0.20.0";
/** The oldest Go that builds GoNB 0.11.5 (its go.mod) and gopls 0.20.0 without downloading a newer toolchain. */
export const GO_MIN_VERSION = "1.24.4";

/** The `go install` commands for GoNB and its tools, in order (each module needs its own command). */
export const GONB_INSTALL_COMMANDS = [
  `go install github.com/janpfeifer/gonb@v${GONB_VERSION}`,
  `go install golang.org/x/tools/cmd/goimports@v${GOIMPORTS_VERSION}`,
  `go install golang.org/x/tools/gopls@v${GOPLS_VERSION}`,
] as const;

/** How to get the Go kernel, for error messages and docs. */
export const GONB_INSTALL_HELP = `Go cells run on GoNB. Install Go ${GO_MIN_VERSION} or later from https://go.dev/dl, then run ${GONB_INSTALL_COMMANDS.map((c) => `\`${c}\``).join(", ")} (about a minute).`;

const exe = (name: string) => (isWindows ? `${name}.exe` : name);

/** Where `go install` puts GoNB: $GOBIN, else the first $GOPATH entry's bin, else ~/go/bin. */
export const defaultGonb = (env = process.env) =>
  path.join(env.GOBIN || path.join(env.GOPATH?.split(path.delimiter).find(Boolean) || path.join(os.homedir(), "go"), "bin"), exe("gonb"));

/** The first folder in `dirs` that has `name` (an executable) in it. */
const folderWith = (name: string, dirs: (string | undefined)[]) => dirs.find((d) => d && path.isAbsolute(d) && existsSync(path.join(d, exe(name))));

/**
 * The folder with the `go` command: $GOROOT/bin, PATH, then the official
 * installers' folders (/usr/local/go/bin, C:\Program Files\Go\bin) and
 * Homebrew's. GoNB runs `go build` for every cell, so the kernel's PATH needs it.
 */
export function findGoBin(env = process.env): string | undefined {
  return folderWith("go", [
    env.GOROOT && path.join(env.GOROOT, "bin"),
    ...(env.PATH ?? "").split(path.delimiter),
    ...(isWindows ? [path.join(env.ProgramFiles || "C:\\Program Files", "Go", "bin")] : ["/usr/local/go/bin", "/opt/homebrew/bin", "/usr/local/bin"]),
  ]);
}

export interface GonbCheck {
  ok: boolean;
  /** `go version`, e.g. "go1.24.7". */
  go?: string;
  /** The folder with `go` in it (put on the kernel's PATH). */
  goBin?: string;
  /** GoNB's version (`gonb -V`). */
  gonb?: string;
  /** gopls is optional (GoNB uses it for completions we don't ask for); goimports isn't. */
  gopls: boolean;
  error?: string;
}

/** "1.24.7" ≥ "1.24.4"? (Go versions are dotted numbers; a missing part is 0.) */
export const versionAtLeast = (v: string, min: string) => {
  const a = v.split(".").map(Number);
  const b = min.split(".").map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return true;
};

/**
 * Can this GoNB run Go cells? It must start (`gonb -V`), Go itself must run
 * and be new enough, and goimports must be next to GoNB or on PATH (GoNB adds
 * a cell's imports with it). gopls is reported but optional.
 */
export async function checkGonb(gonb: string, env = process.env): Promise<GonbCheck> {
  const goBin = findGoBin(env);
  const dirs = [path.dirname(gonb), goBin ?? ""];
  const runEnv = { ...env, PATH: prependPath(dirs, env.PATH) };
  let gonbVersion: string;
  try {
    const { stdout, stderr } = await run(gonb, ["-V"], { timeout: 30_000, windowsHide: true, env: runEnv });
    const m = /v?(\d+\.\d+\.\d+)/.exec(stdout + stderr);
    if (!m) return { ok: false, gopls: false, error: `${gonb} doesn't look like GoNB` };
    gonbVersion = m[1];
  } catch (e) {
    return { ok: false, gopls: false, error: `${gonb} doesn't run: ${(e as Error).message.split("\n")[0]}` };
  }
  const searchPath = [...dirs, ...(env.PATH ?? "").split(path.delimiter)];
  const gopls = !!folderWith("gopls", searchPath);
  const base = { gonb: gonbVersion, gopls, goBin };
  if (!goBin) return { ok: false, ...base, error: `GoNB is installed, but Go isn't (install Go ${GO_MIN_VERSION} or later from https://go.dev/dl).` };
  let go: string;
  try {
    const { stdout } = await run(path.join(goBin, exe("go")), ["env", "GOVERSION"], { timeout: 30_000, windowsHide: true, env: runEnv });
    go = stdout.trim();
  } catch (e) {
    return { ok: false, ...base, error: `Go doesn't run: ${(e as Error).message.split("\n")[0]}` };
  }
  // A development build ("devel ...") is assumed new enough.
  const number = /^go(\d+(?:\.\d+)*)/.exec(go)?.[1];
  if (number && !versionAtLeast(number, GO_MIN_VERSION)) return { ok: false, ...base, go, error: `GoNB needs Go ${GO_MIN_VERSION} or later; ${go} is installed (https://go.dev/dl).` };
  if (!folderWith("goimports", searchPath))
    return { ok: false, ...base, go, error: `GoNB needs goimports next to it or on PATH: run \`${GONB_INSTALL_COMMANDS[1]}\`.` };
  return { ok: true, ...base, go };
}

/** Name of the kernel spec we write for GoNB (kept apart from a global `gonb --install`, which is "gonb"). */
export const GO_KERNEL = "polyglot-tutor-go";

/**
 * Write a Jupyter kernel spec for GoNB into `<jupyterDir>/kernels/`, so no
 * global `gonb --install` is needed. `--raw_error` makes compile errors plain
 * text (GoNB's default is HTML, which the CLI and VS Code can't show as an
 * error). Its log (klog) keeps only warnings and errors on stderr, which the
 * Jupyter server's log collects; by default GoNB logs every cell it runs there.
 * GoNB interrupts by message: it stops the running cell's program.
 */
export function writeGonbKernelSpec(jupyterDir: string, gonb: string): void {
  const dir = path.join(jupyterDir, "kernels", GO_KERNEL);
  mkdirSync(dir, { recursive: true });
  const argv = [gonb, "--kernel", "{connection_file}", "--raw_error", "--logtostderr=false", "--stderrthreshold=WARNING", `--log_file=${os.devNull}`];
  const spec = { argv, display_name: "Go (Polyglot Tutor)", language: "go", interrupt_mode: "message" };
  writeFileSync(path.join(dir, "kernel.json"), JSON.stringify(spec, null, 2));
}
