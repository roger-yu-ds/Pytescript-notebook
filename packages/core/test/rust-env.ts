// Where the Rust kernel tests find evcxr_jupyter: $POLYGLOT_EVCXR, $EVCXR_BIN, cargo's bin dir, or PATH.

import { checkEvcxr, defaultEvcxr } from "../src/runtimes.ts";

export async function findEvcxrForTests(): Promise<string | undefined> {
  for (const c of [process.env.POLYGLOT_EVCXR, process.env.EVCXR_BIN, defaultEvcxr(), "evcxr_jupyter"]) {
    if (c && (await checkEvcxr(c)).ok) return c;
  }
  return undefined;
}
