# Member Merge Design

## Intent

Let any authenticated room member merge two member profiles that represent the same person. This fixes duplicate profiles without losing expenses or their activity history.

## User Flow

1. Open **Fondi membri** from the room menu.
2. Select the profile to remove and the profile to keep.
3. Review the selected names and the effects of the merge.
4. Enter `coniglio` and confirm.

The confirmation word is fixed for now. It reduces accidental actions. It is not an authentication factor or protection from another authorized room member.

## Behavior

- The authenticated member can merge any two distinct members in the current room.
- The server rejects identical, missing, or cross-room member IDs.
- The server validates the confirmation word after trimming and lowercasing the input.
- The merge updates all expense references, including soft-deleted expenses: payer, creator, and split participant.
- Split rows for the same expense are consolidated under the kept member.
- The allocation is recalculated with the expense's existing split mode:
  - `equal`: count the merged identity once and recalculate all participant amounts.
  - `exact`: sum the explicit values for both profiles and keep that amount under the kept member.
  - `shares` and `percent`: sum the profiles' weights, then recalculate allocations.
- Every split continues to sum exactly to the expense total in minor currency units.
- A transfer between the two profiles becomes a self-transfer. Soft-delete it so it no longer affects balances, while retaining the historical record.
- Update `activity.member_id` references to the kept member. Preserve old event payloads as historical snapshots.
- Add an activity entry that identifies the merged and kept profiles and counts removed self-transfers.
- Delete the merged member after its references are updated. Existing foreign-key cascades revoke its member tokens and remove its keyring link. The UI warns that devices using the removed profile will need to rejoin or relink.
- The operation must commit all database changes together. A failed operation must not leave partial changes.
- Add no roles, profile aliases, or new database tables.

## Scope

### In scope

- A room-menu flow to select the source and kept member.
- A required `coniglio` confirmation input.
- A room-authenticated API endpoint that enforces same-room membership.
- Reassigning expense and activity foreign keys, recalculating splits, archiving self-transfers, deleting the source profile, and recording the merge.
- Italian and English UI and activity copy.
- Unit tests for split consolidation and worker integration tests against local D1.
- Run the local D1 Worker integration tests in GitHub Actions without Cloudflare credentials.

### Out of scope

- Configurable or per-room confirmation words.
- User roles or an owner/admin model.
- Undoing a merge.
- Reassigning the removed profile's device tokens or keyring membership to the kept profile.
- Recalculating historical expenses that do not reference both profiles.

## Constraints

- Use the existing React, Hono, D1, Zod, and Vitest stack.
- Keep monetary amounts as integer minor units and use the existing split allocation rules.
- Use prepared SQL statements and the existing D1 migrations workflow.
- Preserve the current SplitSplash interface language and its phone-first room-menu patterns.

## Technical Alternatives

| Approach | Decision |
|---|---|
| Rewrite references in D1 and delete the source in one batch | Selected. It follows existing foreign keys and can commit dependent writes atomically. |
| Keep a merged-member alias and resolve it on every read/write | Rejected. It adds a permanent mapping model and requires canonicalization throughout expense, balance, and keyring flows. |
| Hide the source profile without rewriting references | Rejected. Existing foreign keys still refer to the profile, and balances can still count it. |
| Delete the source without remapping | Rejected. Existing expense and activity foreign keys depend on the source profile. |

The selected approach uses D1 `batch()` for atomic multi-statement writes, as documented at https://developers.cloudflare.com/d1/worker-api/d1-database/. For D1 integration tests, the project can use Cloudflare's local Workers Vitest integration, which supports D1 bindings and migrations: https://developers.cloudflare.com/workers/testing/vitest-integration/ and https://developers.cloudflare.com/workers/testing/vitest-integration/configuration/.

An accounting-ledger analogy supports preserving deleted self-transfers and activity snapshots: reclassify the participant identity, then mark the invalid transfer as removed instead of erasing the historical record.

## Acceptance Criteria

- A valid member can merge two other profiles in their room after entering `coniglio`.
- A wrong confirmation word, identical IDs, unknown members, and members from different rooms are rejected without data changes.
- The source no longer appears as a room member after a successful merge.
- All source expense references resolve to the kept member, including references in soft-deleted expenses.
- Consolidated split participants are unique and allocations sum exactly to each expense amount.
- Equal allocations are recalculated with the merged person counted once.
- Exact values are summed; share and percent weights are summed before allocation.
- Transfers between the two profiles no longer affect active expenses or balances and remain in history as deleted.
- Activity history shows the merge, retains earlier event payloads, and resolves prior member references to the kept profile.
- The source profile's tokens and keyring link are removed, and the UI warns about this before confirmation.
- Italian and English strings cover the flow, confirmation, errors, and merge activity.
- API writes are atomic and leave no partial merge after a database failure.

## Observability

- Record one `member_merged` activity with source and kept profile names and the number of self-transfers archived.
- Emit a structured Worker log for success or failure. Do not log the confirmation input or bearer token.
- Return explicit error codes for invalid input, unauthorized requests, unknown members, and merge database failures (`merge_failed`).
- Catch only the D1 merge batch failure, log it without secrets, and return `merge_failed`; let unrelated errors reach the existing Worker error handler.

## Security and Privacy

- Require the existing room bearer token and derive the room scope from it.
- Validate both member IDs against the authenticated room.
- Treat `coniglio` only as an accidental-action confirmation. Do not describe it as a secret or security boundary.
- Never include tokens, absolute local paths, or secrets in source or logs.

## Approved Product Decisions

- User-approved: any room member may merge profiles.
- User-approved: the confirmation word is `coniglio` for this first version.
- User-approved: merged profiles represent one person, and affected splits are recalculated.
- User-approved: transfers between the merged profiles do not make sense and must stop affecting balances.
- Implementation call: preserve explicit exact amounts by summing them for the kept member. Sum share/percent weights before recalculating.
- Implementation call: revoke tokens and keyring links for the removed profile rather than transferring them.
