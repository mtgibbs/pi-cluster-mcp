# Spec: Fix Immich stats client (port and v2 paths)

## 1. Why · [R]
`get_media_status` always returns `immich.statsError: "fetch failed"`. `src/clients/immich.ts` defaults `IMMICH_URL` to port 3001, but the immich-server Service listens on 2283 and no Deployment sets `IMMICH_URL`. Behind that, the client calls `/api/server-info/*`, which Immich v2 (cluster runs v2.7.5) answers with 404; the current routes are `/api/server/*`.

## 2. Outcomes · [R]
1. With `IMMICH_URL` unset, `getImmichStats()` requests exactly `http://immich-server.immich.svc.cluster.local:2283/api/server/statistics`, `.../api/server/storage` and `.../api/server/version`, once each, each with the `x-api-key` header.
2. Given Immich v2 response bodies, it returns an `ImmichStats` with `version` `"2.7.5"` and the photo, video and storage values from those bodies.
3. With `IMMICH_URL=http://example:9999` set before import, the same three paths are requested under `http://example:9999`.
4. A 404 from Immich still makes `getImmichStats()` throw.
5. Live, after release and rollout: `get_media_status` on mcp-media returns an `immich` object with no `statsError`, `version` `"2.7.5"`, numeric `library.photos` and `library.videos` (so `totalAssets` is not `NaN`), and non-empty strings for `storage.total`, `storage.used`, `storage.available`.

## 3. Entities · [E]
- `IMMICH_URL` (optional env, override), `IMMICH_API_KEY` (required env), header `x-api-key`.
- `getServerStats`, `getServerInfo`, `getServerVersion`, `getImmichStats`, type `ImmichStats` (all unchanged in name and shape).

## 4. Approach · [A]
Edit three path strings and the default port in `src/clients/immich.ts`. The client keeps reading `photos`, `videos`, `diskSize`, `diskUse`, `diskAvailable`, `diskUsagePercentage` and `major`/`minor`/`patch`. **Unverified assumption:** these names are taken from Immich's published API schema; the evidence only observed the v2 `/api/server/version` body (200). The v2 statistics and storage routes were probed unauthenticated (401), so their bodies were never seen, and no rename is known. The unit fixtures reuse these names, so they cannot detect a rename; only the live check in outcome 5 can. If that check shows missing photos/videos/storage values, the fix is to map the renamed field to the existing `ImmichStats` field in `src/clients/immich.ts`. Rejected: setting `IMMICH_URL` in `k8s/` (the default is wrong and the idea scopes the change to the client); adding a v1 fallback (not asked for).

## 5. Scope · [S]
In scope: `src/clients/immich.ts`; new `src/__tests__/immich.test.ts`.
Out of scope: tool code (`src/tools/media.ts`), `k8s/`, auth, `package.json`, configs, API key permissions.

## 6. Prior facts · [S]
`immichFetch` builds `${IMMICH_URL}/api${path}` with `x-api-key` and throws `Immich API error: <status> <statusText>` on non-OK. `IMMICH_URL` is read once at module import. `get_media_status` (`src/tools/media.ts`) catches the error and reports it as `statsError`.

## 7. Norms · [N]
Vitest, global `fetch` mocked; no network. Existing error handling kept.

## 8. Safeguards · [S]
Keep the `x-api-key` header and the `IMMICH_URL` override. No new dependencies. If live shows HTTP 401/403 from `/api/server/statistics`, that is a credential-permission problem: report it, do not work around it in code.

## 9. Tasks · [O]
See `tasks.txt`:
- T1 edit `src/clients/immich.ts`.
- T2 add `src/__tests__/immich.test.ts`.

## 10. Acceptance criteria (EARS) · [O]
- When `IMMICH_URL` is unset and `getImmichStats()` runs, the system shall request exactly the three `:2283/api/server/{statistics,storage,version}` URLs once each, each with `x-api-key`. (verify.sh `default`)
- When Immich v2 bodies (with the field names assumed in §4) are returned, the system shall return `{version:"2.7.5", storage:{total,used,available,usagePercentage}, library:{photos,videos,totalAssets}}` with the mocked values. This is a mapping check against the assumed names, not proof of the real v2 bodies. (verify.sh `default`, `override`)
- When the live `get_media_status` runs on mcp-media after rollout, the system shall return `immich` with no `statsError`, version `2.7.5`, numeric photos/videos and non-empty storage strings. (live only, not in verify.sh)
- Where `IMMICH_URL` is set before import, the system shall request the three paths under that base. (verify.sh `override`)
- If Immich answers 404, then the system shall throw an error mentioning 404. (verify.sh `404`)

## 11. Verification
The factory runs `npm ci`, lint, typecheck, the full `npm test` and build before `verify.sh`; it does not repeat them.
`verify.sh` runs the real `getImmichStats()` with global `fetch` mocked, in three separate processes (`default`: `IMMICH_URL` unset; `override`: `IMMICH_URL=http://example:9999`; `404`: all responses 404), `IMMICH_API_KEY=test-key`. Fixtures: statistics `photos 1234, videos 56`; storage `'916.2 GiB'`, `'321.5 GiB'`, `'594.7 GiB'`, `35.09`; version `2.7.5`. It compares the sorted requested URLs to the exact expected list (fails on today's tree: port 3001 and `/server-info`), the `x-api-key` values per request, and the whole `ImmichStats` object (`totalAssets` 1290). The 404 mode checks a throw whose message contains 404.
`verify.sh` also runs `npx vitest run src/__tests__/immich.test.ts`, which fails if the file is missing (vitest finds no test file) or any test in it fails; this is extra evidence, the behavioural checks above are the proof. The new test file `src/__tests__/immich.test.ts` has titles: "requests the v2 server URLs on port 2283 by default with x-api-key", "returns ImmichStats mapped from v2 response bodies", "honours IMMICH_URL override", "surfaces a 404 as an error".

## 12. Open questions
None.
