# Spec: required tool role and MCP_ROLES filter (role split step 1)

## 1. Why · [R]
One server exposes all 50 tools to every caller, so any holder of the full key holds every credential. `docs/design/role-split.md` (§2, §4 step 1) splits the tools into four roles. This step gives every tool a role and lets one server expose a chosen subset. Nothing else from the design (credentials per role, NAS removal, defects, new tools, deployments) is in this step.

## 2. Outcomes · [R]
1. Every tool has a `role` equal to its row in design §2: cluster-ops 15, network-debug 12, media 18, household 5 (total 50).
2. With `MCP_ROLES` unset or empty, the tool list for `full` scope is the current 50 tools, unchanged.
3. `MCP_ROLES=media` + `readonly` scope lists exactly the 10 media tools whose `readOnly` is true.
4. With `MCP_ROLES=media`, calling `restart_deployment` returns `UNKNOWN_TOOL`, identical in shape to a nonexistent tool.
5. `MCP_ROLES=bogus` (or any list containing an unknown name) makes the server refuse to start with an error naming `MCP_ROLES` and the bad name.
6. `MCP_ROLES=media,household` lists the union (23 tools).
7. A new tool without `role` (or with a role outside the four) fails `tsc`.
8. `MCP_ROLES` is in the README env table; CLAUDE.md tool tables show each tool's role.

## 3. Entities · [E]
- `type Role = 'cluster-ops' | 'network-debug' | 'media' | 'household'` and `export const ROLES: readonly Role[]` (all four) in `src/tools/index.ts`.
- `Tool.role: Role` (required, next to `readOnly`).
- `parseRoles(raw: string | undefined): Role[]` in `src/tools/index.ts`: unset/blank → all `ROLES`; otherwise split on `,`, trim each name; any name not exactly in `ROLES` (case-sensitive; an empty entry such as `media,,household` counts as unknown) → throw `Error` whose message contains `MCP_ROLES` and the offending name.
- `toolsForScope(scope, roles: readonly Role[] = ROLES)` and `handleToolCall(name, args, scope = 'full', roles: readonly Role[] = ROLES)`.
- `createServer(scope = 'full', roles = parseRoles(process.env.MCP_ROLES))` in `src/server.ts` (env read, and validated, on each call).
- Env var `MCP_ROLES`.

## 4. Approach · [A]
Add `role` to each tool object literal. A tool is visible/callable iff `roles.includes(tool.role)` AND (scope is `full` OR `tool.readOnly`). In `handleToolCall` the existing "not found / readonly write" branch also covers "role not active", so the same `UNKNOWN_TOOL` JSON is returned. `createServer` passes the roles through. `main()` in `index.ts` calls `parseRoles(process.env.MCP_ROLES)` first, so a bad value exits non-zero (existing `main().catch` prints it and exits 1) before any transport starts. Defaults keep every existing caller and `readonly-scope.test.ts` unchanged.
Rejected: reading the env in a module-level constant (untestable per case); a per-role tool-array refactor (restructures registration); runtime-only role check without a type (a new tool could land roleless).

## 5. Scope · [S]
In: `src/tools/index.ts`, the 19 `src/tools/*.ts` modules (add `role` only), `src/server.ts`, `src/index.ts`, `src/__tests__/roles.test.ts`, `README.md`, `CLAUDE.md`.
Out: credentials/env checks per role, removing `touch_nas_path`/NAS, fixing tool defects, new tools, k8s manifests, renaming or changing any tool behaviour, `package.json`, CI, `readonly-scope.test.ts`.

## 6. Prior facts · [S]
`src/tools/index.ts` concatenates 19 module arrays into `tools`; `toolsForScope` filters only on `readOnly`; `handleToolCall` returns `UNKNOWN_TOOL` for a missing tool or a write tool under `readonly`. `src/server.ts` `createServer(scope)` uses both. `src/index.ts` `main()` starts stdio or http. CLAUDE.md has a read-only table and an Action table; README has an env table.

## 7. Norms · [N]
TypeScript style as in the repo, `.js` import suffixes, vitest tests in `src/__tests__/`. Required-field comment style like `readOnly`.

## 8. Safeguards · [S]
- An out-of-role tool must be indistinguishable from a nonexistent one (same JSON, and absent from the list).
- Fail closed: an unknown role never means "all roles" or "ignored".
- No tool is renamed, removed, or has its `readOnly`/handler/schema changed.
- The read-only scope still never exposes a write tool, with or without `MCP_ROLES`.

## 9. Tasks · [O]
See `tasks.txt` (T1–T4).

## 10. Acceptance criteria (EARS) · [O]
- A1: The system shall give each tool the role listed for it in design §2 (exact name sets per role).
- A2: When `MCP_ROLES` is unset or empty, `full` scope shall list the same 50 tool names as before.
- A3: When `MCP_ROLES=media` and scope is `readonly`, the system shall list exactly the 10 read-only media tools.
- A4: When `MCP_ROLES=media` and `restart_deployment` is called (full scope), the system shall return `{error:true,code:'UNKNOWN_TOOL',message:'Unknown tool: restart_deployment'}`.
- A5: If `MCP_ROLES` contains an unknown name, then `createServer` shall throw and `src/index.ts` shall exit non-zero with a message naming `MCP_ROLES` and the name.
- A6: When `MCP_ROLES=media,household`, `full` scope shall list those 23 tools.
- A7: If a `Tool` literal omits `role` or uses an unknown role, then `tsc` shall report an error.
- A8: README shall document `MCP_ROLES`; every CLAUDE.md Tools Reference table row for a registered tool shall have a cell that is exactly its role name (a `Role` column; backticks allowed) and no other role name.

## 11. Verification
The factory has already run `npm ci`, lint, typecheck, the full `npm test` (including `readonly-scope.test.ts`) and build before `verify.sh`; `verify.sh` does not repeat them. It runs the code:
- Imports `tools` and compares `{role → sorted names}` to the §2 table (exact JSON equality) — fails today (no `role`).
- Starts `createServer` over an in-memory MCP client/server pair and compares exact sorted `tools/list` names: unset → 50 names (the §2 union); `MCP_ROLES=media`+`readonly` → the 10 names; `media,household` full → 23 names; `cluster-ops` readonly vs full-scope sanity (full: 15 names; readonly: 15 minus the 4 writes = 11); blank `MCP_ROLES=" "` → 50.
- Calls `restart_deployment` under `MCP_ROLES=media` and compares the whole text to the exact UNKNOWN_TOOL JSON, and compares it to the text for a nonexistent tool with the name swapped.
- Calls `restart_deployment` with `readonly` + `MCP_ROLES=cluster-ops` → UNKNOWN_TOOL (scope composes).
- `MCP_ROLES=bogus` and `media,bogus`: `createServer` throws with message containing `MCP_ROLES` and the bad name; and `MCP_ROLES=bogus npx tsx src/index.ts` exits 1 with that text on stderr.
- Type check of a scratch file outside the repo: a `Tool` without `role` and `Tool['role'] = 'bogus'` must each be an error (`@ts-expect-error` must be used).
- README row for `MCP_ROLES` (grep: doc deliverable); each CLAUDE.md table row whose first cell is a registered tool name contains that tool's role.
- Runs `npx vitest run src/__tests__/roles.test.ts` as extra evidence.
Each check fails on today's tree (no `role`, no filter, no env handling).
New test file `src/__tests__/roles.test.ts`, tests titled: `pins every tool to its role from the design table`, `lists all 50 tools when MCP_ROLES is unset`, `lists only read-only media tools for MCP_ROLES=media with the readonly scope`, `answers UNKNOWN_TOOL for restart_deployment when MCP_ROLES=media`, `refuses an unknown role in MCP_ROLES`, `lists the union for MCP_ROLES=media,household`.

## 12. Open questions
None.
