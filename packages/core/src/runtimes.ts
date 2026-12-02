// Locating and checking the Python, Deno and Rust (evcxr) runtimes the kernels run on.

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
