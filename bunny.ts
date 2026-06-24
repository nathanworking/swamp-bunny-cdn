/**
 * bunny.net automation for swamp.
 *
 * Models a bunny.net account and provisions its CDN/edge resources via the
 * bunny.net REST API (https://api.bunny.net), authenticated with an account
 * API key sent in the `AccessKey` header:
 * - `sync` — list the account's pull zones (read-only; confirms the key).
 * - `provisionPullZone` — idempotently ensure a CDN pull zone exists, with the
 *   "Global + AutoSSL + force-HTTPS" default settings profile.
 * - `addHostname` — idempotently attach a custom hostname to a pull zone.
 * - `enableSsl` — load a free Let's Encrypt certificate for a hostname and
 *   (optionally) force HTTPS. Run after the hostname's DNS points at bunny.
 * - `provisionStorageZone` — idempotently ensure a storage zone exists; its
 *   read-write / read-only passwords are vaulted.
 * - `provisionStreamLibrary` — idempotently ensure a Stream video library
 *   exists; its API key is vaulted.
 * - `provisionDnsZone` — idempotently ensure a bunny DNS zone exists.
 *
 * The API key is supplied through `globalArguments.accessKey`, wired to a vault
 * expression at model-creation time — never a literal key. Generated secrets
 * (storage passwords, Stream API key, the pull-zone token-auth key) are marked
 * sensitive and stored in the `op-secrets` vault on write.
 *
 * @module
 */
import { z } from "npm:zod@4";
import {
  buildPullZoneBody,
  cdnHostname,
  findPullZoneByName,
  hostnameOnZone,
  isStorageRegion,
  STORAGE_REGIONS,
} from "./_lib/bunny_lib.ts";

const GlobalArgsSchema = z.object({
  /** bunny.net account API key. Supply via a vault expression, never inline. */
  accessKey: z.string().min(1).meta({ sensitive: true }),
  /** API base URL (override only for testing/proxies). */
  baseUrl: z.string().default("https://api.bunny.net"),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/** A pull zone as returned by `GET /pullzone`. */
const PullZoneSchema = z.object({
  Id: z.number(),
  Name: z.string(),
}).passthrough();

/** A pull-zone hostname entry from a pull zone's `Hostnames` array. */
const HostnameSchema = z.object({
  Value: z.string().optional(),
}).passthrough();

const PullZonesResourceSchema = z.object({
  fetchedAt: z.iso.datetime(),
  count: z.number(),
  pullZones: z.array(PullZoneSchema),
});

const PullZoneResultSchema = z.object({
  fetchedAt: z.iso.datetime(),
  dryRun: z.boolean(),
  name: z.string(),
  id: z.number().nullable().default(null),
  cdnHostname: z.string(),
  origin: z.string(),
  status: z.enum(["exists", "created", "would-create"]),
  /** The zone's token-authentication key (`ZoneSecurityKey`); vaulted. */
  tokenAuthKey: z.string().nullable().meta({ sensitive: true }),
});

const HostnameResultSchema = z.object({
  fetchedAt: z.iso.datetime(),
  dryRun: z.boolean(),
  pullZoneId: z.number(),
  hostname: z.string(),
  status: z.enum(["exists", "added", "would-add"]),
});

const SslResultSchema = z.object({
  fetchedAt: z.iso.datetime(),
  dryRun: z.boolean(),
  pullZoneId: z.number(),
  hostname: z.string(),
  certificateLoaded: z.boolean(),
  forceSsl: z.boolean(),
  status: z.enum(["enabled", "would-enable"]),
});

const StorageZoneResultSchema = z.object({
  fetchedAt: z.iso.datetime(),
  dryRun: z.boolean(),
  name: z.string(),
  id: z.number().nullable().default(null),
  region: z.string(),
  status: z.enum(["exists", "created", "would-create"]),
  password: z.string().nullable().meta({ sensitive: true }),
  readOnlyPassword: z.string().nullable().meta({ sensitive: true }),
});

const StreamLibraryResultSchema = z.object({
  fetchedAt: z.iso.datetime(),
  dryRun: z.boolean(),
  name: z.string(),
  id: z.number().nullable().default(null),
  pullZoneId: z.number().nullable().default(null),
  storageZoneId: z.number().nullable().default(null),
  status: z.enum(["exists", "created", "would-create"]),
  apiKey: z.string().nullable().meta({ sensitive: true }),
});

const DnsZoneResultSchema = z.object({
  fetchedAt: z.iso.datetime(),
  dryRun: z.boolean(),
  domain: z.string(),
  id: z.number().nullable().default(null),
  status: z.enum(["exists", "created", "would-create"]),
});

/** Execution context passed to every method by the swamp runtime. */
interface MethodContext {
  globalArgs: GlobalArgs;
  signal: AbortSignal;
  logger: { info: (msg: string, props?: Record<string, unknown>) => void };
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
}

type Handles = { dataHandles: Array<{ name: string }> };

/** A bunny list envelope (`GET /pullzone`, `/storagezone`, …). */
interface ListEnvelope {
  Items?: Record<string, unknown>[];
  HasMoreItems?: boolean;
}

/**
 * Call the bunny.net API, throwing on any non-2xx response. Returns the parsed
 * JSON body, or `{}` for empty bodies (e.g. 204 No Content from setForceSSL).
 */
async function bunny(
  args: GlobalArgs,
  method: string,
  path: string,
  signal: AbortSignal,
  body?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res = await fetch(`${args.baseUrl}${path}`, {
    method,
    headers: {
      "AccessKey": args.accessKey,
      "Accept": "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(
      `bunny ${method} ${path} failed: ${res.status} ${res.statusText} — ${
        text.slice(0, 300)
      }`,
    );
  }
  const text = await res.text();
  return text ? JSON.parse(text) as Record<string, unknown> : {};
}

/**
 * Page through a bunny list endpoint (`Items` envelope) and return every item.
 * `perPage` is maxed at 1000; pages are followed while `HasMoreItems` is true.
 */
async function bunnyListAll(
  args: GlobalArgs,
  basePath: string,
  signal: AbortSignal,
): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  let page = 1;
  while (true) {
    const sep = basePath.includes("?") ? "&" : "?";
    const payload = await bunny(
      args,
      "GET",
      `${basePath}${sep}page=${page}&perPage=1000`,
      signal,
    ) as ListEnvelope;
    for (const item of payload.Items ?? []) items.push(item);
    if (!payload.HasMoreItems) break;
    page++;
  }
  return items;
}

/** bunny.net account model. */
export const model = {
  type: "@goodcraft/bunny",
  version: "2026.06.24.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    "pullZones": {
      description: "Snapshot of the account's pull zones",
      schema: PullZonesResourceSchema,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    "pullZone": {
      description: "Result of the last provisionPullZone call",
      schema: PullZoneResultSchema,
      // Carries the sensitive ZoneSecurityKey when a zone is created.
      vaultName: "op-secrets",
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    "hostname": {
      description: "Result of the last addHostname call",
      schema: HostnameResultSchema,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    "ssl": {
      description: "Result of the last enableSsl call",
      schema: SslResultSchema,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    "storageZone": {
      description: "Result of the last provisionStorageZone call",
      schema: StorageZoneResultSchema,
      vaultName: "op-secrets",
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    "streamLibrary": {
      description: "Result of the last provisionStreamLibrary call",
      schema: StreamLibraryResultSchema,
      vaultName: "op-secrets",
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    "dnsZone": {
      description: "Result of the last provisionDnsZone call",
      schema: DnsZoneResultSchema,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
  },
  methods: {
    sync: {
      description:
        "List the account's pull zones (read-only; proves the API key)",
      arguments: z.object({}),
      execute: async (
        _args: Record<string, never>,
        context: MethodContext,
      ): Promise<Handles> => {
        const zones = await bunnyListAll(
          context.globalArgs,
          "/pullzone",
          context.signal,
        );
        context.logger.info("Synced {count} bunny pull zones", {
          count: zones.length,
        });
        const handle = await context.writeResource("pullZones", "pullzones", {
          fetchedAt: new Date().toISOString(),
          count: zones.length,
          pullZones: zones,
        });
        return { dataHandles: [handle] };
      },
    },
    provisionPullZone: {
      description:
        "Idempotently ensure a CDN pull zone exists (find by Name; create if absent) with the Global + AutoSSL + force-HTTPS default profile (Premium tier, all geo-zones, AutoSSL on, stale-while-updating/offline on, query strings honored). Origin is an external originUrl OR a storageZoneId. dryRun=true (default) plans without creating.",
      arguments: z.object({
        name: z.string().min(1),
        originUrl: z.string().optional(),
        storageZoneId: z.number().int().optional(),
        type: z.number().int().default(0),
        ignoreQueryStrings: z.boolean().default(false),
        dryRun: z.boolean().default(true),
      }),
      execute: async (
        args: {
          name: string;
          originUrl?: string;
          storageZoneId?: number;
          type: number;
          ignoreQueryStrings: boolean;
          dryRun: boolean;
        },
        context: MethodContext,
      ): Promise<Handles> => {
        if (
          args.originUrl === undefined && args.storageZoneId === undefined
        ) {
          throw new Error(
            "provisionPullZone requires either originUrl or storageZoneId",
          );
        }
        const g = context.globalArgs;
        const zones = await bunnyListAll(g, "/pullzone", context.signal);
        const existing = findPullZoneByName(
          zones as { Name: string; Id: number }[],
          args.name,
        );
        const origin = args.originUrl ??
          `storageZone:${args.storageZoneId}`;

        let status: "exists" | "created" | "would-create";
        let id: number | null = existing ? existing.Id : null;
        let tokenAuthKey: string | null = null;

        if (existing) {
          status = "exists";
        } else if (args.dryRun) {
          status = "would-create";
        } else {
          const created = await bunny(
            g,
            "POST",
            "/pullzone",
            context.signal,
            buildPullZoneBody({
              name: args.name,
              originUrl: args.originUrl,
              storageZoneId: args.storageZoneId,
              type: args.type,
              ignoreQueryStrings: args.ignoreQueryStrings,
            }),
          );
          status = "created";
          id = (created.Id as number | undefined) ?? null;
          tokenAuthKey = (created.ZoneSecurityKey as string | undefined) ??
            null;
        }

        context.logger.info(
          "provisionPullZone {name} ({origin}): {status}",
          { name: args.name, origin, status },
        );
        const handle = await context.writeResource(
          "pullZone",
          `pz-${args.name}`,
          {
            fetchedAt: new Date().toISOString(),
            dryRun: args.dryRun,
            name: args.name,
            id,
            cdnHostname: cdnHostname(args.name),
            origin,
            status,
            tokenAuthKey,
          },
        );
        return { dataHandles: [handle] };
      },
    },
    addHostname: {
      description:
        "Idempotently attach a custom hostname to a pull zone (skip if already present). dryRun=true (default) plans without adding.",
      arguments: z.object({
        pullZoneId: z.number().int(),
        hostname: z.string().min(1),
        dryRun: z.boolean().default(true),
      }),
      execute: async (
        args: { pullZoneId: number; hostname: string; dryRun: boolean },
        context: MethodContext,
      ): Promise<Handles> => {
        const g = context.globalArgs;
        const zone = await bunny(
          g,
          "GET",
          `/pullzone/${args.pullZoneId}`,
          context.signal,
        );
        const hostnames = z.array(HostnameSchema).parse(zone.Hostnames ?? []);

        let status: "exists" | "added" | "would-add";
        if (hostnameOnZone(hostnames, args.hostname)) {
          status = "exists";
        } else if (args.dryRun) {
          status = "would-add";
        } else {
          await bunny(
            g,
            "POST",
            `/pullzone/${args.pullZoneId}/addHostname`,
            context.signal,
            { Hostname: args.hostname },
          );
          status = "added";
        }

        context.logger.info("addHostname {hostname} -> pz {id}: {status}", {
          hostname: args.hostname,
          id: args.pullZoneId,
          status,
        });
        const handle = await context.writeResource(
          "hostname",
          `host-${args.hostname}`,
          {
            fetchedAt: new Date().toISOString(),
            dryRun: args.dryRun,
            pullZoneId: args.pullZoneId,
            hostname: args.hostname,
            status,
          },
        );
        return { dataHandles: [handle] };
      },
    },
    enableSsl: {
      description:
        "Load a free Let's Encrypt certificate for a pull-zone hostname and (when forceSsl) redirect HTTP to HTTPS. The hostname's DNS must already point at bunny (e.g. the Vercel CNAME is live) or the free-certificate load fails with 400. dryRun=true (default) plans without calling bunny.",
      arguments: z.object({
        pullZoneId: z.number().int(),
        hostname: z.string().min(1),
        forceSsl: z.boolean().default(true),
        dryRun: z.boolean().default(true),
      }),
      execute: async (
        args: {
          pullZoneId: number;
          hostname: string;
          forceSsl: boolean;
          dryRun: boolean;
        },
        context: MethodContext,
      ): Promise<Handles> => {
        const g = context.globalArgs;
        let certificateLoaded = false;
        let status: "enabled" | "would-enable";

        if (args.dryRun) {
          status = "would-enable";
        } else {
          try {
            await bunny(
              g,
              "GET",
              `/pullzone/loadFreeCertificate?hostname=${
                encodeURIComponent(args.hostname)
              }`,
              context.signal,
            );
            certificateLoaded = true;
          } catch (e) {
            if (e instanceof Error && e.message.includes(" 400 ")) {
              throw new Error(
                `loadFreeCertificate for ${args.hostname} returned 400 — the hostname's DNS must resolve to bunny (CNAME -> <zone>.b-cdn.net) before the free certificate can be issued. Wait for DNS propagation and retry. Original: ${e.message}`,
              );
            }
            throw e;
          }
          if (args.forceSsl) {
            await bunny(
              g,
              "POST",
              `/pullzone/${args.pullZoneId}/setForceSSL`,
              context.signal,
              { Hostname: args.hostname, ForceSSL: true },
            );
          }
          status = "enabled";
        }

        context.logger.info("enableSsl {hostname} (force={force}): {status}", {
          hostname: args.hostname,
          force: args.forceSsl,
          status,
        });
        const handle = await context.writeResource(
          "ssl",
          `ssl-${args.hostname}`,
          {
            fetchedAt: new Date().toISOString(),
            dryRun: args.dryRun,
            pullZoneId: args.pullZoneId,
            hostname: args.hostname,
            certificateLoaded,
            forceSsl: args.forceSsl,
            status,
          },
        );
        return { dataHandles: [handle] };
      },
    },
    provisionStorageZone: {
      description:
        "Idempotently ensure a storage zone exists (find by Name; create if absent). Returns the read-write Password and ReadOnlyPassword (vaulted). region is one of DE/NY/LA/SG. dryRun=true (default) plans without creating.",
      arguments: z.object({
        name: z.string().min(1),
        region: z.string().default("NY"),
        replicationRegions: z.array(z.string()).default([]),
        dryRun: z.boolean().default(true),
      }),
      execute: async (
        args: {
          name: string;
          region: string;
          replicationRegions: string[];
          dryRun: boolean;
        },
        context: MethodContext,
      ): Promise<Handles> => {
        if (!isStorageRegion(args.region)) {
          throw new Error(
            `Invalid storage region "${args.region}" — must be one of ${
              STORAGE_REGIONS.join("/")
            }`,
          );
        }
        const g = context.globalArgs;
        const zones = await bunnyListAll(g, "/storagezone", context.signal);
        const existing = (zones as { Name: string; Id: number }[]).find(
          (z) => z.Name === args.name,
        );

        let status: "exists" | "created" | "would-create";
        let id: number | null = existing ? existing.Id : null;
        let password: string | null = null;
        let readOnlyPassword: string | null = null;

        if (existing) {
          status = "exists";
        } else if (args.dryRun) {
          status = "would-create";
        } else {
          const created = await bunny(
            g,
            "POST",
            "/storagezone",
            context.signal,
            {
              Name: args.name,
              Region: args.region.toUpperCase(),
              ZoneTier: 0,
              ReplicationRegions: args.replicationRegions,
            },
          );
          status = "created";
          id = (created.Id as number | undefined) ?? null;
          password = (created.Password as string | undefined) ?? null;
          readOnlyPassword = (created.ReadOnlyPassword as string | undefined) ??
            null;
        }

        context.logger.info(
          "provisionStorageZone {name} ({region}): {status}",
          {
            name: args.name,
            region: args.region,
            status,
          },
        );
        const handle = await context.writeResource(
          "storageZone",
          `sz-${args.name}`,
          {
            fetchedAt: new Date().toISOString(),
            dryRun: args.dryRun,
            name: args.name,
            id,
            region: args.region.toUpperCase(),
            status,
            password,
            readOnlyPassword,
          },
        );
        return { dataHandles: [handle] };
      },
    },
    provisionStreamLibrary: {
      description:
        "Idempotently ensure a Stream video library exists (find by Name; create if absent). Returns the library id, its underlying pull/storage zone ids, and the ApiKey (vaulted). dryRun=true (default) plans without creating.",
      arguments: z.object({
        name: z.string().min(1),
        replicationRegions: z.array(z.string()).default([]),
        dryRun: z.boolean().default(true),
      }),
      execute: async (
        args: { name: string; replicationRegions: string[]; dryRun: boolean },
        context: MethodContext,
      ): Promise<Handles> => {
        const g = context.globalArgs;
        const libs = await bunnyListAll(g, "/videolibrary", context.signal);
        const existing = (libs as { Name: string; Id: number }[]).find(
          (l) => l.Name === args.name,
        );

        let status: "exists" | "created" | "would-create";
        let id: number | null = existing ? existing.Id : null;
        let pullZoneId: number | null = null;
        let storageZoneId: number | null = null;
        let apiKey: string | null = null;

        if (existing) {
          status = "exists";
          pullZoneId = (existing as Record<string, unknown>).PullZoneId as
            | number
            | null ?? null;
          storageZoneId = (existing as Record<string, unknown>).StorageZoneId as
            | number
            | null ?? null;
        } else if (args.dryRun) {
          status = "would-create";
        } else {
          const created = await bunny(
            g,
            "POST",
            "/videolibrary",
            context.signal,
            {
              Name: args.name,
              ReplicationRegions: args.replicationRegions,
            },
          );
          status = "created";
          id = (created.Id as number | undefined) ?? null;
          pullZoneId = (created.PullZoneId as number | undefined) ?? null;
          storageZoneId = (created.StorageZoneId as number | undefined) ?? null;
          apiKey = (created.ApiKey as string | undefined) ?? null;
        }

        context.logger.info("provisionStreamLibrary {name}: {status}", {
          name: args.name,
          status,
        });
        const handle = await context.writeResource(
          "streamLibrary",
          `stream-${args.name}`,
          {
            fetchedAt: new Date().toISOString(),
            dryRun: args.dryRun,
            name: args.name,
            id,
            pullZoneId,
            storageZoneId,
            status,
            apiKey,
          },
        );
        return { dataHandles: [handle] };
      },
    },
    provisionDnsZone: {
      description:
        "Idempotently ensure a bunny DNS zone exists for a domain (find by Domain; create if absent). Note: only the zone is created — record management stays with your DNS authority. dryRun=true (default) plans without creating.",
      arguments: z.object({
        domain: z.string().min(1),
        dryRun: z.boolean().default(true),
      }),
      execute: async (
        args: { domain: string; dryRun: boolean },
        context: MethodContext,
      ): Promise<Handles> => {
        const g = context.globalArgs;
        const zones = await bunnyListAll(g, "/dnszone", context.signal);
        const existing = (zones as { Domain: string; Id: number }[]).find(
          (z) => z.Domain === args.domain,
        );

        let status: "exists" | "created" | "would-create";
        let id: number | null = existing ? existing.Id : null;

        if (existing) {
          status = "exists";
        } else if (args.dryRun) {
          status = "would-create";
        } else {
          const created = await bunny(g, "POST", "/dnszone", context.signal, {
            Domain: args.domain,
          });
          status = "created";
          id = (created.Id as number | undefined) ?? null;
        }

        context.logger.info("provisionDnsZone {domain}: {status}", {
          domain: args.domain,
          status,
        });
        const handle = await context.writeResource(
          "dnsZone",
          `dns-${args.domain}`,
          {
            fetchedAt: new Date().toISOString(),
            dryRun: args.dryRun,
            domain: args.domain,
            id,
            status,
          },
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
