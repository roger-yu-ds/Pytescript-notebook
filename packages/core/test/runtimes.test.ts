// Locating and checking runtimes; the Rust (evcxr) and Go (GoNB) parts run the real kernels when they are installed.

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import {
  EVCXR_VERSION,
  GONB_INSTALL_COMMANDS,
  GONB_INSTALL_HELP,
  GONB_VERSION,
  GO_KERNEL,
  GO_MIN_VERSION,
  RUST_KERNEL,
  checkEvcxr,
  checkGonb,
  defaultEvcxr,
  defaultGonb,
  findGoBin,
  prependPath,
  versionAtLeast,
  writeDenoKernelSpec,
  writeEvcxrKernelSpec,
  writeGonbKernelSpec,
} from "../src/runtimes.ts";
import { findGonbForTests } from "./go-env.ts";
import { findEvcxrForTests } from "./rust-env.ts";

const tmp = mkdtempSync(path.join(os.tmpdir(), "polyglot-runtimes-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
const evcxr = await findEvcxrForTests();

test("the evcxr kernel spec is ours (polyglot-tutor-rust), runs evcxr on the connection file and interrupts by message", () => {
  writeEvcxrKernelSpec(tmp, "/opt/cargo/bin/evcxr_jupyter");
  const spec = JSON.parse(readFileSync(path.join(tmp, "kernels", RUST_KERNEL, "kernel.json"), "utf8"));
  assert.equal(RUST_KERNEL, "polyglot-tutor-rust");
  assert.deepEqual(spec, {
    argv: ["/opt/cargo/bin/evcxr_jupyter", "--control_file", "{connection_file}"],
    display_name: "Rust (Polyglot Tutor)",
    language: "rust",
    interrupt_mode: "message",
  });
  writeDenoKernelSpec(tmp, "/x/deno");
  assert.equal(JSON.parse(readFileSync(path.join(tmp, "kernels", "polyglot-tutor-deno", "kernel.json"), "utf8")).language, "typescript", "both specs side by side");
});

test("evcxr's default location is cargo's bin dir ($CARGO_HOME/bin, else ~/.cargo/bin)", () => {
  const exe = process.platform === "win32" ? "evcxr_jupyter.exe" : "evcxr_jupyter";
  assert.equal(defaultEvcxr({}), path.join(os.homedir(), ".cargo", "bin", exe));
  assert.equal(defaultEvcxr({ CARGO_HOME: "/c" }), path.join("/c", "bin", exe));
  assert.equal(EVCXR_VERSION, "0.22.0");
});

test("prependPath puts absolute folders first and drops relative ones", () => {
  assert.equal(prependPath(["/a/bin", "."], "/usr/bin"), ["/a/bin", "/usr/bin"].join(path.delimiter));
  assert.equal(prependPath([], ""), "");
});

test("checkEvcxr says why evcxr can't run: missing, or not evcxr", async () => {
  const missing = await checkEvcxr(path.join(tmp, "nope", "evcxr_jupyter"));
  assert.equal(missing.ok, false);
  assert.match(missing.error!, /doesn't run/);
  if (process.platform !== "win32") {
    const fake = path.join(tmp, "fake-evcxr");
    writeFileSync(fake, "#!/bin/sh\necho hello\n");
    chmodSync(fake, 0o755);
    const r = await checkEvcxr(fake);
    assert.equal(r.ok, false);
    assert.match(r.error!, /doesn't look like evcxr_jupyter/);
  }
});

test("checkEvcxr accepts the real evcxr_jupyter and reports the rustc it compiles with", { skip: evcxr ? false : "evcxr_jupyter isn't installed (cargo install evcxr_jupyter --locked --version 0.22.0, or set POLYGLOT_EVCXR)" }, async () => {
  const r = await checkEvcxr(evcxr!);
  assert.equal(r.ok, true, r.error ?? "");
  assert.match(r.rustc!, /^rustc \d+\.\d+/);
});

const gonb = await findGonbForTests();
const win = process.platform === "win32";

test("the GoNB kernel spec is ours (polyglot-tutor-go): text errors, a quiet log, interrupt by message", () => {
  writeGonbKernelSpec(tmp, "/opt/go/bin/gonb");
  const spec = JSON.parse(readFileSync(path.join(tmp, "kernels", GO_KERNEL, "kernel.json"), "utf8"));
  assert.equal(GO_KERNEL, "polyglot-tutor-go");
  assert.deepEqual(spec, {
    argv: ["/opt/go/bin/gonb", "--kernel", "{connection_file}", "--raw_error", "--logtostderr=false", "--stderrthreshold=WARNING", `--log_file=${os.devNull}`],
    display_name: "Go (Polyglot Tutor)",
    language: "go",
    interrupt_mode: "message",
  });
});

test("GoNB's default location is go install's ($GOBIN, else the first $GOPATH's bin, else ~/go/bin)", () => {
  const exe = win ? "gonb.exe" : "gonb";
  assert.equal(defaultGonb({}), path.join(os.homedir(), "go", "bin", exe));
  assert.equal(defaultGonb({ GOPATH: ["/p1", "/p2"].join(path.delimiter) }), path.join("/p1", "bin", exe));
  assert.equal(defaultGonb({ GOBIN: "/gb", GOPATH: "/p1" }), path.join("/gb", exe));
  assert.equal(GONB_VERSION, "0.11.5");
  assert.deepEqual(GONB_INSTALL_COMMANDS, [
    "go install github.com/janpfeifer/gonb@v0.11.5",
    "go install golang.org/x/tools/cmd/goimports@v0.40.0",
    "go install golang.org/x/tools/gopls@v0.20.0",
  ]);
  assert.match(GONB_INSTALL_HELP, /Go 1\.24\.4 or later from https:\/\/go\.dev\/dl/);
});

test("versionAtLeast compares dotted versions", () => {
  assert.ok(versionAtLeast("1.24.7", GO_MIN_VERSION));
  assert.ok(versionAtLeast("1.25", "1.24.4"));
  assert.ok(versionAtLeast("1.24.4", "1.24.4"));
  assert.ok(!versionAtLeast("1.24", "1.24.4"));
  assert.ok(!versionAtLeast("1.9.9", "1.24.4"));
});

test("findGoBin looks in $GOROOT/bin, then PATH", { skip: win && "POSIX file modes" }, () => {
  const root = path.join(tmp, "goroot");
  mkdirSync(path.join(root, "bin"), { recursive: true });
  writeFileSync(path.join(root, "bin", "go"), "#!/bin/sh\n");
  assert.equal(findGoBin({ GOROOT: root, PATH: "" }), path.join(root, "bin"));
  assert.equal(findGoBin({ PATH: [path.join(tmp, "empty"), path.join(root, "bin")].join(path.delimiter) }), path.join(root, "bin"));
});

test("checkGonb says why GoNB can't run: missing, not GoNB, Go missing or too old, goimports missing", { skip: win && "fake executables are shell scripts" }, async () => {
  const missing = await checkGonb(path.join(tmp, "nope", "gonb"));
  assert.equal(missing.ok, false);
  assert.match(missing.error!, /doesn't run/);
  const script = (dir: string, name: string, body: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`);
    chmodSync(path.join(dir, name), 0o755);
    return path.join(dir, name);
  };
  const notGonb = script(path.join(tmp, "x"), "gonb", "echo hello");
  assert.match((await checkGonb(notGonb, { PATH: "/usr/bin:/bin" })).error!, /doesn't look like GoNB/);
  const fakeBin = path.join(tmp, "gobin");
  const fake = script(fakeBin, "gonb", "echo v0.11.5");
  const noGo = await checkGonb(fake, { PATH: "/bin", GOROOT: path.join(tmp, "nowhere") });
  // The official installers' folders are searched too: only assert when this machine has none of them.
  if (!noGo.goBin) assert.match(noGo.error!, /GoNB is installed, but Go isn't/);
  const oldGoRoot = path.join(tmp, "oldgo");
  script(path.join(oldGoRoot, "bin"), "go", "echo go1.22.3");
  const old = await checkGonb(fake, { PATH: "/bin", GOROOT: oldGoRoot });
  assert.equal(old.ok, false);
  assert.match(old.error!, /needs Go 1\.24\.4 or later; go1\.22\.3 is installed/);
  const newGoRoot = path.join(tmp, "newgo");
  script(path.join(newGoRoot, "bin"), "go", "echo go1.26.1");
  const noImports = await checkGonb(fake, { PATH: "/bin", GOROOT: newGoRoot });
  assert.equal(noImports.ok, false);
  assert.match(noImports.error!, /needs goimports/);
  assert.equal(noImports.gopls, false);
  script(fakeBin, "goimports", "true");
  const ok = await checkGonb(fake, { PATH: "/bin", GOROOT: newGoRoot });
  assert.deepEqual(ok, { ok: true, gonb: "0.11.5", gopls: false, goBin: path.join(newGoRoot, "bin"), go: "go1.26.1" });
});

test("checkGonb accepts the real GoNB and reports Go's version", { skip: gonb ? false : "GoNB isn't installed (go install github.com/janpfeifer/gonb@v0.11.5, or set POLYGLOT_GONB)" }, async () => {
  const r = await checkGonb(gonb!);
  assert.equal(r.ok, true, r.error ?? "");
  assert.match(r.go!, /^go1\.\d+/);
  assert.equal(r.gonb, GONB_VERSION);
});
