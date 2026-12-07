# Member Merge Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:executing-plans` in a new session on the existing checkout branch. Work in place without a worktree. Use the medium activity tier (`claude-sonnet-5.5` in Copilot).

**Goal:** Add a room-menu action that merges duplicate member profiles, recalculates affected expense splits, and removes self-transfers.

**Architecture:** The API validates both profiles against the authenticated room, then updates expense and activity references and deletes the source profile in one D1 batch. Shared split logic consolidates duplicate entries before recalculating; the room menu asks for the fixed confirmation word `coniglio`.

**Tech Stack:** React, TypeScript, Hono, Zod, Cloudflare D1, Vitest, `@cloudflare/vitest-plugin`.

**Spec:** `docs/superpowers/specs/2026-12-07-member-merge-design.md`

## Global Constraints

- Any authenticated member may merge two distinct profiles from the same room.
- Require the fixed confirmation word `coniglio`; treat it only as an accidental-action confirmation.
- Preserve historical expense totals in integer minor units and keep every split total exact.
- Recalculate `equal`, `exact`, `shares`, and `percent` splits after consolidating duplicate member references.
- Soft-delete transfers between the merged profiles and preserve their history.
- Revoke the source profile's member tokens and keyring links when it is deleted.
- Use prepared SQL statements and D1 `batch()` for atomic writes.
- Keep the existing phone-first SplitSplash room-menu patterns and Italian/English support.
- Do not add a member role, alias model, or database table.

## Review Focus

- Equal split contains both profiles: one person remains and the remainder is distributed exactly; test the unique-member split and cent reconciliation in Task 1.
- Exact split contains both profiles: their explicit amounts combine without changing the expense total; test exact allocations in Task 1.
- Share or percent split contains both profiles: sum their weights and recompute allocations; test both modes in Task 1.
- The source and target form a transfer: archive it and remove it from balances; test the route and balances in Task 2.
- Invalid confirmation, same profile, unknown profile, or cross-room profile: reject without changing records; test each case in Task 2.

---

### Task 1: Consolidating split participants

**Files:**
- Modify: `shared/split.ts`
- Test: `shared/core.test.ts`

**Interfaces:**
- Produces: `mergeSplitEntries(mode: SplitMode, entries: SplitEntry[], sourceMemberId: string, targetMemberId: string): SplitEntry[]`
- The helper preserves participant order, keeps the target's position when both profiles are present, and combines values according to the spec.

- [x] **Step 1: Write failing tests** in `shared/core.test.ts` for:
  - `equal` mode: merge duplicate IDs into one entry with value `1`, then allocate the total across unique members.
  - `exact` mode: sum the two explicit amounts under the target ID.
  - `shares` and `percent`: sum the duplicate weights under the target ID.
  - Tie handling: preserve the target's input order so largest-remainder allocations stay deterministic.
  - Reconciliation: every allocation sums to the original total.

- [x] **Step 2: Run the focused tests**

Run: `npm test -- shared/core.test.ts`
Expected: FAIL because `mergeSplitEntries` is not implemented.

- [x] **Step 3: Implement `mergeSplitEntries`** in `shared/split.ts`, then pass its result to the existing `splitExpense` allocator. Do not mutate the input array.

- [x] **Step 4: Run the focused tests**

Run: `npm test -- shared/core.test.ts`
Expected: PASS, including the existing allocation tests.

**Remediation:** If Vitest is missing, confirm `.protocolloCerniera` is absent, run `npm ci` once, and rerun the focused test; stop if installation fails.

---

### Task 2: Adding the authenticated merge API

**Files:**
- Create: `worker/memberMerge.ts`
- Create: `integration/vitest.config.ts`
- Create: `integration/setup.ts`
- Create: `integration/memberMerge.test.ts`
- Modify: `.github/workflows/deploy.yml`
- Modify: `worker/index.ts`
- Modify: `shared/schemas.ts`
- Modify: `shared/types.ts`
- Modify: `package.json`
- Modify: `package-lock.json`

**Interfaces:**
- Consumes: `mergeSplitEntries(...)` from Task 1.
- Produces: `POST /api/room/members/merge`, accepting `{ sourceMemberId, targetMemberId, confirmation }`.
- Success response: `{ archivedTransfers: number }`.
- Error codes: `invalid_input`, `invalid_merge_confirmation`, `member_not_found`, `same_member`, `merge_failed`.

- [x] **Step 1: Add failing Worker integration tests** in `integration/memberMerge.test.ts` for:
  - A valid authenticated merge updates `paid_by`, `created_by`, split members, and `activity.member_id`, then removes the source.
  - A source profile in an expense's split is consolidated and recalculated for each split mode.
  - A transfer between the source and target is soft-deleted and excluded from active expenses and balances.
  - Wrong confirmation, identical IDs, unknown IDs, and cross-room IDs reject without changing any records.
  - Source member tokens and keyring links are removed by the existing foreign-key cascades.
  - A database failure returns `merge_failed` and leaves all merge records unchanged.

- [x] **Step 2: Configure local D1 integration tests** with `@cloudflare/vitest-plugin` and Vitest 5. Configure Miniflare directly in `integration/vitest.config.ts` with the Worker entrypoint, compatibility settings, an in-memory D1 binding, and a synthetic `PEPPER`; do not load Wrangler config or `.dev.vars`. Keep `npm test` for current unit tests and add `npm run test:integration` in `package.json`.

- [x] **Step 3: Run the new integration tests**

Run: `vitest run --config integration/vitest.config.ts`
Expected: FAIL because the API route and merge service are not implemented.

- [x] **Step 4: Implement `mergeMembers`** in `worker/memberMerge.ts`. Use prepared SQL statements. Reassign references for active and soft-deleted expenses, consolidate split rows with Task 1, archive self-transfers, update `activity.member_id`, record `member_merged`, and delete the source in one `DB.batch()` call.

- [x] **Step 5: Add the Zod input schema, activity type, and Hono route** in `shared/schemas.ts`, `shared/types.ts`, and `worker/index.ts`. Derive `roomId` from the existing bearer-token middleware. Require two different members in that room, normalize the confirmation input by trimming and lowercasing it, and compare it with `coniglio`. Catch only D1 batch failures, log them without secrets, and return `merge_failed`.

- [x] **Step 6: Run the Worker integration tests**

Run: `vitest run --config integration/vitest.config.ts`
Expected: PASS for success, validation, split-mode, self-transfer, and rollback cases.

- [x] **Step 7: Add the integration test command** to `.github/workflows/deploy.yml` after `npm test`. Keep the job credential-free and run the local D1 suite before the build.

**Remediation:** If Miniflare cannot load local D1, correct its test-only config and migration path once; stop if it still requires a remote binding or a production secret.

---

### Task 3: Exposing the merge flow in the room menu

**Files:**
- Modify: `src/lib/api.ts`
- Modify: `src/pages/Room.tsx`
- Modify: `src/pages/tabs.tsx`
- Modify: `src/i18n.ts`
- Create or modify: `DECISIONS.md`

**Interfaces:**
- Consumes: `POST /api/room/members/merge` from Task 2.
- Activity payload: `{ sourceName, targetName, archivedTransfers }`.
- Activity type: `member_merged`.

- [x] **Step 1: Add Italian and English copy** for the menu item, source/target selectors, `coniglio` confirmation, irreversible-action warning, device/keyring warning, validation errors, and `member_merged` activity.

- [x] **Step 2: Add the typed API call** in `src/lib/api.ts` and render the new activity type in `src/pages/tabs.tsx`.

- [x] **Step 3: Add the room-menu flow** in `src/pages/Room.tsx` using the existing `Sheet`, form controls, loading, and error patterns. Show the source and kept profiles before confirmation. On success, invalidate room, activity, and expense queries.

- [x] **Step 4: Record the design decisions** in `DECISIONS.md`: use an in-place D1 merge instead of aliases; treat `coniglio` as confirmation, not authentication; revoke source tokens and keyring links.

- [x] **Step 5: Run all tests and the production build**

Run: `npm test && npm run test:integration && npm run build`
Expected: all unit and Worker integration tests pass; TypeScript and Vite build pass.

- [x] **Step 6: Review the final diff** for Italian/English parity, accessible labels, no secrets, and no unrelated edits.

**Remediation:** If the new form does not fit the room menu on mobile, adjust only its existing Sheet layout and repeat the build once; stop if the approved flow needs different product behavior.

---

## Observability

- Task 1 records the exact allocation outcomes in unit test assertions.
- Task 2 writes one `member_merged` activity event and returns the count of archived self-transfers. It logs merge success or failure without logging `coniglio` or bearer tokens.
- Task 3 displays loading and API errors and refreshes room, activity, and expense queries after success.
- The Worker error handler continues to log unexpected exceptions with `console.error`.

## Condizioni di stop

- A case is not covered by this plan.
- A D1 foreign-key failure would require changing the approved data-retention behavior.
- The local integration test would need production credentials or a remote Cloudflare binding.
- A test still fails after the task's listed remediation.
- The fixed word is treated as an authorization secret rather than an accidental-action confirmation.

## Gate pesce rosso

Both reviewers returned GO. The two Major recommendations from the first review were addressed and rechecked: the plan now specifies `merge_failed` for D1 batch failures and explicitly extends `ActivityType`.

Open findings: none.

**Verdetto:** GO
