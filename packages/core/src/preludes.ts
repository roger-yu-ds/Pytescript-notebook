// Code run silently in each kernel when it starts (and after every restart).
// It defines share()/get() talking to the backend hub, and — in Python — the
// DuckDB connection that SQL cells run on.

const lit = (s: string) => JSON.stringify(s); // safe string literal for Python, TS and Go

export interface PreludeOptions {
  hubUrl: string; // this notebook's namespace on the share/get hub
  token: string; // hub token (sent as x-polyglot-token)
  dataDir: string; // where this notebook's Delta tables live
  cwd: string; // the notebook's folder (relative paths in cells resolve here)
}

export function pythonPrelude({ hubUrl, token, dataDir, cwd }: PreludeOptions): string {
  return `
def __pn_setup():
    import json, os, re, urllib.request, urllib.error, urllib.parse
    # First, before anything that can fail (a missing package below): relative
    # paths in cells resolve from the notebook's folder, as in Jupyter.
    os.chdir(${lit(cwd)})
    import duckdb, pyarrow as pa
    from IPython import get_ipython

    URL, TOKEN, DATA = ${lit(hubUrl)}, ${lit(token)}, ${lit(dataDir)}
    ip = get_ipython()

    def _sqlpath(p):  # a path inside a SQL string literal
        return p.replace("\\\\", "/").replace("'", "''")
    con = duckdb.connect()
    con.execute("SET python_scan_all_frames = true")  # SQL can see your DataFrames by name
    seen = {}

    # Delta Lake: delta-rs writes, DuckDB's delta extension reads (incl. time travel).
    try:
        con.execute("INSTALL delta; LOAD delta")
        delta_sql = True
        con.execute(f"CREATE OR REPLACE MACRO delta_at(name, v) AS TABLE SELECT * FROM delta_scan('{_sqlpath(DATA)}/' || name, version => v)")
    except Exception:
        delta_sql = False  # offline first run: fall back to Arrow datasets (no SQL time travel)

    def _req(method, name="", data=None, ctype=None, query=None):
        url = URL + ("/" + urllib.parse.quote(name, safe="") if name else "")
        if query:
            url += "?" + urllib.parse.urlencode(query)
        headers = {"x-polyglot-token": TOKEN}
        if ctype:
            headers["content-type"] = ctype
        r = urllib.request.Request(url, data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(r) as resp:
                return resp.headers.get("content-type", ""), resp.read()
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None, None
            raise RuntimeError(e.read().decode() or str(e)) from None

    def _to_arrow(value):
        if isinstance(value, pa.Table):
            return value
        try:
            import pandas as pd
            if isinstance(value, pd.DataFrame):
                return pa.Table.from_pandas(value, preserve_index=False)
        except ImportError:
            pass
        if hasattr(value, "to_arrow"):  # polars, duckdb relations
            return value.to_arrow()
        if isinstance(value, list) and value and all(isinstance(r, dict) for r in value):
            return pa.Table.from_pylist(value)
        return None

    def _arrow_bytes(table):
        sink = pa.BufferOutputStream()
        with pa.ipc.new_stream(sink, table.schema) as w:
            w.write_table(table)
        return sink.getvalue().to_pybytes()

    def _forget(name):
        for stmt in (f'DROP VIEW IF EXISTS "{name}"',):
            try:
                con.execute(stmt)
            except Exception:
                pass
        try:
            con.unregister(name)
        except Exception:
            pass

    # ---- Delta persistence ----
    def _dpath(name):
        if not re.fullmatch(r"[A-Za-z_][\\w]*", name):
            raise ValueError("persisted names must be identifiers, e.g. sales_2024")
        return os.path.join(DATA, name)

    def _persisted():
        if not os.path.isdir(DATA):
            return []
        return sorted(n for n in os.listdir(DATA) if os.path.isdir(os.path.join(DATA, n, "_delta_log")))

    def _register_delta(name):
        from deltalake import DeltaTable
        _forget(name)
        if delta_sql:
            con.execute(f"CREATE VIEW \\"{name}\\" AS SELECT * FROM delta_scan('{_sqlpath(_dpath(name))}')")
        else:
            con.register(name, DeltaTable(_dpath(name)).to_pyarrow_dataset())

    def _write_delta(name, table):
        from deltalake import write_deltalake, DeltaTable
        os.makedirs(DATA, exist_ok=True)
        write_deltalake(_dpath(name), table, mode="overwrite", schema_mode="overwrite")
        _register_delta(name)
        return DeltaTable(_dpath(name)).version()

    def share(name, value, persist=False):
        """Share a value with the other languages. DataFrames/tables become SQL tables too.
        persist=True also saves a table as a versioned Delta table that survives restarts."""
        __tracebackhide__ = True
        table = _to_arrow(value)
        if table is not None:
            _req("PUT", name, _arrow_bytes(table), "application/vnd.apache.arrow.stream", {"from": "python"})
            if persist:
                v = _write_delta(name, table)
                print(f'⇄ shared "{name}": table {table.num_rows}×{table.num_columns} · saved as Delta v{v}')
            else:
                _forget(name)
                con.register(name, table)
                print(f'⇄ shared "{name}": table {table.num_rows}×{table.num_columns}')
        else:
            if persist:
                raise ValueError("persist=True only works for tables (DataFrames, lists of dicts, Arrow tables)")
            _req("PUT", name, json.dumps(value, default=str).encode(), "application/json", {"from": "python"})
            print(f'⇄ shared "{name}"')

    def get(name, version=None):
        """Get a value shared from any language. Tables come back as pandas DataFrames.
        For persisted (Delta) tables, version=N reads an older version."""
        __tracebackhide__ = True
        if version is not None:
            if name not in _persisted():
                raise KeyError(f'"{name}" is not a persisted table, so it has no versions.')
            from deltalake import DeltaTable
            return DeltaTable(_dpath(name), version=version).to_pandas()
        ctype, body = _req("GET", name, query={"format": "arrow"})
        if body is None:
            if name in _persisted():
                from deltalake import DeltaTable
                return DeltaTable(_dpath(name)).to_pandas()
            raise KeyError(f'Nothing has been shared as "{name}" yet.')
        if "arrow" in ctype:
            return pa.ipc.open_stream(body).read_all().to_pandas()
        return json.loads(body)

    def history(name):
        """Versions of a persisted (Delta) table."""
        import pandas as pd
        from deltalake import DeltaTable
        if name not in _persisted():
            raise KeyError(f'"{name}" is not a persisted table. Use share("{name}", df, persist=True).')
        rows = DeltaTable(_dpath(name)).history()
        return pd.DataFrame([{"version": r.get("version"), "timestamp": pd.to_datetime(r.get("timestamp"), unit="ms"), "operation": r.get("operation")} for r in rows])

    def _persist_from_hub(name):
        # Called by the backend when TypeScript shares with persist: true.
        _, data = _req("GET", name, query={"format": "arrow"})
        return _write_delta(name, pa.ipc.open_stream(data).read_all())

    def _publish(name):
        # Called by the backend when another language asks for a persisted table the hub doesn't hold.
        from deltalake import DeltaTable
        table = DeltaTable(_dpath(name)).to_pyarrow_table()
        _req("PUT", name, _arrow_bytes(table), "application/vnd.apache.arrow.stream", {"from": "python"})

    def _sync():
        # Register tables shared from other languages so SQL can query them by name.
        _, body = _req("GET")
        for item in json.loads(body or b"[]"):
            if item["name"] in _persisted():
                continue  # already a view over the Delta table
            if item["kind"] == "table" and item["from"] != "python" and seen.get(item["name"]) != item["version"]:
                _, data = _req("GET", item["name"], query={"format": "arrow"})
                _forget(item["name"])
                con.register(item["name"], pa.ipc.open_stream(data).read_all())
                seen[item["name"]] = item["version"]

    def sql(query, as_name=None):
        __tracebackhide__ = True
        _sync()
        try:
            rel = con.sql(query)
        except duckdb.Error as e:
            raise RuntimeError(f"SQL error: {e}") from None
        if rel is None:
            return None
        df = rel.df()
        if as_name:
            ip.user_ns[as_name] = df
            share(as_name, df)
        return df

    for name in _persisted():  # tables saved in earlier sessions are queryable right away
        try:
            _register_delta(name)
        except Exception as e:
            print(f"could not load persisted table {name}: {e}")

    ip.user_ns.update(share=share, get=get, history=history, __pn_sql=sql, __pn_duckdb=con,
                      __pn_persist=_persist_from_hub, __pn_publish=_publish)

__pn_setup()
del __pn_setup
`;
}

export function denoPrelude({ hubUrl, token, cwd }: PreludeOptions): string {
  return `
{
  Deno.chdir(${lit(cwd)});
  const URL = ${lit(hubUrl)};
  const headers = { "x-polyglot-token": ${lit(token)} };
  const isRows = (v: unknown) =>
    Array.isArray(v) && v.length > 0 && v.every((r) => r !== null && typeof r === "object" && !Array.isArray(r) && !(r instanceof Date));

  (globalThis as any).share = async (name: string, value: unknown, opts: { persist?: boolean } = {}): Promise<void> => {
    const table = isRows(value);
    if (opts.persist && !table) throw new Error("persist only works for tables (non-empty arrays of objects)");
    const res = await fetch(\`\${URL}/\${encodeURIComponent(name)}?from=typescript\${opts.persist ? "&persist=1" : ""}\`, {
      method: "PUT",
      headers: { ...headers, "content-type": "application/json", "x-polyglot-kind": table ? "table" : "json" },
      body: JSON.stringify(value),
    });
    if (!res.ok) throw new Error(\`share failed: \${await res.text()}\`);
    const item = await res.json();
    console.log(\`⇄ shared "\${name}": \${item.summary}\`);
  };

  (globalThis as any).get = async (name: string): Promise<any> => {
    const res = await fetch(\`\${URL}/\${encodeURIComponent(name)}?format=json\`, { headers });
    if (res.status === 404) throw new Error(\`Nothing has been shared as "\${name}" yet.\`);
    if (!res.ok) throw new Error(\`get failed: \${await res.text()}\`);
    return await res.json();
  };
}
`;
}

/** Wrap a SQL cell so it runs on DuckDB in the Python kernel. `-- as: name` on the first line saves + shares the result. */
export function sqlToPython(query: string): string {
  const as = /^\s*--\s*as:\s*([A-Za-z_]\w*)/.exec(query)?.[1];
  let bin = "";
  for (const byte of new TextEncoder().encode(query)) bin += String.fromCharCode(byte);
  const b64 = btoa(bin);
  return `__pn_sql(__import__("base64").b64decode("${b64}").decode(), ${as ? lit(as) : "None"})`;
}

/** A Rust string literal (escapes quotes, backslashes and control characters). */
export const rustLit = (s: string) =>
  `"${s.replace(/[\\"]/g, (c) => `\\${c}`).replace(/[\u0000-\u001f\u007f]/g, (c) => `\\u{${c.charCodeAt(0).toString(16)}}`)}"`;

/** What the Rust prelude's panic hook writes to stderr before the message (see Kernel: it becomes an error output). */
export const RUST_PANIC_MARKER = "\u0001polyglot-panic\u0001";

/**
 * The Rust (evcxr) prelude: chdir to the notebook's folder, a panic hook, and
 * share()/get() for JSON text over the hub, with std only (no :dep, so no
 * network and no extra compile). Tables arrive as JSON arrays of row objects;
 * an array of objects shared from Rust becomes a table for Python and SQL.
 * Parse the text with serde_json (`:dep serde_json`) when you want typed values.
 *
 * evcxr reports a panic as stderr text and the run as a success, so the hook
 * prints the message (Debug-quoted, on one line) after RUST_PANIC_MARKER and
 * the kernel turns it into an error. share() and get() panic on failure, so
 * they fail the cell like their Python and TypeScript twins raise.
 */
export function rustPrelude({ hubUrl, token, cwd }: PreludeOptions): string {
  const url = new URL(hubUrl);
  return `
std::env::set_current_dir(${rustLit(cwd)}).ok();
std::panic::set_hook(Box::new(|info| {
    let payload = info.payload();
    let message = payload.downcast_ref::<&str>().map(|s| s.to_string()).or_else(|| payload.downcast_ref::<String>().cloned()).unwrap_or_else(|| "Box<dyn Any>".to_string());
    eprintln!("${RUST_PANIC_MARKER.replace(/\u0001/g, "\\u{1}")}{:?}", message);
}));

fn __pn_http(method: &str, name: &str, body: &str) -> Result<(u16, String), String> {
    use std::io::{Read, Write};
    let host = ${rustLit(url.host)};
    let mut target = String::from(${rustLit(url.pathname)});
    if !name.is_empty() {
        target.push('/');
        for b in name.bytes() {
            if b.is_ascii_alphanumeric() || b"-._~".contains(&b) { target.push(b as char) } else { target.push_str(&format!("%{b:02X}")) }
        }
    }
    target.push_str(if method == "PUT" { "?from=rust" } else { "?format=json" });
    let unreachable = |e: std::io::Error| format!("could not reach Polyglot Tutor's share/get hub: {e}");
    let mut stream = std::net::TcpStream::connect(host).map_err(unreachable)?;
    let head = format!(
        "{method} {target} HTTP/1.1\\r\\nhost: {host}\\r\\nx-polyglot-token: ${token}\\r\\ncontent-type: application/json\\r\\nx-polyglot-kind: table\\r\\ncontent-length: {}\\r\\nconnection: close\\r\\n\\r\\n",
        body.len()
    );
    stream.write_all(head.as_bytes()).and_then(|_| stream.write_all(body.as_bytes())).map_err(unreachable)?;
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).map_err(unreachable)?;
    let split = raw.windows(4).position(|w| w == b"\\r\\n\\r\\n").ok_or("the hub sent a malformed response")?;
    let headers = String::from_utf8_lossy(&raw[..split]).to_ascii_lowercase();
    let status: u16 = headers.split(' ').nth(1).and_then(|s| s.parse().ok()).ok_or("the hub sent a malformed response")?;
    let mut rest = &raw[split + 4..];
    let mut body = Vec::new();
    if headers.contains("transfer-encoding: chunked") {
        loop {
            let eol = rest.windows(2).position(|w| w == b"\\r\\n").ok_or("the hub sent a malformed chunk")?;
            let size = usize::from_str_radix(String::from_utf8_lossy(&rest[..eol]).trim(), 16).map_err(|e| e.to_string())?;
            if size == 0 { break; }
            body.extend_from_slice(&rest[eol + 2..eol + 2 + size]);
            rest = &rest[eol + 4 + size..];
        }
    } else {
        body = rest.to_vec();
    }
    Ok((status, String::from_utf8(body).map_err(|e| e.to_string())?))
}

/// Share a value with the other languages, as JSON text (e.g. from serde_json::to_string).
/// An array of objects becomes a table, which Python gets as a DataFrame and SQL can query.
/// Panics if the hub refuses it (e.g. the text isn't JSON).
#[allow(dead_code)]
fn share(name: &str, json: impl AsRef<str>) {
    if let Err(e) = __pn_share(name, json.as_ref()) { panic!("{e}") }
}

/// Get a value shared from any language, as JSON text (tables are arrays of row objects).
/// Panics if nothing has been shared under that name.
#[allow(dead_code)]
fn get(name: &str) -> String {
    __pn_get(name).unwrap_or_else(|e| panic!("{e}"))
}

fn __pn_share(name: &str, json: &str) -> Result<(), String> {
    match __pn_http("PUT", name, json)? {
        (200, item) => {
            // The hub answers with the item as JSON; its summary is a plain string.
            let mut summary = String::new();
            let mut escaped = false;
            for c in item.split("\\"summary\\":\\"").nth(1).unwrap_or("").chars() {
                match (escaped, c) {
                    (true, _) => { summary.push(c); escaped = false }
                    (false, '\\\\') => escaped = true,
                    (false, '"') => break,
                    _ => summary.push(c),
                }
            }
            println!("⇄ shared \\"{name}\\": {summary}");
            Ok(())
        }
        (_, text) => Err(format!("share failed: {text}")),
    }
}

fn __pn_get(name: &str) -> Result<String, String> {
    match __pn_http("GET", name, "")? {
        (200, text) => Ok(text),
        (404, _) => Err(format!("Nothing has been shared as \\"{name}\\" yet.")),
        (_, text) => Err(format!("get failed: {text}")),
    }
}
`;
}

/** A path for a GoNB special command such as `%cd` (double quotes; backslash escapes quotes and backslashes). */
export const gonbArg = (s: string) => `"${s.replace(/[\\"]/g, (c) => `\\${c}`)}"`;

/**
 * The Go (GoNB) prelude: `%cd` to the notebook's folder, then share() and
 * get() over the hub with the standard library only (encoding/json and
 * net/http). GoNB keeps declarations from cell to cell and compiles them
 * into every cell's program, so these functions are there in every cell.
 * The imports are aliased (_pn…) so they can't clash with a learner's names.
 *
 * share() sends any value encoding/json can encode; a slice of structs or
 * maps arrives as a table for Python and SQL. get[T]() decodes the JSON into
 * T (tables are arrays of row objects). Both panic on failure, so the cell's
 * program exits with the message and the cell fails, as their Python and
 * TypeScript twins raise.
 */
export function goPrelude({ hubUrl, token, cwd }: PreludeOptions): string {
  return `%cd ${gonbArg(cwd)}
import (
	_pnbytes "bytes"
	_pnjson "encoding/json"
	_pnfmt "fmt"
	_pnio "io"
	_pnhttp "net/http"
	_pnurl "net/url"
)

const _pnHub = ${lit(hubUrl)}
const _pnToken = ${lit(token)}

func _pnRequest(method, name, query string, body []byte) (int, []byte) {
	req, err := _pnhttp.NewRequest(method, _pnHub+"/"+_pnurl.PathEscape(name)+query, _pnbytes.NewReader(body))
	if err != nil {
		panic(err.Error())
	}
	req.Header.Set("x-polyglot-token", _pnToken)
	req.Header.Set("content-type", "application/json")
	req.Header.Set("x-polyglot-kind", "table")
	res, err := _pnhttp.DefaultClient.Do(req)
	if err != nil {
		panic("could not reach Polyglot Tutor's share/get hub: " + err.Error())
	}
	defer res.Body.Close()
	text, err := _pnio.ReadAll(res.Body)
	if err != nil {
		panic("could not read the share/get hub's answer: " + err.Error())
	}
	return res.StatusCode, text
}

// share sends a value to the other languages as JSON (encoding/json's rules: exported struct fields, json tags).
// A slice of structs or maps becomes a table, which Python gets as a DataFrame and SQL can query.
// It panics if the value can't be encoded or the hub refuses it.
func share(name string, value any) {
	body, err := _pnjson.Marshal(value)
	if err != nil {
		panic(_pnfmt.Sprintf("share(%q): %v", name, err))
	}
	status, text := _pnRequest("PUT", name, "?from=go", body)
	if status != 200 {
		panic("share failed: " + string(text))
	}
	var item struct {
		Summary string \`json:"summary"\`
	}
	_ = _pnjson.Unmarshal(text, &item)
	_pnfmt.Printf("⇄ shared %q: %s\\n", name, item.Summary)
}

// get returns a value shared from any language, decoded from JSON into T:
// rows := get[[]Sale]("sales") (tables are slices of row objects), or get[any]("x").
// It panics if nothing has been shared under that name or the JSON doesn't fit T.
func get[T any](name string) T {
	status, text := _pnRequest("GET", name, "?format=json", nil)
	if status == 404 {
		panic(_pnfmt.Sprintf("Nothing has been shared as %q yet.", name))
	}
	if status != 200 {
		panic("get failed: " + string(text))
	}
	var value T
	if err := _pnjson.Unmarshal(text, &value); err != nil {
		panic(_pnfmt.Sprintf("get(%q): %v", name, err))
	}
	return value
}
`;
}
