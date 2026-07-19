import assert from "node:assert/strict";
import type { LookupAddress, LookupOptions } from "node:dns";
import type { LookupFunction } from "node:net";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import {
  Headers,
  Response,
  fetch as undiciFetch,
  type Dispatcher,
} from "undici";

import {
  boundedResponseText,
  createHttpClient,
} from "../scripts/inventory/crawl-data-go-kr-api-contracts.js";
import { DataGoRunByteBudget } from "../scripts/inventory/data-go-api-contract-resource-budget.js";
import {
  assertPublicDataGoContractTarget,
  createPinnedDataGoDispatcher,
  createPinnedDataGoLookup,
  forbiddenDataGoContractAddress,
  type ValidatedDataGoContractTarget,
} from "../scripts/inventory/data-go-http-security.js";

test("external Swagger target validation blocks private, reserved, and mixed DNS answers", async () => {
  for (const address of [
    "0.0.0.0",
    "10.0.0.1",
    "100.64.0.1",
    "127.0.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "192.0.2.1",
    "192.168.0.1",
    "198.18.0.1",
    "198.51.100.1",
    "203.0.113.1",
    "224.0.0.1",
    "::1",
    "fc00::1",
    "fe80::1",
    "2001:db8::1",
    "2002::1",
  ]) {
    assert.equal(forbiddenDataGoContractAddress(address), true, address);
  }
  for (const address of ["1.1.1.1", "8.8.8.8", "2606:4700:4700::1111"]) {
    assert.equal(forbiddenDataGoContractAddress(address), false, address);
  }

  await assert.rejects(
    assertPublicDataGoContractTarget(
      new URL("https://swagger.example.go.kr/openapi.json"),
      new AbortController().signal,
      async () => ["93.184.216.34", "127.0.0.1"],
    ),
    /public addresses/,
  );
  const validated = await assertPublicDataGoContractTarget(
    new URL("https://swagger.example.go.kr/openapi.json"),
    new AbortController().signal,
    async () => ["1.1.1.1", "2606:4700:4700::1111", "1.1.1.1"],
  );
  assert.deepEqual(validated, {
    hostname: "swagger.example.go.kr",
    addresses: ["1.1.1.1", "2606:4700:4700::1111"],
  });
});

test("external Swagger target validation rejects credentials, ports, schemes, local names, and an already-aborted signal", async () => {
  const publicResolver = async () => ["1.1.1.1"];
  for (const url of [
    "https://user:password@example.go.kr/openapi.json",
    "https://example.go.kr:8443/openapi.json",
    "file:///etc/passwd",
    "http://localhost/openapi.json",
    "http://service.internal/openapi.json",
    "http://printer.local/openapi.json",
  ]) {
    await assert.rejects(
      assertPublicDataGoContractTarget(
        new URL(url),
        new AbortController().signal,
        publicResolver,
      ),
      /unsafe contract URL/,
      url,
    );
  }

  const controller = new AbortController();
  controller.abort(new Error("fixture aborted"));
  await assert.rejects(
    assertPublicDataGoContractTarget(
      new URL("https://example.go.kr/openapi.json"),
      controller.signal,
      publicResolver,
    ),
    /fixture aborted/,
  );
});

function runPinnedLookup(
  lookup: LookupFunction,
  hostname: string,
  options: LookupOptions & { all: true },
): Promise<LookupAddress[]> {
  return new Promise((resolvePromise, rejectPromise) => {
    lookup(hostname, options, (error, value) => {
      if (error) rejectPromise(error);
      else if (!Array.isArray(value)) {
        rejectPromise(new Error("fixture expected lookup all=true array"));
      } else {
        resolvePromise(value);
      }
    });
  });
}

test("pinned lookup returns only the validated answer set and refuses another hostname", async () => {
  const validated = await assertPublicDataGoContractTarget(
    new URL("https://spec.example.go.kr/openapi.json"),
    new AbortController().signal,
    async () => ["1.1.1.1", "2606:4700:4700::1111"],
  );
  const lookup = createPinnedDataGoLookup(validated);

  assert.deepEqual(
    await runPinnedLookup(lookup, "spec.example.go.kr", { all: true }),
    [
      { address: "1.1.1.1", family: 4 },
      { address: "2606:4700:4700::1111", family: 6 },
    ],
  );
  assert.deepEqual(
    await runPinnedLookup(lookup, "SPEC.EXAMPLE.GO.KR.", {
      all: true,
      family: 4,
    }),
    [{ address: "1.1.1.1", family: 4 }],
  );
  await assert.rejects(
    runPinnedLookup(lookup, "rebound.example.go.kr", { all: true }),
    /unexpected hostname/,
  );

  const dispatcher = createPinnedDataGoDispatcher(validated);
  assert.equal(dispatcher.destroyed, false);
  await dispatcher.destroy();
  assert.equal(dispatcher.destroyed, true);
});

test("abort wins a pending DNS lookup promptly and observes its later rejection", async () => {
  const controller = new AbortController();
  let rejectResolver: ((error: Error) => void) | undefined;
  const pendingResolver = () =>
    new Promise<string[]>((_resolvePromise, rejectPromise) => {
      rejectResolver = rejectPromise;
    });
  const validation = assertPublicDataGoContractTarget(
    new URL("https://slow-dns.example.go.kr/openapi.json"),
    controller.signal,
    pendingResolver,
  );
  await delay(0);
  controller.abort(new Error("DNS fixture aborted"));

  await Promise.race([
    assert.rejects(validation, /DNS fixture aborted/),
    delay(250).then(() => {
      throw new Error("aborted DNS validation did not return promptly");
    }),
  ]);
  rejectResolver?.(new Error("late DNS failure"));
  // A late resolver rejection must remain handled after the abort path settles.
  await delay(20);
});

function cancelTrackedBody(): {
  body: ReadableStream<Uint8Array>;
  cancelled: Promise<unknown>;
} {
  let resolveCancelled!: (reason: unknown) => void;
  const cancelled = new Promise<unknown>((resolvePromise) => {
    resolveCancelled = resolvePromise;
  });
  return {
    body: new ReadableStream<Uint8Array>({
      cancel(reason) {
        resolveCancelled(reason);
      },
    }),
    cancelled,
  };
}

test("declared Content-Length over the limit cancels the response before throwing", async () => {
  const tracked = cancelTrackedBody();
  const response = new Response(tracked.body, {
    headers: { "content-length": "6" },
  });
  await assert.rejects(boundedResponseText(response, 5), /Content-Length 6/);
  assert.equal(await tracked.cancelled, "declared response too large");
});

test("body exactly at the byte limit is accepted", async () => {
  const response = new Response("12345", {
    headers: { "content-length": "5" },
  });
  assert.equal(await boundedResponseText(response, 5), "12345");
});

test("declared response that exceeds the remaining run budget is cancelled", async () => {
  const tracked = cancelTrackedBody();
  const response = new Response(tracked.body, {
    headers: { "content-length": "6" },
  });
  const budget = new DataGoRunByteBudget(5, "test responses");
  await assert.rejects(
    boundedResponseText(response, 10, budget),
    /test responses byte budget exceeded/u,
  );
  assert.equal(await tracked.cancelled, "run response budget exhausted");
  assert.equal(budget.snapshot().consumed_bytes, 0);
});

test("chunked body overflow cancels the reader and rejects", async () => {
  let cancelledReason: unknown;
  const chunks = [
    Uint8Array.from([1, 2, 3]),
    Uint8Array.from([4, 5, 6]),
  ];
  let nextChunk = 0;
  const response = new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(chunks[nextChunk++]!);
      },
      cancel(reason) {
        cancelledReason = reason;
      },
    }),
  );

  await assert.rejects(boundedResponseText(response, 5), /body exceeds 5 bytes/);
  assert.equal(cancelledReason, "response too large");
});

function fakeDispatcher(
  validated: ValidatedDataGoContractTarget,
  destroyed: ValidatedDataGoContractTarget[],
): Dispatcher {
  return {
    async destroy() {
      destroyed.push(validated);
    },
  } as unknown as Dispatcher;
}

test("each redirect hop is revalidated and cross-origin sensitive headers are stripped", async () => {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const validated: ValidatedDataGoContractTarget[] = [];
  const destroyed: ValidatedDataGoContractTarget[] = [];
  const resolverCalls: string[] = [];
  const fetchImpl = (async (input, init) => {
    const url = String(input);
    calls.push({
      url,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
    });
    if (calls.length === 1) {
      return new Response(null, {
        status: 302,
        headers: { location: "https://second.example.go.kr/final.json" },
      });
    }
    return new Response("ok", {
      status: 200,
      headers: { "content-type": "application/json", "content-length": "2" },
    });
  }) as typeof undiciFetch;
  const client = createHttpClient(128, {
    fetchImpl,
    resolveHost: async (hostname) => {
      resolverCalls.push(hostname);
      return hostname.startsWith("first") ? ["1.1.1.1"] : ["8.8.8.8"];
    },
    createDispatcher: (target) => {
      validated.push(target);
      return fakeDispatcher(target, destroyed);
    },
  });

  const result = await client(
    {
      url: "https://first.example.go.kr/start.json",
      method: "GET",
      headers: {
        authorization: "Bearer secret",
        "proxy-authorization": "Basic secret",
        cookie: "session=secret",
        "x-api-key": "secret-key",
        servicekey: "secret-service-key",
        host: "attacker.invalid",
        accept: "application/json",
      },
      form: null,
    },
    new AbortController().signal,
  );

  assert.equal(result.body, "ok");
  assert.deepEqual(resolverCalls, [
    "first.example.go.kr",
    "second.example.go.kr",
  ]);
  assert.deepEqual(
    validated.map((entry) => entry.addresses),
    [["1.1.1.1"], ["8.8.8.8"]],
  );
  assert.deepEqual(destroyed, validated);
  assert.equal(calls[0]?.headers.authorization, "Bearer secret");
  assert.equal(calls[0]?.headers.host, undefined);
  assert.equal(calls[1]?.headers.authorization, undefined);
  assert.equal(calls[1]?.headers["proxy-authorization"], undefined);
  assert.equal(calls[1]?.headers.cookie, undefined);
  assert.equal(calls[1]?.headers["x-api-key"], undefined);
  assert.equal(calls[1]?.headers.servicekey, undefined);
  assert.equal(calls[1]?.headers.accept, "application/json");
});

test("redirect policy cancels bodies, blocks HTTPS downgrade, and enforces the hop limit", async () => {
  let downgradeCancelled = false;
  const downgradeFetch = (async () => {
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        downgradeCancelled = true;
      },
    });
    return new Response(body, {
      status: 302,
      headers: { location: "http://next.example.go.kr/spec.json" },
    });
  }) as typeof undiciFetch;
  const dependencyBase = {
    resolveHost: async () => ["1.1.1.1"],
    createDispatcher: (target: ValidatedDataGoContractTarget) =>
      fakeDispatcher(target, []),
  };
  const downgradeClient = createHttpClient(128, {
    ...dependencyBase,
    fetchImpl: downgradeFetch,
  });
  await assert.rejects(
    downgradeClient(
      {
        url: "https://start.example.go.kr/spec.json",
        method: "GET",
        headers: {},
        form: null,
      },
      new AbortController().signal,
    ),
    /HTTPS downgrade/,
  );
  assert.equal(downgradeCancelled, true);

  let redirectRequests = 0;
  let cancelledRedirectBodies = 0;
  const limitFetch = (async () => {
    redirectRequests += 1;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelledRedirectBodies += 1;
      },
    });
    return new Response(body, {
      status: 307,
      headers: { location: "/again" },
    });
  }) as typeof undiciFetch;
  const limitClient = createHttpClient(128, {
    ...dependencyBase,
    fetchImpl: limitFetch,
  });
  await assert.rejects(
    limitClient(
      {
        url: "https://loop.example.go.kr/start",
        method: "GET",
        headers: {},
        form: null,
      },
      new AbortController().signal,
    ),
    /redirect limit exceeded/,
  );
  assert.equal(redirectRequests, 6);
  assert.equal(cancelledRedirectBodies, 6);
});
