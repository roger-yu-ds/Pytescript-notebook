import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { installGonb, managedGoBin } from "../../src/installers.ts";

const tmp = mkdtempSync(path.join(os.tmpdir(), "polyglot-installers-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

test("installGonb builds GoNB, goimports and gopls with the user's go into the managed GOBIN", { skip: process.platform === "win32" && "the fake go is a shell script" }, async () => {
  const goBin = path.join(tmp, "go", "bin");
  mkdirSync(goBin, { recursive: true });
  const calls = path.join(tmp, "calls.txt");
  writeFileSync(path.join(goBin, "go"), `#!/bin/sh\necho "$* GOBIN=$GOBIN" >> ${JSON.stringify(calls)}\n`);
  chmodSync(path.join(goBin, "go"), 0o755);
  const root = path.join(tmp, "runtimes");
  const progress: string[] = [];
  const gonb = await installGonb({ root, log: () => {}, progress: (m) => progress.push(m) }, goBin);
  assert.equal(gonb, path.join(root, "go", "bin", "gonb"));
  assert.equal(managedGoBin(root), path.join(root, "go", "bin"));
  assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n"), [
    `install github.com/janpfeifer/gonb@v0.11.5 GOBIN=${managedGoBin(root)}`,
    `install golang.org/x/tools/cmd/goimports@v0.40.0 GOBIN=${managedGoBin(root)}`,
    `install golang.org/x/tools/gopls@v0.20.0 GOBIN=${managedGoBin(root)}`,
  ]);
  assert.deepEqual(progress, ["Building gonb…", "Building goimports…", "Building gopls…"]);
});

test("installGonb stops at the first failing go install", { skip: process.platform === "win32" && "the fake go is a shell script" }, async () => {
  const goBin = path.join(tmp, "badgo");
  mkdirSync(goBin, { recursive: true });
  writeFileSync(path.join(goBin, "go"), "#!/bin/sh\necho 'go: module lookup disabled' >&2\nexit 1\n");
  chmodSync(path.join(goBin, "go"), 0o755);
  const lines: string[] = [];
  await assert.rejects(installGonb({ root: path.join(tmp, "r2"), log: (l) => lines.push(l) }, goBin), /go exited with code 1/);
  assert.ok(lines.some((l) => /module lookup disabled/.test(l)), "go's own message reaches the log");
});
