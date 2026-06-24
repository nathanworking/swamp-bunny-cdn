# @goodcraft/bunny

Automate [bunny.net](https://bunny.net) from
[swamp](https://github.com/swamp-club/swamp). This model wraps the bunny.net
REST API to **idempotently provision** the edge resources GoodCraft sets up on
every project:

- **CDN pull zones** with the "Global + AutoSSL + force-HTTPS" default profile
  (Premium tier, all five geo-zones, AutoSSL, stale-while-updating/offline,
  query strings honored).
- **Custom hostnames** + **free Let's Encrypt certificates** with force-HTTPS.
- **Storage zones** (read-write / read-only passwords vaulted).
- **Stream video libraries** (API key vaulted).
- **DNS zones** (zone creation only).

The API key is supplied through `globalArguments.accessKey`, wired to a vault
expression at model-creation time — never a literal key. Generated secrets
(storage passwords, the Stream API key, the pull-zone token-auth key) are marked
sensitive and stored in the `op-secrets` vault on write.

## Installation

```sh
swamp extension pull @goodcraft/bunny
```

## Prerequisite

Put your bunny.net **account API key** in 1Password (the `op-secrets` vault),
item `Bunny.net`, field `AccessKey`. Never paste it into a model definition.

## Usage

```sh
# Create the model with the key wired to a vault (never inline)
swamp model create @goodcraft/bunny bunny \
  --global-arg accessKey='${{ vault.get(op-secrets, "Bunny.net/AccessKey") }}'

# Read-only: list the account's pull zones (proves the key)
swamp model method run bunny sync

# Idempotently create a CDN pull zone over an external origin (dryRun defaults true)
swamp model method run bunny provisionPullZone \
  --input name='example-cdn' \
  --input originUrl='https://app.example.com' \
  --input dryRun=false

# ...or a pull zone backed by a bunny storage zone
swamp model method run bunny provisionStorageZone --input name='example-media' --input dryRun=false
swamp model method run bunny provisionPullZone \
  --input name='example-media-cdn' --input storageZoneId=12345 --input dryRun=false

# Attach a custom hostname (find the pull-zone id in the provisionPullZone output)
swamp model method run bunny addHostname \
  --input pullZoneId=98765 --input hostname='cdn.example.com' --input dryRun=false

# After the hostname's DNS points at bunny, load a free cert + force HTTPS
swamp model method run bunny enableSsl \
  --input pullZoneId=98765 --input hostname='cdn.example.com' --input dryRun=false
```

## Methods

- `sync` — list the account's pull zones (read-only; confirms the key).
- `provisionPullZone` — ensure a CDN pull zone exists (find by `name`, create if
  absent). Origin is an external `originUrl` **or** a `storageZoneId`. `status`
  is `exists`, `created`, or `would-create`. The output's `cdnHostname` is
  `<name>.b-cdn.net` — the CNAME target for a custom domain.
- `addHostname` — attach a custom hostname to a pull zone (skip if present).
- `enableSsl` — load a free Let's Encrypt certificate for a hostname and
  (when `forceSsl`) redirect HTTP→HTTPS. **DNS must already point at bunny** or
  the cert load fails with 400 (see below).
- `provisionStorageZone` — ensure a storage zone exists; `region` ∈ DE/NY/LA/SG.
  The read-write `password` and `readOnlyPassword` are vaulted.
- `provisionStreamLibrary` — ensure a Stream video library exists; the `apiKey`
  is vaulted.
- `provisionDnsZone` — ensure a bunny DNS zone exists (zone only; records stay
  with your DNS authority).

All mutating methods default to `dryRun: true` — re-run with `dryRun=false` to
apply. Every method is idempotent: it lists existing resources first and only
creates on a genuine miss.

## Custom domains via Vercel

bunny serves a pull zone at `<name>.b-cdn.net`. To put it behind your own domain,
point a CNAME at that hostname. Since GoodCraft keeps DNS on Vercel, pair this
model with [`@goodcraft/vercel`](https://github.com/nathanworking/swamp-vercel-dns):

1. `bunny provisionPullZone` → note the `cdnHostname` (`<name>.b-cdn.net`).
2. `bunny addHostname` (the custom domain).
3. `vercel upsertRecord` — `CNAME cdn.example.com → <name>.b-cdn.net`.
4. Wait for DNS to propagate.
5. `bunny enableSsl` — free cert + force HTTPS.

A ready-made swamp workflow chaining these steps lives at
`workflows/bunny-cdn-custom-domain.yaml`.

## SSL timing gotcha

`enableSsl` calls bunny's free-certificate endpoint, which uses **HTTP-01**
validation by default — so the custom hostname's CNAME must already resolve to
bunny's edge. Run `enableSsl` **after** the Vercel CNAME has propagated; until
then bunny returns `400` and the method surfaces a propagation hint. (DNS-01
validation would avoid the wait but requires the domain's DNS to live on bunny,
which it doesn't here.)

## License

MIT — see [LICENSE.txt](LICENSE.txt).
