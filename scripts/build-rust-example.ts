// Generates examples/python-and-rust.ipynb (Python and Rust cells side by side) with core's .ipynb writer.
//   npx tsx scripts/build-rust-example.ts
import { writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { toIpynb, type Cell } from "@polyglot-tutor/core/browser";

let n = 0;
const id = () => `r${String(++n).padStart(2, "0")}`;
const md = (source: string): Cell => ({ id: id(), type: "markdown", source, outputs: [] });
const code = (lang: "python" | "rust", source: string): Cell => ({ id: id(), type: "code", lang, source, outputs: [], executionCount: null });
const ask = (source: string): Cell => ({ id: id(), type: "prompt", source, mode: "hint", response: "", outputs: [] });

const cells: Cell[] = [
  md(`# 🦀 Python and Rust side by side

Rust cells run on [evcxr](https://github.com/evcxr/evcxr), a Rust kernel that compiles each cell. Like Python, it keeps your variables and functions from one cell to the next.

- The first Rust cell takes a few seconds: the kernel compiles its start-up code. Later cells compile in well under a second.
- A compile error shows on the cell, as a Python exception does. So does a panic.
- \`share(name, json)\` and \`get(name)\` pass **JSON text** between Rust and the other languages. A table comes to Rust as an array of row objects.

Needs Rust from [rustup.rs](https://rustup.rs) and \`cargo install evcxr_jupyter --locked --version 0.22.0\`.`),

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

  md(`## 2. The same function in Rust

\`get("job")\` returns the JSON text Python shared. This cell reads the limit from it with plain string handling; with \`:dep serde_json\` (it downloads and compiles the crate once) you can parse it properly.`),

  code(
    "rust",
    `fn count_primes(limit: u64) -> u64 {
    (2..limit)
        .filter(|&n| (2..).take_while(|d| d * d <= n).all(|d| n % d != 0))
        .count() as u64
}

// A block: evcxr keeps a cell's variables for later cells, and a borrowed \`&str\` like \`after\` can't outlive this cell.
let limit: u64 = {
    let job = get("job");
    let after = job.split("\\"limit\\":").nth(1).expect("the job has a limit");
    let digits: String = after.chars().skip_while(|c| !c.is_ascii_digit()).take_while(|c| c.is_ascii_digit()).collect();
    digits.parse().unwrap()
};
let started = std::time::Instant::now();
let rust_count = count_primes(limit);
let rust_ms = started.elapsed().as_secs_f64() * 1000.0;
println!("{rust_count} primes below {limit} in Rust ({rust_ms:.0} ms)");`,
  ),

  md(`## 3. State carries over

\`count_primes\`, \`rust_count\` and \`rust_ms\` are still here, as in Python.`),

  code(
    "rust",
    `assert_eq!(count_primes(10), 4);
share("rust_result", format!("{{\\"count\\": {rust_count}, \\"ms\\": {rust_ms:.3}}}"));`,
  ),

  code(
    "python",
    `rust = get("rust_result")
assert rust["count"] == py_count, (rust, py_count)
print(f"Python and Rust agree: {rust['count']} primes; Rust took {rust['ms']:.1f} ms, Python {py_ms:.1f} ms")`,
  ),

  ask("Why is the Rust version faster, and when would porting a hot function to Rust (for example with PyO3) not be worth it?"),
];

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
mkdirSync(path.join(root, "examples"), { recursive: true });
writeFileSync(path.join(root, "examples", "python-and-rust.ipynb"), JSON.stringify(toIpynb({ name: "python-and-rust.ipynb", cells }), null, 1) + "\n");
console.log("wrote examples/python-and-rust.ipynb");
