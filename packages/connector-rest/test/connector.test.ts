import {
  type ConnectorInstance,
  type OperationContext,
  runConnectorConformance,
} from "@rake/connector-sdk";
import { describe, expect, it } from "vitest";
import { createRestConnector } from "../src/connector.js";
import type { RequestInput, RestResponse } from "../src/operations.js";
import {
  createFakeHttpClient,
  expectCode,
  type FakeHttpClientHandle,
  type FakeResponseSpec,
  makeConfig,
  makeContext,
  type TestContext,
} from "./helpers.js";

async function collect(stream: AsyncIterable<unknown>): Promise<unknown[]> {
  const items: unknown[] = [];
  for await (const item of stream) {
    items.push(item);
  }
  return items;
}

function callStream(
  instance: ConnectorInstance,
  operation: string,
  input: unknown,
  context: OperationContext,
): AsyncIterable<unknown> {
  const stream = instance.stream;
  if (stream === undefined) {
    throw new Error("connector has no streaming implementation");
  }
  return stream.call(instance, operation, input, context);
}

async function request(
  instance: ConnectorInstance,
  context: OperationContext,
  input: RequestInput,
): Promise<RestResponse> {
  return (await instance.execute("request", input, context)) as RestResponse;
}

interface Setup {
  readonly handle: FakeHttpClientHandle;
  readonly instance: ConnectorInstance;
  readonly context: TestContext;
}

async function setup(
  queued: readonly FakeResponseSpec[],
  configOverrides: Record<string, unknown> = {},
  context: TestContext = makeContext(),
): Promise<Setup> {
  const handle = createFakeHttpClient(queued);
  const factory = createRestConnector(handle.client);
  const instance = await factory.create(makeConfig(configOverrides), context);
  await instance.connect(context);
  return { handle, instance, context };
}

const JSON_HEADERS = { "content-type": "application/json" } as const;

function json(body: string, headers: Record<string, string> = {}, status = 200): FakeResponseSpec {
  return { status, headers: { ...JSON_HEADERS, ...headers }, body };
}

describe("REST connector", () => {
  it("passes the connector conformance kit", async () => {
    const handle = createFakeHttpClient([{ status: 200, body: null }, json('{"ok":true}')]);
    const report = await runConnectorConformance(createRestConnector(handle.client), {
      createConfig: () => makeConfig(),
      invalidConfigs: [
        {},
        { baseUrl: "http://api.example.test/v1/" },
        { baseUrl: "https://user:pass@api.example.test/v1/" },
        { baseUrl: "https://api.example.test/v1/", allowedMethods: [] },
      ],
      exercise: async (instance) => {
        const context = makeContext();
        const response = await request(instance, context, { path: "health" });
        expect(response.body).toEqual({ ok: true });
      },
    });
    expect(report.passed, JSON.stringify(report.checks)).toBe(true);
  });

  it("returns a parsed JSON response and builds the request URL", async () => {
    const { handle, instance, context } = await setup([json('{"ok":true,"items":[1,2]}')]);
    const response = await request(instance, context, {
      path: "users",
      query: { limit: 2, tag: ["a", "b"] },
    });
    expect(response).toMatchObject({
      status: 200,
      statusText: "OK",
      format: "json",
      body: { ok: true, items: [1, 2] },
    });
    expect(response.headers["content-type"]).toContain("application/json");
    const sent = handle.requests[0];
    expect(sent?.url).toBe("https://api.example.test/v1/users?limit=2&tag=a&tag=b");
    expect(sent?.method).toBe("GET");
    expect(sent?.headers.accept).toBe("application/json");
    expect(sent?.headers["user-agent"]).toBe("rake-runtime/0.0.0");
    expect(sent?.headers["content-type"]).toBeUndefined();
  });

  it("returns text, empty, and non-JSON responses without inventing structure", async () => {
    const text = await setup([{ headers: { "content-type": "text/plain" }, body: "hello" }]);
    expect(await request(text.instance, text.context, { path: "x" })).toMatchObject({
      format: "text",
      body: "hello",
      bytes: 5,
    });

    const empty = await setup([{ headers: JSON_HEADERS, body: null }]);
    expect(await request(empty.instance, empty.context, { path: "x" })).toMatchObject({
      format: "json",
      body: null,
      bytes: 0,
    });
  });

  it("throws on HTTP errors by default and can return them when asked", async () => {
    const failing = await setup([json('{"error":"gone"}', {}, 404)]);
    await expectCode(
      () => request(failing.instance, failing.context, { path: "x" }),
      "RAKE_OPERATION_FAILED",
    );
    expect(failing.handle.cancelled.count).toBe(1);

    const returning = await setup([json('{"error":"gone"}', {}, 404)], {
      failOnHttpError: false,
    });
    const response = await request(returning.instance, returning.context, { path: "x" });
    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: "gone" });
  });

  it("enforces the method allow-list and body-capable methods", async () => {
    const getOnly = await setup([json("{}")]);
    await expectCode(
      () => request(getOnly.instance, getOnly.context, { path: "x", method: "POST" }),
      "RAKE_INVALID_INPUT",
    );
    await expectCode(
      () => request(getOnly.instance, getOnly.context, { path: "x", body: { a: 1 } }),
      "RAKE_INVALID_INPUT",
    );

    const post = await setup([json("{}", {}, 201)], { allowedMethods: ["GET", "POST"] });
    const response = await request(post.instance, post.context, {
      path: "x",
      method: "POST",
      body: { a: 1 },
    });
    expect(response.status).toBe(201);
    expect(post.handle.requests[0]?.method).toBe("POST");
    expect(post.handle.requests[0]?.headers["content-type"]).toBe("application/json");
    expect(Buffer.from(post.handle.requests[0]?.body ?? []).toString("utf8")).toBe('{"a":1}');
  });

  it("bounds request bodies and rejects non-JSON bodies", async () => {
    const small = await setup([json("{}")], {
      allowedMethods: ["GET", "POST"],
      maxRequestBodyBytes: 4,
    });
    await expectCode(
      () =>
        request(small.instance, small.context, {
          path: "x",
          method: "POST",
          body: { a: 1 },
        }),
      "RAKE_LIMIT_EXCEEDED",
    );

    const bad = await setup([json("{}")], { allowedMethods: ["GET", "POST"] });
    await expectCode(
      () =>
        request(bad.instance, bad.context, {
          path: "x",
          method: "POST",
          body: 1n,
        }),
      "RAKE_INVALID_INPUT",
    );
  });

  it("resolves secrets into auth headers without logging them", async () => {
    const bearerContext = makeContext({ secrets: { "api/token": "tok-123" } });
    const bearer = await setup(
      [json("{}")],
      { auth: { type: "bearer", tokenSecret: "api/token" } },
      bearerContext,
    );
    await request(bearer.instance, bearer.context, { path: "x" });
    expect(bearer.handle.requests[0]?.headers.authorization).toBe("Bearer tok-123");
    expect(JSON.stringify(bearer.context.logs)).not.toContain("tok-123");

    const basicContext = makeContext({ secrets: { "api/password": "pw" } });
    const basic = await setup(
      [json("{}")],
      { auth: { type: "basic", username: "svc", passwordSecret: "api/password" } },
      basicContext,
    );
    await request(basic.instance, basic.context, { path: "x" });
    expect(basic.handle.requests[0]?.headers.authorization).toBe(
      `Basic ${Buffer.from("svc:pw").toString("base64")}`,
    );
    expect(JSON.stringify(basic.context.logs)).not.toContain("pw");

    const headerContext = makeContext({ secrets: { "api/key": "key-xyz" } });
    const header = await setup(
      [json("{}")],
      { auth: { type: "header", name: "X-API-Key", valueSecret: "api/key" } },
      headerContext,
    );
    await request(header.instance, header.context, { path: "x" });
    expect(header.handle.requests[0]?.headers["x-api-key"]).toBe("key-xyz");
    expect(JSON.stringify(header.context.logs)).not.toContain("key-xyz");
  });

  it("fails closed when an auth secret is missing or empty", async () => {
    const missing = createFakeHttpClient([]);
    const factory = createRestConnector(missing.client);
    const context = makeContext();
    const instance = await factory.create(
      makeConfig({ auth: { type: "bearer", tokenSecret: "api/token" } }),
      context,
    );
    await expectCode(() => instance.connect(context), "RAKE_CONFIG_INVALID");

    const emptyContext = makeContext({ secrets: { "api/token": "" } });
    const empty = await factory.create(
      makeConfig({ auth: { type: "bearer", tokenSecret: "api/token" } }),
      emptyContext,
    );
    await expectCode(() => empty.connect(emptyContext), "RAKE_CONFIG_INVALID");
  });

  it("rejects redirects by default, returns them in manual mode, and follows same-origin hops", async () => {
    const blocked = await setup([
      { status: 302, headers: { location: "users/2" }, body: "redirect" },
    ]);
    await expectCode(
      () => request(blocked.instance, blocked.context, { path: "users/1" }),
      "RAKE_OPERATION_FAILED",
    );
    expect(blocked.handle.cancelled.count).toBe(1);

    const manual = await setup(
      [{ status: 302, headers: { location: "users/2" }, body: "redirect" }],
      { redirectMode: "manual" },
    );
    const manualResponse = await request(manual.instance, manual.context, { path: "users/1" });
    expect(manualResponse.status).toBe(302);
    expect(manual.handle.requests).toHaveLength(1);

    const followed = await setup(
      [{ status: 302, headers: { location: "2" }, body: "redirect" }, json('{"page":2}')],
      { redirectMode: "follow" },
    );
    const followedResponse = await request(followed.instance, followed.context, {
      path: "users/1",
    });
    expect(followedResponse.body).toEqual({ page: 2 });
    expect(followed.handle.requests.map((sent) => sent.url)).toEqual([
      "https://api.example.test/v1/users/1",
      "https://api.example.test/v1/users/2",
    ]);
  });

  it("rejects cross-origin redirects and enforces maxRedirects", async () => {
    const crossOrigin = await setup(
      [{ status: 302, headers: { location: "https://evil.test/x" }, body: null }],
      { redirectMode: "follow" },
    );
    await expectCode(
      () => request(crossOrigin.instance, crossOrigin.context, { path: "x" }),
      "RAKE_PATH_ESCAPE",
    );

    const tooMany = await setup([{ status: 302, headers: { location: "x/2" }, body: null }], {
      redirectMode: "follow",
      maxRedirects: 0,
    });
    await expectCode(
      () => request(tooMany.instance, tooMany.context, { path: "x" }),
      "RAKE_LIMIT_EXCEEDED",
    );
  });

  it("turns a POST redirect with 303 into a bodyless GET", async () => {
    const { handle, instance, context } = await setup(
      [{ status: 303, headers: { location: "result" }, body: null }, json('{"ok":true}')],
      { redirectMode: "follow", allowedMethods: ["GET", "POST"] },
    );
    const response = await request(instance, context, {
      path: "submit",
      method: "POST",
      body: { a: 1 },
    });
    expect(response.body).toEqual({ ok: true });
    expect(handle.requests[1]?.method).toBe("GET");
    expect(handle.requests[1]?.body).toBeUndefined();
    expect(handle.requests[1]?.headers["content-type"]).toBeUndefined();
  });

  it("enforces the response byte limit and releases the stream", async () => {
    const { handle, instance, context } = await setup(
      [{ headers: { "content-type": "text/plain" }, body: "0123456789" }],
      { maxResponseBytes: 5 },
    );
    await expectCode(() => request(instance, context, { path: "x" }), "RAKE_LIMIT_EXCEEDED");
    expect(handle.cancelled.count).toBe(1);
  });

  it("times out and aborts hanging requests distinctly", async () => {
    const timedOut = await setup([{ hang: true }], { timeoutMs: 40 });
    await expectCode(
      () => request(timedOut.instance, timedOut.context, { path: "x" }),
      "RAKE_TIMEOUT",
    );

    const controller = new AbortController();
    const context = makeContext({ signal: controller.signal });
    const aborted = await setup([{ hang: true }], { timeoutMs: 5_000 }, context);
    const pending = request(aborted.instance, aborted.context, { path: "x" });
    setTimeout(() => controller.abort(), 10);
    await expectCode(() => pending, "RAKE_ABORTED");
  });

  it("probes upstream health with a HEAD request", async () => {
    const { handle, instance, context } = await setup([{ status: 204, body: null }]);
    const health = await instance.healthCheck(context);
    expect(health).toMatchObject({ status: "healthy", details: { probeStatus: 204 } });
    expect(handle.requests[0]?.method).toBe("HEAD");

    const failing = await setup([{ error: new Error("network down") }]);
    const unhealthy = await failing.instance.healthCheck(failing.context);
    expect(unhealthy.status).toBe("unhealthy");

    const getOnly = await setup([{ status: 204, body: null }], { allowedMethods: ["GET"] });
    expect((await getOnly.instance.healthCheck(getOnly.context)).status).toBe("healthy");
    expect(getOnly.handle.requests[0]?.method).toBe("GET");

    const postOnly = await setup([], { allowedMethods: ["POST"] });
    expect((await postOnly.instance.healthCheck(postOnly.context)).status).toBe("unhealthy");
    expect(postOnly.handle.requests).toHaveLength(0);

    const disconnected = createRestConnector(createFakeHttpClient([]).client);
    const created = await disconnected.create(makeConfig(), makeContext());
    expect((await created.healthCheck(makeContext())).status).toBe("unhealthy");
  });

  it("paginates with Link headers and a records path", async () => {
    const { handle, instance, context } = await setup(
      [
        json(JSON.stringify({ data: [{ id: 1 }, { id: 2 }] }), {
          link: '<https://api.example.test/v1/users?page=2>; rel="next"',
        }),
        json(JSON.stringify({ data: [{ id: 3 }] })),
      ],
      { pagination: { mode: "link", recordsPath: "data" } },
    );
    const records = await collect(callStream(instance, "paginate", { path: "users" }, context));
    expect(records).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    expect(handle.requests.map((sent) => sent.url)).toEqual([
      "https://api.example.test/v1/users",
      "https://api.example.test/v1/users?page=2",
    ]);
  });

  it("paginates with a JSON next pointer", async () => {
    const { handle, instance, context } = await setup(
      [
        json(JSON.stringify({ data: [1, 2], meta: { next: "users?page=2" } })),
        json(JSON.stringify({ data: [3], meta: {} })),
      ],
      { pagination: { mode: "json", recordsPath: "data", nextPath: "meta.next" } },
    );
    const records = await collect(callStream(instance, "paginate", { path: "users" }, context));
    expect(records).toEqual([1, 2, 3]);
    expect(handle.requests).toHaveLength(2);
  });

  it("bounds pagination records, pages, and total bytes", async () => {
    const recordLimit = await setup([json(JSON.stringify({ data: [1, 2, 3] }))], {
      pagination: { mode: "none", recordsPath: "data", maxRecords: 2 },
    });
    await expectCode(
      () =>
        collect(
          callStream(recordLimit.instance, "paginate", { path: "users" }, recordLimit.context),
        ),
      "RAKE_LIMIT_EXCEEDED",
    );

    const contextLimit = await setup(
      [json(JSON.stringify({ data: [1, 2, 3] }))],
      { pagination: { mode: "none", recordsPath: "data" } },
      makeContext({ maxRecords: 1 }),
    );
    await expectCode(
      () =>
        collect(
          callStream(contextLimit.instance, "paginate", { path: "users" }, contextLimit.context),
        ),
      "RAKE_LIMIT_EXCEEDED",
    );

    const pageLimit = await setup(
      [
        json(JSON.stringify({ data: [1] }), {
          link: '<https://api.example.test/v1/users?page=2>; rel="next"',
        }),
      ],
      { pagination: { mode: "link", recordsPath: "data", maxPages: 1 } },
    );
    await expectCode(
      () =>
        collect(callStream(pageLimit.instance, "paginate", { path: "users" }, pageLimit.context)),
      "RAKE_LIMIT_EXCEEDED",
    );

    const byteLimit = await setup([json(JSON.stringify({ data: [1, 2, 3] }))], {
      maxResponseBytes: 100,
      pagination: { mode: "none", recordsPath: "data", maxTotalBytes: 5 },
    });
    await expectCode(
      () =>
        collect(callStream(byteLimit.instance, "paginate", { path: "users" }, byteLimit.context)),
      "RAKE_LIMIT_EXCEEDED",
    );
  });

  it("rejects pagination responses without a record array or JSON", async () => {
    const missing = await setup([json('{"data":{}}')], {
      pagination: { mode: "none", recordsPath: "data" },
    });
    await expectCode(
      () => collect(callStream(missing.instance, "paginate", { path: "x" }, missing.context)),
      "RAKE_OPERATION_FAILED",
    );

    const text = await setup([{ headers: { "content-type": "text/plain" }, body: "no" }], {
      pagination: { mode: "none" },
    });
    await expectCode(
      () => collect(callStream(text.instance, "paginate", { path: "x" }, text.context)),
      "RAKE_OPERATION_FAILED",
    );
  });

  it("rejects cross-origin pagination links", async () => {
    const { instance, context } = await setup(
      [
        json(JSON.stringify({ data: [1] }), {
          link: '<https://evil.test/x>; rel="next"',
        }),
      ],
      { pagination: { mode: "link", recordsPath: "data" } },
    );
    await expectCode(
      () => collect(callStream(instance, "paginate", { path: "x" }, context)),
      "RAKE_PATH_ESCAPE",
    );
  });

  it("closes idempotently and rejects use afterwards", async () => {
    const { instance, context } = await setup([]);
    await instance.close();
    await instance.close();
    await expectCode(() => request(instance, context, { path: "x" }), "RAKE_CONNECTION_FAILED");
  });

  it("rejects unsupported operations", async () => {
    const { instance, context } = await setup([]);
    await expectCode(() => instance.execute("query", {}, context), "RAKE_OPERATION_UNSUPPORTED");
    await expectCode(
      () => collect(callStream(instance, "request", {}, context)),
      "RAKE_OPERATION_UNSUPPORTED",
    );
  });
});
