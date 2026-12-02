// Where the Go kernel tests find GoNB: $POLYGLOT_GONB, $GONB_BIN, go install's bin dir, or PATH.

import { checkGonb, defaultGonb } from "../src/runtimes.ts";

export async function findGonbForTests(): Promise<string | undefined> {
  for (const c of [process.env.POLYGLOT_GONB, process.env.GONB_BIN, defaultGonb(), "gonb"]) {
    if (c && (await checkGonb(c)).ok) return c;
  }
  return undefined;
}
