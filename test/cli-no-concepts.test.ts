/**
 * `graft build --deep --no-concepts`, at the process boundary.
 *
 * The flag skips the concept pass (`engine.init`) and still runs the symbol
 * summary pass (`engine.graph`) over everything, including symbols that were
 * never summarized — unlike `--stale-only`, which skips those too. It exists for
 * a repo whose concept step keeps getting cut off before the symbol pass starts.
 *
 * A local server stands in for the provider so the requests the CLI makes can be
 * counted. It must be served asynchronously: `spawnSync` would block this
 * process's event loop, and with it the server the child is waiting on.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { runCli, tmpRepo } from "./helpers.js";
import type { GraphV1 } from "../src/graph/types.js";

interface ChatBody {
  tools?: { function?: { name?: string } }[];
  messages?: { role: string; content: unknown }[];
}

interface Stub {
  url: string;
  /** Requests that belong to the concept pass. */
  conceptRequests: () => number;
  /** Requests that belong to the symbol summary (crux) pass. */
  symbolRequests: () => number;
  close: () => Promise<void>;
}

/**
 * Classify a chat request by its shape. The concept pass makes two kinds of call:
 * a plain-text per-file summary (system prompt "You document source code…") and a
 * forced `record_graph` tool call for synthesis ("You build an ARCHITECTURE
 * graph…"). The symbol pass makes only forced `record_symbols` tool calls.
 */
function isConceptRequest(body: ChatBody): boolean {
  const names = (body.tools ?? []).map((t) => t.function?.name);
  if (names.includes("record_graph")) return true;
  const system = body.messages?.find((m) => m.role === "system")?.content;
  return typeof system === "string" && system.startsWith("You document source code");
}

async function readBody(req: IncomingMessage): Promise<string> {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  return raw;
}

/** A provider that answers the symbol pass with one valid summary per target id. */
async function stubProvider(): Promise<Stub> {
  let concept = 0;
  let symbol = 0;
  const server: Server = createServer((req, res) => {
    void readBody(req).then((raw) => {
      const body = JSON.parse(raw) as ChatBody;
      const reply = (message: Record<string, unknown>, finish: string) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id: "stub", object: "chat.completion", created: 0, model: "test-model",
          choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason: finish }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }));
      };
      if (isConceptRequest(body)) {
        concept++;
        reply({ content: "stub concept text" }, "stop");
        return;
      }
      symbol++;
      const user = String(body.messages?.find((m) => m.role === "user")?.content ?? "");
      const ids = [...user.matchAll(/\bid=(\S+)/g)].map((m) => m[1]);
      const symbols = ids.map((id) => ({ id, summary: `stub summary of ${id}`, crux_start: 0, crux_end: 0 }));
      reply({
        content: null,
        tool_calls: [{ id: "call_1", type: "function", function: { name: "record_symbols", arguments: JSON.stringify({ symbols }) } }],
      }, "tool_calls");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (addr === null || typeof addr === "string") throw new Error("no port");
  return {
    url: `http://127.0.0.1:${addr.port}/v1`,
    conceptRequests: () => concept,
    symbolRequests: () => symbol,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function repo(): string {
  const d = tmpRepo("noconcepts");
  mkdirSync(join(d, "src"), { recursive: true });
  writeFileSync(join(d, "src", "m.ts"), "export function run(): number {\n  return 1;\n}\n");
  writeFileSync(join(d, "src", "n.ts"), "export function go(): number {\n  return 2;\n}\n");
  return d;
}

async function runBuild(dir: string, baseUrl: string, extra: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const child = spawn(
    process.execPath,
    [
      "--import", "tsx", "src/cli.ts",
      "--provider", "openai", "--api-key", "test-key", "--base-url", baseUrl, "--model", "test-model",
      "build", dir, "--deep", "-j", "1", ...extra,
    ],
    // No transport retries, so a wrong stub answer fails fast instead of backing off.
    { env: { ...process.env, GRAFT_LLM_RETRIES: "0" } },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (c: string) => (stdout += c));
  child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c));
  const status = await new Promise<number | null>((resolve) => child.on("close", resolve));
  return { status, stdout, stderr };
}

test("--no-concepts skips the concept pass and still summarizes never-summarized symbols", async () => {
  const stub = await stubProvider();
  try {
    const d = repo();
    const r = await runBuild(d, stub.url, ["--no-concepts"]);

    assert.equal(r.status, 0, `expected a clean build\n${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /concepts: skipped \(--no-concepts\)/);
    assert.equal(stub.conceptRequests(), 0, "the concept pass must make no request");
    assert.ok(stub.symbolRequests() > 0, "the symbol pass must have run");

    const graph = JSON.parse(readFileSync(join(d, "graft", ".graph", "wiring.json"), "utf8")) as GraphV1;
    const symbols = graph.nodes.filter((n) => n.kind === "function");
    assert.equal(symbols.length, 2, "both fixture functions are in the graph");
    for (const n of symbols) {
      assert.equal(n.summary_state, "ready", `${n.id} was never summarized before, so it must be summarized now`);
      assert.match(n.summary ?? "", /^stub summary of /);
    }
  } finally {
    await stub.close();
  }
});

test("--no-concepts on a workspace parent exits 1 with the per-repo message", () => {
  // A parent with no .git of its own and two git children is a workspace build root.
  const parent = tmpRepo("noconcepts-ws");
  for (const child of ["a", "b"]) {
    mkdirSync(join(parent, child, ".git"), { recursive: true });
    writeFileSync(join(parent, child, "m.ts"), "export const m = 1;\n");
  }
  const r = runCli([
    "--provider", "openai", "--api-key", "test-key", "--base-url", "http://127.0.0.1:9/v1", "--model", "test-model",
    "build", parent, "--deep", "--no-concepts",
  ]);
  assert.equal(r.status, 1, r.describe());
  assert.match(r.stderr, /--no-concepts works per repo, not on a workspace parent; run it in each child repo/);
});
