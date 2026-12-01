// Generates examples/python-and-go.ipynb (Python, Go and SQL cells side by side) with core's .ipynb writer.
//   npx tsx scripts/build-go-example.ts
import { writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { toIpynb, type Cell } from "@polyglot-tutor/core/browser";

let n = 0;
const id = () => `g${String(++n).padStart(2, "0")}`;
const md = (source: string): Cell => ({ id: id(), type: "markdown", source, outputs: [] });
const code = (lang: "python" | "go" | "sql", source: string): Cell => ({ id: id(), type: "code", lang, source, outputs: [], executionCount: null });
const ask = (source: string): Cell => ({ id: id(), type: "prompt", source, mode: "hint", response: "", outputs: [] });

const cells: Cell[] = [
  md(`# 🐹 Python and Go side by side

Go cells run on [GoNB](https://github.com/janpfeifer/gonb), a Go kernel that compiles and runs **each cell as a small Go program**. That makes it work differently from Python:

- **Declarations carry over**: functions, types, constants, imports and package-level \`var\`s from earlier cells are part of every later cell's program.
- **Values don't**: every cell starts a fresh program, so a variable a cell changes is back to its initial value in the next cell. Pass results on with \`share()\`/\`get()\`, or recompute them.
- **Statements go in \`main\`**: write \`func main() { … }\`, or a line \`%%\`, which wraps the rest of the cell in \`main\`. Declarations go above it.
- Imports are added for you (GoNB runs goimports), and a module you import that isn't downloaded yet is fetched with \`go get\`.
- Lines starting with \`%\` are GoNB commands: \`%help\`, \`%ls\` (what is remembered), \`%reset\` (forget it all). Lines starting with \`!\` run shell commands.
- \`share(name, value)\` sends any value as JSON (exported struct fields, \`json\` tags); \`get[T](name)\` decodes it into \`T\`. A slice of structs is a table for Python and SQL.

Needs Go 1.24.4 or later from [go.dev/dl](https://go.dev/dl), then \`go install github.com/janpfeifer/gonb@v0.11.5\`, \`go install golang.org/x/tools/cmd/goimports@v0.40.0\` and \`go install golang.org/x/tools/gopls@v0.20.0\` (in VS Code, **Set Up Runtimes** runs these for you). The first Go cell takes a few seconds while the kernel compiles its start-up code.`),

  md(`## 1. A slow function in Python

Count the primes below a limit, the plain way, and time it.`),

  code(
    "python",
    `import time

def count_primes(limit):
    count = 0
    for n in range(2, limit):
        if all(n % d for d in range(2, int(n ** 0.5) + 1)):
            count += 1
    return count

limit = 50_000
start = time.perf_counter()
py_count = count_primes(limit)
py_ms = (time.perf_counter() - start) * 1000
print(f"{py_count} primes below {limit:,} in Python ({py_ms:.0f} ms)")
share("job", {"limit": limit, "count": py_count})`,
  ),

  md(`## 2. The same function in Go

The type and the function are declarations: later Go cells can use them. Everything after \`%%\` runs once, in this cell's \`main\`.`),

  code(
    "go",
    `type Job struct {
	Limit int \`json:"limit"\`
	Count int \`json:"count"\`
}

func countPrimes(limit int) int {
	count := 0
	for n := 2; n < limit; n++ {
		prime := true
		for d := 2; d*d <= n; d++ {
			if n%d == 0 {
				prime = false
				break
			}
		}
		if prime {
			count++
		}
	}
	return count
}

%%
job := get[Job]("job")
start := time.Now()
count := countPrimes(job.Limit)
ms := float64(time.Since(start).Microseconds()) / 1000
fmt.Printf("%d primes below %d in Go (%.1f ms)\\n", count, job.Limit, ms)
share("go_result", map[string]any{"count": count, "ms": ms})`,
  ),

  md(`## 3. What carries over, and what doesn't

\`runs\` is a package-level variable, so the next cells know it, but each cell is a new program: \`runs++\` here is gone in the next cell.`),

  code(
    "go",
    `var runs = 0

%%
runs++
fmt.Println("runs is", runs, "and countPrimes(10) is", countPrimes(10))`,
  ),

  code(
    "go",
    `%%
fmt.Println("runs is", runs, "again: this cell is a new program")`,
  ),

  md(`## 4. A table from Go

A slice of structs travels as a table: Python gets a DataFrame, and SQL can query it.`),

  code(
    "go",
    `type Row struct {
	Below  int \`json:"below"\`
	Primes int \`json:"primes"\`
}

%%
var rows []Row
for _, limit := range []int{10, 100, 1000, 10000} {
	rows = append(rows, Row{limit, countPrimes(limit)})
}
share("primes_by_limit", rows)`,
  ),

  code(
    "sql",
    `select below, primes, round(primes * 100.0 / below, 1) as percent from primes_by_limit order by below`,
  ),

  code(
    "python",
    `go = get("go_result")
assert go["count"] == py_count, (go, py_count)
print(f"Python and Go agree: {go['count']} primes; Go took {go['ms']:.1f} ms, Python {py_ms:.1f} ms")`,
  ),

  ask("Why did runs go back to 0 in the second Go cell, when countPrimes was still there?"),
];

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
mkdirSync(path.join(root, "examples"), { recursive: true });
writeFileSync(path.join(root, "examples", "python-and-go.ipynb"), JSON.stringify(toIpynb({ name: "python-and-go.ipynb", cells }), null, 1) + "\n");
console.log("wrote examples/python-and-go.ipynb");
