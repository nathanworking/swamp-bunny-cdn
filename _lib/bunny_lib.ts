/**
 * Pure helpers for the `@goodcraft/bunny` model.
 *
 * The bunny.net REST API takes JSON bodies, so there's no form-encoding to do;
 * what lives here instead is the idempotency matchers (`findPullZoneByName`,
 * `hostnameOnZone`), the default pull-zone settings profile (`buildPullZoneBody`
 * — "global geo-zones + AutoSSL + force-HTTPS"), and the `BUNNY_*` env-var
 * rendering (`buildBunnyEnv` + `renderDotenv`) used to pack a zone's reference
 * values and generated secrets into one copy-paste `.env` block. All
 * zero-dependency and unit tested so the model methods stay thin.
 *
 * @module
 */

/** Build the public CDN hostname bunny assigns a pull zone: `<name>.b-cdn.net`. */
export function cdnHostname(name: string): string {
  return `${name}.b-cdn.net`;
}

/** Minimal pull-zone shape needed to match by name. */
export interface PullZoneLike {
  Name: string;
}

/** Find a pull zone by exact `Name`, or `undefined` if absent. */
export function findPullZoneByName<T extends PullZoneLike>(
  zones: T[],
  name: string,
): T | undefined {
  return zones.find((z) => z.Name === name);
}

/** Minimal hostname shape from a pull zone's `Hostnames` array. */
export interface HostnameLike {
  Value?: string;
}

/**
 * True when `host` is already among a pull zone's hostnames (case-insensitive).
 * Tolerates entries missing a `Value`.
 */
export function hostnameOnZone(
  hostnames: HostnameLike[],
  host: string,
): boolean {
  const needle = host.toLowerCase();
  return hostnames.some((h) => (h.Value ?? "").toLowerCase() === needle);
}

/** Storage-zone primary regions accepted by `POST /storagezone` (`Region`). */
export const STORAGE_REGIONS: readonly string[] = ["DE", "NY", "LA", "SG"];

/** True when `region` is a valid storage-zone primary region (case-insensitive). */
export function isStorageRegion(region: string): boolean {
  return STORAGE_REGIONS.includes(region.toUpperCase());
}

/** Inputs for {@link buildPullZoneBody}. Origin is a URL or a storage zone id. */
export interface PullZoneInput {
  name: string;
  /** External origin URL (mutually exclusive with `storageZoneId`). */
  originUrl?: string;
  /** Storage-zone id to use as origin (mutually exclusive with `originUrl`). */
  storageZoneId?: number;
  /** Pricing tier: 0 = Premium/Standard (default), 1 = Volume. */
  type?: number;
  /** Override the geo-zone defaults (all true) individually. */
  enableGeoZoneUS?: boolean;
  enableGeoZoneEU?: boolean;
  enableGeoZoneASIA?: boolean;
  enableGeoZoneSA?: boolean;
  enableGeoZoneAF?: boolean;
  /** Override AutoSSL (default true). */
  enableAutoSSL?: boolean;
  /** Override stale-while-updating (default true). */
  useStaleWhileUpdating?: boolean;
  /** Override stale-while-offline (default true). */
  useStaleWhileOffline?: boolean;
  /** Override query-string handling (default false = keep query strings). */
  ignoreQueryStrings?: boolean;
}

/**
 * Assemble the `POST /pullzone` request body from the "Global + AutoSSL +
 * force-HTTPS" default profile: Premium tier, all five geo-zones enabled,
 * AutoSSL on, stale-while-updating/offline on, query strings honored. Any field
 * passed in `args` overrides its default. A storage-backed origin sets
 * `StorageZoneId` + `OriginType: 2` and omits `OriginUrl`; otherwise `OriginUrl`
 * is set.
 */
export function buildPullZoneBody(
  args: PullZoneInput,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    Name: args.name,
    Type: args.type ?? 0,
    EnableGeoZoneUS: args.enableGeoZoneUS ?? true,
    EnableGeoZoneEU: args.enableGeoZoneEU ?? true,
    EnableGeoZoneASIA: args.enableGeoZoneASIA ?? true,
    EnableGeoZoneSA: args.enableGeoZoneSA ?? true,
    EnableGeoZoneAF: args.enableGeoZoneAF ?? true,
    EnableAutoSSL: args.enableAutoSSL ?? true,
    UseStaleWhileUpdating: args.useStaleWhileUpdating ?? true,
    UseStaleWhileOffline: args.useStaleWhileOffline ?? true,
    IgnoreQueryStrings: args.ignoreQueryStrings ?? false,
  };
  if (args.storageZoneId !== undefined) {
    body.StorageZoneId = args.storageZoneId;
    body.OriginType = 2; // 2 = StorageZone
  } else if (args.originUrl !== undefined) {
    body.OriginUrl = args.originUrl;
  }
  return body;
}

/**
 * Build an UPPER_SNAKE environment-variable name from a prefix and a label,
 * e.g. `envKey("BUNNY_PULLZONE", "Winnow CDN")` → `"BUNNY_PULLZONE_WINNOW_CDN"`.
 * Non-alphanumeric runs collapse to `_`; a label with no usable characters
 * yields the bare prefix.
 */
export function envKey(prefix: string, label: string): string {
  const slug = label
    .normalize("NFKD")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase();
  return slug ? `${prefix}_${slug}` : prefix;
}

/**
 * Render an env map as `.env` text — one `KEY=value` line per entry, keys sorted
 * for deterministic output, with a trailing newline. An empty map yields `""`.
 */
export function renderDotenv(env: Record<string, string>): string {
  const keys = Object.keys(env).sort();
  return keys.length ? keys.map((k) => `${k}=${env[k]}`).join("\n") + "\n" : "";
}

/** Inputs for {@link buildBunnyEnv}. Every field is optional; absent → omitted. */
export interface BunnyEnvInput {
  pullZoneId?: number | string;
  cdnHostname?: string;
  customDomain?: string;
  storagePassword?: string;
  storageReadOnlyPassword?: string;
  tokenAuthKey?: string;
  streamLibraryId?: number | string;
  streamApiKey?: string;
  streamHostname?: string;
}

/**
 * Build a `{ BUNNY_*: value }` env map from a provisioned zone's reference values
 * and generated secrets. `BUNNY_CDN_URL` prefers the custom domain, falling back
 * to the `<name>.b-cdn.net` hostname. Only keys whose source value is present are
 * included — so a pull-zone-only run produces no storage/stream entries.
 */
export function buildBunnyEnv(input: BunnyEnvInput): Record<string, string> {
  const env: Record<string, string> = {};
  if (input.pullZoneId !== undefined) {
    env.BUNNY_PULLZONE_ID = String(input.pullZoneId);
  }
  if (input.cdnHostname !== undefined) {
    env.BUNNY_CDN_HOSTNAME = input.cdnHostname;
  }
  if (input.customDomain !== undefined) {
    env.BUNNY_CUSTOM_DOMAIN = input.customDomain;
  }
  const urlHost = input.customDomain ?? input.cdnHostname;
  if (urlHost !== undefined) {
    env.BUNNY_CDN_URL = `https://${urlHost}`;
  }
  if (input.storagePassword !== undefined) {
    env.BUNNY_STORAGE_PASSWORD = input.storagePassword;
  }
  if (input.storageReadOnlyPassword !== undefined) {
    env.BUNNY_STORAGE_READONLY_PASSWORD = input.storageReadOnlyPassword;
  }
  if (input.tokenAuthKey !== undefined) {
    env.BUNNY_TOKEN_AUTH_KEY = input.tokenAuthKey;
  }
  if (input.streamLibraryId !== undefined) {
    env.BUNNY_STREAM_LIBRARY_ID = String(input.streamLibraryId);
  }
  if (input.streamApiKey !== undefined) {
    env.BUNNY_STREAM_API_KEY = input.streamApiKey;
  }
  if (input.streamHostname !== undefined) {
    env.BUNNY_STREAM_HOSTNAME = input.streamHostname;
  }
  return env;
}
