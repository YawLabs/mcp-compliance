import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { beforeAll, describe, expect, it } from "vitest";
import {
  checkPagination,
  summarizeIssues,
  validateCachingHints,
  validateContentBlocks,
  validateInputRequired,
  validatePromptMessages,
  validatePromptSchemas,
  validateResourceContents,
  validateResourceSchemas,
  validateResourceTemplates,
  validateToolAnnotations,
  validateToolOutputSchemas,
  validateToolSchemas,
  validateToolTitles,
} from "../checks/validators.js";
import { pickPrompt, pickTool } from "../suites/modern/features.js";
import type { ComplianceReport } from "../types.js";
import {
  type FixtureOptions,
  passedIds,
  resultOf,
  runModern,
  startHttpFixture,
  stdioFixture,
} from "./helpers/modern-fixture.js";

/**
 * The tools / resources / prompts / schema tests of the 2026-07-28 suite
 * (src/suites/modern/features.ts + schema.ts) driven through the real
 * runner against the modern fixture, on stdio AND HTTP: every id passes
 * on the clean fixture, and each fixture knob turns exactly the checks it
 * violates red. Checks the fixture has no knob for are pinned at the
 * validator seam at the bottom of the file.
 */

const TOOLS_IDS = [
  "tools-list",
  "tools-list-caching",
  "tools-list-deterministic-order",
  "tools-call",
  "tools-content-types",
  "tools-pagination",
];
const RESOURCES_IDS = [
  "resources-list",
  "resources-list-caching",
  "resources-read",
  "resources-read-caching",
  "resources-not-found",
  "resources-templates",
  "resources-templates-caching",
  "resources-pagination",
];
const PROMPTS_IDS = ["prompts-list", "prompts-list-caching", "prompts-get", "prompts-pagination"];
const SCHEMA_IDS = [
  "tools-schema",
  "tools-annotations",
  "tools-title-field",
  "tools-output-schema",
  "prompts-schema",
  "resources-schema",
];
const ALL_IDS = [...TOOLS_IDS, ...RESOURCES_IDS, ...PROMPTS_IDS, ...SCHEMA_IDS];

/** R* in the design: required when the capability is declared (the fixture declares all three). */
const REQUIRED_IDS = [
  "tools-list",
  "tools-list-caching",
  "tools-call",
  "tools-content-types",
  "resources-list",
  "resources-list-caching",
  "resources-read",
  "resources-read-caching",
  "resources-not-found",
  "prompts-list",
  "prompts-list-caching",
  "prompts-get",
];

/**
 * lifecycle-discover rides along so the capability gates are populated
 * whichever way the lifecycle module obtains the discover result under
 * `--only`; nothing below asserts on it.
 */
const ONLY = ["lifecycle-discover", ...ALL_IDS];

const CACHING_IDS = [
  "tools-list-caching",
  "resources-list-caching",
  "resources-read-caching",
  "resources-templates-caching",
  "prompts-list-caching",
];

type Kind = "stdio" | "http";

function allPass(ids: string[]): Record<string, string> {
  return Object.fromEntries(ids.map((id) => [id, "pass"]));
}

/** Expected passedIds() map: everything passes except `failing`. */
function expectFailing(report: ComplianceReport, failing: string[]) {
  const actual = passedIds(report, ALL_IDS);
  const passing = ALL_IDS.filter((id) => !failing.includes(id));
  expect(Object.fromEntries(passing.map((id) => [id, actual[id]]))).toEqual(allPass(passing));
  for (const id of failing) expect(actual[id], id).toMatch(/^FAIL: /);
}

async function run(kind: Kind, opts: FixtureOptions = {}): Promise<ComplianceReport> {
  if (kind === "stdio") return runModern(stdioFixture(opts).target, { only: ONLY });
  const fixture = await startHttpFixture(opts);
  try {
    return await runModern(fixture.target, { only: ONLY });
  } finally {
    await fixture.stop();
  }
}

describe.each<Kind>(["stdio", "http"])("2026-07-28 features + schema over %s", (kind) => {
  describe("clean fixture", () => {
    let report: ComplianceReport;
    beforeAll(async () => {
      report = await run(kind);
    });

    it("passes every tools / resources / prompts / schema test", () => {
      expect(passedIds(report, ALL_IDS)).toEqual(allPass(ALL_IDS));
    });

    it("calls the first tool with no required arguments and validates all five content types", () => {
      expect(resultOf(report, "tools-call").details).toBe("content_types: returned 5 content item(s)");
      expect(resultOf(report, "tools-content-types").details).toBe(
        "content_types: content types: text, image, audio, resource, resource_link",
      );
    });

    it("reports the caching hints it saw", () => {
      for (const id of CACHING_IDS) expect(resultOf(report, id).details).toContain('ttlMs=60000 cacheScope="public"');
    });

    it("gets the prompt with no required arguments", () => {
      expect(resultOf(report, "prompts-get").details).toBe("1 message(s) from simple");
    });

    it("reads the first listed resource and finds -32602 + data.uri for a missing one", () => {
      expect(resultOf(report, "resources-read").details).toBe("read 1 content item(s) from test://static-text");
      expect(resultOf(report, "resources-not-found").details).toBe(
        "nonexistent URI -> JSON-RPC error -32602 with data.uri",
      );
    });

    it("accepts an outputSchema whose root is not type object", () => {
      expect(resultOf(report, "tools-output-schema").details).toBe("1 tool(s) with valid outputSchema");
    });

    it("marks the R* tests required and the optional ones not", () => {
      for (const id of ALL_IDS) expect(resultOf(report, id).required, id).toBe(REQUIRED_IDS.includes(id));
    });

    it("fills the report counts from the cached lists", () => {
      expect(report.toolCount).toBe(11);
      expect(report.toolNames.slice(0, 3)).toEqual(["echo", "add", "content_types"]);
      expect(report.resourceCount).toBe(2);
      expect(report.resourceNames).toEqual(["static-text", "static-binary"]);
      expect(report.promptCount).toBe(2);
      expect(report.promptNames).toEqual(["simple", "greet"]);
    });
  });

  describe("fixture knobs", () => {
    it("no-caching: every caching-hints test fails naming the missing fields", async () => {
      const report = await run(kind, { breaks: ["no-caching"] });
      expectFailing(report, CACHING_IDS);
      for (const id of CACHING_IDS) expect(resultOf(report, id).details).toContain("ttlMs missing; cacheScope missing");
    });

    it("bad-caching: negative ttlMs and an unknown cacheScope fail", async () => {
      const report = await run(kind, { breaks: ["bad-caching"] });
      expectFailing(report, CACHING_IDS);
      const details = resultOf(report, "tools-list-caching").details;
      expect(details).toContain("ttlMs must be >= 0 (got -1)");
      expect(details).toContain('cacheScope must be "public" or "private" (got "shared")');
    });

    it("unstable-tool-order: the same set in a different order fails", async () => {
      const report = await run(kind, { breaks: ["unstable-tool-order"] });
      expectFailing(report, ["tools-list-deterministic-order"]);
      expect(resultOf(report, "tools-list-deterministic-order").details).toMatch(
        /order differs between calls: \[echo, add/,
      );
    });

    it("resource-not-found-legacy: the retired -32002 fails", async () => {
      const report = await run(kind, { breaks: ["resource-not-found-legacy"] });
      expectFailing(report, ["resources-not-found"]);
      expect(resultOf(report, "resources-not-found").details).toContain("-32002 is retired");
    });

    it("resource-not-found-no-uri: passes with a data.uri warning", async () => {
      const report = await run(kind, { breaks: ["resource-not-found-no-uri"] });
      expectFailing(report, []);
      expect(resultOf(report, "resources-not-found").details).toBe("nonexistent URI -> JSON-RPC error -32602");
      expect(report.warnings.some((w) => w.includes("error.data.uri is missing"))).toBe(true);
    });

    it("empty-contents-not-found: an empty contents array for a missing URI fails", async () => {
      const report = await run(kind, { breaks: ["empty-contents-not-found"] });
      expectFailing(report, ["resources-not-found"]);
      expect(resultOf(report, "resources-not-found").details).toContain("an empty contents array");
    });

    it("tool-no-input-schema: tools-schema fails and tools-call falls back to the first tool", async () => {
      const report = await run(kind, { breaks: ["tool-no-input-schema"] });
      expectFailing(report, ["tools-schema"]);
      const details = resultOf(report, "tools-schema").details;
      expect(details).toContain("echo: missing inputSchema (required)");
      expect(details).toContain("... and 8 more");
      expect(details.length).toBeLessThanOrEqual(220);
      expect(resultOf(report, "tools-call").details).toBe("echo: returned 1 content item(s)");
    });

    it("tool-no-input-schema under --only schema / --only tools-schema: the list is fetched on demand and tools-schema still fails", async () => {
      // The features module does not run under either filter, so the
      // schema module must fetch tools/list itself instead of skip-passing
      // a check the user asked for by name.
      const runOnly = async (only: string[]) => {
        if (kind === "stdio") return runModern(stdioFixture({ breaks: ["tool-no-input-schema"] }).target, { only });
        const fixture = await startHttpFixture({ breaks: ["tool-no-input-schema"] });
        try {
          return await runModern(fixture.target, { only });
        } finally {
          await fixture.stop();
        }
      };
      const byCategory = await runOnly(["schema"]);
      expect(byCategory.tests.map((t) => t.id).slice(0, SCHEMA_IDS.length)).toEqual(SCHEMA_IDS);
      const schemaResult = resultOf(byCategory, "tools-schema");
      expect(schemaResult.passed, schemaResult.details).toBe(false);
      expect(schemaResult.details).toContain("echo: missing inputSchema (required)");
      expect(passedIds(byCategory, ["tools-annotations", "prompts-schema", "resources-schema"])).toEqual(
        allPass(["tools-annotations", "prompts-schema", "resources-schema"]),
      );
      expect(resultOf(byCategory, "resources-schema").details).toBe("All 2 resource(s) valid");
      // Each list was fetched exactly once for the whole category.
      expect(byCategory.toolCount).toBe(11);
      expect(byCategory.promptCount).toBe(2);
      // Before the fix this run scored 100 with "skipped: no tools list available".
      expect(byCategory.score).toBeLessThan(100);

      const byId = await runOnly(["tools-schema"]);
      expect(byId.tests.map((t) => t.id)).toEqual(["tools-schema"]);
      expect(resultOf(byId, "tools-schema").passed).toBe(false);
      expect(resultOf(byId, "tools-schema").details).toContain("echo: missing inputSchema (required)");
    });

    it("capabilities-mismatch: the prompts tests are absent when prompts is not declared", async () => {
      const report = await run(kind, { breaks: ["capabilities-mismatch"] });
      const present = new Set(report.tests.map((t) => t.id));
      for (const id of [...PROMPTS_IDS, "prompts-schema"]) expect(present.has(id), id).toBe(false);
      const rest = ALL_IDS.filter((id) => !id.startsWith("prompts-"));
      expect(passedIds(report, rest)).toEqual(allPass(rest));
    });
  });
});

// ── A list call that fails: one attempt, and the reason never silent ──

type StubReply = { status: number; body: unknown } | "hang";

/**
 * A minimal 2026-07-28 HTTP stub answering each POST by method; "hang"
 * never answers (a request timeout). Records the methods it received.
 */
async function startListStub(
  route: (method: string, msg: Record<string, any>) => StubReply,
): Promise<{ url: string; sent: string[]; close(): Promise<void> }> {
  const sent: string[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let text = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      text += chunk;
    });
    req.on("end", () => {
      let msg: Record<string, any> = {};
      try {
        msg = JSON.parse(text);
      } catch {}
      if (msg.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      sent.push(String(msg.method));
      const reply = route(String(msg.method), msg);
      if (reply === "hang") return;
      res.writeHead(reply.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    sent,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

const ok = (id: unknown, result: Record<string, unknown>): StubReply => ({
  status: 200,
  body: { jsonrpc: "2.0", id, result: { resultType: "complete", ttlMs: 0, cacheScope: "public", ...result } },
});

const rpcError = (id: unknown, code: number, message: string): StubReply => ({
  status: 200,
  body: { jsonrpc: "2.0", id, error: { code, message } },
});

/** discover with tools + prompts declared; prompts/list served; tools/list per `tools`. */
function listRoute(tools: (msg: Record<string, any>) => StubReply) {
  return (method: string, msg: Record<string, any>): StubReply => {
    if (method === "server/discover") {
      return ok(msg.id, {
        supportedVersions: ["2026-07-28"],
        capabilities: { tools: {}, prompts: {} },
        _meta: { "io.modelcontextprotocol/serverInfo": { name: "list-stub", version: "0" } },
      });
    }
    if (method === "tools/list") return tools(msg);
    if (method === "prompts/list") return ok(msg.id, { prompts: [{ name: "simple", description: "d" }] });
    return rpcError(msg.id, -32601, `Method not found: ${method}`);
  };
}

/**
 * discover with tools + resources + prompts declared; each of the three
 * list calls answered per `list` (called with the list's result key).
 */
function allListsRoute(list: (key: "tools" | "resources" | "prompts", msg: Record<string, any>) => StubReply) {
  return (method: string, msg: Record<string, any>): StubReply => {
    if (method === "server/discover") {
      return ok(msg.id, {
        supportedVersions: ["2026-07-28"],
        capabilities: { tools: {}, resources: {}, prompts: {} },
        _meta: { "io.modelcontextprotocol/serverInfo": { name: "list-stub", version: "0" } },
      });
    }
    if (method === "tools/list") return list("tools", msg);
    if (method === "resources/list") return list("resources", msg);
    if (method === "prompts/list") return list("prompts", msg);
    return rpcError(msg.id, -32601, `Method not found: ${method}`);
  };
}

/** The feature checks that consume a list rather than own it. */
const LIST_CONSUMER_IDS = [
  "tools-list-deterministic-order",
  "tools-call",
  "tools-content-types",
  "resources-read",
  "resources-read-caching",
  "prompts-get",
];

/** What each consumer had nothing to do, and the list it needed. */
const CONSUMER_NEEDS: Record<string, { method: string; listTest: string; what: string }> = {
  "tools-list-deterministic-order": { method: "tools/list", listTest: "tools-list", what: "no tool order to compare" },
  "tools-call": { method: "tools/list", listTest: "tools-list", what: "no tool to call" },
  "tools-content-types": { method: "tools/list", listTest: "tools-list", what: "no tool to call" },
  "resources-read": { method: "resources/list", listTest: "resources-list", what: "no resource to read" },
  "resources-read-caching": { method: "resources/list", listTest: "resources-list", what: "no resource to read" },
  "prompts-get": { method: "prompts/list", listTest: "prompts-list", what: "no prompt to get" },
};

describe("a list call that fails", () => {
  it("tools-list-caching re-throws the cached tools/list timeout instead of paying a second one", async () => {
    const stub = await startListStub(listRoute(() => "hang"));
    try {
      const report = await runModern(stub.url, { only: ["tools-list", "tools-list-caching"], timeout: 1000 });
      const list = resultOf(report, "tools-list");
      const caching = resultOf(report, "tools-list-caching");
      expect(list.passed).toBe(false);
      expect(caching.passed).toBe(false);
      // Same error, one attempt: the second test did not wait out another timeout.
      expect(caching.details).toBe(list.details);
      expect(list.durationMs).toBeGreaterThanOrEqual(900);
      expect(caching.durationMs).toBeLessThan(500);
      expect(stub.sent.filter((m) => m === "tools/list")).toHaveLength(1);
    } finally {
      await stub.close();
    }
  });

  it("--only schema fails the tools checks with the recorded reason when tools-list is not in the run", async () => {
    const stub = await startListStub(listRoute((msg) => rpcError(msg.id, -32603, "boom")));
    try {
      const report = await runModern(stub.url, { only: ["schema"] });
      const reason = "tools/list failed (JSON-RPC error -32603 (boom)); no tools list to validate";
      for (const id of ["tools-schema", "tools-annotations", "tools-title-field", "tools-output-schema"]) {
        const r = resultOf(report, id);
        expect(r.passed, id).toBe(false);
        expect(r.details, id).toBe(reason);
      }
      // The list that worked is still validated, and fetched once.
      expect(resultOf(report, "prompts-schema").details).toBe("All 1 prompt(s) valid");
      expect(stub.sent.filter((m) => m === "tools/list")).toHaveLength(1);
      expect(stub.sent.filter((m) => m === "prompts/list")).toHaveLength(1);
      // Before the fix this run graded A / 100 with "skipped ... (see tools-list)".
      expect(report.score).toBeLessThan(100);
      expect(report.grade).not.toBe("A");
    } finally {
      await stub.close();
    }
  });

  it("--only tools-schema names a timeout the same way", async () => {
    const stub = await startListStub(listRoute(() => "hang"));
    try {
      const report = await runModern(stub.url, { only: ["tools-schema"], timeout: 1000 });
      const r = resultOf(report, "tools-schema");
      expect(r.passed).toBe(false);
      expect(r.details).toMatch(/^tools\/list failed \(.+\); no tools list to validate$/);
      expect(r.details).not.toMatch(/see tools-list/);
    } finally {
      await stub.close();
    }
  });

  it("when tools-list is in the run it carries the failure and the schema checks skip-pass pointing at it", async () => {
    const stub = await startListStub(listRoute((msg) => rpcError(msg.id, -32603, "boom")));
    try {
      const report = await runModern(stub.url, { only: ["tools-list", "tools-schema"] });
      expect(resultOf(report, "tools-list")).toMatchObject({
        passed: false,
        details: "tools/list returned JSON-RPC error -32603 (boom)",
      });
      expect(resultOf(report, "tools-schema")).toMatchObject({
        passed: true,
        details: "skipped: tools/list failed, no tools list to validate (see tools-list)",
      });
      expect(stub.sent.filter((m) => m === "tools/list")).toHaveLength(1);
    } finally {
      await stub.close();
    }
  });

  it("--only on the list consumers fails each one with the recorded reason when its -list test is not in the run", async () => {
    const stub = await startListStub(allListsRoute((_key, msg) => rpcError(msg.id, -32603, "boom")));
    try {
      const report = await runModern(stub.url, { only: LIST_CONSUMER_IDS });
      expect(report.tests.map((t) => t.id)).toEqual(LIST_CONSUMER_IDS);
      for (const id of LIST_CONSUMER_IDS) {
        const { method, what } = CONSUMER_NEEDS[id];
        expect(resultOf(report, id), id).toMatchObject({
          passed: false,
          details: `${method} failed (JSON-RPC error -32603 (boom)); ${what}`,
        });
      }
      // One attempt per list, however many consumers needed it.
      for (const method of ["tools/list", "resources/list", "prompts/list"]) {
        expect(
          stub.sent.filter((m) => m === method),
          method,
        ).toHaveLength(1);
      }
      // Before the fix this run graded A / 100 with "skipped: no tools list available".
      expect(report.score).toBeLessThan(100);
      expect(report.grade).not.toBe("A");
    } finally {
      await stub.close();
    }
  });

  it("with the -list tests in the run they carry the failure and the consumers skip-pass pointing at them", async () => {
    const stub = await startListStub(allListsRoute((_key, msg) => rpcError(msg.id, -32603, "boom")));
    try {
      const report = await runModern(stub.url, {
        only: ["tools-list", "resources-list", "prompts-list", ...LIST_CONSUMER_IDS],
      });
      for (const [listTest, method] of [
        ["tools-list", "tools/list"],
        ["resources-list", "resources/list"],
        ["prompts-list", "prompts/list"],
      ]) {
        expect(resultOf(report, listTest), listTest).toMatchObject({
          passed: false,
          details: `${method} returned JSON-RPC error -32603 (boom)`,
        });
        expect(
          stub.sent.filter((m) => m === method),
          method,
        ).toHaveLength(1);
      }
      for (const id of LIST_CONSUMER_IDS) {
        const { method, listTest, what } = CONSUMER_NEEDS[id];
        expect(resultOf(report, id), id).toMatchObject({
          passed: true,
          details: `skipped: ${method} failed, ${what} (see ${listTest})`,
        });
      }
    } finally {
      await stub.close();
    }
  });

  it("a declared but empty list is not a failure: the consumers still skip-pass under --only", async () => {
    const stub = await startListStub(allListsRoute((key, msg) => ok(msg.id, { [key]: [] })));
    try {
      const report = await runModern(stub.url, { only: LIST_CONSUMER_IDS });
      expect(passedIds(report, LIST_CONSUMER_IDS)).toEqual(allPass(LIST_CONSUMER_IDS));
      expect(resultOf(report, "tools-list-deterministic-order").details).toBe(
        "0 tool(s); order is trivially deterministic",
      );
      // No order to compare: a skip, like the "skipped:" consumers around it.
      expect(resultOf(report, "tools-list-deterministic-order").skipped).toBe(true);
      expect(resultOf(report, "tools-call").details).toBe("skipped: server lists no tools");
      expect(resultOf(report, "tools-content-types").details).toBe("skipped: server lists no tools");
      expect(resultOf(report, "resources-read").details).toBe("skipped: server lists no resources with a uri");
      expect(resultOf(report, "resources-read-caching").details).toBe("skipped: server lists no resources with a uri");
      expect(resultOf(report, "prompts-get").details).toBe("skipped: server lists no prompts");
    } finally {
      await stub.close();
    }
  });
});

// ── The answers the fixture cannot produce: stubbed feature calls ──

/** discover declaring `capabilities`; `route` answers the rest (-32601 when it returns undefined). */
function featureRoute(
  capabilities: Record<string, unknown>,
  route: (method: string, msg: Record<string, any>) => StubReply | undefined,
) {
  return (method: string, msg: Record<string, any>): StubReply => {
    if (method === "server/discover") {
      return ok(msg.id, {
        supportedVersions: ["2026-07-28"],
        capabilities,
        _meta: { "io.modelcontextprotocol/serverInfo": { name: "feature-stub", version: "0" } },
      });
    }
    return route(method, msg) ?? rpcError(msg.id, -32601, `Method not found: ${method}`);
  };
}

/** A JSON-RPC envelope with neither result nor error (a server that answered nothing). */
const noResult = (msg: Record<string, any>, status = 200): StubReply => ({
  status,
  body: { jsonrpc: "2.0", id: msg.id },
});

const INPUT_REQUIRED = { method: "elicitation/create", params: { message: "who?" } };

describe("a list answered with the wrong shape", () => {
  interface ListCase {
    name: string;
    reply: (msg: Record<string, any>) => StubReply;
    /** tools-list (always a failure here) and tools-list-caching on the same response. */
    list: string;
    caching: string;
    cachingPassed?: boolean;
  }

  const cases: ListCase[] = [
    {
      name: "an envelope with no result object",
      reply: (msg) => noResult(msg),
      list: "tools/list: no result object (HTTP 200)",
      caching: "tools/list: no result object (HTTP 200)",
    },
    {
      name: "a result with no tools array",
      reply: (msg) => ok(msg.id, {}),
      list: "No tools array in result",
      // The hints are on the response either way, so the caching check is
      // not dragged down by the missing array.
      caching: 'tools/list: ttlMs=0 cacheScope="public"',
      cachingPassed: true,
    },
    {
      name: "tool entries that are not objects",
      reply: (msg) => ok(msg.id, { tools: ["echo", 2, { name: "real" }] }),
      list: "2 of 3 tools entries are not objects",
      caching: 'tools/list: ttlMs=0 cacheScope="public"',
      cachingPassed: true,
    },
    {
      // One defect, two required failures: tools/list MUST be served, so
      // its caching test has nothing to check and fails too.
      name: "a JSON-RPC error",
      reply: (msg) => rpcError(msg.id, -32603, "boom"),
      list: "tools/list returned JSON-RPC error -32603 (boom)",
      caching: "tools/list returned JSON-RPC error -32603 (boom); no complete result to check caching hints on",
    },
    {
      // JSON-RPC requires an integer code: the detail names what was sent, not "NaN".
      name: "a JSON-RPC error whose code is a string",
      reply: (msg) => ({
        status: 200,
        body: { jsonrpc: "2.0", id: msg.id, error: { code: "E_LIST", message: "boom" } },
      }),
      list: 'tools/list returned JSON-RPC error with non-integer code "E_LIST" (boom)',
      caching:
        'tools/list returned JSON-RPC error with non-integer code "E_LIST" (boom); no complete result to check caching hints on',
    },
    {
      // An interim MRTR result is not a list (and schema-no-input-required-on-lists
      // fails it), but it carries no caching hints to judge either.
      name: "an input_required interim result",
      reply: (msg) => ok(msg.id, { resultType: "input_required", requestState: "s1" }),
      list: "No tools array in result",
      caching: "tools/list: not applicable (input_required interim results carry no caching hints)",
      cachingPassed: true,
    },
  ];

  it.each(cases)("tools-list fails on $name", async ({ reply, list, caching, cachingPassed = false }) => {
    const stub = await startListStub(
      featureRoute({ tools: {} }, (method, msg) => (method === "tools/list" ? reply(msg) : undefined)),
    );
    try {
      const report = await runModern(stub.url, { only: ["tools-list", "tools-list-caching"] });
      expect(resultOf(report, "tools-list")).toMatchObject({ passed: false, required: true, details: list });
      expect(resultOf(report, "tools-list-caching")).toMatchObject({
        passed: cachingPassed,
        required: true,
        details: caching,
      });
      // Both checks read one response.
      expect(stub.sent.filter((m) => m === "tools/list")).toHaveLength(1);
    } finally {
      await stub.close();
    }
  });
});

describe("tools/call answered against a stub", () => {
  const TOOL = { name: "t", description: "the only tool", inputSchema: { type: "object" } };

  interface CallCase {
    name: string;
    call: (msg: Record<string, any>) => StubReply;
    callPassed: boolean;
    callDetails: string;
    typesPassed: boolean;
    typesDetails: string;
  }

  const cases: CallCase[] = [
    {
      name: "an HTTP 500 carrying no result object",
      call: (msg) => noResult(msg, 500),
      callPassed: false,
      callDetails: "t: no result object (HTTP 500)",
      typesPassed: false,
      typesDetails: "t: no result object (HTTP 500)",
    },
    {
      name: "a result with no content array",
      call: (msg) => ok(msg.id, { text: "x" }),
      callPassed: false,
      callDetails: "t: response missing content array",
      typesPassed: true,
      typesDetails: "t: no content items to validate",
    },
    {
      name: "a content item with no type",
      call: (msg) => ok(msg.id, { content: [{ text: "x" }, { type: "text", text: "ok" }] }),
      callPassed: false,
      callDetails: "t: 1 content item(s) missing 'type' field",
      typesPassed: false,
      typesDetails: "t: Content item missing type field",
    },
    {
      // isError is a valid tool result, not a protocol failure.
      name: "an execution error with content",
      call: (msg) => ok(msg.id, { content: [{ type: "text", text: "boom" }], isError: true }),
      callPassed: true,
      callDetails: "t: tool returned execution error with content (valid)",
      typesPassed: true,
      typesDetails: "t: content types: text",
    },
    {
      // The isError arm is read before the content-type arm, so tools-call
      // passes an execution error whose content is untyped and
      // tools-content-types is the check that catches it.
      name: "an execution error whose content is untyped",
      call: (msg) => ok(msg.id, { content: [{ text: "boom" }], isError: true }),
      callPassed: true,
      callDetails: "t: tool returned execution error with content (valid)",
      typesPassed: false,
      typesDetails: "t: Content item missing type field",
    },
    {
      name: "a valid MRTR input_required result",
      call: (msg) =>
        ok(msg.id, { resultType: "input_required", inputRequests: { user_name: INPUT_REQUIRED }, requestState: "s1" }),
      callPassed: true,
      callDetails: "t: MRTR input_required (inputRequests: user_name, requestState)",
      typesPassed: true,
      typesDetails: "t: input_required result (content types not applicable)",
    },
    {
      name: "a malformed MRTR input_required result",
      call: (msg) => ok(msg.id, { resultType: "input_required" }),
      callPassed: false,
      callDetails: "t: MRTR input_required malformed: input_required result has neither inputRequests nor requestState",
      typesPassed: true,
      typesDetails: "t: input_required result (content types not applicable)",
    },
    {
      // The expected answer when the picked tool needs arguments it was not given.
      name: "-32602 Invalid params",
      call: (msg) => rpcError(msg.id, -32602, "x is required"),
      callPassed: true,
      callDetails: "t: invalid params error (acceptable): code -32602",
      typesPassed: true,
      typesDetails: "t: tool returned error (content types not applicable): code -32602",
    },
    {
      name: "-32600 Invalid request",
      call: (msg) => rpcError(msg.id, -32600, "bad request"),
      callPassed: true,
      callDetails: "t: invalid params error (acceptable): code -32600",
      typesPassed: true,
      typesDetails: "t: tool returned error (content types not applicable): code -32600",
    },
    {
      // Catalog policy: ANY JSON-RPC error passes tools-call, a code other
      // than -32602 / -32600 noted as a protocol error (prompts-get, by
      // contrast, fails it). With no result there are no content types to
      // judge either.
      name: "-32603: passes as a protocol error",
      call: (msg) => rpcError(msg.id, -32603, "handler crashed"),
      callPassed: true,
      callDetails: "t: protocol error: JSON-RPC error -32603 (handler crashed)",
      typesPassed: true,
      typesDetails: "t: tool returned error (content types not applicable): code -32603",
    },
    {
      // An error with no code member at all is still an error; the details say so instead of "NaN".
      name: "an error with no code: passes as a protocol error, named 'no code'",
      call: (msg) => ({ status: 200, body: { jsonrpc: "2.0", id: msg.id, error: { message: "handler crashed" } } }),
      callPassed: true,
      callDetails: "t: protocol error: JSON-RPC error with no code (handler crashed)",
      typesPassed: true,
      typesDetails: "t: tool returned error (content types not applicable): no code",
    },
    {
      name: "an error whose code is a numeric string: never read as -32602",
      call: (msg) => ({ status: 200, body: { jsonrpc: "2.0", id: msg.id, error: { code: "-32602", message: "x" } } }),
      callPassed: true,
      callDetails: 't: protocol error: JSON-RPC error with non-integer code "-32602" (x)',
      typesPassed: true,
      typesDetails: 't: tool returned error (content types not applicable): non-integer code "-32602"',
    },
    {
      // tools-call only asks that every item HAS a type; which types are
      // valid is tools-content-types' check.
      name: "a content item of an unknown type",
      call: (msg) => ok(msg.id, { content: [{ type: "video", url: "https://example.com/v.mp4" }] }),
      callPassed: true,
      callDetails: "t: returned 1 content item(s)",
      typesPassed: false,
      typesDetails: 't: Unknown content type: "video"',
    },
    {
      name: "an empty content array",
      call: (msg) => ok(msg.id, { content: [] }),
      callPassed: true,
      callDetails: "t: returned 0 content item(s)",
      typesPassed: true,
      typesDetails: "t: no content items to validate",
    },
  ];

  it.each(cases)("$name", async ({ call, callPassed, callDetails, typesPassed, typesDetails }) => {
    const stub = await startListStub(
      featureRoute({ tools: {} }, (method, msg) => {
        if (method === "tools/list") return ok(msg.id, { tools: [TOOL] });
        if (method === "tools/call") return call(msg);
        return undefined;
      }),
    );
    try {
      const report = await runModern(stub.url, { only: ["tools-call", "tools-content-types"] });
      expect(resultOf(report, "tools-call")).toMatchObject({
        passed: callPassed,
        required: true,
        details: callDetails,
      });
      expect(resultOf(report, "tools-content-types")).toMatchObject({
        passed: typesPassed,
        required: true,
        details: typesDetails,
      });
      // A pass that validated no content item is a skip: no content at all,
      // or an answer the content types do not apply to. A failure never is.
      const typesSkipped =
        typesPassed &&
        (typesDetails.endsWith(": no content items to validate") || typesDetails.includes("not applicable"));
      expect(resultOf(report, "tools-content-types").skipped === true).toBe(typesSkipped);
      expect(resultOf(report, "tools-call").skipped === true).toBe(false);
      // One list for both checks; each sends its own call.
      expect(stub.sent.filter((m) => m === "tools/list")).toHaveLength(1);
      expect(stub.sent.filter((m) => m === "tools/call")).toHaveLength(2);
    } finally {
      await stub.close();
    }
  });
});

describe("tools-list-deterministic-order when the repeat calls differ", () => {
  const tool = (name: string) => ({ name, description: "d", inputSchema: { type: "object" } });

  interface OrderCase {
    name: string;
    /** The answer to each tools/list call, in order (the first is the baseline). */
    calls: Array<(msg: Record<string, any>) => StubReply>;
    passed: boolean;
    details: string;
    /** A pass with no order to compare: flagged as a skip. */
    skipped?: true;
  }

  const list =
    (...names: string[]) =>
    (msg: Record<string, any>) =>
      ok(msg.id, { tools: names.map(tool) });

  const cases: OrderCase[] = [
    {
      // A dynamic tool set is not an order violation: there is no stable
      // order to compare.
      name: "a tool added: order not comparable",
      calls: [list("a", "b"), list("a", "b", "c"), list("a", "b", "c")],
      passed: true,
      details: "tool set changed between calls (2 vs 3 tools); order not comparable",
      skipped: true,
    },
    {
      // The set comparison runs before the order comparison, so a shrunken
      // and shuffled list is not reported as a shuffle.
      name: "a tool removed, the rest reordered",
      calls: [list("a", "b", "c"), list("a", "b", "c"), list("c", "a")],
      passed: true,
      details: "tool set changed between calls (3 vs 2 tools); order not comparable",
      skipped: true,
    },
    {
      // One tool has no order: nothing was compared.
      name: "a single tool",
      calls: [list("a"), list("a"), list("a")],
      passed: true,
      details: "1 tool(s); order is trivially deterministic",
      skipped: true,
    },
    {
      // The order was compared and held: a verdict, not a skip.
      name: "the same order on every call",
      calls: [list("b", "a"), list("b", "a"), list("b", "a")],
      passed: true,
      details: "2 tools in the same order across 3 calls",
    },
    {
      name: "a JSON-RPC error on the second call",
      calls: [list("a", "b"), (msg) => rpcError(msg.id, -32603, "boom")],
      passed: false,
      details: "tools/list call 2 returned JSON-RPC error -32603 (boom)",
    },
    {
      name: "no tools array on the third call",
      calls: [list("a", "b"), list("a", "b"), (msg) => ok(msg.id, {})],
      passed: false,
      details: "tools/list call 3 returned no tools array",
    },
  ];

  it.each(cases)("$name", async ({ calls, passed, details, skipped }) => {
    let served = 0;
    const stub = await startListStub(
      featureRoute({ tools: {} }, (method, msg) => {
        if (method !== "tools/list") return undefined;
        const answer = calls[Math.min(served, calls.length - 1)];
        served++;
        return answer(msg);
      }),
    );
    try {
      // tools-list is not in the run, so the baseline is the on-demand fetch.
      const report = await runModern(stub.url, { only: ["tools-list-deterministic-order"] });
      expect(resultOf(report, "tools-list-deterministic-order")).toMatchObject({ passed, required: false, details });
      expect(resultOf(report, "tools-list-deterministic-order").skipped === true).toBe(skipped === true);
      // A failing repeat call ends the check: no call after it.
      expect(stub.sent.filter((m) => m === "tools/list")).toHaveLength(calls.length);
    } finally {
      await stub.close();
    }
  });
});

describe("resources/templates/list answered against a stub", () => {
  const METHOD = "resources/templates/list";
  const HINTS = `${METHOD}: ttlMs=0 cacheScope="public"`;
  const notApplicable = (error: string) =>
    `not applicable: ${METHOD} returned ${error}; no complete result to check caching hints on`;

  interface TemplatesCase {
    name: string;
    reply: (msg: Record<string, any>) => StubReply;
    templatesPassed: boolean;
    templates: string;
    cachingPassed: boolean;
    caching: string;
    warnings?: string[];
  }

  const cases: TemplatesCase[] = [
    {
      // Templates are optional: an unregistered method is the documented
      // way not to implement them, and there is nothing to cache.
      name: "-32601: templates not implemented",
      reply: (msg) => rpcError(msg.id, -32601, "Method not found"),
      templatesPassed: true,
      templates: "Method not supported (acceptable): -32601",
      cachingPassed: true,
      caching: notApplicable("JSON-RPC error -32601 (Method not found)"),
    },
    {
      // A broken implementation fails resources-templates; the caching test
      // skips on any error (onError "skip"), so the one defect is reported once.
      name: "-32603: fails; caching not applicable",
      reply: (msg) => rpcError(msg.id, -32603, "boom"),
      templatesPassed: false,
      templates: `${METHOD} returned JSON-RPC error -32603 (boom)`,
      cachingPassed: true,
      caching: notApplicable("JSON-RPC error -32603 (boom)"),
    },
    {
      name: "an envelope with no result object",
      reply: (msg) => noResult(msg),
      templatesPassed: false,
      templates: `${METHOD}: no result object (HTTP 200)`,
      cachingPassed: false,
      caching: `${METHOD}: no result object (HTTP 200)`,
    },
    {
      name: "no resourceTemplates array",
      reply: (msg) => ok(msg.id, {}),
      templatesPassed: false,
      templates: "No resourceTemplates array",
      cachingPassed: true,
      caching: HINTS,
    },
    {
      name: "a template with no uriTemplate",
      reply: (msg) => ok(msg.id, { resourceTemplates: [{ name: "no-template", description: "d" }] }),
      templatesPassed: false,
      templates: "Template missing uriTemplate",
      cachingPassed: true,
      caching: HINTS,
    },
    {
      name: "a template without {params}: warns",
      reply: (msg) =>
        ok(msg.id, { resourceTemplates: [{ uriTemplate: "test://flat", name: "flat", description: "d" }] }),
      templatesPassed: true,
      templates: "1 resource template(s)",
      cachingPassed: true,
      caching: HINTS,
      warnings: ['Template "flat" has no URI template parameters (e.g., {id})'],
    },
  ];

  it.each(cases)("$name", async ({ reply, templatesPassed, templates, cachingPassed, caching, warnings = [] }) => {
    const stub = await startListStub(
      featureRoute({ resources: {} }, (method, msg) => (method === METHOD ? reply(msg) : undefined)),
    );
    try {
      const report = await runModern(stub.url, { only: ["resources-templates", "resources-templates-caching"] });
      expect(resultOf(report, "resources-templates")).toMatchObject({
        passed: templatesPassed,
        required: false,
        details: templates,
      });
      expect(resultOf(report, "resources-templates-caching")).toMatchObject({
        passed: cachingPassed,
        required: false,
        details: caching,
      });
      expect(report.warnings.filter((w) => w.startsWith("Template "))).toEqual(warnings);
      // Both checks read one response.
      expect(stub.sent.filter((m) => m === METHOD)).toHaveLength(1);
    } finally {
      await stub.close();
    }
  });
});

describe("resources/read of a listed resource against a stub", () => {
  const URI = "test://listed";
  const EMPTY_WARNING = `resources/read of the listed resource ${URI} returned an empty contents array; a listed resource is expected to have content`;

  interface ReadCase {
    name: string;
    read: (msg: Record<string, any>) => StubReply;
    readPassed?: boolean;
    readDetails: string;
    cachingPassed?: boolean;
    cachingDetails: string;
    warnings?: string[];
  }

  const HINTS = `resources/read ${URI}: ttlMs=0 cacheScope="public"`;

  const cases: ReadCase[] = [
    {
      // One defect, two required failures: the read that failed is the
      // only response resources-read-caching has to check.
      name: "a JSON-RPC error for a listed resource",
      read: (msg) => rpcError(msg.id, -32603, "permission denied"),
      readDetails: `resources/read ${URI}: JSON-RPC error -32603 (permission denied)`,
      cachingDetails: `resources/read ${URI} returned JSON-RPC error -32603 (permission denied); no complete result to check caching hints on`,
    },
    {
      name: "an envelope with no result object",
      read: (msg) => noResult(msg),
      readDetails: `resources/read ${URI}: no result object (HTTP 200)`,
      cachingDetails: `resources/read ${URI}: no result object (HTTP 200)`,
    },
    {
      name: "a result with no contents array",
      read: (msg) => ok(msg.id, {}),
      readDetails: `resources/read ${URI}: no contents array`,
      cachingPassed: true,
      cachingDetails: HINTS,
    },
    {
      name: "a content item with no uri",
      read: (msg) => ok(msg.id, { contents: [{ text: "x" }] }),
      readDetails: `resources/read ${URI}: Content item missing uri`,
      cachingPassed: true,
      cachingDetails: HINTS,
    },
    {
      // A listed resource with nothing in it is odd but not a violation.
      name: "an empty contents array",
      read: (msg) => ok(msg.id, { contents: [] }),
      readPassed: true,
      readDetails: `read 0 content items from ${URI} (empty contents for a listed resource; see warnings)`,
      cachingPassed: true,
      cachingDetails: HINTS,
      warnings: [EMPTY_WARNING],
    },
    {
      name: "a valid MRTR input_required result",
      read: (msg) => ok(msg.id, { resultType: "input_required", inputRequests: { confirm: INPUT_REQUIRED } }),
      readPassed: true,
      readDetails: `resources/read ${URI}: MRTR input_required (inputRequests: confirm)`,
      cachingPassed: true,
      cachingDetails: `resources/read ${URI}: not applicable (input_required interim results carry no caching hints)`,
    },
  ];

  it.each(cases)(
    "$name",
    async ({ read, readPassed = false, readDetails, cachingPassed = false, cachingDetails, warnings = [] }) => {
      const stub = await startListStub(
        featureRoute({ resources: {} }, (method, msg) => {
          if (method === "resources/list") {
            return ok(msg.id, { resources: [{ uri: URI, name: "listed", mimeType: "text/plain" }] });
          }
          if (method === "resources/read" && msg.params?.uri === URI) return read(msg);
          return undefined;
        }),
      );
      try {
        const report = await runModern(stub.url, { only: ["resources-read", "resources-read-caching"] });
        expect(resultOf(report, "resources-read")).toMatchObject({
          passed: readPassed,
          required: true,
          details: readDetails,
        });
        expect(resultOf(report, "resources-read-caching")).toMatchObject({
          passed: cachingPassed,
          required: true,
          details: cachingDetails,
        });
        expect(report.warnings.filter((w) => w.startsWith("resources/read of the listed resource"))).toEqual(warnings);
        // Both checks read the one response the read sent.
        expect(stub.sent.filter((m) => m === "resources/read")).toHaveLength(1);
      } finally {
        await stub.close();
      }
    },
  );
});

describe("prompts/get when every prompt has required arguments", () => {
  const PROMPT = {
    name: "g",
    description: "needs an argument",
    arguments: [
      { name: "x", required: true },
      { name: "y", description: "optional" },
    ],
  };

  /**
   * Run prompts-get against a stub, returning the verdict and the params
   * it received -- without the `_meta` every request carries, which the
   * lifecycle tests pin.
   */
  async function runGet(get: (msg: Record<string, any>) => StubReply, prompts: unknown[] = [PROMPT]) {
    const params: Array<Record<string, any>> = [];
    const stub = await startListStub(
      featureRoute({ prompts: {} }, (method, msg) => {
        if (method === "prompts/list") return ok(msg.id, { prompts });
        if (method === "prompts/get") {
          const { _meta, ...rest } = msg.params ?? {};
          params.push(rest);
          return get(msg);
        }
        return undefined;
      }),
    );
    try {
      const report = await runModern(stub.url, { only: ["prompts-get"] });
      return { result: resultOf(report, "prompts-get"), params };
    } finally {
      await stub.close();
    }
  }

  const messages = (msg: Record<string, any>) =>
    ok(msg.id, { messages: [{ role: "user", content: { type: "text", text: "hi" } }] });

  const cases: Array<{ name: string; get: (msg: Record<string, any>) => StubReply; passed: boolean; details: string }> =
    [
      {
        name: "messages: the placeholder arguments are noted in the details",
        get: messages,
        passed: true,
        details: "1 message(s) from g (placeholder arguments sent)",
      },
      {
        // The placeholder "test" may genuinely be the wrong value, so the
        // server rejecting it is an acceptable answer.
        name: "-32602 Invalid params: acceptable for a placeholder value",
        get: (msg) => rpcError(msg.id, -32602, "x must be a uri"),
        passed: true,
        details: "g: invalid params error (acceptable): code -32602",
      },
      {
        name: "-32600 Invalid request: acceptable too",
        get: (msg) => rpcError(msg.id, -32600, "bad request"),
        passed: true,
        details: "g: invalid params error (acceptable): code -32600",
      },
      {
        // Unlike tools-call, which passes any protocol error, prompts-get
        // accepts only the two invalid-params codes.
        name: "-32603 Internal error: not an acceptable answer",
        get: (msg) => rpcError(msg.id, -32603, "boom"),
        passed: false,
        details: "g: JSON-RPC error -32603 (boom) (expected messages, input_required or -32602)",
      },
      {
        name: "an envelope with no result object",
        get: (msg) => noResult(msg),
        passed: false,
        details: "g: no result object (HTTP 200)",
      },
      {
        name: "a result whose messages is not an array",
        get: (msg) => ok(msg.id, { messages: {} }),
        passed: false,
        details: "g: no messages array in result",
      },
      {
        name: "a message with an invalid role",
        get: (msg) => ok(msg.id, { messages: [{ role: "system", content: { type: "text", text: "x" } }] }),
        passed: false,
        details: 'g: Invalid role: "system"',
      },
      {
        name: "a valid MRTR input_required result",
        get: (msg) =>
          ok(msg.id, { resultType: "input_required", inputRequests: { x: INPUT_REQUIRED }, requestState: "s1" }),
        passed: true,
        details: "g: MRTR input_required (inputRequests: x, requestState)",
      },
    ];

  it.each(cases)("$name", async ({ get, passed, details }) => {
    const { result } = await runGet(get);
    expect(result).toMatchObject({ passed, required: true, details });
  });

  it("sends 'test' for every required argument, and no arguments at all for a prompt that needs none", async () => {
    const withArgs = await runGet(messages);
    expect(withArgs.params).toEqual([{ name: "g", arguments: { x: "test" } }]);
    // The control: no required arguments, so no arguments key and no note.
    const free = await runGet(messages, [{ name: "free", description: "no arguments" }]);
    expect(free.params).toEqual([{ name: "free" }]);
    expect(free.result.details).toBe("1 message(s) from free");
  });
});

// ── resources-not-found: the answers the fixture has no knob for ──

describe("resources-not-found against a stub", () => {
  const NOT_FOUND_PREFIX = "test://mcp-compliance/does-not-exist-";

  /** discover with resources declared; resources/read of the probe URI answered by `missing`. */
  function notFoundRoute(missing: (msg: Record<string, any>) => StubReply) {
    return (method: string, msg: Record<string, any>): StubReply => {
      if (method === "server/discover") {
        return ok(msg.id, {
          supportedVersions: ["2026-07-28"],
          capabilities: { resources: {} },
          _meta: { "io.modelcontextprotocol/serverInfo": { name: "not-found-stub", version: "0" } },
        });
      }
      if (method === "resources/read" && String(msg.params?.uri).startsWith(NOT_FOUND_PREFIX)) return missing(msg);
      return rpcError(msg.id, -32601, `Method not found: ${method}`);
    };
  }

  const cases: Array<{ name: string; missing: (msg: Record<string, any>) => StubReply; details: string }> = [
    {
      // server/resources#error-handling: "servers MUST return a JSON-RPC
      // error with code -32602"; -32603 is for internal errors. Before the
      // fix this and the next two PASSED (required) with a warning.
      name: "-32603 Internal error",
      missing: (msg) => ({
        status: 200,
        body: {
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32603, message: "Internal error", data: { uri: msg.params.uri } },
        },
      }),
      details:
        "nonexistent URI -> JSON-RPC error -32603 (Internal error); a missing resource MUST be -32602 Invalid params",
    },
    {
      name: "-32601 Method not found",
      missing: (msg) => rpcError(msg.id, -32601, "Method not found"),
      details:
        "nonexistent URI -> JSON-RPC error -32601 (Method not found); a missing resource MUST be -32602 Invalid params",
    },
    {
      name: "a legacy-range -32000",
      missing: (msg) => rpcError(msg.id, -32000, "Resource not found"),
      details:
        "nonexistent URI -> JSON-RPC error -32000 (Resource not found); a missing resource MUST be -32602 Invalid params",
    },
    {
      name: "real contents (a wildcard resource server)",
      missing: (msg) => ok(msg.id, { contents: [{ uri: msg.params.uri, text: "anything" }] }),
      details: "nonexistent URI returned 1 content item(s) instead of a JSON-RPC error",
    },
    {
      name: "input_required",
      missing: (msg) =>
        ok(msg.id, {
          resultType: "input_required",
          inputRequests: { confirm: { method: "elicitation/create", params: {} } },
        }),
      details: "nonexistent URI returned input_required instead of a JSON-RPC error",
    },
    {
      name: "neither a result nor an error",
      missing: (msg) => ({ status: 200, body: { jsonrpc: "2.0", id: msg.id } }),
      details: "nonexistent URI: no JSON-RPC error and no result object (HTTP 200)",
    },
  ];

  it.each(cases)("fails on $name", async ({ missing, details }) => {
    const stub = await startListStub(notFoundRoute(missing));
    try {
      const report = await runModern(stub.url, { only: ["resources-not-found"] });
      expect(resultOf(report, "resources-not-found")).toMatchObject({ passed: false, required: true, details });
      // A failing answer is not also graded on its data.uri (a SHOULD of the -32602 error).
      expect(report.warnings.filter((w) => w.startsWith("resources-not-found:"))).toEqual([]);
      expect(stub.sent.filter((m) => m === "resources/read")).toHaveLength(1);
    } finally {
      await stub.close();
    }
  });

  it("passes on -32602, with a warning when data.uri names a different resource", async () => {
    // The control for the cases above: the MUST is satisfied by the code
    // alone; data.uri is a SHOULD, so a wrong one is a warning, not a verdict.
    const stub = await startListStub(
      notFoundRoute((msg) => ({
        status: 200,
        body: {
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32602, message: "Resource not found", data: { uri: "test://mcp-compliance/other" } },
        },
      })),
    );
    try {
      const report = await runModern(stub.url, { only: ["resources-not-found"] });
      expect(resultOf(report, "resources-not-found")).toMatchObject({
        passed: true,
        details: "nonexistent URI -> JSON-RPC error -32602",
      });
      expect(report.warnings.filter((w) => w.startsWith("resources-not-found:"))).toEqual([
        'resources-not-found: error.data.uri is "test://mcp-compliance/other", not the requested URI; servers SHOULD name the missing resource in data.uri',
      ]);
    } finally {
      await stub.close();
    }
  });
});

// ── The schema checks end to end: each wired to its validator ──

describe("the schema checks against a stub listing the definitions", () => {
  interface Lists {
    tools: unknown[];
    prompts: unknown[];
    resources: unknown[];
  }

  /** `--only schema` against a stub declaring all three capabilities and serving `lists`. */
  async function runSchema(
    lists: Lists,
  ): Promise<Record<string, { passed: boolean; details: string; skipped?: boolean }>> {
    const stub = await startListStub(
      featureRoute({ tools: {}, prompts: {}, resources: {} }, (method, msg) => {
        if (method === "tools/list") return ok(msg.id, { tools: lists.tools });
        if (method === "prompts/list") return ok(msg.id, { prompts: lists.prompts });
        if (method === "resources/list") return ok(msg.id, { resources: lists.resources });
        return undefined;
      }),
    );
    try {
      const report = await runModern(stub.url, { only: ["schema"] });
      // One fetch per list for all six checks.
      for (const method of ["tools/list", "prompts/list", "resources/list"]) {
        expect(
          stub.sent.filter((m) => m === method),
          method,
        ).toHaveLength(1);
      }
      return Object.fromEntries(
        SCHEMA_IDS.map((id) => {
          const { passed, details, skipped } = resultOf(report, id);
          return [id, { passed, details, ...(skipped ? { skipped } : {}) }];
        }),
      );
    } finally {
      await stub.close();
    }
  }

  const described = { description: "d" };
  const objectInput = { inputSchema: { type: "object" } };

  it("each check fails with its own validator's issue, and only that one", async () => {
    const results = await runSchema({
      tools: [
        {
          name: "a",
          title: "A",
          ...described,
          ...objectInput,
          annotations: { destructiveHint: "no" },
          outputSchema: null,
        },
        { name: "b", title: 1, ...described, inputSchema: { type: "array" } },
      ],
      prompts: [{ name: "p", ...described, arguments: {} }],
      resources: [{ uri: "not a uri", name: "r", ...described, mimeType: "text/plain" }],
    });
    expect(results).toEqual({
      "tools-schema": { passed: false, details: 'b: inputSchema.type must be "object" (got "array")' },
      "tools-annotations": { passed: false, details: "a: annotations.destructiveHint should be boolean, got string" },
      "tools-title-field": { passed: false, details: "b: title should be a string, got number" },
      "tools-output-schema": { passed: false, details: "a: outputSchema must be a JSON Schema object (got null)" },
      "prompts-schema": { passed: false, details: "p: arguments must be an array" },
      "resources-schema": { passed: false, details: "not a uri: invalid URI format" },
    });
  });

  it("names the tools missing a title (at most five) when only some have one", async () => {
    const names = ["t1", "t2", "t3", "t4", "t5", "t6", "t7"];
    const results = await runSchema({
      tools: names.map((name, i) => ({ name, ...(i === 0 ? { title: "T1" } : {}), ...described, ...objectInput })),
      prompts: [{ name: "p", ...described }],
      resources: [{ uri: "test://r", name: "r", ...described, mimeType: "text/plain" }],
    });
    expect(results).toEqual({
      "tools-schema": { passed: true, details: "All 7 tool(s) have valid schemas" },
      "tools-annotations": { passed: true, details: "No tools have annotations (optional)" },
      "tools-title-field": { passed: true, details: "1/7 tool(s) have title field; missing: t2, t3, t4, t5, t6..." },
      "tools-output-schema": { passed: true, details: "No tools have outputSchema (optional)" },
      "prompts-schema": { passed: true, details: "All 1 prompt(s) valid" },
      "resources-schema": { passed: true, details: "All 1 resource(s) valid" },
    });
  });

  it("passes a title-less tool list and three declared but empty lists, saying so", async () => {
    const untitled = await runSchema({
      tools: [{ name: "t", ...described, ...objectInput }],
      prompts: [],
      resources: [],
    });
    // A tool without a title is a verdict (the field is optional); an empty
    // list leaves nothing to validate, so those passes are skips.
    expect(untitled["tools-title-field"]).toEqual({ passed: true, details: "No tools have title field (optional)" });
    expect(untitled["prompts-schema"]).toEqual({ passed: true, details: "No prompts to validate", skipped: true });
    expect(untitled["resources-schema"]).toEqual({ passed: true, details: "No resources to validate", skipped: true });

    const empty = await runSchema({ tools: [], prompts: [], resources: [] });
    for (const id of ["tools-schema", "tools-annotations", "tools-title-field", "tools-output-schema"]) {
      expect(empty[id], id).toEqual({ passed: true, details: "No tools to validate", skipped: true });
    }
  });
});

// ── Checks the fixture cannot break: pinned at the validator seam ──

describe("validators", () => {
  it("validateToolSchemas rejects bad names, missing and non-object inputSchema, wrong root type", () => {
    const bad = [
      { name: "ok", inputSchema: { type: "object" } },
      { inputSchema: { type: "object" } },
      { name: "has space", inputSchema: { type: "object" } },
      { name: "no_schema" },
      { name: "null_schema", inputSchema: null },
      { name: "string_schema", inputSchema: "x" },
      { name: "array_root", inputSchema: { type: "array" } },
      "not-an-object",
    ];
    const v = validateToolSchemas(bad);
    expect(v.issues).toEqual([
      "Tool missing name",
      "has space: name format invalid (expected [A-Za-z0-9_.-]{1,128})",
      "no_schema: missing inputSchema (required)",
      "null_schema: missing inputSchema (required)",
      "string_schema: inputSchema must be a valid JSON Schema object",
      'array_root: inputSchema.type must be "object" (got "array")',
      'Tool entry is not an object ("not-an-object")',
    ]);
    expect(v.warnings).toContain('Tool "ok" missing description');
    expect(validateToolSchemas([{ name: "a.b-c_1", description: "d", inputSchema: { type: "object" } }])).toEqual({
      issues: [],
      warnings: [],
    });
  });

  it("validateToolAnnotations rejects non-boolean hints, a non-string title and a non-object block", () => {
    const v = validateToolAnnotations([
      { name: "fine", annotations: { readOnlyHint: true, title: "T" } },
      { name: "none" },
      { name: "str", annotations: { destructiveHint: "no" } },
      { name: "title", annotations: { title: 3 } },
      { name: "arr", annotations: [] },
    ]);
    expect(v.annotated).toBe(4);
    expect(v.issues).toEqual([
      "str: annotations.destructiveHint should be boolean, got string",
      "title: annotations.title should be a string, got number",
      "arr: annotations must be an object",
    ]);
  });

  it("validateToolTitles rejects a non-string title and lists the tools without one", () => {
    const v = validateToolTitles([{ name: "a", title: "A" }, { name: "b" }, { name: "c", title: 1 }]);
    expect(v.withTitle).toEqual(["a"]);
    expect(v.withoutTitle).toEqual(["b"]);
    expect(v.issues).toEqual(["c: title should be a string, got number"]);
  });

  it("validateToolOutputSchemas accepts any object root and rejects null / non-object", () => {
    expect(validateToolOutputSchemas([{ name: "int", outputSchema: { type: "integer" } }, { name: "none" }])).toEqual({
      issues: [],
      withSchema: 1,
    });
    const v = validateToolOutputSchemas([
      { name: "nul", outputSchema: null },
      { name: "str", outputSchema: "object" },
      { name: "arr", outputSchema: [] },
    ]);
    expect(v.withSchema).toBe(3);
    expect(v.issues).toEqual([
      "nul: outputSchema must be a JSON Schema object (got null)",
      'str: outputSchema must be a JSON Schema object (got "object")',
      "arr: outputSchema must be a JSON Schema object (got [])",
    ]);
  });

  it("validatePromptSchemas rejects a nameless prompt, non-array arguments and a nameless argument", () => {
    const v = validatePromptSchemas([
      { name: "ok", description: "d", arguments: [{ name: "x" }] },
      { description: "no name" },
      { name: "obj", arguments: {} },
      { name: "anon", arguments: [{ required: true }] },
    ]);
    expect(v.issues).toEqual(["Prompt missing name", "obj: arguments must be an array", "anon: argument missing name"]);
    expect(v.warnings).toEqual(['Prompt "obj" missing description', 'Prompt "anon" missing description']);
  });

  it("validateResourceSchemas rejects an unparseable uri and a missing name, warns on description/mimeType", () => {
    const v = validateResourceSchemas([
      { uri: "test://a", name: "a", description: "d", mimeType: "text/plain" },
      { uri: "not a uri", name: "b" },
      { uri: "test://c" },
      { name: "no-uri" },
    ]);
    expect(v.issues).toEqual(["not a uri: invalid URI format", "test://c: missing name", "Resource missing uri"]);
    expect(v.warnings).toContain('Resource "test://c" missing description');
    expect(v.warnings).toContain('Resource "b" missing mimeType');
  });

  it("validateResourceTemplates rejects a missing uriTemplate / name and warns on a template without {params}", () => {
    const v = validateResourceTemplates([
      { uriTemplate: "test://{id}", name: "t", description: "d" },
      { name: "no-template" },
      { uriTemplate: 5, name: "num" },
      { uriTemplate: "test://flat", name: "flat" },
      { uriTemplate: "test://{x}" },
    ]);
    expect(v.issues).toEqual([
      "Template missing uriTemplate",
      "uriTemplate should be a string, got number",
      "test://{x}: missing name",
    ]);
    expect(v.warnings).toContain('Template "flat" has no URI template parameters (e.g., {id})');
  });

  it("validateContentBlocks rejects unknown and missing types", () => {
    const v = validateContentBlocks([{ type: "text", text: "x" }, { type: "video" }, { text: "untyped" }, "junk"]);
    expect(v.types).toEqual(["text"]);
    expect(v.issues).toEqual([
      'Unknown content type: "video"',
      "Content item missing type field",
      "Content item missing type field",
    ]);
  });

  it("validateResourceContents rejects items without uri or without text/blob, accepts empty text", () => {
    expect(
      validateResourceContents([
        { uri: "u", text: "" },
        { uri: "b", blob: "AAEC" },
      ]).issues,
    ).toEqual([]);
    expect(validateResourceContents([{ text: "x" }, { uri: "m" }, { uri: "n", text: 5 }]).issues).toEqual([
      "Content item missing uri",
      "Content item for m missing both text and blob",
      "Content item for n missing both text and blob",
    ]);
  });

  it("validatePromptMessages rejects a bad role and a missing content block", () => {
    const v = validatePromptMessages([
      { role: "user", content: { type: "text", text: "hi" } },
      { role: "system", content: { type: "text", text: "x" } },
      { role: "assistant" },
    ]);
    expect(v.issues).toEqual(['Invalid role: "system"', "Message missing content"]);
  });

  it("validateCachingHints rejects missing, non-integer and negative ttlMs and a bad cacheScope", () => {
    expect(validateCachingHints({ ttlMs: 0, cacheScope: "private" }).issues).toEqual([]);
    expect(validateCachingHints({}).issues).toEqual(["ttlMs missing", "cacheScope missing"]);
    expect(validateCachingHints({ ttlMs: 1.5, cacheScope: "public" }).issues).toEqual([
      "ttlMs must be an integer (got 1.5)",
    ]);
    expect(validateCachingHints({ ttlMs: "60", cacheScope: "public" }).issues).toEqual([
      'ttlMs must be an integer (got "60")',
    ]);
    expect(validateCachingHints({ ttlMs: -1, cacheScope: "shared" }).issues).toEqual([
      "ttlMs must be >= 0 (got -1)",
      'cacheScope must be "public" or "private" (got "shared")',
    ]);
  });

  it("validateInputRequired needs inputRequests or requestState and typed entries", () => {
    expect(validateInputRequired({ resultType: "input_required" }).issues).toEqual([
      "input_required result has neither inputRequests nor requestState",
    ]);
    expect(validateInputRequired({ resultType: "input_required", requestState: 1 }).issues).toEqual([
      "requestState must be a string (got 1)",
    ]);
    expect(
      validateInputRequired({ resultType: "input_required", inputRequests: { a: { params: {} } } }).issues,
    ).toEqual(["inputRequests.a must be { method, params }"]);
    const ok = validateInputRequired({
      resultType: "input_required",
      inputRequests: { user_name: { method: "elicitation/create", params: {} } },
      requestState: "s",
    });
    expect(ok).toEqual({ issues: [], requestKeys: ["user_name"], hasRequestState: true });
  });

  it("checkPagination walks nextCursor and fails on a bad cursor type or a broken second page", async () => {
    const pages =
      (second: unknown, cursor: unknown = "c1") =>
      async (_m: string, params?: Record<string, unknown>) =>
        params?.cursor === undefined ? { result: { tools: [1, 2], nextCursor: cursor, cacheScope: "public" } } : second;
    const ok = await checkPagination(pages({ result: { tools: [3], cacheScope: "public" } }), "tools/list", "tools");
    expect(ok).toEqual({ passed: true, details: "Pagination works: page 1 had 2 tools, page 2 had 1", warnings: [] });
    expect(await checkPagination(pages(null, 7), "tools/list", "tools")).toMatchObject({
      passed: false,
      details: "nextCursor should be string, got number",
    });
    expect(await checkPagination(pages({ error: { code: -32602 } }), "tools/list", "tools")).toMatchObject({
      passed: false,
      details: "Next page failed: tools/list with cursor returned error -32602",
    });
    expect(await checkPagination(pages({ result: {} }), "tools/list", "tools")).toMatchObject({
      passed: false,
      details: "Next page failed to return tools array",
    });
    const scoped = await checkPagination(
      pages({ result: { tools: [], cacheScope: "private" } }),
      "tools/list",
      "tools",
    );
    expect(scoped.passed).toBe(true);
    expect(scoped.warnings[0]).toContain("cacheScope differs between pages");
    expect(await checkPagination(async () => ({ error: { code: -32601 } }), "prompts/list", "prompts")).toMatchObject({
      passed: false,
      details: "No result from prompts/list (JSON-RPC error -32601)",
    });
    expect(await checkPagination(async () => ({ result: { tools: [] } }), "tools/list", "tools")).toMatchObject({
      passed: true,
      details: "0 tools, no nextCursor (single page)",
    });
  });

  it("pickTool prefers a tool with no required properties; pickPrompt prefers a prompt with no required args", () => {
    const tools = [
      { name: "needs", inputSchema: { type: "object", required: ["x"] } },
      { name: "free", inputSchema: { type: "object", properties: {} } },
    ];
    expect(pickTool(tools)?.name).toBe("free");
    expect(pickTool([tools[0]])?.name).toBe("needs");
    expect(pickTool([{ name: "bare" }])?.name).toBe("bare");
    expect(pickTool([])).toBeUndefined();
    const prompts = [
      { name: "greet", arguments: [{ name: "who", required: true }, { name: "tone" }] },
      { name: "simple", arguments: [{ name: "opt", required: false }] },
    ];
    expect(pickPrompt(prompts)).toEqual({ name: "simple", requiredArgs: [] });
    expect(pickPrompt([prompts[0]])).toEqual({ name: "greet", requiredArgs: ["who"] });
    expect(pickPrompt([])).toBeUndefined();
  });

  it("summarizeIssues caps the count and the length", () => {
    expect(summarizeIssues(["a", "b"])).toBe("a; b");
    expect(summarizeIssues(["a", "b", "c", "d", "e"])).toBe("a; b; c; ... and 2 more");
    expect(summarizeIssues(["x".repeat(300)]).length).toBe(220);
  });
});
