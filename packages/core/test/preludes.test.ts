import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { goError, setupWarning, splitRustPanics, unquoteRust } from "../src/jupyter.ts";
import { RUST_PANIC_MARKER, denoPrelude, gonbArg, goPrelude, pythonPrelude, rustLit, rustPrelude, sqlToPython } from "../src/preludes.ts";

test("SQL cells are base64-wrapped (UTF-8 safe) and honour -- as:", () => {
  const code = sqlToPython("-- as: totals\nselect 'café' as x");
  const b64 = /b64decode\("([^"]+)"\)/.exec(code)![1];
  assert.equal(Buffer.from(b64, "base64").toString("utf8"), "-- as: totals\nselect 'café' as x");
  assert.match(code, /, "totals"\)$/);
  assert.match(sqlToPython("select 1"), /, None\)$/);
});

test("preludes chdir into the notebook folder and embed the hub", () => {
  const opts = { hubUrl: "http://127.0.0.1:1/api/shared/ns", token: "tok", dataDir: "/d/.data/nb", cwd: "/d" };
  const py = pythonPrelude(opts);
  assert.match(py, /os\.chdir\("\/d"\)/);
  assert.match(py, /URL, TOKEN, DATA = "http:\/\/127\.0\.0\.1:1\/api\/shared\/ns", "tok", "\/d\/\.data\/nb"/);
  const ts = denoPrelude(opts);
  assert.match(ts, /Deno\.chdir\("\/d"\)/);
  assert.match(ts, /"x-polyglot-token": "tok"/);
  const rs = rustPrelude(opts);
  assert.match(rs, /std::env::set_current_dir\("\/d"\)/);
  assert.match(rs, /let host = "127\.0\.0\.1:1";/);
  assert.match(rs, /String::from\("\/api\/shared\/ns"\)/);
  assert.match(rs, /x-polyglot-token: tok\\r\\n/);
  assert.match(rs, /fn share\(name: &str, json: impl AsRef<str>\)/);
  assert.match(rs, /fn get\(name: &str\) -> String/);
  assert.doesNotMatch(rs, /:dep/, "std only: no download, no extra compile");
});

test("Rust string literals escape quotes, backslashes and control characters", () => {
  assert.equal(rustLit('C:\\Users\\a "b"'), '"C:\\\\Users\\\\a \\"b\\""');
  assert.equal(rustLit("tab\there\u0001"), '"tab\\u{9}here\\u{1}"');
  assert.equal(rustLit("café ✓"), '"café ✓"', "non-ASCII stays as it is (Rust source is UTF-8)");
});

test("Rust panics reported by the prelude's hook are split from plain stderr and unquoted", () => {
  assert.equal(unquoteRust('"a\\nb \\"q\\" \\\\ \\u{1f600} \\t"'), 'a\nb "q" \\ 😀 \t');
  assert.deepEqual(splitRustPanics("plain\n"), { text: "plain\n", panics: [] });
  const r = splitRustPanics(`before\n${RUST_PANIC_MARKER}"boom\\nline two"\nafter\n`);
  assert.deepEqual(r, { text: "before\nafter\n", panics: ["boom\nline two"] });
  assert.deepEqual(splitRustPanics(`${RUST_PANIC_MARKER}"x"`), { text: "", panics: ["x"] });
});

test("the Python prelude changes folder before importing anything that can be missing", () => {
  const py = pythonPrelude({ hubUrl: "u", token: "t", dataDir: "/d/.data/nb", cwd: "/d" });
  assert.ok(py.indexOf("os.chdir(") < py.indexOf("import duckdb"), "os.chdir must come before the third-party imports");
});

// A missing package (here duckdb, forced) used to stop the prelude before os.chdir,
// so relative paths resolved from the kernel root instead of the notebook's folder.
const python = [path.resolve(import.meta.dirname, "../../../.venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python"), "python3", "python"].find(
  (p) => spawnSync(p, ["-c", "pass"]).status === 0,
);
test("with a package missing, the Python prelude still lands in the notebook's folder", { skip: !python && "no Python found" }, () => {
  const nbDir = mkdtempSync(path.join(tmpdir(), "pn-prelude-"));
  const prelude = pythonPrelude({ hubUrl: "u", token: "t", dataDir: path.join(nbDir, ".data"), cwd: nbDir });
  const code = `import os, sys\nsys.modules["duckdb"] = None\ntry:\n    exec(${JSON.stringify(prelude)})\nexcept ImportError as e:\n    print("ERR", type(e).__name__)\nprint("CWD", os.getcwd())`;
  const r = spawnSync(python!, ["-I", "-c", code], { cwd: tmpdir(), encoding: "utf8" });
  assert.match(r.stdout, /ERR ModuleNotFoundError/, r.stderr);
  assert.equal(realpathSync(/CWD (.+)/.exec(r.stdout)![1].trim()), realpathSync(nbDir));
});

test("a failed prelude explains itself, naming a missing package", () => {
  const w = setupWarning("python", "ModuleNotFoundError: No module named 'pyarrow'");
  assert.match(w, /couldn't finish setting up the python kernel: ModuleNotFoundError: No module named 'pyarrow'/);
  assert.match(w, /Install pyarrow into the Python environment/);
  assert.match(w, /jupyter_server, ipykernel, pandas, duckdb, pyarrow, deltalake/);
  assert.match(w, /SQL cells/);
  const other = setupWarning("typescript", "TypeError: boom");
  assert.match(other, /typescript kernel: TypeError: boom/);
  assert.match(other, /See the Polyglot Tutor log/);
  assert.doesNotMatch(other, /SQL cells/);
});

test("the Go prelude moves to the notebook's folder first, then declares share/get with aliased std imports", () => {
  const go = goPrelude({ hubUrl: "http://127.0.0.1:1/api/shared/ns", token: "tok", dataDir: "/d/.data/nb", cwd: '/my "nb" dir\\x' });
  assert.ok(go.startsWith('%cd "/my \\"nb\\" dir\\\\x"\n'), "GoNB runs %cd before the Go code, so a compile failure still leaves the kernel in the folder");
  assert.match(go, /const _pnHub = "http:\/\/127\.0\.0\.1:1\/api\/shared\/ns"/);
  assert.match(go, /const _pnToken = "tok"/);
  assert.match(go, /func share\(name string, value any\)/);
  assert.match(go, /func get\[T any\]\(name string\) T/);
  assert.match(go, /\?from=go/);
  for (const line of go.split("\n").filter((l) => /^\t_pn\w+ "/.test(l))) assert.match(line, /^\t_pn\w+ "[a-z/]+"$/, "std-only imports, each aliased");
  assert.doesNotMatch(go, /github\.com/, "std only: nothing to download");
  assert.equal(gonbArg("C:\\Users\\a b"), '"C:\\\\Users\\\\a b"');
});

test("GoNB errors: compile errors keep the cell's lines, panics their message, anything else as it is", () => {
  const compile = goError(
    "ERROR",
    "# gonb_1234abcd\n./main.go:16:5: declared and not used: s\n./main.go:16:16: cannot use 3 (untyped int constant) as string value in variable declaration\n",
    ["# gonb_1234abcd", "Cell[5]: Line 2\n\nfunc main() {\n\tflag.Parse()\nvar s string = 3\n    ^\n\n}\n\ndeclared and not used: s", "Cell[5]: Line 2\n\nfunc main() {\n\tflag.Parse()\nvar s string = 3\n               ^\n\n}\n\ncannot use 3 (untyped int constant) as string value in variable declaration", ""],
  );
  assert.deepEqual(compile, {
    kind: "error",
    ename: "compile error",
    evalue: "cell [5], line 2: declared and not used: s\ncell [5], line 2: cannot use 3 (untyped int constant) as string value in variable declaration",
    traceback: ["cell [5], line 2: declared and not used: s", "cell [5], line 2: cannot use 3 (untyped int constant) as string value in variable declaration"],
  });
  const unmapped = goError("ERROR", "# gonb_1234abcd\n./other.go:3:1: syntax error\n", ["# gonb_1234abcd", ""]);
  assert.deepEqual(unmapped.traceback, ["./other.go:3:1: syntax error"]);
  const panic = goError("ERROR", "exit status 2", ["exit status 2"], "about to fail\npanic: boom\nline two\n\ngoroutine 1 [running]:\nmain.main()\n");
  assert.deepEqual(panic, { kind: "error", ename: "panic", evalue: "boom\nline two", traceback: ["panic: boom\nline two"] });
  assert.deepEqual(goError("ERROR", "exit status 3", ["exit status 3"], "err text\n"), { kind: "error", ename: "Error", evalue: "exit status 3", traceback: ["exit status 3"] });
  assert.deepEqual(goError("ERROR", "signal: interrupt", []), { kind: "error", ename: "Error", evalue: "signal: interrupt", traceback: ["signal: interrupt"] });
});

test("a failed Go prelude explains itself like the others", () => {
  const w = setupWarning("go", "Error: `%cd \"/gone\"` failed: chdir /gone: no such file or directory");
  assert.match(w, /couldn't finish setting up the go kernel/);
  assert.match(w, /share\(\)\/get\(\) won't work/);
});
