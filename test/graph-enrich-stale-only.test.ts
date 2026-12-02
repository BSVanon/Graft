import { test } from "node:test";
import assert from "node:assert/strict";
import { enrichGraph } from "../src/graph/enrich.js";
import type { CruxSummarizer, FileCruxInput, NodeCrux } from "../src/ai/crux.js";
import type { NodeV1 } from "../src/graph/types.js";

class RecordingCrux implements CruxSummarizer {
  calls: FileCruxInput[] = [];

  async describeFile(input: FileCruxInput): Promise<NodeCrux[]> {
    this.calls.push(input);
    return input.nodes.map((n) => ({
      id: n.id,
      summary: `summary for ${n.id}`,
      crux_start: 0,
      crux_end: 0,
    }));
  }
}

function node(path: string, name: string, bodyHash: string): NodeV1 {
  return {
    id: `${path}#${name}`,
    name,
    kind: "function",
    path,
    span: "L1-L3",
    signature: `${name}()`,
    exported: true,
    origin: "ast",
    body_hash: bodyHash,
    summary_state: "pending",
    summary: null,
    crux: null,
  };
}

function stalePrior(path: string, name: string): NodeV1 {
  return {
    ...node(path, name, "old-body"),
    summary_state: "ready",
    summary: "old summary",
  };
}

const source = "function example() {\n  return 1;\n}\n";

test("--stale-only summarizes stale symbols but leaves pending symbols in other files", async () => {
  const stale = node("src/a.ts", "a", "new-body");
  const pending = node("src/b.ts", "b", "new-body");
  const summarizer = new RecordingCrux();
  const stats = await enrichGraph(
    [stale, pending],
    new Map([[stale.id, stalePrior(stale.path, stale.name)]]),
    new Map([[stale.path, source], [pending.path, source]]),
    { summarizer, staleOnly: true, concurrency: 1 },
  );

  assert.deepEqual(summarizer.calls.map((call) => call.path), [stale.path]);
  assert.equal(stale.summary_state, "ready");
  assert.equal(pending.summary_state, "pending");
  assert.equal(stats.pending, 1);
});

test("--stale-only sends only stale symbols when a file also has pending symbols", async () => {
  const stale = node("src/same.ts", "a", "new-body");
  const pending = node("src/same.ts", "b", "new-body");
  const summarizer = new RecordingCrux();
  await enrichGraph(
    [stale, pending],
    new Map([[stale.id, stalePrior(stale.path, stale.name)]]),
    new Map([[stale.path, source]]),
    { summarizer, staleOnly: true, concurrency: 1 },
  );

  assert.equal(summarizer.calls.length, 1);
  assert.deepEqual(summarizer.calls[0]?.nodes.map((n) => n.id), [stale.id]);
  assert.equal(stale.summary_state, "ready");
  assert.equal(pending.summary_state, "pending");
});

test("the default still summarizes stale and pending symbols", async () => {
  const stale = node("src/a.ts", "a", "new-body");
  const pending = node("src/b.ts", "b", "new-body");
  const summarizer = new RecordingCrux();
  const stats = await enrichGraph(
    [stale, pending],
    new Map([[stale.id, stalePrior(stale.path, stale.name)]]),
    new Map([[stale.path, source], [pending.path, source]]),
    { summarizer, concurrency: 1 },
  );

  assert.deepEqual(summarizer.calls.map((call) => call.path), [stale.path, pending.path]);
  assert.equal(stale.summary_state, "ready");
  assert.equal(pending.summary_state, "ready");
  assert.equal(stats.computed, 2);
});
