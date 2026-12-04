# Key transparency

A verifiable, append-only log (an RFC 6962/9162 style Merkle tree) of each account's identity and signing keys. Clients only accept a contact's key if it is provably in the log, and each person audits what the server has recorded in their name. **Off by default**: without `KEY_TRANSPARENCY_ENABLED` nothing changes on the server or in the app.

## What is logged

One leaf per version of an account's keys: `0x00 || format || leaf id || version || identity key || signing key`, where the leaf id is `SHA-256("sparkchat:kt:leaf-id:v1:" + user id)`. Internal nodes use `0x01 || left || right`. The log never contains nicknames or user lists. The identity key is only accepted on publication if it is 43 base64url characters (32 bytes); old entries outside this format are skipped by the log, with a warning, instead of blocking startup.

The leaf id is deliberately a hash of the user id (a random UUID) and not an HMAC with a server secret: the client has to recompute this id on its own to know that the leaf really belongs to the account it is querying. With a server-side HMAC, a malicious server could point to any leaf as "yours", and auditing your own account would stop working. Since the UUIDs are random and only those who know them can compute the id, the log does not become a directory.

## Privacy

- The log has no HTTP route at all. Everything is a socket event and requires an authenticated session.
- There is no listing or enumeration. An inclusion proof is only returned to someone who already knows the user id and the exact keys, for any authenticated user, the same set of people who can already fetch public keys through `e2e:get-public-keys`. Restricting the proof to people who share a room would hide nothing today and would break former and banned members, whose old keys still need to be verified; so there is no restriction.
- `kt:audit` only returns the entries of the requester's own account.
- `kt:gossip` is only relayed between contacts who share a room.
- All events are rate limited per user and per socket, with batches of at most 50 items and maximum sizes for every field.

## Socket events (all authenticated)

| Event | Response | Use |
| --- | --- | --- |
| `kt:get-head` | `kt:head` | signed head: size, root, timestamp, Ed25519 signature. Only the current size is signed, never old sizes with a new time |
| `kt:get-proofs` | `kt:proofs` | inclusion proof of (user, keys) against the current head, for yourself and for people who share a room |
| `kt:get-consistency` | `kt:consistency` | consistency proof between two sizes (`proof: null` if the server does not know the requested size) |
| `kt:audit` | `kt:audit` | all of the user's own entries, with proofs |
| `kt:gossip` | `kt:gossip` to the contact | relay of a head between contacts, end-to-end encrypted |

When the feature is on, the server sends `kt:config` (`{ enabled, logPublicKey }`) right after authentication. When it is off, none of these events is registered and no `kt:config` is sent.

## Enabling it in production

The order matters: **API first, then the app**.

1. Set `NODE_ENV=production` explicitly (without `NODE_ENV` the API behaves as production for the log and requires the key) and generate the log signing key (once):
   ```bash
   npm run kt:keygen
   ```
   The command prints `KT_LOG_SIGNING_KEY=...` and the matching public key. Store the `KT_LOG_SIGNING_KEY` line in a secrets vault (password manager) in addition to the hosting environment: **losing this key forces everyone to trust a new one** (the app offers the "Confiar no novo registro" button, but it is a security event). The key is never written to logs. It must be exactly 32 bytes in base64url; any other value brings the API down at startup with the message `KT_LOG_SIGNING_KEY must be 32 random bytes encoded as base64url`. Outside `NODE_ENV=development` and `test` the variable is required, and a development key is never generated or written to the database; in development it is generated once and stored in the `transparency_meta` table.
2. Back up the database as usual. The log lives in the `transparency_leaves`, `transparency_nodes` and `transparency_meta` tables of the same database, so it is already part of the backup. **Restoring an old backup makes the log go back in time**, and clients will show the alert "O servidor está mostrando registros diferentes". Restore only in an emergency and let people know.
3. On the API host, set `KEY_TRANSPARENCY_ENABLED=true` and `KT_LOG_SIGNING_KEY=<value from step 1>`, and deploy. The `0029_key_transparency` migration creates the three tables (it only creates, changing nothing that exists). If for any reason the tables do not exist while the flag is on, the API logs the error and starts with transparency disabled instead of failing. Drizzle ignores migrations whose `when` is earlier than that of the last applied one: if another migration with index 0029 is merged before this one, regenerate this one with a later index and `when`. At startup the API appends the keys of all existing accounts to the log (idempotent, in batches) and also fixes any missing entry on its own when someone queries it. The log itself blocks nothing: if it fails, the API keeps working as before.
4. Confirm that the logs show the line `Key transparency: enabled`.
5. Deploy the app. It needs no variable: the server announces the log public key and the app pins it on first use. To pin the key in the build itself (stronger, it prevents the server from replacing it), set `VITE_KT_LOG_PUBLIC_KEY` to the public key printed in step 1.
6. Optional, recommended: set up the witness (below).

To turn it off again, just remove `KEY_TRANSPARENCY_ENABLED`. Clients go back to the previous behavior; the log stays stored in the tables.

## Optional witness

The witness publishes only the signed head (`{"v":1,"size":N,"root":"...","issuedAt":...,"signature":"..."}`: size, root hash, timestamp and signature; nothing else) to a place you control separately from the API. The app compares this head with the one it verified: the same size requires the same root; a witness further behind or ahead requires a consistency proof. If no witness is configured, everything keeps working with gossip between contacts and the audit of your own account.

### Target A: GitHub repository (recommended)

1. Create a repository of your own, for example `sparkchat-witness`, with GitHub Pages enabled (Settings, Pages, branch `main`, root folder). The exposed data is only hashes and a signature.
2. Create a fine-grained access token (Settings, Developer settings, Fine-grained tokens) restricted **to that repository**, with the "Contents: Read and write" permission and an expiration of at most 1 year. Note the renewal date.
3. On the API, set:
   ```env
   KT_WITNESS_GITHUB_REPOSITORY=your-username/sparkchat-witness
   KT_WITNESS_GITHUB_PATH=head.json
   KT_WITNESS_GITHUB_BRANCH=main
   KT_WITNESS_GITHUB_TOKEN=<token>
   KT_WITNESS_INTERVAL_SECONDS=300
   ```
   The API publishes the head when the log size changes (at most once per interval). The token is never logged. Since each publication becomes a commit, the repository history works as a second append-only log.
4. In the app build, set `VITE_KT_WITNESS_URL=https://your-username.github.io/sparkchat-witness/head.json`. The Content-Security-Policy only allows connections to that origin when the variable exists.
5. So that the API operator does not control the witness alone, keep the GitHub account protected with two-factor authentication and do not share the write token with anyone other than the API.

### Target B: webhook

Set `KT_WITNESS_WEBHOOK_URL` (https required, no redirects) and, optionally, `KT_WITNESS_WEBHOOK_TOKEN` (sent as `Authorization: Bearer`). The API sends a `POST` with the same JSON. It is up to you to serve that JSON at a public URL with open CORS (`Access-Control-Allow-Origin: *`) so the app can read it through `VITE_KT_WITNESS_URL`.

## What this protects against and what it does not

It protects against a server (or someone with database access) that hands a contact a key different from the one the account published without leaving a trace: every accepted key is in a signed log, the account itself is alerted to entries that are not its own, and diverging views of the log are detected through consistency, gossip and the witness.

It does not protect against: a server that lies consistently to an isolated person who never exchanges heads with anyone or uses the witness; compromise of the log signing key combined with that of the server; metadata (the position and version of each entry reveal the relative order of the records).

### Completeness of the own-account audit

The omission of an entry is not proven. The log is a plain Merkle tree ordered by time, not a map ordered by account: an inclusion proof shows that a leaf exists, never that it is the latest or that there are no others for the same account. A server can therefore hide an entry (the most recent one or any other) from someone auditing their own account, and the only guarantee of completeness would be an ordered map structure, which this version does not have.

Client-side mitigations. They make the attack harder, but **do not prove completeness**, and a server that controls a person's view can get around them:

- For each contact the app stores the highest accepted version and the leaf hash. A version lower than the one already accepted, or the same version with different keys, is rejected.
- The own-account audit stores the highest version and the keys it saw and sends them inside the encrypted gossip between contacts. The recipient raises an alert only when the same version shows up with keys different from the ones they accepted. The age of the audit and the sender's clock are not part of the comparison.
- The envelope is opened with the key the recipient has pinned for the sender. If that key is the fake one (the attack in question), the sender's real gossip does not open, and a server holding the fake key can forge a gossip "from the sender" with any content. That is why the exchange is only a hint. When messages from a contact whose key was accepted repeatedly fail to open (3 in an hour, at most one every 30 s), the app shows a rate-limited alert per contact, saying that the key held for them may not be the real one.
- The witness and head gossip detect diverging views of the whole log.

Future work for a real proof of completeness: a verifiable map (a sparse Merkle tree indexed by the hash of the user id) whose commitment goes inside the signed head, so that the latest version of each account and the absence of others are proven. This is not implemented.

### Server failures against the client

Server errors and silence on `kt:*` events are not treated as "log unavailable". While the app is connected, a key that could not be verified stays pending (not usable) and verification is retried; only a socket that is actually disconnected, on an account that has never used the log, lets the key through without proof. The whole verification has a 15 s ceiling: after that, keys not yet proven are rejected and an alert appears. When an event fails 4 times in a row with the socket connected, the app raises an alert, even if all the other events fail too.

The configuration announced by the server is valid per session: it is discarded on disconnect and on each new authentication, so a server that comes back without the feature (or without the tables) triggers the downgrade alert after the 5 s deadline, on accounts that have already used the log or whose build pins the key. With the key pinned in the build, the app also rejects new or changed contact keys.

A head older than the stored one raises no alert if it is a consistent prefix of the stored one, and never replaces a larger head; only a smaller head without consistency triggers the diverging logs alert.

It also does not prevent the first contact problem (trust on first use) if the server was already compromised when the app pinned the log key, except with `VITE_KT_LOG_PUBLIC_KEY`.
