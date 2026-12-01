// The Go kernel (GoNB) through a real NotebookSession: Jupyter server, hub, prelude and all.
// Skips when GoNB (with Go and goimports) or the repo's Python environment isn't installed.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { venvPython } from "../src/runtimes.ts";
import { Runtime, RuntimeUnavailableError, type NotebookSession } from "../src/session.ts";
import type { Output } from "../src/types.ts";
import { findGonbForTests } from "./go-env.ts";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const python = process.env.POLYGLOT_PYTHON ?? process.env.PYTHON_BIN ?? venvPython(path.join(repo, ".venv"));
const gonb = await findGonbForTests();
const skip = !gonb
  ? "GoNB isn't installed with Go and goimports (go install github.com/janpfeifer/gonb@v0.11.5 and golang.org/x/tools/cmd/goimports@v0.40.0, or set POLYGLOT_GONB)"
  : !existsSync(python)
    ? `needs ${python} for the Jupyter server`
    : false;

const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "polyglot-go-")));
const nbDir = path.join(tmp, "my course", "notebooks");
let runtime: Runtime;
let session: NotebookSession;
const states: string[] = [];

before(() => {
  mkdirSync(nbDir, { recursive: true });
  writeFileSync(path.join(nbDir, "data.txt"), "from the notebook's folder\n");
  // A deno.json above the notebook moves the Deno kernel's start folder; the Go kernel must still start in the notebook's own.
  writeFileSync(path.join(tmp, "my course", "deno.json"), "{}");
  runtime = new Runtime({ python, gonb, stateDir: path.join(tmp, "state"), log: () => {} });
  session = runtime.session(path.join(nbDir, "go.ipynb"));
  session.onKernelState.on(({ lang, state }) => lang === "go" && states.push(state));
});
after(async () => {
  await runtime?.dispose();
  rmSync(tmp, { recursive: true, force: true });
});

const errorOf = (outputs: Output[]) => outputs.find((o): o is Extract<Output, { kind: "error" }> => o.kind === "error");

async function run(code: string, lang: "go" | "python" = "go") {
  const outputs: Output[] = [];
  const r = await session.run(lang, code, (o) => outputs.push(o));
  const text = outputs.map((o) => (o.kind === "stream" ? o.text : o.kind === "display" ? String(o.data["text/plain"] ?? "") : `${o.ename}: ${o.evalue}\n`)).join("");
  return { ...r, outputs, text, error: errorOf(outputs) };
}

test("a Runtime without GoNB says how to install it", async () => {
  const bare = new Runtime({ python: "/nonexistent/python", stateDir: path.join(tmp, "bare"), log: () => {} });
  await assert.rejects(bare.session(path.join(tmp, "x.ipynb")).kernel("go"), (e: unknown) => {
    assert.ok(e instanceof RuntimeUnavailableError);
    assert.equal(e.lang, "go");
    assert.match(e.message, /go install github\.com\/janpfeifer\/gonb@v0\.11\.5/);
    assert.match(e.message, /goimports@v0\.40\.0/);
    assert.match(e.message, /go\.dev\/dl/);
    return true;
  });
  await bare.dispose();
});

test("Go cells: declarations carry over, values don't; %% runs statements; the kernel works in the notebook's folder", { skip }, async () => {
  const started = Date.now();
  await session.kernel("go");
  console.log(`# go kernel (with prelude compile) started in ${Date.now() - started} ms`);
  assert.ok(states.includes("starting"), "the status shows the kernel starting while the prelude compiles");
  let r = await run("var answer = 41\n\nfunc add(a, b int) int { return a + b }");
  assert.equal(r.ok, true, r.text);
  assert.equal(r.text, "", "declarations alone print nothing");
  r = await run('%%\nanswer++\nfmt.Println(add(answer, 1))\ndata, _ := os.ReadFile("data.txt")\nfmt.Print(string(data))\nwd, _ := os.Getwd()\nfmt.Println(wd)');
  assert.equal(r.ok, true, r.text);
  assert.equal(r.text, `43\nfrom the notebook's folder\n${nbDir}\n`, "imports are added for the cell (goimports); relative paths are the notebook's");
  r = await run("%%\nfmt.Println(answer)");
  assert.equal(r.text, "41\n", "every cell is a new program: answer++ didn't stick");
  r = await run('func main() { fmt.Println("own main", add(1, 2)) }');
  assert.equal(r.text, "own main 3\n");
});

test("a compile error is the cell's error with the cell's line numbers, and earlier declarations survive it", { skip }, async () => {
  const r = await run('%%\nvar wrong int = "not a number"\nfmt.Println(wrong)');
  assert.equal(r.ok, false);
  assert.equal(r.error?.ename, "compile error");
  assert.match(r.error!.evalue, /^cell \[\d+\], line 2: cannot use "not a number" \(untyped string constant\) as int value in variable declaration$/);
  assert.doesNotMatch(r.error!.evalue, /main\.go|gonb_/, "no generated file names");
  assert.equal((await run("%%\nfmt.Println(add(answer, 1))")).text, "42\n");
});

test("a panic fails the cell with the panic's message", { skip }, async () => {
  const r = await run('%%\nfmt.Fprintln(os.Stderr, "about to fail")\npanic(fmt.Sprintf("boom: %d", 1+1))');
  assert.equal(r.ok, false);
  assert.match(r.text, /about to fail\n/);
  assert.match(r.text, /goroutine 1 \[running\]/, "the stack trace stays in the cell's stderr");
  assert.deepEqual(r.error, { kind: "error", ename: "panic", evalue: "boom: 2", traceback: ["panic: boom: 2"] });
  const exit = await run('%%\nos.Exit(3)');
  assert.equal(exit.ok, false);
  assert.equal(exit.error?.evalue, "exit status 3");
});

test("share()/get() pass values between Go and Python; slices of structs travel as tables", { skip }, async () => {
  let r = await run(
    'type Person struct {\n\tName string `json:"name"`\n\tAge  int    `json:"age"`\n}\n\n%%\nshare("primes", []int{2, 3, 5})\nshare("people", []Person{{"Ada", 36}, {"Alan", 41}})',
  );
  assert.equal(r.ok, true, r.text);
  assert.match(r.text, /⇄ shared "primes": array\[3\] \[2,3,5\]\n⇄ shared "people": table 2×2 \(name, age\)\n/);
  r = await run("import pandas as pd\nprint(get('primes'), get('people')['age'].sum())\nshare('scores', pd.DataFrame({'who': ['a', 'b'], 'pts': [1.5, 2]}))", "python");
  assert.equal(r.ok, true, r.text);
  assert.match(r.text, /\[2, 3, 5\] 77/);
  r = await run('type Score struct {\n\tWho string  `json:"who"`\n\tPts float64 `json:"pts"`\n}\n\n%%\nscores := get[[]Score]("scores")\nfmt.Println(scores, get[any]("primes"))');
  assert.equal(r.text, "[{a 1.5} {b 2}] [2 3 5]\n");
  r = await run('%%\n_ = get[int]("never_shared")');
  assert.equal(r.ok, false, "a get() of nothing fails the cell");
  assert.equal(r.error?.evalue, 'Nothing has been shared as "never_shared" yet.');
  r = await run('%%\n_ = get[int]("people")');
  assert.equal(r.ok, false);
  assert.match(r.error!.evalue, /^get\("people"\): json: cannot unmarshal array into Go value of type int$/);
  r = await run('%%\nshare("f", func() {})');
  assert.equal(r.ok, false);
  assert.match(r.error!.evalue, /share\("f"\): json: unsupported type: func\(\)/);
  assert.deepEqual(
    (await session.index()).map((i) => [i.name, i.from]).sort(),
    [["people", "go"], ["primes", "go"], ["scores", "python"]],
  );
});

test("%reset forgets the learner's declarations but share()/get() come back", { skip }, async () => {
  let r = await run("%reset");
  assert.equal(r.ok, true, r.text);
  r = await run("%%\nfmt.Println(answer)");
  assert.equal(r.ok, false, "answer is gone");
  r = await run('%%\nfmt.Println(get[[]int]("primes"))');
  assert.equal(r.text, "[2 3 5]\n");
  await run("var answer = 41\n\nfunc add(a, b int) int { return a + b }");
});

test("interrupt stops a running cell; declarations, folder and share/get stay", { skip }, async () => {
  const running = run('%%\nfmt.Println("start")\ntime.Sleep(60 * time.Second)\nfmt.Println("never")');
  await new Promise((r) => setTimeout(r, 3_000));
  const t0 = Date.now();
  await session.interrupt("go");
  const r = await running;
  assert.ok(Date.now() - t0 < 10_000, "the cell stops promptly");
  assert.equal(r.ok, false);
  assert.doesNotMatch(r.text, /never/);
  const after = await run('%%\nwd, _ := os.Getwd()\nfmt.Println(add(1, 2), wd, len(get[[]int]("primes")))');
  assert.equal(after.text, `3 ${nbDir} 3\n`);
});

test("restart starts a fresh kernel with the prelude: no declarations, share/get still work", { skip }, async () => {
  await session.restart("go");
  let r = await run("%%\nfmt.Println(add(1, 2))");
  assert.equal(r.ok, false);
  assert.match(r.error!.evalue, /undefined: add/);
  r = await run('%%\nfmt.Println(get[any]("primes"))');
  assert.equal(r.text, "[2 3 5]\n");
  assert.equal(session.kernelState("go"), "idle");
});
