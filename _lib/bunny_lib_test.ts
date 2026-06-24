import { assertEquals } from "jsr:@std/assert@1";
import {
  buildBunnyEnv,
  buildPullZoneBody,
  cdnHostname,
  envKey,
  findPullZoneByName,
  hostnameOnZone,
  isStorageRegion,
  renderDotenv,
  STORAGE_REGIONS,
} from "./bunny_lib.ts";

Deno.test("cdnHostname: appends .b-cdn.net", () => {
  assertEquals(cdnHostname("winnow-cdn"), "winnow-cdn.b-cdn.net");
});

Deno.test("findPullZoneByName: exact match by Name", () => {
  const zones = [{ Id: 1, Name: "alpha" }, { Id: 2, Name: "beta" }];
  assertEquals(findPullZoneByName(zones, "beta"), { Id: 2, Name: "beta" });
});

Deno.test("findPullZoneByName: undefined when absent", () => {
  const zones = [{ Id: 1, Name: "alpha" }];
  assertEquals(findPullZoneByName(zones, "missing"), undefined);
});

Deno.test("hostnameOnZone: case-insensitive Value match", () => {
  const hostnames = [{ Value: "cdn.example.com" }, { Value: "alpha.b-cdn.net" }];
  assertEquals(hostnameOnZone(hostnames, "CDN.example.com"), true);
  assertEquals(hostnameOnZone(hostnames, "other.example.com"), false);
});

Deno.test("hostnameOnZone: tolerates missing Value", () => {
  assertEquals(hostnameOnZone([{}, { Value: "a.com" }], "a.com"), true);
  assertEquals(hostnameOnZone([{}], "a.com"), false);
});

Deno.test("isStorageRegion: known vs unknown", () => {
  assertEquals(STORAGE_REGIONS.includes("NY"), true);
  assertEquals(isStorageRegion("NY"), true);
  assertEquals(isStorageRegion("de"), true); // case-insensitive
  assertEquals(isStorageRegion("XX"), false);
});

Deno.test("buildPullZoneBody: URL origin applies the default profile", () => {
  const body = buildPullZoneBody({
    name: "winnow-cdn",
    originUrl: "https://app.example.com",
  });
  assertEquals(body.Name, "winnow-cdn");
  assertEquals(body.OriginUrl, "https://app.example.com");
  assertEquals(body.Type, 0);
  assertEquals(body.EnableGeoZoneUS, true);
  assertEquals(body.EnableGeoZoneEU, true);
  assertEquals(body.EnableGeoZoneASIA, true);
  assertEquals(body.EnableGeoZoneSA, true);
  assertEquals(body.EnableGeoZoneAF, true);
  assertEquals(body.EnableAutoSSL, true);
  assertEquals(body.UseStaleWhileUpdating, true);
  assertEquals(body.UseStaleWhileOffline, true);
  assertEquals(body.IgnoreQueryStrings, false);
  assertEquals("StorageZoneId" in body, false);
});

Deno.test("buildPullZoneBody: storage origin sets StorageZoneId, omits OriginUrl", () => {
  const body = buildPullZoneBody({ name: "media", storageZoneId: 4242 });
  assertEquals(body.Name, "media");
  assertEquals(body.StorageZoneId, 4242);
  assertEquals(body.OriginType, 2); // 2 = StorageZone origin
  assertEquals("OriginUrl" in body, false);
});

Deno.test("buildPullZoneBody: overrides win over defaults", () => {
  const body = buildPullZoneBody({
    name: "vol",
    originUrl: "https://o.example.com",
    type: 1,
    ignoreQueryStrings: true,
  });
  assertEquals(body.Type, 1);
  assertEquals(body.IgnoreQueryStrings, true);
});

Deno.test("envKey: UPPER_SNAKE from prefix + label", () => {
  assertEquals(envKey("BUNNY_PULLZONE", "Winnow CDN"), "BUNNY_PULLZONE_WINNOW_CDN");
  assertEquals(envKey("BUNNY", ""), "BUNNY");
});

Deno.test("renderDotenv: sorted KEY=value with trailing newline", () => {
  assertEquals(renderDotenv({ B: "2", A: "1" }), "A=1\nB=2\n");
  assertEquals(renderDotenv({}), "");
});

Deno.test("buildBunnyEnv: core reference keys, no secrets when absent", () => {
  const env = buildBunnyEnv({
    pullZoneId: 99,
    cdnHostname: "winnow-cdn.b-cdn.net",
    customDomain: "cdn.example.com",
  });
  assertEquals(env.BUNNY_PULLZONE_ID, "99");
  assertEquals(env.BUNNY_CDN_HOSTNAME, "winnow-cdn.b-cdn.net");
  assertEquals(env.BUNNY_CUSTOM_DOMAIN, "cdn.example.com");
  assertEquals(env.BUNNY_CDN_URL, "https://cdn.example.com");
  assertEquals("BUNNY_STORAGE_PASSWORD" in env, false);
  assertEquals("BUNNY_STREAM_API_KEY" in env, false);
});

Deno.test("buildBunnyEnv: CDN URL falls back to the b-cdn hostname", () => {
  const env = buildBunnyEnv({ cdnHostname: "winnow-cdn.b-cdn.net" });
  assertEquals(env.BUNNY_CDN_URL, "https://winnow-cdn.b-cdn.net");
});

Deno.test("buildBunnyEnv: includes secrets and stream keys when provided", () => {
  const env = buildBunnyEnv({
    pullZoneId: 1,
    cdnHostname: "h.b-cdn.net",
    storagePassword: "rw-pass",
    storageReadOnlyPassword: "ro-pass",
    tokenAuthKey: "tok",
    streamLibraryId: 7,
    streamApiKey: "stream-key",
    streamHostname: "vz-x.b-cdn.net",
  });
  assertEquals(env.BUNNY_STORAGE_PASSWORD, "rw-pass");
  assertEquals(env.BUNNY_STORAGE_READONLY_PASSWORD, "ro-pass");
  assertEquals(env.BUNNY_TOKEN_AUTH_KEY, "tok");
  assertEquals(env.BUNNY_STREAM_LIBRARY_ID, "7");
  assertEquals(env.BUNNY_STREAM_API_KEY, "stream-key");
  assertEquals(env.BUNNY_STREAM_HOSTNAME, "vz-x.b-cdn.net");
});
