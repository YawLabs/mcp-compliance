import { rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getTestDefinitionMap } from "../definitions/index.js";
import { createHarness } from "../harness.js";
import { createModernClient, exchangeEndOf, type ModernClient } from "../modern/client.js";
import { META } from "../modern/meta.js";
import { createRecorder, type Recorder } from "../recorder.js";
import { MODERN_SPEC_VERSION, specBaseFor } from "../spec.js";
import { createModernState, type ModernState, type ModernSuiteContext } from "../suites/modern/context.js";
import { POSTHOC_IDS, runPostHoc } from "../suites/modern/posthoc.js";
import { createHttpTransport } from "../transport/http.js";
import type { Transport, TransportKind } from "../transport/index.js";
import { createStdioTransport } from "../transport/stdio.js";
import type { TestResult } from "../types.js";
import { MODERN_FIXTURE, passedIds, runModern, startHttpFixture, stdioFixture } from "./helpers/modern-fixture.js";

/**
 * The eight post-hoc (recorder-scanning) tests of the 2026-07-28 suite.
 *
 * Positive runs go through the real suite. The negative runs cannot: a
 * post-hoc check only sees what the other modules put on the wire, and
 * the fixture tools that trigger each violation (progress, logger,
 * needs_input, fail) are called by modules this file must not depend
 * on. So each knob run builds the suite context by hand around a real
 * fixture process, issues the one call that provokes the violation, and
 * then runs `runPostHoc` over the recording -- the recorder, client and
 * transport are the production ones, only the trigger is scripted.
 *
 * Shapes the fixture cannot produce (a gateway's non-JSON-RPC 401 body,
 * a null-id -32600 at HTTP 200, a reply to a client notification that
 * arrives after the next request went out, a null-id reply to one of
 * three overlapping requests) come from a node:http stub, a scripted
 * stdio child, or a hand-scripted recorder, scanned by the same
 * `runPostHoc`.
 */

const ALL_PASS = Object.fromEntries(POSTHOC_IDS.map((id) => [id, "pass"]));
/**
 * Generous: the first call on a stdio scan lands on a cold process, and
 * under a parallel vitest run a spawn can take well over a second. A
 * trigger that times out is swallowed by `fire`, and the check under
 * test then passes vacuously -- a false red for this file, not the suite.
 */
const TIMEOUT = 8000;
/** For the one trigger that is EXPECTED never to resolve (a null-id reply on stdio). */
const SHORT_TIMEOUT = 1500;

const EMPTY_STATE: ModernState = createModernState();

interface ContextOptions {
  clientCapabilities?: Record<string, unknown>;
  state?: Partial<ModernState>;
  /** The run-wide `--retries`, which the post-hoc checks must not honour. */
  retries?: number;
}

function makeContext(transport: Transport, opts: ContextOptions = {}): ModernSuiteContext {
  const harness = createHarness({
    definitions: getTestDefinitionMap(MODERN_SPEC_VERSION),
    specBase: specBaseFor(MODERN_SPEC_VERSION),
    transportKind: transport.kind,
    retries: opts.retries,
  });
  const recorder = createRecorder();
  transport.onMessage((m, meta) => recorder.recordReceived(m, meta));
  let id = 1000;
  const client = createModernClient({
    transport,
    recorder,
    nextId: () => id++,
    timeout: TIMEOUT,
    protocolVersion: MODERN_SPEC_VERSION,
    clientCapabilities: opts.clientCapabilities ?? { elicitation: {} },
    clientInfo: { name: "mcp-compliance-test", version: "0.0.0" },
  });
  return {
    harness,
    client,
    recorder,
    transport,
    kind: transport.kind,
    timeout: TIMEOUT,
    startupTimeout: 5000,
    backendUrl: "",
    userHeaders: {},
    displayUrl: transport.kind === "http" ? "http://fixture" : "stdio://modern-fixture",
    detection: undefined,
    hasAuth: false,
    state: { ...EMPTY_STATE, ...opts.state },
  };
}

type Kind = "stdio" | "http";

/**
 * The eight results keyed by id. Every scan in this file runs
 * `runPostHoc` alone, so the harness must hold exactly POSTHOC_IDS in
 * order: an id in the table without a check, or a check outside the
 * table, shows up here on both the empty and the populated path.
 */
function collect(ctx: ModernSuiteContext): Record<string, TestResult> {
  expect(ctx.harness.tests.map((r) => r.id)).toEqual([...POSTHOC_IDS]);
  const out: Record<string, TestResult> = {};
  for (const r of ctx.harness.tests) out[r.id] = r;
  return out;
}

/**
 * Spawn the fixture with `breaks`, let `trigger` put traffic on the
 * wire through the production client, then scan it. Returns the eight
 * results keyed by id.
 */
async function scanAfter(
  kind: Kind,
  breaks: string[],
  trigger: (client: ModernClient) => Promise<void>,
): Promise<Record<string, TestResult>> {
  const env = breaks.length ? { MODERN_FIXTURE_BREAK: breaks.join(",") } : undefined;
  let transport: Transport;
  let stop: () => Promise<void>;
  if (kind === "stdio") {
    const t = createStdioTransport({ command: process.execPath, args: [MODERN_FIXTURE], env });
    transport = t;
    stop = () => t.close();
  } else {
    const http = await startHttpFixture({ breaks });
    transport = createHttpTransport({ url: http.url });
    stop = () => http.stop();
  }
  try {
    const ctx = makeContext(transport);
    await trigger(ctx.client);
    await runPostHoc(ctx);
    return collect(ctx);
  } finally {
    await stop();
  }
}

/** A tolerant rpc: the trigger only needs the bytes on the wire, not a resolved response. */
async function fire(client: ModernClient, method: string, params?: unknown, opts?: Parameters<ModernClient["rpc"]>[2]) {
  await client.rpc(method, params, opts).catch(() => undefined);
}

/** Every trigger the knob runs use, on one server: proves the calls themselves are clean. */
async function allTriggers(client: ModernClient) {
  await fire(client, "server/discover");
  await fire(client, "tools/list");
  await fire(client, "tools/call", { name: "progress", arguments: {}, _meta: { progressToken: "p-1" } });
  await fire(client, "tools/call", { name: "logger", arguments: {} });
  await fire(client, "tools/call", { name: "needs_input", arguments: {} });
  await fire(client, "tools/call", { name: "fail", arguments: {} });
  await fire(client, "tools/call", { name: "no_such_tool", arguments: {} });
  await fire(client, "resources/read", { uri: "test://does-not-exist" });
  await fire(client, "bogus/method");
}

function expectPassed(results: Record<string, TestResult>, ids: readonly string[]) {
  for (const id of ids) {
    const r = results[id] as TestResult;
    expect(r.passed, `${id}: ${r.details}`).toBe(true);
  }
}

/**
 * A transport nothing talks to: for scans over a hand-scripted recorder
 * (the post-hoc checks never touch the transport, only `kind`).
 */
function inertTransport(kind: TransportKind): Transport {
  const refuse = async () => {
    throw new Error("inert transport");
  };
  return {
    kind,
    request: refuse,
    notify: refuse,
    stream: refuse,
    onMessage: () => () => {},
    close: async () => {},
    setSessionId() {},
    setProtocolVersion() {},
    getSessionId: () => null,
    getProtocolVersion: () => null,
  };
}

/** Build a context over `kind`, script its recorder, scan it. */
async function scanRecording(
  kind: Kind,
  script: (recorder: Recorder) => void,
  opts: ContextOptions = {},
): Promise<{ results: Record<string, TestResult>; warnings: string[] }> {
  const ctx = makeContext(inertTransport(kind), opts);
  script(ctx.recorder);
  await runPostHoc(ctx);
  return { results: collect(ctx), warnings: ctx.harness.warnings };
}

/** A minimal node:http MCP endpoint whose every POST is answered by `handler`. */
async function stubHttp(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void,
): Promise<{ url: string; stop: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => handler(req, res, body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    stop: () =>
      new Promise<void>((resolve) => {
        // A stream the client aborted can leave its socket open for seconds; do not wait on it.
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

async function scanStub(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void,
  trigger: (client: ModernClient) => Promise<void>,
): Promise<{ results: Record<string, TestResult>; warnings: string[]; recorder: Recorder }> {
  const stub = await stubHttp(handler);
  try {
    const ctx = makeContext(createHttpTransport({ url: stub.url }));
    await trigger(ctx.client);
    await runPostHoc(ctx);
    return { results: collect(ctx), warnings: ctx.harness.warnings, recorder: ctx.recorder };
  } finally {
    await stub.stop();
  }
}

const DISCOVER_RESULT = {
  resultType: "complete",
  supportedVersions: [MODERN_SPEC_VERSION],
  capabilities: {},
  ttlMs: 1000,
  cacheScope: "public",
};

let childScripts: string[] = [];
afterEach(() => {
  for (const f of childScripts) rmSync(f, { force: true });
  childScripts = [];
});

/**
 * A scripted stdio child, written to a temp file (a multi-line `-e`
 * script through cmd.exe is unreliable on Windows). It reads JSON lines;
 * `onLine` is the body of the per-line handler and sees `msg` (the parsed
 * line), `send(obj)` (writes one JSON line) and `discover` (the discover
 * result). Anything declared in `setup` lives across lines.
 */
function scriptedChild(onLine: string[], setup: string[] = []): string {
  const script = [
    'const rl = require("node:readline").createInterface({ input: process.stdin });',
    'const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
    `const discover = ${JSON.stringify(DISCOVER_RESULT)};`,
    ...setup,
    'rl.on("line", (line) => {',
    "  let msg;",
    "  try { msg = JSON.parse(line); } catch { return; }",
    ...onLine.map((l) => `  ${l}`),
    "});",
    "setTimeout(() => {}, 30000);",
  ].join("\n");
  const path = join(tmpdir(), `mcp-compliance-posthoc-child-${process.pid}-${Date.now()}-${Math.random()}.cjs`);
  writeFileSync(path, script, "utf8");
  childScripts.push(path);
  return path;
}

describe("2026-07-28 post-hoc tests: the real suite over the clean fixture", () => {
  it("all eight pass over stdio (full suite, no --only)", async () => {
    const report = await runModern(stdioFixture().target);
    expect(passedIds(report, [...POSTHOC_IDS])).toEqual(ALL_PASS);
  });

  it("all eight pass over HTTP (full suite, no --only)", async () => {
    const http = await startHttpFixture();
    try {
      const report = await runModern(http.url);
      expect(passedIds(report, [...POSTHOC_IDS])).toEqual(ALL_PASS);
    } finally {
      await http.stop();
    }
  });

  it("all eight pass with a note when nothing else ran (--only the post-hoc ids)", async () => {
    const report = await runModern(stdioFixture().target, { only: [...POSTHOC_IDS] });
    expect(passedIds(report, [...POSTHOC_IDS])).toEqual(ALL_PASS);
    // The lifecycle module's setup discover (outside any check) is the
    // only traffic, so every note names a count of 0 or 1.
    const details = Object.fromEntries(report.tests.map((t) => [t.id, t.details]));
    expect(details["transport-no-server-requests"]).toMatch(
      /^[01] server messages? scanned; none is a server-to-client request/,
    );
    expect(details["lifecycle-log-level-gating"]).toMatch(/no notifications\/message, 0 requests set logLevel/);
    expect(details["error-id-echo"]).toMatch(/^no error responses to id-bearing requests recorded/);
    expect(details["error-retired-codes"]).toMatch(/^0 error responses scanned/);
    expect(details["schema-result-type"]).toMatch(
      /^(no results recorded|1 result scanned; every resultType is complete or input_required)/,
    );
    expect(details["schema-no-input-required-on-lists"]).toMatch(
      /^[01] results? scanned; no input_required result observed/,
    );
    expect(details["schema-input-required-shape"]).toMatch(/^no input_required results observed/);
    expect(details["schema-wire-valid"]).toMatch(
      /^(no server messages to validate|1 server message validated against the 2026-07-28 schema; no violations)/,
    );
    // A check whose population was empty measured nothing and is flagged
    // as a skip; one that scanned what it judges is a verdict, however
    // little it saw.
    const skipped = Object.fromEntries(report.tests.map((t) => [t.id, t.skipped === true]));
    expect(skipped).toEqual({
      "transport-no-server-requests": false,
      "lifecycle-log-level-gating": false,
      "error-id-echo": true,
      "error-retired-codes": true,
      "schema-result-type": details["schema-result-type"].startsWith("no results recorded"),
      "schema-no-input-required-on-lists": details["schema-no-input-required-on-lists"].startsWith("0 results"),
      "schema-input-required-shape": true,
      "schema-wire-valid": details["schema-wire-valid"].startsWith("no server messages"),
    });
  });
});

describe("2026-07-28 post-hoc tests: hand-driven traffic over the clean fixture (control)", () => {
  it.each<Kind>(["stdio", "http"])("every trigger is clean on %s: all eight pass", async (kind) => {
    const results = await scanAfter(kind, [], allTriggers);
    expectPassed(results, POSTHOC_IDS);
    // Every check had something to judge: none is a skip.
    expect(POSTHOC_IDS.filter((id) => results[id]?.skipped)).toEqual([]);
    // The scan saw real traffic, not an empty recorder.
    expect(results["schema-result-type"]?.details).toMatch(/^[1-9]\d* results scanned/);
    expect(results["schema-input-required-shape"]?.details).toMatch(/1 input_required result observed/);
    expect(results["error-id-echo"]?.details).toMatch(/^[1-9]\d* error responses scanned/);
    expect(results["schema-wire-valid"]?.details).toMatch(
      /^[1-9]\d* server messages validated against the 2026-07-28 schema; no violations/,
    );
  });
});

describe("2026-07-28 post-hoc tests: each check goes red under its fixture knob", () => {
  it.each<Kind>(["stdio", "http"])(
    "server-request-on-stream: transport-no-server-requests fails on %s",
    async (kind) => {
      const results = await scanAfter(kind, ["server-request-on-stream"], (client) =>
        fire(client, "tools/call", { name: "progress", arguments: {}, _meta: { progressToken: "p-1" } }),
      );
      const r = results["transport-no-server-requests"] as TestResult;
      expect(r.passed).toBe(false);
      expect(r.details).toMatch(
        /server sent 1 JSON-RPC request on a response stream; first: roots\/list \(id "srv-1"\) during tools\/call/,
      );
      expectPassed(
        results,
        POSTHOC_IDS.filter((id) => id !== "transport-no-server-requests"),
      );
    },
  );

  it.each<Kind>(["stdio", "http"])("log-without-level: lifecycle-log-level-gating fails on %s", async (kind) => {
    const results = await scanAfter(kind, ["log-without-level"], (client) =>
      fire(client, "tools/call", { name: "logger", arguments: {} }),
    );
    const r = results["lifecycle-log-level-gating"] as TestResult;
    expect(r.passed).toBe(false);
    expect(r.details).toMatch(/1 notifications\/message \(level "info"\) on tools\/call without _meta logLevel/);
    expectPassed(
      results,
      POSTHOC_IDS.filter((id) => id !== "lifecycle-log-level-gating"),
    );
  });

  it.each<Kind>(["stdio", "http"])("no-id-echo: error-id-echo fails on %s", async (kind) => {
    // On stdio the null-id reply never resolves the request (it times
    // out) but the line is still recorded; on HTTP it is the body. The
    // discover first warms the process up so the short timeout on the
    // bogus call measures the reply, not the spawn.
    const results = await scanAfter(kind, ["no-id-echo"], async (client) => {
      await fire(client, "server/discover");
      await fire(client, "bogus/method", undefined, { timeout: SHORT_TIMEOUT });
    });
    const r = results["error-id-echo"] as TestResult;
    expect(r.passed).toBe(false);
    expect(r.details).toMatch(
      /1 of 1 error response did not echo the request id; first: bogus\/method sent id 1001, reply carried null/,
    );
    // null is modelled as an omitted id, which the schema allows, so the wire check stays green.
    expectPassed(
      results,
      POSTHOC_IDS.filter((id) => id !== "error-id-echo"),
    );
  });

  it("retired-codes: error-retired-codes fails (stdio)", async () => {
    const results = await scanAfter("stdio", ["retired-codes"], (client) =>
      fire(client, "tools/call", { name: "fail", arguments: {} }),
    );
    const r = results["error-retired-codes"] as TestResult;
    expect(r.passed).toBe(false);
    expect(r.details).toMatch(
      /1 of 1 error response use a retired code; first: -32042 \(URL elicitation required.*\) on tools\/call/,
    );
    expectPassed(
      results,
      POSTHOC_IDS.filter((id) => id !== "error-retired-codes"),
    );
  });

  it("no-result-type: schema-result-type and schema-wire-valid fail (http)", async () => {
    const results = await scanAfter("http", ["no-result-type"], async (client) => {
      await fire(client, "server/discover");
      await fire(client, "tools/list");
    });
    const rt = results["schema-result-type"] as TestResult;
    expect(rt.passed).toBe(false);
    expect(rt.details).toMatch(
      /2 of 2 results lack a valid resultType; first: server\/discover \(resultType undefined\)/,
    );
    const wire = results["schema-wire-valid"] as TestResult;
    expect(wire.passed).toBe(false);
    expect(wire.details).toMatch(
      /2 of 2 server messages violate the 2026-07-28 schema \(2 distinct violations\): server\/discover: DiscoverResult at \/result: must have required property 'resultType'/,
    );
    expectPassed(
      results,
      POSTHOC_IDS.filter((id) => id !== "schema-result-type" && id !== "schema-wire-valid"),
    );
  });

  it("input-required-on-list: schema-no-input-required-on-lists fails (stdio)", async () => {
    const results = await scanAfter("stdio", ["input-required-on-list"], (client) => fire(client, "tools/list"));
    const r = results["schema-no-input-required-on-lists"] as TestResult;
    expect(r.passed).toBe(false);
    expect(r.details).toMatch(
      /input_required returned for tools\/list, which is not an MRTR method \(1 of 1 input_required result\)/,
    );
    // The list result has neither inputRequests nor requestState, so the shape check is red too (as it should be).
    expect(results["schema-input-required-shape"]?.passed).toBe(false);
    expectPassed(results, [
      "transport-no-server-requests",
      "lifecycle-log-level-gating",
      "error-id-echo",
      "error-retired-codes",
    ]);
  });

  it("input-required-empty: schema-input-required-shape fails (http)", async () => {
    const results = await scanAfter("http", ["input-required-empty"], (client) =>
      fire(client, "tools/call", { name: "needs_input", arguments: {} }),
    );
    const r = results["schema-input-required-shape"] as TestResult;
    expect(r.passed).toBe(false);
    expect(r.details).toMatch(
      /1 of 1 input_required result violates the MRTR server requirements; first \(tools\/call\): neither inputRequests nor requestState present/,
    );
    // tools/call is an MRTR method, so the placement check is unaffected.
    expectPassed(results, ["schema-no-input-required-on-lists", "schema-result-type", "error-id-echo"]);
  });

  it("input-request-bad-method: schema-input-required-shape fails (stdio)", async () => {
    const results = await scanAfter("stdio", ["input-request-bad-method"], (client) =>
      fire(client, "tools/call", { name: "needs_input", arguments: {} }),
    );
    const r = results["schema-input-required-shape"] as TestResult;
    expect(r.passed).toBe(false);
    expect(r.details).toMatch(
      /first \(tools\/call\): inputRequests\.user_name\.method "foo\/bar" is not one of elicitation\/create, sampling\/createMessage, roots\/list/,
    );
    expectPassed(results, ["schema-no-input-required-on-lists", "schema-result-type", "error-id-echo"]);
  });

  it("ignore-client-capabilities: schema-input-required-shape fails when the server requests an undeclared capability", async () => {
    // The suite declares only `elicitation`; under the knob needs_sampling
    // skips its -32021 gate and returns a sampling/createMessage input
    // request the client never said it could serve (mrtr server req. 6).
    const results = await scanAfter("http", ["ignore-client-capabilities"], (client) =>
      fire(client, "tools/call", { name: "needs_sampling", arguments: {} }),
    );
    const r = results["schema-input-required-shape"] as TestResult;
    expect(r.passed).toBe(false);
    expect(r.details).toMatch(
      /1 of 1 input_required result violates the MRTR server requirements; first \(tools\/call\): server requested sampling\/createMessage although the client declared only elicitation/,
    );
    // The result is otherwise well-formed: placement, resultType and the wire schema are all green.
    expectPassed(results, ["schema-no-input-required-on-lists", "schema-result-type", "schema-wire-valid"]);
  });

  it("no-caching: schema-wire-valid groups repeated violations and overflows distinct ones to a warning (http)", async () => {
    // Not one of the eight's own knobs; it shows the wire check does more
    // than repeat schema-result-type, that identical violations collapse
    // into one "xN" entry, and that the distinct ones beyond the inline
    // three go to a warning. Combined with no-result-type every result is
    // wrong, so each of the nine methods called forms its own group.
    const http = await startHttpFixture({ breaks: ["no-caching", "no-result-type"] });
    const transport = createHttpTransport({ url: http.url });
    try {
      const ctx = makeContext(transport);
      for (let i = 0; i < 3; i++) await fire(ctx.client, "server/discover");
      await fire(ctx.client, "tools/list");
      await fire(ctx.client, "tools/call", { name: "echo", arguments: { message: "hi" } });
      await fire(ctx.client, "prompts/list");
      await fire(ctx.client, "prompts/get", { name: "simple" });
      await fire(ctx.client, "resources/list");
      await fire(ctx.client, "resources/read", { uri: "test://static-text" });
      await fire(ctx.client, "resources/templates/list");
      await fire(ctx.client, "completion/complete", {
        ref: { type: "ref/prompt", name: "greet" },
        argument: { name: "name", value: "A" },
      });
      await runPostHoc(ctx);
      const wire = ctx.harness.tests.find((t) => t.id === "schema-wire-valid") as TestResult;
      expect(wire.passed).toBe(false);
      // Eleven messages, nine distinct (method, first error) groups; the three discovers collapse into one.
      expect(wire.details).toMatch(
        /^11 of 11 server messages violate the 2026-07-28 schema \(9 distinct violations\): server\/discover x3: DiscoverResult at \/result: must have required property '\w+' \(\+\d more\) \| tools\/list: /,
      );
      expect(wire.details.split(" | ")).toHaveLength(3);
      expect(wire.details).not.toMatch(/server\/discover.*server\/discover/);
      // Five more groups in the warning, one beyond it; the message count is what is left after the inline groups.
      const warning = ctx.harness.warnings.find((w) => w.startsWith("schema-wire-valid: 6 more message(s)"));
      expect(warning, ctx.harness.warnings.join("\n")).toBeDefined();
      expect(warning?.split(" | ")).toHaveLength(5);
      expect(warning).toMatch(/\(and 1 more distinct violation\(s\)\)$/);
      expect(warning).toMatch(/prompts\/get: /);
      expect(ctx.harness.tests.find((t) => t.id === "schema-result-type")?.passed).toBe(false);
    } finally {
      await http.stop();
    }
  });
});

describe("2026-07-28 post-hoc tests: error-id-echo and schema-wire-valid on transport-level rejections", () => {
  /** Whatever the request, answer 401 with the body an SDK bearer-auth middleware or an API gateway writes. */
  const unauthorized = (_req: IncomingMessage, res: ServerResponse) =>
    sendJson(
      res,
      401,
      { error: "invalid_token", error_description: "The access token expired" },
      {
        "WWW-Authenticate": 'Bearer resource_metadata="http://127.0.0.1/.well-known/oauth-protected-resource"',
      },
    );

  it("a non-JSON-RPC 401 body is not an id-echo offender and not a schema violation (noted once)", async () => {
    const { results } = await scanStub(unauthorized, async (client) => {
      await fire(client, "server/discover");
      await fire(client, "tools/list");
    });
    const echo = results["error-id-echo"] as TestResult;
    expect(echo.passed, echo.details).toBe(true);
    expect(echo.details).toBe(
      "no error responses to id-bearing requests recorded (exempt: 2 non-JSON-RPC error bodies not counted)",
    );
    const wire = results["schema-wire-valid"] as TestResult;
    expect(wire.passed, wire.details).toBe(true);
    expect(wire.details).toBe(
      "no server messages to validate (2 non-JSON-RPC bodies on HTTP error responses not validated (HTTP 401 x2))",
    );
    // Two gateway bodies and nothing else: no JSON-RPC error, no result and
    // nothing validatable, so the checks that judge those are skips; the
    // scans over every received message are verdicts.
    expect(Object.fromEntries(POSTHOC_IDS.map((id) => [id, results[id]?.skipped === true]))).toEqual({
      "transport-no-server-requests": false,
      "lifecycle-log-level-gating": false,
      "error-id-echo": true,
      "error-retired-codes": true,
      "schema-result-type": true,
      "schema-no-input-required-on-lists": true,
      "schema-input-required-shape": true,
      "schema-wire-valid": true,
    });
    expectPassed(results, [...POSTHOC_IDS]);
  });

  it("a JSON-RPC null-id error on a 401/403 is exempt from error-id-echo (the id was never read)", async () => {
    const guard = (_req: IncomingMessage, res: ServerResponse) =>
      sendJson(res, 403, { jsonrpc: "2.0", id: null, error: { code: -32000, message: "Forbidden: bad origin" } });
    const { results } = await scanStub(guard, (client) => fire(client, "server/discover"));
    const echo = results["error-id-echo"] as TestResult;
    expect(echo.passed, echo.details).toBe(true);
    expect(echo.details).toBe(
      "no error responses to id-bearing requests recorded (exempt: 1 without an id on transport-level rejections (HTTP 401/403/413/415/429))",
    );
    expectPassed(results, [...POSTHOC_IDS]);
  });

  it("a 429 JSON-RPC error whose id is present but retyped is an offender: the exemption covers absent ids only", async () => {
    // The id was read (it is there, as a string) and then retyped; that is
    // the id-echo violation, whatever the status. Before this the whole
    // reply was exempt as a transport-level rejection.
    const { results } = await scanRecording("http", (recorder) => {
      recorder.recordSent({ id: 1000, method: "server/discover", params: {}, meta: undefined });
      recorder.recordReceived(
        { jsonrpc: "2.0", id: "1000", error: { code: -32000, message: "Too Many Requests" } },
        { statusCode: 429 },
      );
    });
    const echo = results["error-id-echo"] as TestResult;
    expect(echo.passed).toBe(false);
    expect(echo.details).toBe(
      '1 of 1 error response did not echo the request id; first: server/discover sent id 1000, reply carried "1000"',
    );
  });

  it("a JSON-RPC null-id error at HTTP 400 answering a well-formed request is NOT exempt (400 is an intermediary status, not an auth gate's)", async () => {
    const { results } = await scanRecording("http", (recorder) => {
      recorder.recordSent({ id: 1000, method: "server/discover", params: {}, meta: undefined });
      recorder.recordReceived(
        { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } },
        { statusCode: 400 },
      );
    });
    const echo = results["error-id-echo"] as TestResult;
    expect(echo.passed).toBe(false);
    expect(echo.details).toBe(
      "1 of 1 error response did not echo the request id; first: server/discover sent id 1000, reply carried null",
    );
  });

  it("a null-id -32600 at HTTP 200 answering a well-formed request FAILS error-id-echo (the code exempts nothing)", async () => {
    const strict = (_req: IncomingMessage, res: ServerResponse) =>
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request: _meta missing" },
      });
    const { results } = await scanStub(strict, (client) => fire(client, "server/discover", {}, { meta: false }));
    const echo = results["error-id-echo"] as TestResult;
    expect(echo.passed).toBe(false);
    expect(echo.details).toBe(
      "1 of 1 error response did not echo the request id; first: server/discover sent id 1000, reply carried null",
    );
  });

  it.each([-32700, -32600])(
    "a null-id %d on stdio answering a well-formed request FAILS error-id-echo",
    async (code) => {
      const { results } = await scanRecording("stdio", (recorder) => {
        recorder.recordSent({ id: 1000, method: "server/discover", params: {}, meta: undefined });
        recorder.recordReceived({ jsonrpc: "2.0", id: null, error: { code, message: "cannot read" } });
      });
      const echo = results["error-id-echo"] as TestResult;
      expect(echo.passed).toBe(false);
      expect(echo.details).toBe(
        "1 of 1 error response did not echo the request id; first: server/discover sent id 1000, reply carried null",
      );
      // A null id is modelled as omitted, which the schema allows: the wire check does not double-report it.
      expect(results["schema-wire-valid"]?.passed, results["schema-wire-valid"]?.details).toBe(true);
    },
  );

  it("a null-id error answering a raw probe stays exempt", async () => {
    const { results } = await scanRecording("http", (recorder) => {
      recorder.recordSent({ id: undefined, method: "", params: undefined, meta: undefined, raw: "{not json" });
      recorder.recordReceived(
        { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
        { statusCode: 400 },
      );
    });
    const echo = results["error-id-echo"] as TestResult;
    expect(echo.passed, echo.details).toBe(true);
    expect(echo.details).toBe(
      "no error responses to id-bearing requests recorded (exempt: 1 answering raw probes or client notifications)",
    );
  });

  it("intermediary bodies on a 400 or 5xx are noted, not schema violations, and a GCP-style {error:{code}} is not a JSON-RPC error", async () => {
    // streamable-http#server-validation: an intermediary MUST answer a
    // header-validation failure with an HTTP error such as 400 but need
    // not produce a JSON-RPC error; a gateway's 502 body is whatever the
    // gateway writes. The suite sends header-mutated requests through
    // rpc(), so these land on id-bearing requests.
    const { results } = await scanRecording("http", (recorder) => {
      recorder.recordSent({ id: 1000, method: "server/discover", params: {}, meta: undefined });
      recorder.recordReceived({ error: "Bad Request" }, { statusCode: 400 });
      recorder.recordSent({ id: 1001, method: "server/discover", params: {}, meta: undefined });
      recorder.recordReceived({ message: "Bad Gateway" }, { statusCode: 502 });
      recorder.recordSent({ id: 1002, method: "tools/list", params: {}, meta: undefined });
      recorder.recordReceived(
        { error: { code: 400, message: "Missing required header", status: "INVALID_ARGUMENT" } },
        { statusCode: 400 },
      );
    });
    const wire = results["schema-wire-valid"] as TestResult;
    expect(wire.passed, wire.details).toBe(true);
    expect(wire.details).toBe(
      "no server messages to validate (3 non-JSON-RPC bodies on HTTP error responses not validated (HTTP 400 x2, HTTP 502 x1))",
    );
    const echo = results["error-id-echo"] as TestResult;
    expect(echo.passed, echo.details).toBe(true);
    expect(echo.details).toBe(
      "no error responses to id-bearing requests recorded (exempt: 2 non-JSON-RPC error bodies not counted)",
    );
    expectPassed(results, [...POSTHOC_IDS]);
  });

  it("a non-JSON-RPC body at HTTP 200 is the server's own answer and still fails schema-wire-valid", async () => {
    const { results } = await scanRecording("http", (recorder) => {
      recorder.recordSent({ id: 1000, method: "server/discover", params: {}, meta: undefined });
      recorder.recordReceived({ ok: true }, { statusCode: 200 });
    });
    const wire = results["schema-wire-valid"] as TestResult;
    expect(wire.passed).toBe(false);
    expect(wire.details).toMatch(/^1 of 1 server message violate the 2026-07-28 schema/);
  });
});

describe("2026-07-28 post-hoc tests: timeline attribution of a reply to a client notification", () => {
  /**
   * stdio-cancellation writes notifications/cancelled and, without
   * waiting (a notification has no reply), server/discover. A server
   * that wrongly answers the notification has that null-id error land
   * AFTER the discover was sent -- the naive owner is the discover.
   */
  const notificationAnswered = (recorder: Recorder) => {
    recorder.recordSent({
      id: undefined,
      method: "notifications/cancelled",
      params: { requestId: 987654321 },
      meta: undefined,
    });
    recorder.recordSent({ id: 1040, method: "server/discover", params: {}, meta: undefined });
    recorder.recordReceived({ jsonrpc: "2.0", id: null, error: { code: -32601, message: "unknown request" } });
    recorder.recordReceived({ jsonrpc: "2.0", id: 1040, result: DISCOVER_RESULT });
  };

  it("re-attributes the stray reply to the notification when the request also got its own id-matched reply", async () => {
    const { results } = await scanRecording("stdio", notificationAnswered);
    const echo = results["error-id-echo"] as TestResult;
    expect(echo.passed, echo.details).toBe(true);
    expect(echo.details).toBe(
      "no error responses to id-bearing requests recorded (exempt: 1 answering raw probes or client notifications)",
    );
    expectPassed(results, POSTHOC_IDS);
  });

  it("keeps the request as owner when it never received an id-matched reply (the stray IS its answer)", async () => {
    const { results } = await scanRecording("stdio", (recorder) => {
      recorder.recordSent({ id: undefined, method: "notifications/cancelled", params: {}, meta: undefined });
      recorder.recordSent({ id: 1040, method: "server/discover", params: {}, meta: undefined });
      recorder.recordReceived({ jsonrpc: "2.0", id: null, error: { code: -32601, message: "Method not found" } });
    });
    const echo = results["error-id-echo"] as TestResult;
    expect(echo.passed).toBe(false);
    expect(echo.details).toBe(
      "1 of 1 error response did not echo the request id; first: server/discover sent id 1040, reply carried null",
    );
  });

  // A real run keeps sending after the stray. Re-attribution looks only
  // BACKWARDS from it: a request sent later cannot have drawn the reply,
  // even one that never got an answer of its own (it timed out).
  it("a LATER id-bearing request that never got a reply does not capture the stray (scripted)", async () => {
    const { results } = await scanRecording("stdio", (recorder) => {
      notificationAnswered(recorder);
      recorder.recordSent({ id: 1041, method: "tools/list", params: {}, meta: undefined }); // times out
    });
    const echo = results["error-id-echo"] as TestResult;
    expect(echo.passed, echo.details).toBe(true);
    expect(echo.details).toBe(
      "no error responses to id-bearing requests recorded (exempt: 1 answering raw probes or client notifications)",
    );
  });

  it("over real stdio: the stray answering a notification stays exempt when a later request times out", async () => {
    // The child holds its (wrong) reply to notifications/cancelled until
    // the next request arrives, so the stray deterministically lands
    // after server/discover was sent -- the stdio flush race, made
    // repeatable. It never answers tools/list, which then times out.
    const transport = createStdioTransport({
      command: process.execPath,
      args: [
        scriptedChild(
          [
            'if (msg.method === "notifications/cancelled") heldFor = msg.params.requestId;',
            'if (msg.method === "server/discover") {',
            '  if (heldFor !== null) send({ jsonrpc: "2.0", id: null, error: { code: -32602, message: "unknown request " + heldFor } });',
            "  heldFor = null;",
            '  send({ jsonrpc: "2.0", id: msg.id, result: discover });',
            "}",
          ],
          ["let heldFor = null;"],
        ),
      ],
    });
    try {
      const ctx = makeContext(transport);
      await ctx.client.notify("notifications/cancelled", { requestId: 987654321 });
      await fire(ctx.client, "server/discover");
      await expect(ctx.client.rpc("tools/list", {}, { timeout: 300 })).rejects.toThrow(/timed out/);
      expect(ctx.recorder.sent.map((s) => [s.method, s.id])).toEqual([
        ["notifications/cancelled", undefined],
        ["server/discover", 1000],
        ["tools/list", 1001],
      ]);
      // The stray arrived after discover went out (so discover is the most
      // recent send and must be ruled out), ahead of discover's own reply.
      expect(ctx.recorder.received.map((r) => (r.message as { id?: unknown }).id)).toEqual([null, 1000]);
      expect(ctx.recorder.received[0]?.seq).toBeGreaterThan(ctx.recorder.sent[1]?.seq as number);
      await runPostHoc(ctx);
      const echo = collect(ctx)["error-id-echo"] as TestResult;
      expect(echo.passed, echo.details).toBe(true);
      expect(echo.details).toBe(
        "no error responses to id-bearing requests recorded (exempt: 1 answering raw probes or client notifications)",
      );
    } finally {
      await transport.close();
    }
  });
});

describe("2026-07-28 post-hoc tests: timeline attribution when id-bearing requests overlap", () => {
  const discover = (id: number) => ({ jsonrpc: "2.0", id, result: DISCOVER_RESULT });
  const nullIdError = { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };

  it("blames the unanswered request the stray overlapped, not the later one that got its own reply (scripted)", async () => {
    // Three requests in flight; the server answers the second with
    // id: null. The stray arrives before the third's reply, so the most
    // recent send is 1003, which is then answered by id: 1002 is the one
    // request that never was.
    const { results } = await scanRecording("stdio", (recorder) => {
      recorder.recordSent({ id: 1001, method: "server/discover", params: {}, meta: undefined });
      recorder.recordSent({ id: 1002, method: "server/discover", params: {}, meta: undefined });
      recorder.recordSent({ id: 1003, method: "server/discover", params: {}, meta: undefined });
      recorder.recordReceived(nullIdError);
      recorder.recordReceived(discover(1001));
      recorder.recordReceived(discover(1003));
    });
    const echo = results["error-id-echo"] as TestResult;
    expect(echo.passed).toBe(false);
    expect(echo.details).toBe(
      "1 of 1 error response did not echo the request id; first: server/discover sent id 1002, reply carried null",
    );
  });

  it("does not reach past an unanswered request to an older notification (the id-less fallback is bounded)", async () => {
    const { results } = await scanRecording("stdio", (recorder) => {
      recorder.recordSent({ id: undefined, method: "notifications/cancelled", params: {}, meta: undefined });
      recorder.recordSent({ id: 1001, method: "server/discover", params: {}, meta: undefined });
      recorder.recordSent({ id: 1002, method: "server/discover", params: {}, meta: undefined });
      recorder.recordReceived(nullIdError);
      recorder.recordReceived(discover(1002));
    });
    const echo = results["error-id-echo"] as TestResult;
    expect(echo.passed).toBe(false);
    expect(echo.details).toBe(
      "1 of 1 error response did not echo the request id; first: server/discover sent id 1001, reply carried null",
    );
  });

  it("still prefers a notification sent AFTER the unanswered request (the more recent send wins)", async () => {
    const { results } = await scanRecording("stdio", (recorder) => {
      recorder.recordSent({ id: 1001, method: "server/discover", params: {}, meta: undefined });
      recorder.recordSent({ id: undefined, method: "notifications/cancelled", params: {}, meta: undefined });
      recorder.recordSent({ id: 1002, method: "server/discover", params: {}, meta: undefined });
      recorder.recordReceived(nullIdError);
      recorder.recordReceived(discover(1002));
    });
    const echo = results["error-id-echo"] as TestResult;
    expect(echo.passed, echo.details).toBe(true);
    expect(echo.details).toBe(
      "no error responses to id-bearing requests recorded (exempt: 1 answering raw probes or client notifications)",
    );
  });

  it("over real HTTP in the suite's own order (a notify, then three concurrent discovers): the null-id reply to 1002 fails error-id-echo", async () => {
    // transport-notification-202 sends a notification (202, empty body),
    // then transport-concurrent fires three discovers at once. The stub
    // answers 1002 with id: null straight away and the other two after
    // it, so the stray arrives while 1003 is still pending. Before the
    // bounded re-attribution the stray was moved to the notification and
    // the check PASSED.
    const pending: { id: number; res: ServerResponse }[] = [];
    const overlap = (_req: IncomingMessage, res: ServerResponse, body: string) => {
      const m = JSON.parse(body) as { id?: number };
      if (m.id === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }
      if (m.id === 1000) {
        sendJson(res, 200, discover(1000));
        return;
      }
      pending.push({ id: m.id, res });
      if (pending.length < 3) return;
      for (const p of pending) {
        if (p.id === 1002) sendJson(p.res, 200, nullIdError);
        else setTimeout(() => sendJson(p.res, 200, discover(p.id)), p.id === 1001 ? 80 : 160);
      }
    };
    const { results } = await scanStub(overlap, async (client) => {
      await fire(client, "server/discover");
      await client.notify("notifications/cancelled", { requestId: 999999 });
      await Promise.all([0, 1, 2].map(() => fire(client, "server/discover")));
    });
    const echo = results["error-id-echo"] as TestResult;
    expect(echo.passed).toBe(false);
    expect(echo.details).toBe(
      "1 of 1 error response did not echo the request id; first: server/discover sent id 1002, reply carried null",
    );
  });

  // A real run keeps sending after the overlap: raw probes and
  // notifications follow transport-concurrent. An id-less entry sent
  // AFTER the stray is not a candidate owner, so it cannot exempt it.
  it.each([
    ["raw probe", { id: undefined, method: "server/discover", params: undefined, meta: undefined, raw: "{not json" }],
    ["client notification", { id: undefined, method: "notifications/cancelled", params: {}, meta: undefined }],
  ])("a LATER %s does not exempt the stray blamed on 1002 (scripted)", async (_label, later) => {
    const { results } = await scanRecording("stdio", (recorder) => {
      recorder.recordSent({ id: 1001, method: "server/discover", params: {}, meta: undefined });
      recorder.recordSent({ id: 1002, method: "server/discover", params: {}, meta: undefined });
      recorder.recordSent({ id: 1003, method: "server/discover", params: {}, meta: undefined });
      recorder.recordReceived(nullIdError);
      recorder.recordReceived(discover(1001));
      recorder.recordReceived(discover(1003));
      recorder.recordSent(later);
    });
    const echo = results["error-id-echo"] as TestResult;
    expect(echo.passed).toBe(false);
    expect(echo.details).toBe(
      "1 of 1 error response did not echo the request id; first: server/discover sent id 1002, reply carried null",
    );
  });

  it("over real HTTP, traffic sent after the overlap (a raw probe, a notification, another discover) neither captures nor exempts the stray", async () => {
    // The same overlap as above, then what a full run sends next: a
    // malformed-body raw probe (answered 400 with a null-id parse error,
    // legitimately exempt), a notification, and one more discover.
    const pending: { id: number; res: ServerResponse }[] = [];
    const overlap = (_req: IncomingMessage, res: ServerResponse, body: string) => {
      let m: { id?: number };
      try {
        m = JSON.parse(body) as { id?: number };
      } catch {
        sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        return;
      }
      if (m.id === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }
      if (m.id < 1001 || m.id > 1003) {
        sendJson(res, 200, discover(m.id));
        return;
      }
      pending.push({ id: m.id, res });
      if (pending.length < 3) return;
      for (const p of pending) {
        if (p.id === 1002) sendJson(p.res, 200, nullIdError);
        else setTimeout(() => sendJson(p.res, 200, discover(p.id)), p.id === 1001 ? 80 : 160);
      }
    };
    const { results, recorder } = await scanStub(overlap, async (client) => {
      await fire(client, "server/discover");
      await client.notify("notifications/cancelled", { requestId: 999999 });
      await Promise.all([0, 1, 2].map(() => fire(client, "server/discover")));
      await client.raw("{not json", { method: "server/discover" });
      await client.notify("notifications/cancelled", { requestId: 888888 });
      await fire(client, "server/discover");
    });
    // The later traffic really went out after the three overlapping discovers.
    expect(recorder.sent.map((s) => (s.raw !== undefined ? "raw" : (s.id ?? s.method)))).toEqual([
      1000,
      "notifications/cancelled",
      1001,
      1002,
      1003,
      "raw",
      "notifications/cancelled",
      1004,
    ]);
    const echo = results["error-id-echo"] as TestResult;
    expect(echo.passed).toBe(false);
    expect(echo.details).toBe(
      "1 of 1 error response did not echo the request id; first: server/discover sent id 1002, reply carried null (exempt: 1 answering raw probes or client notifications)",
    );
  });
});

describe("2026-07-28 post-hoc tests: a stray id-less error PLUS the request's own reply (a double answer)", () => {
  /**
   * A stdio child that answers every server/discover, but for the
   * `double`-th one first writes a JSON-RPC error with the id member
   * OMITTED (not null) and then the proper id-matched result. It never
   * answers a notification. Both lines leave in one tick, so the stray is
   * recorded after the discover was sent and before its own reply.
   */
  function doubleAnsweringChild(double: number): string {
    return scriptedChild(
      [
        'if (msg.method !== "server/discover") return;',
        "discovers++;",
        `if (discovers === ${double}) send({ jsonrpc: "2.0", error: { code: -32600, message: "Invalid Request" } });`,
        'send({ jsonrpc: "2.0", id: msg.id, result: discover });',
      ],
      ["let discovers = 0;"],
    );
  }

  async function runDoubleAnswer(double: number, trigger: (client: ModernClient) => Promise<void>) {
    const transport = createStdioTransport({ command: process.execPath, args: [doubleAnsweringChild(double)] });
    try {
      const ctx = makeContext(transport);
      await trigger(ctx.client);
      // Every discover resolved on its own id-matched line, so the stray is already recorded.
      await runPostHoc(ctx);
      return { results: collect(ctx), recorder: ctx.recorder };
    } finally {
      await transport.close();
    }
  }

  it("with no earlier candidate the request itself is blamed: the stray FAILS error-id-echo, rendered 'reply carried no id'", async () => {
    const { results, recorder } = await runDoubleAnswer(1, (client) => fire(client, "server/discover"));
    // The recording this scan sees: the stray (no id member at all) lands between the send and the reply.
    expect(
      recorder.received.map((r) => ("id" in (r.message as object) ? (r.message as { id: unknown }).id : "absent")),
    ).toEqual(["absent", 1000]);
    const echo = results["error-id-echo"] as TestResult;
    expect(echo.passed).toBe(false);
    expect(echo.details).toBe(
      "1 of 1 error response did not echo the request id; first: server/discover sent id 1000, reply carried no id",
    );
    // An omitted id is what the schema models for an unreadable-id error, so only error-id-echo reports it.
    expectPassed(
      results,
      POSTHOC_IDS.filter((id) => id !== "error-id-echo"),
    );
  });

  it("an OLD notification several answered requests back does not exempt the stray (a request fully answered in between rules it out)", async () => {
    // A full run's shape: a client notification early (a stream close's
    // cancel, stdio-cancellation), then ordinary traffic answered by id,
    // then the double answer. The notification's own reply would have come
    // before the discover sent after it was answered, so the stray cannot
    // be that reply. Before the fix the walk-back skipped every answered
    // request, reached the notification and exempted the stray (PASS).
    const { results, recorder } = await runDoubleAnswer(3, async (client) => {
      await client.notify("notifications/cancelled", { requestId: 987654321 });
      await fire(client, "server/discover");
      await fire(client, "server/discover");
      await fire(client, "server/discover");
    });
    expect(recorder.sent.map((s) => s.id ?? s.method)).toEqual(["notifications/cancelled", 1000, 1001, 1002]);
    const echo = results["error-id-echo"] as TestResult;
    expect(echo.passed).toBe(false);
    expect(echo.details).toBe(
      "1 of 1 error response did not echo the request id; first: server/discover sent id 1002, reply carried no id",
    );
  });

  it("a request answered only AFTER the stray is no barrier: the notification still owns it (the flush race across two sends)", async () => {
    // Two requests went out behind the notification before its stray
    // reply arrived; both are answered after it. Nothing was fully
    // answered between the notification and the stray, so it stays the
    // most plausible owner and the stray is exempt.
    const { results } = await scanRecording("stdio", (recorder) => {
      recorder.recordSent({ id: undefined, method: "notifications/cancelled", params: {}, meta: undefined });
      recorder.recordSent({ id: 1000, method: "server/discover", params: {}, meta: undefined });
      recorder.recordSent({ id: 1001, method: "server/discover", params: {}, meta: undefined });
      recorder.recordReceived({ jsonrpc: "2.0", error: { code: -32601, message: "unknown request" } });
      recorder.recordReceived({ jsonrpc: "2.0", id: 1000, result: DISCOVER_RESULT });
      recorder.recordReceived({ jsonrpc: "2.0", id: 1001, result: DISCOVER_RESULT });
    });
    const echo = results["error-id-echo"] as TestResult;
    expect(echo.passed, echo.details).toBe(true);
    expect(echo.details).toBe(
      "no error responses to id-bearing requests recorded (exempt: 1 answering raw probes or client notifications)",
    );
  });

  it("the barrier rules out only id-less owners: an older request that never got a reply is still blamed past it", async () => {
    // 1000 timed out; a notification followed; 1001 was answered; the stray
    // then arrives while 1002 is in flight and 1002 is answered too. The
    // answered 1001 rules the notification out, but the unanswered 1000
    // behind it remains the request the stray most plausibly answers (a
    // late reply), not the most recent 1002.
    const { results } = await scanRecording("stdio", (recorder) => {
      recorder.recordSent({ id: 1000, method: "tools/list", params: {}, meta: undefined });
      recorder.recordSent({ id: undefined, method: "notifications/cancelled", params: {}, meta: undefined });
      recorder.recordSent({ id: 1001, method: "server/discover", params: {}, meta: undefined });
      recorder.recordReceived({ jsonrpc: "2.0", id: 1001, result: DISCOVER_RESULT });
      recorder.recordSent({ id: 1002, method: "server/discover", params: {}, meta: undefined });
      recorder.recordReceived({ jsonrpc: "2.0", error: { code: -32603, message: "late" } });
      recorder.recordReceived({ jsonrpc: "2.0", id: 1002, result: DISCOVER_RESULT });
    });
    const echo = results["error-id-echo"] as TestResult;
    expect(echo.passed).toBe(false);
    expect(echo.details).toBe(
      "1 of 1 error response did not echo the request id; first: tools/list sent id 1000, reply carried no id",
    );
  });
});

describe("2026-07-28 post-hoc tests: a request answered twice (its result plus an id-less error) fails in either frame order", () => {
  /**
   * The server answers tools/list with its result AND a null-id error, in
   * the order under test, on one stdio write or one SSE response. The
   * verdict must not depend on which line the server writes first, nor on
   * a closed listen stream or a notification sent earlier. Before, the
   * result-first order PASSED ("received while no request was pending"),
   * a closed listen took the blame, and an earlier notification exempted
   * the stray.
   */
  type Order = "result first" | "stray first";
  const ORDERS: Order[] = ["result first", "stray first"];
  const STRAY = { jsonrpc: "2.0", id: null, error: { code: -32603, message: "internal error" } };
  const toolsResult = (id: unknown) => ({
    jsonrpc: "2.0",
    id,
    result: { resultType: "complete", tools: [], ttlMs: 0, cacheScope: "public" },
  });
  const blame = (id: number) =>
    `1 of 1 error response did not echo the request id; first: tools/list sent id ${id}, reply carried null`;
  const LISTEN_TIMEOUT = 300;

  /** A stdio child: discover answered, subscriptions/listen never acknowledged, notifications ignored, tools/list answered twice. */
  function twiceAnsweringChild(order: Order): string {
    return scriptedChild([
      'if (msg.method === "server/discover") send({ jsonrpc: "2.0", id: msg.id, result: discover });',
      'if (msg.method !== "tools/list") return;',
      `const result = ${JSON.stringify(toolsResult(0))};`,
      "result.id = msg.id;",
      `const stray = ${JSON.stringify(STRAY)};`,
      order === "result first" ? "send(result); send(stray);" : "send(stray); send(result);",
    ]);
  }

  async function overStdio(order: Order, trigger: (client: ModernClient) => Promise<void>) {
    const transport = createStdioTransport({ command: process.execPath, args: [twiceAnsweringChild(order)] });
    try {
      const ctx = makeContext(transport);
      await trigger(ctx.client);
      // tools/list resolves on its own line; the stray can be read just after it.
      await vi.waitFor(() => expect(ctx.recorder.errors()).toHaveLength(1), { timeout: 5000, interval: 10 });
      await runPostHoc(ctx);
      return { echo: collect(ctx)["error-id-echo"] as TestResult, recorder: ctx.recorder };
    } finally {
      await transport.close();
    }
  }

  /** Close a subscriptions/listen the server never acknowledges (stdio: the timer ends it, close() records the cancel). */
  async function openAndCloseListen(client: ModernClient) {
    const stream = await client.stream("subscriptions/listen", { notifications: {} }, { timeout: LISTEN_TIMEOUT });
    for await (const _ of stream.messages) break;
    await stream.close();
  }

  const frames = (order: Order, id: unknown) =>
    (order === "result first" ? [toolsResult(id), STRAY] : [STRAY, toolsResult(id)])
      .map((m) => `event: message\ndata: ${JSON.stringify(m)}\n\n`)
      .join("");

  /** An HTTP stub: notifications 202, discover JSON, listen an acknowledged SSE stream held open, tools/list twice on one SSE body. */
  function twiceAnsweringHttp(order: Order) {
    return (_req: IncomingMessage, res: ServerResponse, body: string) => {
      const m = JSON.parse(body) as { id?: number; method?: string };
      if (m.id === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }
      if (m.method === "server/discover") {
        sendJson(res, 200, { jsonrpc: "2.0", id: m.id, result: DISCOVER_RESULT });
        return;
      }
      if (m.method === "subscriptions/listen") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const ack = {
          jsonrpc: "2.0",
          method: "notifications/subscriptions/acknowledged",
          params: { notifications: {} },
        };
        res.write(`event: message\ndata: ${JSON.stringify(ack)}\n\n`);
        return; // held open until the client closes it
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(frames(order, m.id));
    };
  }

  it.each(ORDERS)("over a scripted stdio child, %s: FAILS, blamed on tools/list", async (order) => {
    const { echo, recorder } = await overStdio(order, async (client) => {
      await fire(client, "server/discover");
      await fire(client, "tools/list");
    });
    expect(recorder.sent.map((s) => s.id ?? s.method)).toEqual([1000, 1001]);
    const ids = recorder.received.map((r) => (r.message as { id?: unknown }).id);
    expect(ids).toEqual(order === "result first" ? [1000, 1001, null] : [1000, null, 1001]);
    expect(echo.passed).toBe(false);
    expect(echo.details).toBe(blame(1001));
  });

  it.each(ORDERS)(
    "over a scripted stdio child after a closed listen stream and a request answered since, %s: FAILS, blamed on tools/list",
    async (order) => {
      const { echo, recorder } = await overStdio(order, async (client) => {
        await fire(client, "server/discover");
        await openAndCloseListen(client);
        await fire(client, "server/discover");
        await fire(client, "tools/list");
      });
      // The close wrote notifications/cancelled for the listen, which ends it.
      expect(recorder.sent.map((s) => s.id ?? s.method)).toEqual([1000, 1001, "notifications/cancelled", 1002, 1003]);
      expect(echo.passed).toBe(false);
      expect(echo.details).toBe(blame(1003));
    },
  );

  it("over a scripted stdio child, result first right after a closed listen: the cancel is ruled out by tools/list's own answer and the listen by its cancel", async () => {
    // A real stdio run's shape (lifecycle-subscriptions-listen, then a
    // feature test). Stray first right after a notification stays the
    // exempt flush race (see 'a request answered only AFTER the stray').
    const { echo, recorder } = await overStdio("result first", async (client) => {
      await fire(client, "server/discover");
      await openAndCloseListen(client);
      await fire(client, "tools/list");
    });
    expect(recorder.sent.map((s) => s.id ?? s.method)).toEqual([1000, 1001, "notifications/cancelled", 1002]);
    expect(echo.passed).toBe(false);
    expect(echo.details).toBe(blame(1002));
  });

  it.each(ORDERS)("over HTTP SSE, %s: FAILS, blamed on tools/list", async (order) => {
    const { results, recorder } = await scanStub(twiceAnsweringHttp(order), async (client) => {
      await fire(client, "server/discover");
      await fire(client, "tools/list");
    });
    expect(recorder.sent.map((s) => s.id ?? s.method)).toEqual([1000, 1001]);
    expect(recorder.received.map((r) => (r.message as { id?: unknown }).id)).toEqual(
      order === "result first" ? [1000, 1001, null] : [1000, null, 1001],
    );
    const echo = results["error-id-echo"] as TestResult;
    expect(echo.passed).toBe(false);
    expect(echo.details).toBe(blame(1001));
  });

  it.each(ORDERS)(
    "over HTTP SSE after a listen stream the client closed, %s: FAILS, blamed on tools/list, not the listen",
    async (order) => {
      const { results, recorder } = await scanStub(twiceAnsweringHttp(order), async (client) => {
        await fire(client, "server/discover");
        await openAndCloseListen(client);
        await fire(client, "tools/list");
      });
      // The listen was acknowledged, never answered by id, and closed before tools/list went out.
      expect(recorder.sent.map((s) => s.id ?? s.method)).toEqual([1000, 1001, 1002]);
      expect(recorder.received.map((r) => (r.message as { method?: string }).method)).toContain(
        "notifications/subscriptions/acknowledged",
      );
      const echo = results["error-id-echo"] as TestResult;
      expect(echo.passed).toBe(false);
      expect(echo.details).toBe(blame(1002));
    },
  );

  it.each(ORDERS)(
    "over HTTP SSE right after a client notification, %s: FAILS (an HTTP notification's body is never a recorded reply)",
    async (order) => {
      const { results, recorder } = await scanStub(twiceAnsweringHttp(order), async (client) => {
        await fire(client, "server/discover");
        await client.notify("notifications/cancelled", { requestId: 999999 });
        await fire(client, "tools/list");
      });
      expect(recorder.sent.map((s) => s.id ?? s.method)).toEqual([1000, "notifications/cancelled", 1001]);
      const echo = results["error-id-echo"] as TestResult;
      expect(echo.passed).toBe(false);
      expect(echo.details).toBe(blame(1001));
    },
  );

  /**
   * Sends the server holds open without a byte, so the client gives up on
   * its timer: a notification (transport-notification-202), a malformed
   * body (the error-invalid-json raw probe), a subscriptions/listen whose
   * headers never arrive (lifecycle-subscriptions-listen). Each one's
   * exchange ends at its own send. If it did not, the notification or raw
   * probe would still own the stray first frame of the next request's
   * double answer and exempt it (a false PASS), and the listen would take
   * the blame for it.
   */
  type Message = { id?: unknown; method?: string } | undefined;
  const HOLD_TIMEOUT = 300;
  const GAVE_UP: {
    label: string;
    send: (client: ModernClient) => Promise<unknown>;
    error: RegExp;
    holds: (message: Message) => boolean;
    sent: unknown[];
    blamed: number;
  }[] = [
    {
      label: "a client notification",
      send: (client) => client.notify("notifications/cancelled", { requestId: 999999 }, { timeout: HOLD_TIMEOUT }),
      error: /aborted due to timeout/,
      holds: (m) => m !== undefined && m.id === undefined,
      sent: [1000, "notifications/cancelled", 1001],
      blamed: 1001,
    },
    {
      label: "a raw probe",
      send: (client) => client.raw("{not json", { method: "server/discover", timeout: HOLD_TIMEOUT }),
      error: /aborted due to timeout/,
      holds: (m) => m === undefined,
      sent: [1000, "raw probe", 1001],
      blamed: 1001,
    },
    {
      label: "a subscriptions/listen",
      send: (client) => client.stream("subscriptions/listen", { notifications: {} }, { timeout: HOLD_TIMEOUT }),
      error: new RegExp(`stream timed out after ${HOLD_TIMEOUT}ms`),
      holds: (m) => m?.method === "subscriptions/listen",
      sent: [1000, 1001, 1002],
      blamed: 1002,
    },
  ];

  /** twiceAnsweringHttp, except that a POST `holds` matches is held open and never answered. */
  function holdingThenTwiceAnsweringHttp(order: Order, holds: (message: Message) => boolean) {
    const answer = twiceAnsweringHttp(order);
    return (req: IncomingMessage, res: ServerResponse, body: string) => {
      let message: Message;
      try {
        message = JSON.parse(body) as Message;
      } catch {
        message = undefined;
      }
      if (holds(message)) return; // the client's timer ends it
      answer(req, res, body);
    };
  }

  it.each(GAVE_UP.flatMap((row) => ORDERS.map((order) => [row.label, order, row] as const)))(
    "over HTTP SSE after %s the server never answered (the client gave up), %s: FAILS, blamed on tools/list",
    async (_label, order, { send, error, holds, sent, blamed }) => {
      const { results, recorder } = await scanStub(holdingThenTwiceAnsweringHttp(order, holds), async (client) => {
        await fire(client, "server/discover");
        await expect(send(client)).rejects.toThrow(error);
        await fire(client, "tools/list");
      });
      expect(recorder.sent.map((s) => (s.raw !== undefined ? "raw probe" : (s.id ?? s.method)))).toEqual(sent);
      expect(recorder.received.map((r) => (r.message as { id?: unknown }).id)).toEqual(
        order === "result first" ? [1000, blamed, null] : [1000, null, blamed],
      );
      const echo = results["error-id-echo"] as TestResult;
      expect(echo.passed, echo.details).toBe(false);
      expect(echo.details).toBe(blame(blamed));
      // Why: nothing came back on the send the client gave up on, so its exchange ends where it was sent.
      const gaveUp = recorder.sent[1] as (typeof recorder.sent)[number];
      expect(exchangeEndOf(gaveUp)).toBe(gaveUp.seq);
    },
  );
});

describe("2026-07-28 post-hoc tests: the cancel a stdio stream's close() writes is recorded", () => {
  /**
   * A stdio child that answers server/discover, never acknowledges
   * subscriptions/listen, and (wrongly) answers notifications/cancelled
   * with a null-id error -- the reply the timeline must attribute to the
   * cancel, not to the listen request it names.
   */
  function cancelAnsweringChild(): string {
    return scriptedChild([
      'if (msg.method === "server/discover") send({ jsonrpc: "2.0", id: msg.id, result: discover });',
      'if (msg.method === "notifications/cancelled") send({ jsonrpc: "2.0", id: null, error: { code: -32602, message: "unknown request " + msg.params.requestId } });',
    ]);
  }

  it("attributes the reply to notifications/cancelled to that notification, not to the stream's request", async () => {
    const transport = createStdioTransport({ command: process.execPath, args: [cancelAnsweringChild()] });
    try {
      const ctx = makeContext(transport);
      await fire(ctx.client, "server/discover");
      const stream = await ctx.client.stream("subscriptions/listen", { notifications: {} }, { timeout: 300 });
      for await (const _ of stream.messages) {
        // never acknowledged: the timer ends the stream
      }
      await stream.close(); // writes notifications/cancelled { requestId: 1001 }
      await vi.waitFor(() => expect(ctx.recorder.received).toHaveLength(2), { timeout: 5000, interval: 10 });
      // The transport's own cancel is logged as a sent entry, in order.
      expect(ctx.recorder.sent.map((s) => [s.method, s.id])).toEqual([
        ["server/discover", 1000],
        ["subscriptions/listen", 1001],
        ["notifications/cancelled", undefined],
      ]);
      expect(ctx.recorder.sent[2]?.params).toEqual({ requestId: 1001 });
      await runPostHoc(ctx);
      const results = collect(ctx);
      const echo = results["error-id-echo"] as TestResult;
      expect(echo.passed, echo.details).toBe(true);
      expect(echo.details).toBe(
        "no error responses to id-bearing requests recorded (exempt: 1 answering raw probes or client notifications)",
      );
    } finally {
      await transport.close();
    }
  });
});

describe("2026-07-28 post-hoc tests: schema-input-required-shape rules", () => {
  const inputRequired = (inputRequests: Record<string, unknown>) => (recorder: Recorder) => {
    recorder.recordSent({ id: 1000, method: "tools/call", params: { name: "t", arguments: {} }, meta: undefined });
    recorder.recordReceived({
      jsonrpc: "2.0",
      id: 1000,
      result: { resultType: "input_required", inputRequests, requestState: "s1" },
    });
  };

  it("accepts roots/list without params when the client declared roots (ListRootsRequest.params is optional)", async () => {
    const { results } = await scanRecording("http", inputRequired({ r: { method: "roots/list" } }), {
      clientCapabilities: { elicitation: {}, roots: {} },
    });
    const r = results["schema-input-required-shape"] as TestResult;
    expect(r.passed, r.details).toBe(true);
    expect(r.details).toBe(
      "1 input_required result observed, every one well-formed (inputRequests/requestState present, methods allowed and declared by the client [elicitation, roots], params present where required, elicitation modes within the declared [form])",
    );
  });

  it("flags elicitation/create in url mode when the client declared elicitation: {} (form only)", async () => {
    // client/elicitation#capabilities: an empty object is the
    // backwards-compatible form-only declaration, and servers MUST NOT
    // elicit in a mode the client did not declare. The suite declares
    // exactly {} .
    const { results } = await scanRecording(
      "http",
      inputRequired({
        e: {
          method: "elicitation/create",
          params: { mode: "url", message: "Sign in", url: "https://example.com/auth", elicitationId: "e-1" },
        },
      }),
    );
    const r = results["schema-input-required-shape"] as TestResult;
    expect(r.passed).toBe(false);
    expect(r.details).toBe(
      '1 of 1 input_required result violates the MRTR server requirements; first (tools/call): inputRequests.e.params.mode "url" is not an elicitation mode the client declared (form)',
    );
  });

  it("accepts url mode once the client declared elicitation: { form: {}, url: {} }", async () => {
    const { results } = await scanRecording(
      "stdio",
      inputRequired({
        e: {
          method: "elicitation/create",
          params: { mode: "url", message: "Sign in", url: "https://example.com/auth", elicitationId: "e-1" },
        },
      }),
      { clientCapabilities: { elicitation: { form: {}, url: {} } } },
    );
    const r = results["schema-input-required-shape"] as TestResult;
    expect(r.passed, r.details).toBe(true);
    expect(r.details).toMatch(/elicitation modes within the declared \[form, url\]\)$/);
  });

  it("treats an absent mode as form: accepted under elicitation: {}, flagged when the client declared url only", async () => {
    const formByDefault = inputRequired({
      e: { method: "elicitation/create", params: { message: "Your name?", requestedSchema: { type: "object" } } },
    });
    const accepted = await scanRecording("http", formByDefault);
    expect(accepted.results["schema-input-required-shape"]?.passed).toBe(true);
    const urlOnly = await scanRecording("http", formByDefault, { clientCapabilities: { elicitation: { url: {} } } });
    const r = urlOnly.results["schema-input-required-shape"] as TestResult;
    expect(r.passed).toBe(false);
    expect(r.details).toMatch(
      /inputRequests\.e\.params\.mode "form" is not an elicitation mode the client declared \(url\)$/,
    );
  });

  it("requires params for elicitation/create and sampling/createMessage", async () => {
    const { results } = await scanRecording("http", inputRequired({ e: { method: "elicitation/create" } }));
    const r = results["schema-input-required-shape"] as TestResult;
    expect(r.passed).toBe(false);
    expect(r.details).toBe(
      "1 of 1 input_required result violates the MRTR server requirements; first (tools/call): inputRequests.e.params is not an object (required for elicitation/create)",
    );
  });

  it("fails roots/list when the client declared only elicitation, naming what was declared", async () => {
    const { results } = await scanRecording("stdio", inputRequired({ r: { method: "roots/list" } }));
    const r = results["schema-input-required-shape"] as TestResult;
    expect(r.passed).toBe(false);
    expect(r.details).toBe(
      "1 of 1 input_required result violates the MRTR server requirements; first (tools/call): server requested roots/list although the client declared only elicitation",
    );
  });

  /** An input_required result answering tools/call, with the whole result body scripted (malformed shapes included). */
  const inputRequiredResult = (result: Record<string, unknown>) => (recorder: Recorder) => {
    recorder.recordSent({ id: 1000, method: "tools/call", params: { name: "t", arguments: {} }, meta: undefined });
    recorder.recordReceived({ jsonrpc: "2.0", id: 1000, result: { resultType: "input_required", ...result } });
  };
  const METHODS = "elicitation/create, sampling/createMessage, roots/list";

  it.each<[string, Record<string, unknown>, string]>([
    ["inputRequests null", { inputRequests: null, requestState: "s1" }, "inputRequests is not an object (got null)"],
    [
      "inputRequests an array of requests",
      { inputRequests: [], requestState: "s1" },
      "inputRequests is not an object (got [])",
    ],
    [
      "inputRequests a string",
      { inputRequests: "elicit", requestState: "s1" },
      'inputRequests is not an object (got "elicit")',
    ],
    [
      "an entry that is not an object",
      { inputRequests: { a: "x" }, requestState: "s1" },
      "inputRequests.a is not an object",
    ],
    [
      "an entry without a method",
      { inputRequests: { a: {} } },
      `inputRequests.a.method undefined is not one of ${METHODS}`,
    ],
    [
      "an entry whose method is not a string",
      { inputRequests: { a: { method: 7, params: {} } } },
      `inputRequests.a.method 7 is not one of ${METHODS}`,
    ],
    ["requestState an object", { requestState: { step: 1 } }, 'requestState is not a string (got {"step":1})'],
  ])("names the violation for %s (never a harness Error:)", async (_label, result, problem) => {
    const { results } = await scanRecording("http", inputRequiredResult(result));
    const r = results["schema-input-required-shape"] as TestResult;
    expect(r.passed).toBe(false);
    expect(r.details).not.toMatch(/^Error:/);
    expect(r.details).toBe(
      `1 of 1 input_required result violates the MRTR server requirements; first (tools/call): ${problem}`,
    );
  });

  it("names 'no capabilities' when the client declared none", async () => {
    const { results } = await scanRecording(
      "http",
      inputRequired({ e: { method: "elicitation/create", params: { mode: "form", message: "?" } } }),
      { clientCapabilities: {} },
    );
    const r = results["schema-input-required-shape"] as TestResult;
    expect(r.passed).toBe(false);
    expect(r.details).toMatch(/server requested elicitation\/create although the client declared no capabilities$/);
  });
});

describe("2026-07-28 post-hoc tests: schema-result-type value set", () => {
  const withResultTypes = (types: [string, unknown][]) => (recorder: Recorder) => {
    let id = 1000;
    for (const [method, resultType] of types) {
      const rid = id++;
      recorder.recordSent({ id: rid, method, params: {}, meta: undefined });
      const base = method === "tools/call" ? { content: [{ type: "text", text: "x" }] } : {};
      recorder.recordReceived({ jsonrpc: "2.0", id: rid, result: { ...base, resultType } });
    }
  };

  it("fails a resultType outside complete/input_required when no extension is advertised", async () => {
    const { results, warnings } = await scanRecording(
      "http",
      withResultTypes([
        ["server/discover", "complete"],
        ["tools/list", "ok"],
        ["tools/call", "done"],
      ]),
    );
    const r = results["schema-result-type"] as TestResult;
    expect(r.passed).toBe(false);
    expect(r.details).toBe(
      '2 of 3 results lack a valid resultType; first: tools/list (resultType "ok" is neither complete nor input_required and no extension is advertised)',
    );
    expect(warnings.filter((w) => w.startsWith("schema-result-type"))).toEqual([]);
  });

  it("still fails a missing or non-string resultType", async () => {
    const { results } = await scanRecording("stdio", withResultTypes([["tools/list", 7]]));
    const r = results["schema-result-type"] as TestResult;
    expect(r.passed).toBe(false);
    expect(r.details).toBe("1 of 1 result lacks a valid resultType; first: tools/list (resultType 7)");
  });

  it("accepts an extension value with a warning naming it when the server advertises extensions", async () => {
    const { results, warnings } = await scanRecording(
      "http",
      withResultTypes([
        ["server/discover", "complete"],
        ["tools/call", "task"],
        ["tools/call", "task"],
      ]),
      { state: { capabilities: { tools: {}, extensions: { "io.modelcontextprotocol/tasks": {} } } } },
    );
    const r = results["schema-result-type"] as TestResult;
    expect(r.passed, r.details).toBe(true);
    expect(r.details).toBe(
      '3 results scanned; every resultType is complete, input_required, or an extension value ("task"; see warning)',
    );
    expect(warnings.filter((w) => w.startsWith("schema-result-type"))).toEqual([
      'schema-result-type: resultType "task" on tools/call is not a core value; accepted because the server advertises extensions (io.modelcontextprotocol/tasks) -- verify one of them defines it.',
    ]);
  });

  it("an empty extensions object advertises nothing", async () => {
    const { results } = await scanRecording("http", withResultTypes([["tools/list", "ok"]]), {
      state: { capabilities: { extensions: {} } },
    });
    expect(results["schema-result-type"]?.passed).toBe(false);
  });
});

describe("2026-07-28 post-hoc tests: messages that arrive while no request is pending", () => {
  const bootLog = { jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "server ready" } };
  const discoverReply = { jsonrpc: "2.0", id: 1000, result: DISCOVER_RESULT };
  const sendDiscover = (recorder: Recorder) =>
    recorder.recordSent({ id: 1000, method: "server/discover", params: {}, meta: undefined });
  const OUTSIDE =
    '1 notifications/message (level "info") outside any request without _meta logLevel; 2 server messages scanned (1 notification)';

  it.each<[string, (recorder: Recorder) => void]>([
    [
      "before the first request is sent (a boot-time log)",
      (recorder) => {
        recorder.recordReceived(bootLog);
        sendDiscover(recorder);
        recorder.recordReceived(discoverReply);
      },
    ],
    [
      "after every request was answered by id",
      (recorder) => {
        sendDiscover(recorder);
        recorder.recordReceived(discoverReply);
        recorder.recordReceived(bootLog);
      },
    ],
  ])("lifecycle-log-level-gating attributes a log %s to no request (scripted)", async (_label, script) => {
    const { results } = await scanRecording("stdio", script);
    const r = results["lifecycle-log-level-gating"] as TestResult;
    expect(r.passed).toBe(false);
    expect(r.details).toBe(OUTSIDE);
    expectPassed(
      results,
      POSTHOC_IDS.filter((id) => id !== "lifecycle-log-level-gating"),
    );
  });

  it("over real stdio: a server that logs 'server ready' on stdout at boot fails lifecycle-log-level-gating, outside any request", async () => {
    const transport = createStdioTransport({
      command: process.execPath,
      args: [
        scriptedChild(
          ['if (msg.method === "server/discover") send({ jsonrpc: "2.0", id: msg.id, result: discover });'],
          [`send(${JSON.stringify(bootLog)});`],
        ),
      ],
    });
    try {
      const ctx = makeContext(transport);
      // The transport reads stdout from spawn: the boot line is recorded before the suite sends anything.
      await vi.waitFor(() => expect(ctx.recorder.received).toHaveLength(1), { timeout: 5000, interval: 10 });
      await fire(ctx.client, "server/discover");
      expect(ctx.recorder.received.map((r) => r.message)).toEqual([bootLog, discoverReply]);
      expect(ctx.recorder.received[0]?.seq).toBeLessThan(ctx.recorder.sent[0]?.seq as number);
      await runPostHoc(ctx);
      const results = collect(ctx);
      expect(results["lifecycle-log-level-gating"]?.passed).toBe(false);
      expect(results["lifecycle-log-level-gating"]?.details).toBe(OUTSIDE);
      expectPassed(
        results,
        POSTHOC_IDS.filter((id) => id !== "lifecycle-log-level-gating"),
      );
    } finally {
      await transport.close();
    }
  });

  it("over real stdio: a log written after the null-id error that answered a tools/call which set logLevel is outside any request, not credited to that call", async () => {
    // A failing handler whose error loses the id, then logs the failure
    // before the suite sends anything else. The stray is the call's answer,
    // so the call is no longer in flight when the log arrives.
    const failureLog = {
      jsonrpc: "2.0",
      method: "notifications/message",
      params: { level: "error", data: "handler failed" },
    };
    const transport = createStdioTransport({
      command: process.execPath,
      args: [
        scriptedChild([
          'if (msg.method === "server/discover") send({ jsonrpc: "2.0", id: msg.id, result: discover });',
          'if (msg.method !== "tools/call") return;',
          'send({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "handler failed" } });',
          `send(${JSON.stringify(failureLog)});`,
        ]),
      ],
    });
    try {
      const ctx = makeContext(transport);
      await fire(ctx.client, "server/discover");
      // The null-id error never resolves the call on stdio: it times out.
      await expect(
        ctx.client.rpc(
          "tools/call",
          { name: "fail", arguments: {} },
          { meta: { [META.logLevel]: "debug" }, timeout: SHORT_TIMEOUT },
        ),
      ).rejects.toThrow(/timed out/);
      await vi.waitFor(() => expect(ctx.recorder.received).toHaveLength(3), { timeout: 5000, interval: 10 });
      expect(ctx.recorder.sent.map((s) => [s.method, s.id, s.meta?.[META.logLevel]])).toEqual([
        ["server/discover", 1000, undefined],
        ["tools/call", 1001, "debug"],
      ]);
      expect(ctx.recorder.received.map((r) => r.message)).toEqual([
        discoverReply,
        { jsonrpc: "2.0", id: null, error: { code: -32603, message: "handler failed" } },
        failureLog,
      ]);
      await runPostHoc(ctx);
      const results = collect(ctx);
      const gating = results["lifecycle-log-level-gating"] as TestResult;
      expect(gating.passed, gating.details).toBe(false);
      expect(gating.details).toBe(
        '1 notifications/message (level "error") outside any request without _meta logLevel; 3 server messages scanned (1 notification)',
      );
      const echo = results["error-id-echo"] as TestResult;
      expect(echo.passed).toBe(false);
      expect(echo.details).toBe(
        "1 of 1 error response did not echo the request id; first: tools/call sent id 1001, reply carried null",
      );
      expectPassed(
        results,
        POSTHOC_IDS.filter((id) => id !== "lifecycle-log-level-gating" && id !== "error-id-echo"),
      );
    } finally {
      await transport.close();
    }
  });

  it("a null-id error written at boot is exempt from error-id-echo and says so, not 'answering raw probes or client notifications'", async () => {
    const { results } = await scanRecording("stdio", (recorder) => {
      recorder.recordReceived({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
      sendDiscover(recorder);
      recorder.recordReceived(discoverReply);
    });
    const echo = results["error-id-echo"] as TestResult;
    expect(echo.passed, echo.details).toBe(true);
    expect(echo.details).toBe(
      "no error responses to id-bearing requests recorded (exempt: 1 received while no request was pending)",
    );
    expectPassed(results, POSTHOC_IDS);
  });

  it("a raw-probe reply and a boot-time stray are exempt under their own labels in one run", async () => {
    const { results } = await scanRecording("http", (recorder) => {
      recorder.recordReceived({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
      recorder.recordSent({ id: undefined, method: "", params: undefined, meta: undefined, raw: "{not json" });
      recorder.recordReceived(
        { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
        { statusCode: 400 },
      );
    });
    expect(results["error-id-echo"]?.details).toBe(
      "no error responses to id-bearing requests recorded (exempt: 1 answering raw probes or client notifications; 1 received while no request was pending)",
    );
  });

  it("a stray result with an unknown id at boot is counted as unattributed by the result scans, never blamed on a method", async () => {
    // An input_required result (malformed: neither inputRequests nor
    // requestState) on an id the suite never issued, before any send.
    const { results } = await scanRecording("stdio", (recorder) => {
      recorder.recordReceived({ jsonrpc: "2.0", id: "boot-1", result: { resultType: "input_required" } });
      sendDiscover(recorder);
      recorder.recordReceived(discoverReply);
    });
    const lists = results["schema-no-input-required-on-lists"] as TestResult;
    expect(lists.passed, lists.details).toBe(true);
    expect(lists.details).toBe(
      "1 input_required result among 2 results, all on tools/call, prompts/get, resources/read (1 could not be attributed to a request)",
    );
    const shape = results["schema-input-required-shape"] as TestResult;
    expect(shape.passed).toBe(false);
    expect(shape.details).toBe(
      "1 of 1 input_required result violates the MRTR server requirements; first (unattributed response): neither inputRequests nor requestState present",
    );
    const wire = results["schema-wire-valid"] as TestResult;
    expect(wire.passed).toBe(false);
    expect(wire.details).toBe(
      "1 of 2 server messages violate the 2026-07-28 schema (1 distinct violation): unattributed (input_required): InputRequiredResult at /result: must have at least one of inputRequests or requestState",
    );
    expectPassed(results, ["transport-no-server-requests", "error-id-echo", "schema-result-type"]);
  });
});

describe("2026-07-28 post-hoc tests: result and error members that are not objects", () => {
  it("a void handler's result: null fails schema-result-type ('result null') and schema-wire-valid (must be object)", async () => {
    const { results } = await scanRecording("stdio", (recorder) => {
      recorder.recordSent({ id: 1000, method: "tools/list", params: {}, meta: undefined });
      recorder.recordReceived({ jsonrpc: "2.0", id: 1000, result: null });
    });
    const rt = results["schema-result-type"] as TestResult;
    expect(rt.passed).toBe(false);
    expect(rt.details).toBe("1 of 1 result lacks a valid resultType; first: tools/list (result null)");
    const wire = results["schema-wire-valid"] as TestResult;
    expect(wire.passed).toBe(false);
    // Only the envelope violation: the concrete ListToolsResult pass is skipped for a non-object result.
    expect(wire.details).toBe(
      "1 of 1 server message violate the 2026-07-28 schema (1 distinct violation): tools/list: JSONRPCResultResponse at /result: must be object (got null)",
    );
    expectPassed(results, [
      "transport-no-server-requests",
      "lifecycle-log-level-gating",
      "error-id-echo",
      "error-retired-codes",
      "schema-no-input-required-on-lists",
      "schema-input-required-shape",
    ]);
  });

  const WIRE_BOOM =
    '1 of 1 server message violate the 2026-07-28 schema (1 distinct violation): server/discover: JSONRPCErrorResponse at /error: must be object (got "boom")';

  it.each<[string, Kind, number | undefined, boolean, string]>([
    ["on stdio", "stdio", undefined, false, WIRE_BOOM],
    ["at HTTP 200", "http", 200, false, WIRE_BOOM],
    [
      "at HTTP 500 (an intermediary's body: noted, not validated)",
      "http",
      500,
      true,
      "no server messages to validate (1 non-JSON-RPC body on HTTP error responses not validated (HTTP 500 x1))",
    ],
  ])(
    "a jsonrpc 2.0 reply whose error member is a string %s: not counted by error-id-echo, judged by schema-wire-valid",
    async (_label, kind, statusCode, wirePassed, wireDetails) => {
      const { results } = await scanRecording(kind, (recorder) => {
        recorder.recordSent({ id: 1000, method: "server/discover", params: {}, meta: undefined });
        recorder.recordReceived({ jsonrpc: "2.0", id: 1000, error: "boom" }, { statusCode });
      });
      const echo = results["error-id-echo"] as TestResult;
      expect(echo.passed, echo.details).toBe(true);
      expect(echo.details).toBe(
        "no error responses to id-bearing requests recorded (exempt: 1 non-JSON-RPC error body not counted)",
      );
      const wire = results["schema-wire-valid"] as TestResult;
      expect(wire.passed, wire.details).toBe(wirePassed);
      expect(wire.details).toBe(wireDetails);
    },
  );
});

describe("2026-07-28 post-hoc tests: schema-wire-valid labels a notification by its own method", () => {
  it("over real stdio: progress notifications without a progressToken are grouped under notifications/progress, not the tools/call they arrived on", async () => {
    const transport = createStdioTransport({
      command: process.execPath,
      args: [
        scriptedChild([
          'if (msg.method !== "tools/call") return;',
          'send({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1, total: 2 } });',
          'send({ jsonrpc: "2.0", id: msg.id, result: { resultType: "complete", content: [{ type: "text", text: "ok" }] } });',
        ]),
      ],
    });
    try {
      const ctx = makeContext(transport);
      for (const token of ["p-1", "p-2"]) {
        await fire(ctx.client, "tools/call", { name: "slow", arguments: {}, _meta: { progressToken: token } });
      }
      expect(
        ctx.recorder.received.map((r) => (r.message as { method?: string; id?: unknown }).method ?? "reply"),
      ).toEqual(["notifications/progress", "reply", "notifications/progress", "reply"]);
      await runPostHoc(ctx);
      const results = collect(ctx);
      const wire = results["schema-wire-valid"] as TestResult;
      expect(wire.passed).toBe(false);
      expect(wire.details).toBe(
        "2 of 4 server messages violate the 2026-07-28 schema (1 distinct violation): notifications/progress x2: ProgressNotification at /params: must have required property 'progressToken'",
      );
      expectPassed(
        results,
        POSTHOC_IDS.filter((id) => id !== "schema-wire-valid"),
      );
    } finally {
      await transport.close();
    }
  });
});

describe("2026-07-28 post-hoc tests: no retries, one id table", () => {
  const NOTHING = "no JSON-RPC messages were received from the server during the run, so there is nothing to scan";
  /** Under --retries 3 the harness would sleep 1+2+3 s per failing test; a deterministic scan must not. */
  const RETRIES = 3;

  it("fails all eight on an empty recorder at once under --retries 3 (a scan cannot change on a retry)", async () => {
    const started = Date.now();
    const { results } = await scanRecording("http", () => {}, { retries: RETRIES });
    expect(Date.now() - started).toBeLessThan(2000);
    for (const id of POSTHOC_IDS) {
      const r = results[id] as TestResult;
      expect(r.passed, id).toBe(false);
      expect(r.details, id).toBe(NOTHING);
      // A failure, never a skip: nothing received is not a vacuous pass.
      expect(r.skipped, id).toBeUndefined();
    }
  });

  it("takes no retries on a populated recording either", async () => {
    const started = Date.now();
    const { results } = await scanRecording(
      "stdio",
      (recorder) => {
        recorder.recordSent({ id: 1000, method: "server/discover", params: {}, meta: undefined });
        recorder.recordReceived({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "no id for you" } });
      },
      { retries: RETRIES },
    );
    expect(Date.now() - started).toBeLessThan(2000);
    expect(results["error-id-echo"]?.passed).toBe(false);
    expect(results["schema-result-type"]?.passed, "an unrelated check still passes").toBe(true);
  });

  it("the exported table is the catalog's eight post-hoc ids, each a known definition", () => {
    const definitions = getTestDefinitionMap(MODERN_SPEC_VERSION);
    for (const id of POSTHOC_IDS) expect(definitions.has(id), id).toBe(true);
    expect(new Set(POSTHOC_IDS).size).toBe(8);
    // collect() asserts on every scan that exactly these ids ran, in this
    // order, on the empty and the populated path alike.
  });
});
