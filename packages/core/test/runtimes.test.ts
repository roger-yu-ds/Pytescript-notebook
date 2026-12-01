// Locating and checking runtimes; the Rust (evcxr) parts run the real evcxr_jupyter when it is installed.

import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { EVCXR_VERSION, RUST_KERNEL, checkEvcxr, defaultEvcxr, prependPath, writeDenoKernelSpec, writeEvcxrKernelSpec } from "../src/runtimes.ts";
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
