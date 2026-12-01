# Polyglot Tutor — Design

(Originally "Polyglot Notebook"; the first part below describes the web app.)

A local notebook for learning to code. Cells can be Markdown,
Python, TypeScript, SQL, Rust, Go (both added later, see the last parts), or **Prompt** — an AI tutor that sees every cell above
it (source, outputs, errors, earlier Q&A) and answers in context.

Agreed in a design interview on 2026-11-03.

## Principles

- **Learning first.** The AI is a Socratic tutor: hints before answers. It never
  edits your notebook — copying code in is always your action.
- **Local, single-user.** Runs on WSL, binds to `127.0.0.1`, no auth, no sandbox.
- **Built in TypeScript**, so building it is TypeScript practice too.

## Cells

| Type       | Notes |
|------------|-------|
| Markdown   | Rendered with highlighted code fences (copy / insert-as-cell buttons). |
| Python     | ipykernel. Rich output: images, HTML tables, plots. |
| TypeScript | Deno's Jupyter kernel. Monaco gives full type-checking (squiggles, hover, autocomplete). Type errors are shown on the cell, don't block execution, and are included in AI context. |
| SQL        | DuckDB inside the Python kernel; queries Python DataFrames by name, shared tables, and earlier SQL tables. `-- as: name` saves + shares the result. |
| Rust       | evcxr's Jupyter kernel (optional). Compiled per cell; state persists. See "Rust cells" below. |
| Go         | GoNB's Jupyter kernel (optional). Each cell is compiled and run as a program; declarations persist, values don't. See "Go cells" below. |
| Prompt     | One question + one answer per cell. Streams markdown. Editable / regenerable. Hint ↔ Answer toggle (default Hint). |

- Execution model: Jupyter-style (any order, persistent state), plus *Run all
  above*, *Restart & run all*, and an "edited since run" marker.
- Shortcuts: standard Jupyter (Shift/Ctrl/Alt+Enter, A, B, D D, M, Y, Z, Esc/Enter,
  J/K/arrows), plus T (TypeScript) and P (prompt), also in the VS Code extension
  (keybindings on `polyglotTutor.cellTo*`, command mode only). Language and
  prompt type are also chosen from a per-cell dropdown (web) or the language picker (VS Code).
- Per-cell flags: 🙈 hide from AI, 📌 always send in full.

## Architecture

```
Browser (React + Vite + Monaco)
   │  REST (notebooks, settings) + one WebSocket (execution + LLM streaming)
Node backend (Hono + ws, 127.0.0.1)
   ├── spawns `jupyter server` (uv venv) ── ipykernel (Python, SQL via DuckDB)
   │                                     └─ deno jupyter kernel (TypeScript)
   └── Anthropic API (@anthropic-ai/sdk), key in .env
```

- The backend speaks the Jupyter kernel WebSocket protocol directly
  (`/api/kernels/{id}/channels`), one Python + one Deno kernel per open notebook,
  started lazily.
- `share(name, value)` / `get(name)` helpers preloaded in every kernel (a silent
  prelude, re-run after restarts), with the Node backend as hub
  (`/api/shared/:notebook/:name`, guarded by a per-run token). Tables are stored
  as Arrow IPC; Python sends/receives Arrow, TypeScript sends/receives JSON rows
  and the hub converts. SQL cells sync shared tables into DuckDB before running.
- `share(..., persist=True)` (Python) / `share(name, rows, { persist: true })`
  (TypeScript) writes a Delta table to `<notebooks>/.data/<notebook>/<name>` via
  delta-rs (`deltalake`); each share is a new version. DuckDB's `delta`
  extension reads it: SQL sees the latest version by name, `delta_at(name, v)`
  time-travels, Python has `get(name, version=v)` and `history(name)`. Persisted
  tables are registered when the Python kernel starts, and the hub loads them on
  demand for TypeScript `get()`.
  *Checked 2026-11-03: DuckDB 2.0 cannot write Delta (`COPY … (FORMAT delta)`
  doesn't exist), so writes go through delta-rs.*
- Notebooks are `.ipynb` files in `~/notebooks`, autosaved. Polyglot-specific
  data lives in `cell.metadata.polyglot`; prompt cells are stored as markdown
  cells (question + answer visible on GitHub).

## AI context

The request for a prompt cell is:

1. `system`: tutor instructions + learner profile (from Settings). Stable →
   cached with a 1-hour breakpoint.
2. `user`: one content block per visible cell above the prompt, then the question
   block (with the Hint/Answer mode). A 1-hour cache breakpoint sits on the last
   cell block, so the question itself is never cached.

Context tiers:

- **v1:** every cell above, outputs truncated (head + tail, `outputLimit` chars).
- **Frozen-block compression (v3):** cells are grouped into fixed blocks
  (`blockSize`, default 10). The last `ceil(recentCells / blockSize) + 1` blocks
  are verbatim (with charts). Older blocks are *compact*: full source, one-line
  output stubs, answers cut to ~600 chars. If the estimated total exceeds the
  token budget, the oldest compact blocks are replaced, oldest first, by a
  summary written once by the summary model (Haiku 5.5) and cached on disk
  (`~/.cache/polyglot-notebook/summaries.json`, keyed by model + block text).
  Rendering changes only when the window moves (every `blockSize` cells) or the
  budget is crossed, so the prefix stays byte-identical in between.
  📌 pinned cells are never compacted.
- Chart images (PNG) are attached for cells in the last two blocks of 10 context
  cells; older charts become a one-line stub. The window moves only every 10
  cells, so the cached prefix stays stable in between.

## Prompt cache

- 1-hour TTL (`cache_control: {type: "ephemeral", ttl: "1h"}`): writes cost 2×
  input, reads 0.1× (0.05× on Opus 5.5). Reads reset the timer for free; the
  timer runs from the **start** of each request. Minimum cacheable prefix is
  ~512 tokens on current models.
- Status bar shows a subtle countdown (`cache 47:12`), coloured only in the last
  5 minutes or when stale. Editing a cell inside the cached prefix shows
  `cache stale from cell N`.
- **Keep warm** (manual): re-sends the cached prefix with `max_tokens: 0` —
  a cache read only, no output — to reset the timer.
- Caches are per model; switching models shows the other model's cache state.

## Model

- Default `claude-sonnet-5-5`, effort `medium`; model + effort pickers in the
  header (Sonnet 5.5, Opus 5.5, Haiku 5.5, Fable 5.1).
- Thinking hidden by default; Settings → "Show reasoning" streams a summarised
  reasoning section (collapsed) above the answer. Each prompt shows tokens and
  cost (including any summarisation).
- Cache TTL is a setting (1 hour default, or 5 minutes); the countdown follows it.
- Server-side refusal fallback (`fallbacks: "default"`) enabled where supported.

## Roadmap

1. **v1** ✅ — Markdown/Python/TypeScript/Prompt cells, full context with simple
   truncation, 1-hour cache + countdown + keep-warm, code-block buttons, `.ipynb`,
   Monaco type-checking, model/effort pickers, learner profile, Hint/Answer.
2. **v2** ✅ — SQL via DuckDB, `share`/`get`, "Ask about this error" button, charts
   to the AI.
3. **v3** ✅ — Frozen-block compression with Haiku summaries, Delta persistence,
   full Settings panel (N, block size, budget, TTL, models, show thinking).

---

# Polyglot Tutor for VS Code — Design

Agreed in a second design interview on 2026-11-03. The project is renamed
**Polyglot Tutor** (Microsoft's "Polyglot Notebooks" is deprecated but still
listed, and a near-identical name would confuse people).

## Decisions

| # | Decision |
|---|---|
| Architecture | Native VS Code notebook: our own notebook type, kernel controller, renderer and status bar items. No webview app-in-a-box. |
| Web app | Kept. Backend logic moves to a shared `core` package used by both the web server and the extension. |
| Distribution | VS Code Marketplace **and** Open VSX, publisher `roger-yu-ds`, MIT license, public repo. |
| API key | VS Code SecretStorage ("Polyglot Tutor: Set Anthropic API Key"); falls back to `ANTHROPIC_API_KEY` in the environment or a workspace `.env`. |
| Runtimes | A "Set up runtimes" walkthrough installs a private venv (via `uv`) and Deno into the extension's storage, after confirming each download. `polyglotTutor.pythonPath` / `polyglotTutor.denoPath` override it. Each language lights up on its own. |
| Platforms | Linux, macOS, Windows, and remote (WSL/SSH/containers; the extension runs where the files are). |
| Notebook type | Own type `polyglot-tutor`, plain `.ipynb` in the web app's format. Registered as an *optional* editor for `*.ipynb`; opening one of our notebooks in the Jupyter editor offers "Reopen with Polyglot Tutor (and always in this workspace)". |
| Settings | VS Code settings under `polyglotTutor.*`. |
| TypeScript intelligence | Self-contained: our own TypeScript checker in the extension host reports type errors on cells (built-in TS hides semantic errors in notebooks); a tsserver plugin adds the Deno and `share`/`get` declarations for completions and hover. Steps back when the Deno extension is enabled for the file. |
| Python intelligence | Pylance works on our notebook type. Ask once per workspace whether to point the Python extension at the tutor's environment. |
| Context ring | A ring in the status bar (eighths) showing the estimated context of the next question as % of the token budget; the hover breaks it down by tier and also shows % of the model's window. Also in the web app. |
| Testing | Unit tests for `core`, the existing e2e suite for the web app, and VS Code integration tests (`@vscode/test-electron`) with the mock Anthropic server and real kernels. CI on Linux, Windows and macOS. |

## Where things live in VS Code

| Feature | VS Code |
|---|---|
| Prompt cell | Code cell with language `tutor-prompt` ("Tutor Prompt"); running it asks the tutor. |
| Answer | Output with mime `application/vnd.polyglot-tutor.answer+json`, drawn by our notebook renderer: streaming Markdown, highlighted code blocks with Copy and Insert-as-cell, collapsible reasoning, usage line. |
| Hint/Answer, 🙈, 📌 | Cell status bar items (click to toggle). |
| Ask about this error | Cell status bar item on failed cells; quick fix on TypeScript type errors. |
| Kernels | Status bar (left), click for interrupt/restart. |
| Cache countdown, keep warm, context ring, model | Status bar (right), low prominence. |
| Shared values | "Shared values" view in the Explorer (💾 = Delta). |
| Welcome tour | Command + walkthrough step. |

## Packages

```
packages/core       types, .ipynb codec, Jupyter client, preludes, share/get hub,
                    tutor (request building, compression, streaming), context
                    planning/estimates, runtime paths
packages/server     web backend (Hono + ws) on top of core
packages/web        React UI
packages/extension  VS Code extension (esbuild bundle) + notebook renderer
```

Kernels are per notebook file. A notebook's Delta tables live in
`<notebook dir>/.data/<notebook name>/` for both front ends, and kernels `chdir`
into the notebook's folder. The Deno kernel spec is written by us (into a
private `JUPYTER_PATH` dir), so no global `deno jupyter --install` is needed.

## Phases

- **E1 — works on this machine** ✅: package split + rename, serializer, controller
  (Python/TypeScript/SQL), share/get + Delta, prompt cell with streaming renderer,
  settings, SecretStorage, runtimes from configured paths.
- **E2 — parity** ✅: TypeScript diagnostics + tsserver plugin, cell status bar
  toggles, ask-about-error, shared-values view, cache countdown + keep warm,
  context ring (VS Code + web), Pylance environment prompt, reopen-and-remember.
- **E3 — publishable** ✅: runtime setup walkthrough, Windows/macOS paths, CI
  matrix, icon, Marketplace README with privacy note (notebook content goes to
  Anthropic; no telemetry), CHANGELOG, packaging for Marketplace + Open VSX.
  Publishing itself waits for the publisher accounts (see PUBLISHING.md).

## Implementation notes

- *TypeScript checker*: TypeScript 7 (the native port) has no JS language-service
  API, so the extension bundles TypeScript 6.0.3 (aliased `typescript-6`) and its
  `lib.*.d.ts` files.
- *tsserver plugin*: `getExternalFiles` only attaches a file to a project; the
  plugin also appends the globals file to the host's `getScriptFileNames`. tsserver
  creates one plugin instance per project, and projects created after
  `configurePlugin` get the config as `info.config` in `create()`.

---

# TypeScript imports, cross-cell modules and the headless runner

Agreed on 2026-11-05, for the "TypeScript for AI engineering" course that runs in
these notebooks (its notebooks import Zod, the Anthropic SDK and friends, and are
checked and run headless in CI).

## The problem

Every TypeScript cell is checked as its own file. That is right for script cells
(declarations are global, as in the kernel), but a cell with an `import` is a
module: its names stay private, so later cells got "Cannot find name", and the
specifiers Deno understands (`npm:`, `jsr:`, `node:`, import-map names, URLs)
were simply ignored by the checkers (2307 was suppressed).

## The design (all in `packages/core`, shared by the three front ends)

| Piece | What it does |
|---|---|
| `cell-links.ts` | For a module cell: an **export appendix** added to the end of the cell's text (every position in the cell stays the same) and a **companion** file `<cell>.globals.d.ts` with `export import x = __c.x` inside `declare global`, which re-exposes every name, type-only imports and generics included. `let`/`var` names are declared with their type so later cells can still assign to them. |
| `module-shims.ts` | `modules.d.ts`: `declare module "npm:zod@4" { export * from "zod"; … }` per specifier; a shorthand `declare module "x";` (types `any`) while a package is still being fetched. A bare import-map name gets no shim: it resolves from `node_modules` directly. |
| `deno-resolver.ts` | `deno info --json <specifier>` **in the notebook's folder**, so its `deno.json` and `deno.lock` apply, exactly as for the kernel. The result becomes a **types dir**: `node_modules/<pkg>` links into Deno's npm cache (a junction on Windows, a copy as fallback), remote modules copied under `remote/<host>/…`, plus `modules.d.ts`. `collectTypes` returns the same layout as text for the browser. Failures are remembered briefly, then retried. |
| `checker.ts` | `CellChecker`: one TypeScript 6 language service per notebook; cells are virtual files `<notebook dir>/.polyglot-cell-<id>.ts`, so relative imports find real files. Bare specifiers imported by a cell are resolved as if imported from the types dir's `modules.d.ts` (TypeScript would otherwise walk up from the notebook's folder). Diagnostics inside the appendix are dropped; 2307/2792 are reported again. |

Each front end does the same dance: update the cells → mark new specifiers
*pending* (typed `any`, so nothing is flagged while a package downloads) →
resolve with Deno asynchronously → rewrite the types dir → check again. A
specifier Deno can't resolve gets no shim, so the cell shows **Cannot find
module** with `Deno: <its message>` appended.

- **VS Code** (`typecheck.ts`): the types dir lives in
  `<globalStorage>/types/notebooks/<sha256(path)[:16]>`. The tsserver plugin
  (`ts-plugin/index.ts`, TypeScript, bundled without `typescript`) adds the
  appendix and companion to `^/vscode-notebook-cell/…` files, resolves the
  companion's import to its cell by hand, resolves bare names from the notebook's
  `modules.d.ts`, and filters companion/appendix locations out of references,
  rename and definitions, so completions and hover know what the checker knows.
- **Web app**: Monaco's TypeScript worker is subclassed (`src/ts-worker/`): same
  appendix and companion, `getImportSpecifiers`. The server resolves a specifier
  with Deno (`GET /api/types/:nb?specifier=`) and returns the cumulative shims plus
  the declaration files; the browser installs them as extra libs (packages at
  `file:///node_modules/<pkg>/…`, so bare names resolve by walking up from the
  cells). `customWorkerPath` can't be used: Vite makes module workers, which have
  no `importScripts`, so the worker is a normal `?worker` entry.
- **CLI** (`packages/cli`): `polyglot-tutor run` type-checks with `CellChecker`
  (types dir in a temp folder), then runs code cells in order on core's `Runtime`.

## Kernels start in the notebook's folder

Deno reads `deno.json` from its working directory at start-up, and Jupyter only
starts kernels inside its root dir. So a session links
`<stateDir>/nb/<session id>` (a junction on Windows) to the notebook's folder and
starts its kernels at that path; the preludes still `chdir` there for safety.
`Runtime` takes an `env` option (the CLI sets `POLYGLOT_TUTOR_MODE` and `--env`
pairs) which the Jupyter server passes on to every kernel.

## Run All

Running more than one cell skips prompt cells in every front end: a Run All that
asked the tutor once per prompt cell would bill the API key for questions the
learner didn't just ask.

## Tests

Core: unit tests for links, shims, the resolver (parsed `deno info` output, and
one test against the real Deno that downloads `npm:zod@4`) and the checker. CLI:
tests on real kernels (mixed languages, runtime error, type error, `--mode`,
`deno.json` import map, `--timeout`, `--json`, arguments). Web: Playwright checks
for real Zod types across cells, hover, an unresolvable package, the import map
and Run All. VS Code: integration tests for the same, through the real tsserver.
Coverage runs under c8 (`npm run coverage`), reporting everything and gating only
the files new or changed on a branch.
- *Packaging*: vsce only includes `node_modules` entries it sees as production
  dependencies, which npm workspaces hide, so `scripts/package.mjs` packages from a
  clean staging folder where the tsserver plugin is a regular dependency.
- *Runtime setup*: uv and Deno come from their GitHub releases (SHA-256 checked);
  uv installs Python 3.13 into the extension's folder (`UV_PYTHON_INSTALL_DIR`)
  and the packages pinned in `requirements.txt`.

---

# Rust cells (evcxr)

Rust cells let a learner who profiles Python and ports a hot function to Rust
try the Rust version in the notebook itself, as TypeScript runs on Deno's kernel.

## The contract

| | |
|---|---|
| Cell | `metadata.polyglot.lang = "rust"`. `Lang` and `KernelLang` gain `"rust"`; `kernelOf("rust")` is `"rust"` (only SQL borrows another kernel). A plain evcxr notebook (kernelspec `rust`) opens with Rust cells. |
| Kernel | `evcxr_jupyter` **0.22.0** (0.23.0 was too new to adopt). Our own spec `polyglot-tutor-rust` ("Rust (Polyglot Tutor)", language `rust`, `interrupt_mode: message` as evcxr's own spec) in the private `JUPYTER_PATH`, like Deno's, so no `evcxr_jupyter --install`. |
| Finding it | `evcxr` runtime option: CLI `--evcxr` / `$POLYGLOT_EVCXR` / `$EVCXR_BIN`, server `$EVCXR_BIN`, VS Code `polyglotTutor.evcxrPath`; default `~/.cargo/bin/evcxr_jupyter` (`$CARGO_HOME/bin`), then PATH. `checkEvcxr()` runs `--help` (there is no `--version`) and checks that cargo and rustc run. Missing: `RuntimeUnavailableError("rust")`, whose message has the install command (`cargo install evcxr_jupyter --locked --version 0.22.0`, after rustup). |
| State | evcxr keeps variables, functions and types across cells, as Python does. |

## Decisions

| Question | Decision and why |
|---|---|
| Working directory | Jupyter starts the Rust kernel in `<stateDir>/nb/<id>-rust`, a link to the **notebook's own folder** (not the `deno.json` folder Deno needs), and the prelude also calls `std::env::set_current_dir`. Both matter: evcxr runs cells in a child process that it kills on an interrupt and restarts, and the new child starts in the kernel's folder, not where the prelude moved the old one. |
| Prelude | Rust code with **std only** (no `:dep`): chdir, a panic hook, and `share`/`get`. A `:dep` would download and compile serde_json on every kernel start (about 10 s here, and it needs the network). The prelude costs one compile instead, and runs again after a restart and after an interrupt. |
| Shared values | `share(name, json: impl AsRef<str>)` and `get(name) -> String` speak **JSON text** over the hub, with a tiny HTTP/1.1 client on `TcpStream`. Tables arrive as arrays of row objects (the hub converts Arrow, as for TypeScript); an array of objects shared from Rust becomes a table that Python gets as a DataFrame and SQL can query. Typed values are the learner's choice: `:dep serde_json` and parse. No `persist` from Rust (Python or TypeScript can persist a table Rust shared). Failures **panic**, so they fail the cell like a Python exception, rather than returning a `Result` (evcxr reports a `?` error as stderr text and a successful run, which a CLI run would count as passing). |
| Panics | evcxr reports a panic as stderr text and the run as `ok`. The prelude's panic hook prints a marker and the message (`{:?}`, one line); the Rust `Kernel` turns that line into an `error` output (`ename: "panic"`) and fails the run. That also hides evcxr's backtrace of generated code. Known gap: a `?` on an error in user code is still stderr + success. |
| Type checking | **None before running.** TypeScript is checked first because Deno runs ill-typed code; rustc refuses to, so evcxr's compile error, shown as the cell's error output (with rustc's code, e.g. E0308, and the span), is the check. A pre-run check would need rust-analyzer on evcxr's generated crate: a large dependency for the same message a second earlier. The CLI therefore has no Rust type-check step; a compile error fails the cell. |
| Interrupt | `interrupt_mode: message`: evcxr kills its child process. The cell stops at once, but **its variables are lost**; functions and types stay (evcxr recompiles them). The kernel queues the prelude again behind the interrupted cell. The tooltip says so. |
| Restart | A fresh evcxr; the prelude runs again. Restart & run all restarts every kernel. |
| Compile time | Measured on a 4-core Linux box: the kernel is ready about 3.5 s after it starts (evcxr start + the prelude's compile), the first user cell takes about 2 s, later cells 0.15 to 0.8 s, and a first `:dep serde_json` about 10 s. While the prelude compiles, the kernel shows "starting" in the status bars, whose tooltip explains the wait. |
| `:dep` and the network | evcxr's `:dep crate = "1"` downloads from crates.io and compiles once per kernel (cargo's registry cache is reused). Offline, only std and crates already cached work. Nothing in the prelude needs the network. |
| Platforms and CI | evcxr builds on Linux, macOS and Windows, but `cargo install` takes minutes (about 7 with 2 jobs here) and needs rustup. CI installs it on the Ubuntu job only, cached by version; macOS and Windows runs skip the Rust tests (each says why). The VS Code "Set Up Runtimes" doesn't install it, for the same reason; it reports Rust as optional. |
| Editors | The cell language id is `rust`: Monaco's built-in Rust tokenizer in the web app, VS Code's built-in Rust grammar in the extension (no rust-analyzer: completions would need the generated crate). `R` in command mode makes a Rust cell in both. ```` ```rust ```` blocks in answers are highlighted and insertable. |
| Status bars | The Rust kernel appears only for notebooks with Rust cells (or once it ran), so Python/TypeScript users see no "Rust off". |
| `kernelOf()` | `rust → rust`, `typescript → typescript`, everything else (Python, SQL) → `python`. |

## Tests

Core: the spec writer, `checkEvcxr` (missing, not evcxr, the real one), the
ipynb round-trip of Rust cells, the prelude's literals and panic parsing, and
`rust-kernel.test.ts`, which starts the real kernel through a `NotebookSession`
(state across cells and the start folder, compile error, panic, share/get with
Python, interrupt, restart). CLI: the example
`examples/python-and-rust.ipynb` and a notebook of failing, timing-out and
`--env` Rust cells. Web e2e: a `rust` section (kernel, `+ Rust`, Monaco
tokens, `R`, status bar, saved metadata). VS Code: running Rust cells and the
Rust command. All of them skip, saying why, without evcxr.

---

# Go cells (GoNB)

Go cells sit beside Rust as the second compiled language: Go is a common next
step after Python for services and tooling, and it compiles fast enough to run a
cell in well under a second.

## The contract

| | |
|---|---|
| Cell | `metadata.polyglot.lang = "go"`. `Lang` and `KernelLang` gain `"go"`; `kernelOf("go")` is `"go"`. A plain GoNB notebook (kernelspec `gonb`) opens with Go cells. |
| Kernel | [GoNB](https://github.com/janpfeifer/gonb) **0.11.5** (MIT; released 2026-07-27, the current release). Our own spec `polyglot-tutor-go` ("Go (Polyglot Tutor)", language `go`, `interrupt_mode: message` as GoNB's own) in the private `JUPYTER_PATH`, so no `gonb --install`. Its argv adds `--raw_error` (plain-text compile errors; GoNB's default is HTML, which the CLI and VS Code can't show as an error) and keeps GoNB's log to warnings and errors (`--logtostderr=false --stderrthreshold=WARNING --log_file=<devnull>`), since by default it logs every cell to the Jupyter server's stderr. |
| Tools | GoNB runs `go` (build every cell), `goimports` (adds a cell's imports) and, if present, `gopls` (completions in Jupyter; we don't ask for them). Pinned: goimports from golang.org/x/tools **v0.40.0**, gopls **v0.20.0**. Go **1.24.4** or later: GoNB 0.11.5's `go.mod` says 1.24.4, and gopls 0.20.0 is the last gopls that builds with Go 1.24 (0.21 needs 1.25, which a 1.24 `go` would download as a toolchain from proxy.golang.org; that works, but we don't depend on it). |
| Finding it | `gonb` runtime option: CLI `--gonb` / `$POLYGLOT_GONB` / `$GONB_BIN`, server `$GONB_BIN`, VS Code `polyglotTutor.gonbPath`, then the extension's managed copy; default `$GOBIN/gonb`, else `$GOPATH/bin` (first entry), else `~/go/bin/gonb`, then PATH. Go: `$GOROOT/bin`, PATH, then the installers' folders (`/usr/local/go/bin`, `C:\Program Files\Go\bin`, Homebrew's). `checkGonb()` runs `gonb -V`, `go env GOVERSION` (≥ 1.24.4) and looks for goimports next to GoNB or on PATH. The kernels' PATH gets GoNB's folder and Go's. Missing GoNB: `RuntimeUnavailableError("go")` with the three `go install` commands; GoNB without Go says to install Go from go.dev/dl, before GoNB is started (it would start, then fail on its first `go mod init`). |
| State | **Declarations, not values.** GoNB keeps every declaration (imports, functions, types, constants, package-level `var`s with their initialisers) and compiles them, with the current cell, into a new program for each cell. A value assigned while a cell ran is gone in the next cell. This is GoNB's design (it is what makes a cell a real Go program); the docs, the welcome tour, the example and the tutor's prompt all say so. |

## Decisions

| Question | Decision and why |
|---|---|
| Kernel | GoNB rather than an interpreter-based kernel (gophernotes runs Go on the yaegi interpreter): GoNB runs the real compiler, so every Go feature and module works, and its errors are the compiler's. |
| Working directory | Jupyter starts the Go kernel in `<stateDir>/nb/<id>-go`, a link to the **notebook's own folder** (like Rust), and the prelude starts with `%cd "<folder>"`, so `os.Getwd()` shows the real path, not the link. Each cell's program inherits GoNB's folder. GoNB runs `%` commands before the Go code, so even a prelude that fails to compile leaves the kernel in the folder. |
| Prelude | GoNB special commands plus Go declarations, **std only** (`encoding/json`, `net/http`; imports aliased `_pn…` so they can't clash with a learner's names): `share`, `get` and a request helper, which GoNB remembers like any declaration and compiles into every cell. The first compile on a machine builds net/http into Go's build cache (about 15 s here); after that the kernel is ready in about 2 s. A learner's `%reset` forgets them too, so the kernel runs the prelude again after a `%reset`. |
| Shared values | `share(name string, value any)` sends `encoding/json`'s encoding (exported fields, `json` tags); a slice of structs or maps becomes a table. `get[T any](name string) T` decodes into the type you name (`get[[]Sale]("sales")`, or `get[any]` for whatever it is): Go can't infer a return type, and a typed result is the Go way. Failures **panic**, so they fail the cell like a Python exception. |
| Errors | `--raw_error` compile errors arrive as `ERROR` with `go build`'s output for the generated `main.go` plus one traceback entry per error that GoNB maps to "Cell[N]: Line L". The Go `Kernel` turns that into `ename: "compile error"` with `cell [N], line L: message` lines (no generated file names). A panic arrives as stderr text and `exit status 2`: the panic's message (read from the run's stderr) becomes the error (`ename: "panic"`), and the goroutine trace stays in the stderr above it. Other exits keep GoNB's message (`exit status 3`, `signal: interrupt`). |
| Type checking | **None before running**, as for Rust: Go refuses to run ill-typed code, and the compile error (with the cell's line) is the check. `go vet` through GoNB would add a second compile per cell for warnings the tutor can explain from the code anyway; the CLI has no Go type-check step. |
| Interrupt | `interrupt_mode: message`: GoNB kills the cell's program. Nothing else is lost, since values don't outlive a cell anyway. |
| Restart | A fresh GoNB (new temporary module, no declarations); the prelude runs again. Restart & run all restarts every kernel. |
| Modules and the network | GoNB's `%autoget` fetches a module a cell imports (`go get`, from proxy.golang.org). Offline, only the standard library and modules already in the module cache work. Nothing in the prelude needs the network. |
| Platforms and CI | Linux and macOS are GoNB's supported platforms; native Windows support is new in GoNB 0.11 ("fresh from the oven", its README says) and is untested here. CI installs Go 1.24.7 and the pinned tools on the Ubuntu job (`go install`, about a minute, cached); macOS and Windows runs skip the Go tests (each says why). |
| Set Up Runtimes | Go itself isn't installed (a large toolchain with its own installers); when Go ≥ 1.24.4 is found, Set Up Runtimes offers to build GoNB, goimports and gopls with it into the extension's folder (`GOBIN=<storage>/runtimes/go/bin`, about a minute). Without Go it says where to get it; it never counts against "ready". |
| Editors | The cell language id is `go`: Monaco's Go tokenizer in the web app (tabs, as gofmt), VS Code's built-in Go grammar in the extension (no gopls completions: they would need GoNB's generated module). `G` in command mode makes a Go cell in both (free in the web app and in VS Code's notebook keys). ```` ```go ```` blocks in answers are highlighted and insertable. |
| Status bars | The Go kernel appears only for notebooks with Go cells (or once it ran). Its tooltip explains declarations vs values and the start-up compile. |
| `kernelOf()` | `sql → python`; every other language is its own kernel. |

## Tests

Core: the spec writer, `defaultGonb`, `findGoBin`, `checkGonb` (missing, not
GoNB, no Go, old Go, no goimports, the real one), the ipynb round-trip of Go cells
and GoNB notebooks, the prelude, `goError` (compile errors, panics, other exits),
the tutor's view of a Go cell, and `go-kernel.test.ts`, which starts the real
kernel through a `NotebookSession` (declarations vs values, the folder, compile
error, panic, share/get with Python, `%reset`, interrupt, restart). CLI: the
example `examples/python-and-go.ipynb` and a notebook of failing, timing-out and
`--env` Go cells, plus a missing GoNB. Web e2e: a `go` section (kernel, `+ Go`,
Monaco tokens and tabs, `G`, status bar, saved metadata). VS Code: running Go
cells and the Go command; `installGonb` with a fake `go`. All of them skip,
saying why, without GoNB and Go.

