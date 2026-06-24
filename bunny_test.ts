import { assertEquals, assertRejects, assertStringIncludes } from "jsr:@std/assert@1";
import {
  createModelTestContext,
  withMockedFetch,
} from "jsr:@swamp-club/swamp-testing";
import { model } from "./bunny.ts";

/** The context type every bunny method's execute expects. */
type Ctx = Parameters<typeof model.methods.sync.execute>[1];

const G = { accessKey: "test-key", baseUrl: "https://api.bunny.net" };

/** A JSON Response with the given status. */
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Fresh test context cast to the method context type. */
function ctx(globalArgs: Record<string, unknown> = G) {
  const tc = createModelTestContext({ globalArgs });
  return {
    context: tc.context as unknown as Ctx,
    written: tc.getWrittenResources,
    logs: tc.getLogs,
  };
}

Deno.test("sync: lists pull zones and sends the AccessKey header", async () => {
  const t = ctx();
  const { calls } = await withMockedFetch(
    (_req: Request) =>
      json({
        Items: [{ Id: 1, Name: "alpha" }, { Id: 2, Name: "beta" }],
        HasMoreItems: false,
      }),
    () => model.methods.sync.execute({}, t.context),
  );
  const data = t.written()[0].data;
  assertEquals(data.count, 2);
  assertEquals((data.pullZones as unknown[]).length, 2);
  // The account key must travel in the AccessKey header.
  assertEquals(calls[0].headers["accesskey"], "test-key");
});

Deno.test("sync: pages through every result via HasMoreItems", async () => {
  const t = ctx();
  let page = 0;
  const { calls } = await withMockedFetch(
    (_req: Request) => {
      page++;
      return page === 1
        ? json({ Items: [{ Id: 1, Name: "a" }], HasMoreItems: true })
        : json({ Items: [{ Id: 2, Name: "b" }], HasMoreItems: false });
    },
    () => model.methods.sync.execute({}, t.context),
  );
  assertEquals(calls.length, 2);
  assertEquals(t.written()[0].data.count, 2);
});

Deno.test("sync: throws on an API error (401)", async () => {
  const t = ctx();
  await assertRejects(
    () =>
      withMockedFetch(
        (_req: Request) => json({ Message: "unauthorized" }, 401),
        () => model.methods.sync.execute({}, t.context),
      ),
    Error,
    "401",
  );
});

Deno.test("provisionPullZone: creates with the default profile and captures the token key", async () => {
  const t = ctx();
  const { calls } = await withMockedFetch(
    (req: Request) => {
      const u = new URL(req.url);
      if (req.method === "GET" && u.pathname === "/pullzone") {
        return json({ Items: [], HasMoreItems: false });
      }
      if (req.method === "POST" && u.pathname === "/pullzone") {
        return json({ Id: 555, Name: "site-cdn", ZoneSecurityKey: "sek-123" });
      }
      return json({}, 599);
    },
    () =>
      model.methods.provisionPullZone.execute({
        name: "site-cdn",
        originUrl: "https://app.example.com",
        type: 0,
        ignoreQueryStrings: false,
        dryRun: false,
      }, t.context),
  );
  const data = t.written()[0].data;
  assertEquals(data.status, "created");
  assertEquals(data.id, 555);
  assertEquals(data.cdnHostname, "site-cdn.b-cdn.net");
  assertEquals(data.tokenAuthKey, "sek-123");
  // The POST body must carry the "Global + AutoSSL + force-HTTPS" profile.
  const post = calls.find((c) => c.method === "POST")!;
  const body = JSON.parse(post.body!);
  assertEquals(body.OriginUrl, "https://app.example.com");
  assertEquals(body.Type, 0);
  assertEquals(body.EnableAutoSSL, true);
  assertEquals(body.EnableGeoZoneUS, true);
  assertEquals(body.EnableGeoZoneAF, true);
});

Deno.test("provisionPullZone: existing zone returns exists without creating", async () => {
  const t = ctx();
  const { calls } = await withMockedFetch(
    (_req: Request) =>
      json({ Items: [{ Id: 9, Name: "site-cdn" }], HasMoreItems: false }),
    () =>
      model.methods.provisionPullZone.execute({
        name: "site-cdn",
        originUrl: "https://app.example.com",
        type: 0,
        ignoreQueryStrings: false,
        dryRun: false,
      }, t.context),
  );
  const data = t.written()[0].data;
  assertEquals(data.status, "exists");
  assertEquals(data.id, 9);
  // Idempotent: only the GET list, never a POST.
  assertEquals(calls.some((c) => c.method === "POST"), false);
});

Deno.test("provisionPullZone: dryRun reports would-create and never POSTs", async () => {
  const t = ctx();
  const { calls } = await withMockedFetch(
    (_req: Request) => json({ Items: [], HasMoreItems: false }),
    () =>
      model.methods.provisionPullZone.execute({
        name: "new-cdn",
        originUrl: "https://app.example.com",
        type: 0,
        ignoreQueryStrings: false,
        dryRun: true,
      }, t.context),
  );
  const data = t.written()[0].data;
  assertEquals(data.status, "would-create");
  assertEquals(data.id, null);
  assertEquals(calls.some((c) => c.method === "POST"), false);
});

Deno.test("provisionPullZone: throws when neither originUrl nor storageZoneId is given", async () => {
  const t = ctx();
  await assertRejects(
    () =>
      model.methods.provisionPullZone.execute({
        name: "x",
        type: 0,
        ignoreQueryStrings: false,
        dryRun: false,
      }, t.context),
    Error,
    "requires either originUrl or storageZoneId",
  );
});

Deno.test("addHostname: adds when absent", async () => {
  const t = ctx();
  const { calls } = await withMockedFetch(
    (req: Request) => {
      const u = new URL(req.url);
      if (req.method === "GET" && u.pathname === "/pullzone/7") {
        return json({ Id: 7, Hostnames: [{ Value: "site-cdn.b-cdn.net" }] });
      }
      return json({});
    },
    () =>
      model.methods.addHostname.execute({
        pullZoneId: 7,
        hostname: "cdn.example.com",
        dryRun: false,
      }, t.context),
  );
  assertEquals(t.written()[0].data.status, "added");
  assertEquals(
    calls.some((c) =>
      c.method === "POST" && c.url.endsWith("/pullzone/7/addHostname")
    ),
    true,
  );
});

Deno.test("addHostname: skips when the hostname already exists", async () => {
  const t = ctx();
  const { calls } = await withMockedFetch(
    (_req: Request) =>
      json({ Id: 7, Hostnames: [{ Value: "cdn.example.com" }] }),
    () =>
      model.methods.addHostname.execute({
        pullZoneId: 7,
        hostname: "cdn.example.com",
        dryRun: false,
      }, t.context),
  );
  assertEquals(t.written()[0].data.status, "exists");
  assertEquals(calls.some((c) => c.method === "POST"), false);
});

Deno.test("enableSsl: dryRun reports would-enable without calling bunny", async () => {
  const t = ctx();
  const { calls } = await withMockedFetch(
    (_req: Request) => json({}),
    () =>
      model.methods.enableSsl.execute({
        pullZoneId: 7,
        hostname: "cdn.example.com",
        forceSsl: true,
        dryRun: true,
      }, t.context),
  );
  assertEquals(t.written()[0].data.status, "would-enable");
  assertEquals(calls.length, 0);
});

Deno.test("enableSsl: loads the cert then forces SSL", async () => {
  const t = ctx();
  const { calls } = await withMockedFetch(
    (_req: Request) => json({}),
    () =>
      model.methods.enableSsl.execute({
        pullZoneId: 7,
        hostname: "cdn.example.com",
        forceSsl: true,
        dryRun: false,
      }, t.context),
  );
  const data = t.written()[0].data;
  assertEquals(data.status, "enabled");
  assertEquals(data.certificateLoaded, true);
  assertEquals(
    calls.some((c) => c.url.includes("/pullzone/loadFreeCertificate?hostname=")),
    true,
  );
  assertEquals(
    calls.some((c) =>
      c.method === "POST" && c.url.endsWith("/pullzone/7/setForceSSL")
    ),
    true,
  );
});

Deno.test("enableSsl: a 400 surfaces the DNS-propagation hint", async () => {
  const t = ctx();
  await assertRejects(
    () =>
      withMockedFetch(
        (_req: Request) => json({ Message: "validation failed" }, 400),
        () =>
          model.methods.enableSsl.execute({
            pullZoneId: 7,
            hostname: "cdn.example.com",
            forceSsl: true,
            dryRun: false,
          }, t.context),
      ),
    Error,
    "DNS must resolve to bunny",
  );
});

Deno.test("provisionStorageZone: creates and captures both passwords", async () => {
  const t = ctx();
  await withMockedFetch(
    (req: Request) => {
      const u = new URL(req.url);
      if (req.method === "GET" && u.pathname === "/storagezone") {
        return json({ Items: [], HasMoreItems: false });
      }
      return json({
        Id: 88,
        Name: "media",
        Password: "rw-secret",
        ReadOnlyPassword: "ro-secret",
      });
    },
    () =>
      model.methods.provisionStorageZone.execute({
        name: "media",
        region: "NY",
        replicationRegions: [],
        dryRun: false,
      }, t.context),
  );
  const data = t.written()[0].data;
  assertEquals(data.status, "created");
  assertEquals(data.id, 88);
  assertEquals(data.password, "rw-secret");
  assertEquals(data.readOnlyPassword, "ro-secret");
});

Deno.test("provisionStorageZone: rejects an invalid region", async () => {
  const t = ctx();
  await assertRejects(
    () =>
      model.methods.provisionStorageZone.execute({
        name: "media",
        region: "XX",
        replicationRegions: [],
        dryRun: false,
      }, t.context),
    Error,
    "Invalid storage region",
  );
});

Deno.test("provisionStreamLibrary: creates and captures the API key", async () => {
  const t = ctx();
  await withMockedFetch(
    (req: Request) => {
      const u = new URL(req.url);
      if (req.method === "GET" && u.pathname === "/videolibrary") {
        return json({ Items: [], HasMoreItems: false });
      }
      return json({
        Id: 42,
        Name: "videos",
        ApiKey: "stream-secret",
        PullZoneId: 100,
        StorageZoneId: 200,
      });
    },
    () =>
      model.methods.provisionStreamLibrary.execute({
        name: "videos",
        replicationRegions: [],
        dryRun: false,
      }, t.context),
  );
  const data = t.written()[0].data;
  assertEquals(data.status, "created");
  assertEquals(data.apiKey, "stream-secret");
  assertEquals(data.pullZoneId, 100);
});

Deno.test("provisionDnsZone: creates a zone by domain", async () => {
  const t = ctx();
  await withMockedFetch(
    (req: Request) => {
      const u = new URL(req.url);
      if (req.method === "GET" && u.pathname === "/dnszone") {
        return json({ Items: [], HasMoreItems: false });
      }
      return json({ Id: 333, Domain: "example.com" });
    },
    () =>
      model.methods.provisionDnsZone.execute({
        domain: "example.com",
        dryRun: false,
      }, t.context),
  );
  const data = t.written()[0].data;
  assertEquals(data.status, "created");
  assertEquals(data.id, 333);
});

Deno.test("provisionDnsZone: existing domain returns exists", async () => {
  const t = ctx();
  const { calls } = await withMockedFetch(
    (_req: Request) =>
      json({ Items: [{ Id: 333, Domain: "example.com" }], HasMoreItems: false }),
    () =>
      model.methods.provisionDnsZone.execute({
        domain: "example.com",
        dryRun: false,
      }, t.context),
  );
  assertEquals(t.written()[0].data.status, "exists");
  assertEquals(calls.some((c) => c.method === "POST"), false);
});

Deno.test("error messages include status and a body summary", async () => {
  const t = ctx();
  const err = await assertRejects(
    () =>
      withMockedFetch(
        (_req: Request) => json({ Message: "boom" }, 500),
        () => model.methods.sync.execute({}, t.context),
      ),
    Error,
  );
  assertStringIncludes(err.message, "500");
  assertStringIncludes(err.message, "boom");
});
