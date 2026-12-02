// The Rust kernel (evcxr_jupyter) through a real NotebookSession: Jupyter server, hub, prelude and all.
// Skips when evcxr_jupyter or the repo's Python environment isn't installed.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { venvPython } from "../src/runtimes.ts";
import { Runtime, RuntimeUnavailableError, type NotebookSession } from "../src/session.ts";
import type { Output } from "../src/types.ts";
import { findEvcxrForTests } from "./rust-env.ts";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const python = process.env.POLYGLOT_PYTHON ?? process.env.PYTHON_BIN ?? venvPython(path.join(repo, ".venv"));
const evcxr = await findEvcxrForTests();
const skip = !evcxr
  ? "evcxr_jupyter isn't installed (cargo install evcxr_jupyter --locked --version 0.22.0, or set POLYGLOT_EVCXR)"
  : !existsSync(python)
    ? `needs ${python} for the Jupyter server`
    : false;

const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "polyglot-rust-")));
const nbDir = path.join(tmp, "course", "notebooks");
let runtime: Runtime;
let session: NotebookSession;
const states: string[] = [];

before(() => {
  mkdirSync(nbDir, { recursive: true });
  writeFileSync(path.join(nbDir, "data.txt"), "from the notebook's folder\n");
  // A deno.json above the notebook moves the Deno kernel's start folder; the Rust kernel must still start in the notebook's own.
  writeFileSync(path.join(tmp, "course", "deno.json"), "{}");
  runtime = new Runtime({ python, evcxr, stateDir: path.join(tmp, "state"), log: () => {} });
  session = runtime.session(path.join(nbDir, "rust.ipynb"));
  session.onKernelState.on(({ lang, state }) => lang === "rust" && states.push(state));
});
after(async () => {
  await runtime?.dispose();
  rmSync(tmp, { recursive: true, force: true });
});

async function run(code: string, lang: "rust" | "python" = "rust") {
  const outputs: Output[] = [];
  const r = await session.run(lang, code, (o) => outputs.push(o));
  const text = outputs.map((o) => (o.kind === "stream" ? o.text : o.kind === "display" ? String(o.data["text/plain"] ?? "") : `${o.ename}: ${o.evalue}\n`)).join("");
  return { ...r, outputs, text, errors: outputs.filter((o) => o.kind === "error") };
}

test("a Runtime without evcxr says how to install it", async () => {
  const bare = new Runtime({ python: "/nonexistent/python", stateDir: path.join(tmp, "bare"), log: () => {} });
  await assert.rejects(bare.session(path.join(tmp, "x.ipynb")).kernel("rust"), (e: unknown) => {
    assert.ok(e instanceof RuntimeUnavailableError);
    assert.equal(e.lang, "rust");
    assert.match(e.message, /cargo install evcxr_jupyter --locked --version 0\.22\.0/);
    assert.match(e.message, /rustup/);
    return true;
  });
  await bare.dispose();
});

test("Rust cells keep their variables and functions across cells; the kernel starts in the notebook's folder", { skip }, async () => {
  const started = Date.now();
  await session.kernel("rust");
  console.log(`# rust kernel (with prelude compile) started in ${Date.now() - started} ms`);
  assert.ok(states.includes("starting"), "the status shows the kernel starting while the prelude compiles");
  let r = await run("let answer = 41;\nfn add(a: i32, b: i32) -> i32 { a + b }");
  assert.equal(r.ok, true, r.text);
  r = await run('println!("{}", add(answer, 1));\nprint!("{}", std::fs::read_to_string("data.txt").unwrap());\nprintln!("{}", std::env::current_dir().unwrap().display());');
  assert.equal(r.ok, true, r.text);
  assert.equal(r.text, `42\nfrom the notebook's folder\n${nbDir}\n`);
  r = await run("answer * 2");
  assert.deepEqual(r.outputs, [{ kind: "display", data: { "text/plain": "82" } }], "a final expression is the cell's result");
});

test("a compile error is the cell's error output, and earlier state survives it", { skip }, async () => {
  const r = await run('let wrong: i32 = "not a number";');
  assert.equal(r.ok, false);
  assert.equal(r.errors.length, 1);
  assert.equal(r.errors[0].kind === "error" && r.errors[0].evalue, "mismatched types");
  assert.match((r.errors[0] as Extract<Output, { kind: "error" }>).traceback.join("\n"), /E0308/);
  assert.equal((await run('println!("{answer}");')).text, "41\n");
});

test("a panic fails the cell with the panic's message (evcxr alone reports it as stderr and success)", { skip }, async () => {
  const r = await run('eprintln!("about to fail");\npanic!("boom: {}", 1 + 1);');
  assert.equal(r.ok, false);
  assert.deepEqual(r.outputs, [
    { kind: "stream", name: "stderr", text: "about to fail\n" },
    { kind: "error", ename: "panic", evalue: "boom: 2", traceback: ["thread panicked: boom: 2"] },
  ]);
  assert.equal((await run('println!("{answer}");')).text, "41\n", "variables from earlier cells survive a panic");
});

test("share()/get() pass JSON between Rust and Python; tables travel as rows", { skip }, async () => {
  let r = await run('share("primes", "[2, 3, 5]");\nshare("people", r#"[{"name": "Ada", "age": 36}, {"name": "Alan", "age": 41}]"#);');
  assert.equal(r.ok, true, r.text);
  assert.match(r.text, /⇄ shared "primes": array\[3\] \[2,3,5\]\n⇄ shared "people": table 2×2 \(name, age\)\n/);
  r = await run("import pandas as pd\nprint(get('primes'), get('people')['age'].sum())\nshare('scores', pd.DataFrame({'who': ['a', 'b'], 'pts': [1.5, 2]}))", "python");
  assert.equal(r.ok, true, r.text);
  assert.match(r.text, /\[2, 3, 5\] 77/);
  r = await run('println!("{}", get("scores"));');
  assert.equal(r.text, '[{"who":"a","pts":1.5},{"who":"b","pts":2}]\n');
  r = await run('let nothing = get("never_shared");');
  assert.equal(r.ok, false, "a get() of nothing fails the cell");
  assert.match(r.text, /panic: Nothing has been shared as "never_shared" yet\./);
  r = await run('share("broken", "{not json");');
  assert.equal(r.ok, false);
  assert.match(r.text, /panic: share failed: could not store "broken"/);
  assert.deepEqual(
    (await session.index()).map((i) => [i.name, i.from]).sort(),
    [["people", "rust"], ["primes", "rust"], ["scores", "python"]],
  );
});

test("interrupt stops a running cell; evcxr loses the variables but keeps functions, folder and panic hook", { skip }, async () => {
  const running = run('println!("start");\nstd::thread::sleep(std::time::Duration::from_secs(60));\nprintln!("never");');
  await new Promise((r) => setTimeout(r, 2_000));
  const t0 = Date.now();
  await session.interrupt("rust");
  const r = await running;
  assert.ok(Date.now() - t0 < 10_000, "the cell stops promptly");
  assert.equal(r.ok, false);
  assert.doesNotMatch(r.text, /never/);
  let after = await run('println!("{} {}", add(1, 2), std::env::current_dir().unwrap().display());');
  assert.equal(after.text, `3 ${nbDir}\n`);
  after = await run("answer");
  assert.equal(after.ok, false, "variables are gone after an interrupt");
  after = await run('panic!("still caught");');
  assert.equal(after.errors.length, 1, "the prelude ran again: panics are still errors");
});

test("restart starts a fresh kernel with the prelude: no user state, share/get still work", { skip }, async () => {
  await run("let before_restart = 1;");
  await session.restart("rust");
  let r = await run("before_restart");
  assert.equal(r.ok, false);
  assert.match(r.text, /cannot find value `before_restart`/);
  r = await run('println!("{}", get("primes"));');
  assert.equal(r.text, "[2,3,5]\n", "the hub keeps JSON as JSON");
  assert.equal(session.kernelState("rust"), "idle");
});
