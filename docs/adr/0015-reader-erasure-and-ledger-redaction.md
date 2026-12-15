# ADR-0015: Reader erasure and bounded Event Ledger redaction

## Status

Accepted for the local/sandbox implementation in tickets #352/#353 and revised
by #356 for the narrow Administrator Audit projection. Production is explicitly
blocked. This decision does not authorize backup mutation, remote data repair,
or erasure of an Administrator or another Reader.

## Context

An approved Reader deletion request currently suspends access but retains the
Reader. The first erasure slice must support only a Reader with no owned object
and no pending photo cleanup. Account Photos are stored in R2 under random
keys; their keys do not encode a Reader ID and their objects have no owner
metadata. D1 therefore cannot alone prove that an unreferenced object is not
owned by the Reader.

The Event Ledger is append-only by design, but retaining its Reader subject or
actor identifiers and arbitrary metadata after erasure would contradict the
approved data-erasure decision (#334). This is a narrow exception, not a general
ledger edit capability.

## Decision

### Scope and fail-closed object proof

- Erase only Reader identities, only in local/sandbox profiles, after an
  authorized Administrator confirms against the current deletion-request
  revision. The Worker must reject production regardless of UI visibility.
- Before inspecting R2, acquire the existing Reader photo fence with an
  insert-only claim. Never replace or take over an existing lock row, including
  an expired one: a prior R2 put/delete may still be in flight after its lease
  expires. Retain the fence through the D1 commit and release it only after a
  failed preflight; successful erasure removes it with the Reader. Uploads use
  the same insert-only acquisition rule and retain their heartbeat.
- A missing/unavailable R2 binding, a failed or incomplete R2 listing, a
  Reader-owned `user_photo` row in any state, any `user_photo_cleanup` row for
  the Reader, a non-null photo reference, or an R2 `account-photos/` key with no
  corresponding D1 photo/cleanup row blocks the operation without deleting the
  Reader or any object.
- Narrow exception (#411): in `sandbox` only, a missing R2 binding may proceed
  when a successful inventory of _all_ D1 photo and cleanup rows is empty and
  the Reader image reference is null. Revalidate the inventory predicates in
  the guarded D1 commit. Missing binding is not evidence that the environment
  has never used R2: operators must reconcile/drain any historical photo bucket
  before removing its binding. `local` without R2 remains blocked. With R2
  configured, retain complete R2/D1 reconciliation. Production remains
  prohibited.
- Before proceeding, enumerate all pages of the R2 `account-photos/` prefix and
  reconcile every returned key against `user_photo.object_key` and
  `user_photo_cleanup.object_key`. A complete inventory must show no mapped
  Reader-owned object and no unowned key. Unknown inventory state is not proof
  of absence. This slice never deletes an R2 object.
- The operation is synchronous and all-or-nothing in D1; there is no persisted
  approval claim or partial-erasure state before commit. One explicit
  confirmation handles a pending request (approve and erase) or a previously
  approved request (erase). No historical request is executed retroactively or
  automatically. Rejection remains unchanged. A failed attempt leaves the
  request and revision unchanged, so the Administrator can retry the same
  confirmation without another approval step. Identity reservations remain
  held until the successful D1 commit removes the Reader.
- The commit removes the Reader-owned D1 rows and references, redacts the
  matching ledger rows, and records a detached minimal completion receipt
  atomically. UI success is returned only after this commit. An error or
  concurrency loss must not release email/Google-sub identity claims.

### D1 inventory and ownership boundary

| Data / references                                                                                           | Ownership and treatment                                                                                                                                                                                                                                                       |
| ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `user`                                                                                                      | Reader identity and account/profile fields (`email`, name, `image`, first/last name, birth date, phone, ban fields); delete only the exact Reader ID.                                                                                                                         |
| `account`, `session`, `verification`, `email_verification_token`                                            | Better Auth credentials/provider IDs and tokens, live Reader sessions, and Reader verification material. FK children cascade where declared; email-keyed guards are removed by the exact Reader canonical email only. `admin_*` tables are out of scope.                      |
| `reader_access_state`, `reader_message_workflow`, `reader_email_change_workflow`, `reader_deletion_request` | Reader-owned access/revision, message scheduling, email-change/reservation context, and deletion notes. FK-owned rows cascade with the exact Reader; workflow reservations are separately removed.                                                                            |
| `user_photo`, `user_photo_lock`, `user_photo_cleanup` and R2 prefix `account-photos/`                       | D1 photo/lock rows have Reader FKs; cleanup rows do not. Any Reader-owned row or unprovable R2 object blocks this no-object slice. The lock is a concurrency fence; no R2 object is removed here.                                                                             |
| `reader_google_link_attempt`                                                                                | Contains Reader and session IDs but has no FK; delete rows matching the Reader ID or its exact session IDs. `reader_google_login_attempt` has no resolved Reader owner and stores only short-lived nonce/browser digests, so it is not attributed to or deleted for a Reader. |
| `identity_reservation`                                                                                      | Polymorphic `subject_id`/`workflow_id` references, no FK; remove only Reader-realm reservations for this Reader and workflows being erased, including email and Google-sub reservations. Do not touch Administrator reservations.                                             |
| `identity_event`                                                                                            | No FKs; `actor_id`, `subject_id`, request correlation and free-form metadata can identify/link a Reader. Redact only matching Reader actor/subject rows as specified below.                                                                                                   |
| `admin_idempotency_record`                                                                                  | No FK; `target_id` may be a Reader, request, account or workflow ID and `response_body` may contain Reader fields. Remove Reader-targeted records in the same successful transaction.                                                                                         |
| `reader_erasure_receipt`                                                                                    | Detached evidence only: Administrator ID, opaque operation ID, completion time/result, and digests of the idempotency key/command. It stores no Reader/request ID or Reader personal data and is inserted in the erasure transaction.                                         |
| Other tables                                                                                                | Administrator users, accounts, sessions, invitations, settings, keys, bootstrap state, unrelated idempotency records and unrelated Readers are not owned by the target and must remain untouched. No other Reader-owned domain tables exist in the current schema.            |

No analytics store is owned by this service. Logs and backups are not mutated
by this ticket; production retention must be decided before production can be
enabled.

### Event Ledger exception

The ledger remains append-only except for the following single authorized
operation, executed in the same D1 commit as erasure:

- Select rows where `actor_realm = 'reader' AND actor_id = target Reader ID` or
  `subject_realm = 'reader' AND subject_id = target Reader ID`.
- Preserve the immutable event ID, version, type, occurrence time and result;
  preserve an Administrator actor when it is not the target Reader.
- Replace a target Reader `actor_id` with the non-personal redaction sentinel,
  clear the Reader subject realm/ID, set metadata to NULL, and remove the
  request correlation from the affected row. Do not redact rows for other
  Readers or Administrators.
- Append one new erasure-completed event whose actor is the executing
  Administrator, subject is redacted, and metadata contains only the opaque
  receipt reference. The event itself contains no Reader ID; #356 stores its
  permitted Audit-only ID association separately from the Event Ledger.

This exception exists only to remove identifying material while retaining
non-identifying event history and the minimum completion evidence. #356 revises
the former no-linkability rule narrowly: retain the original internal Reader ID
solely as an Audit Admin correlation key for the redacted lifecycle rows and
completion event. Do not retain email, Google subject, request correlation,
notes, or identifying metadata for this projection. This retention is not
anonymization. Existing rows already redacted before #356 remain without an ID;
do not infer, restore, or backfill one. A newly registered Reader, including one
with the same email or Google identity, receives a different ID and never
inherits the deleted Reader's audit history. Audit access and event scope remain
unchanged; deleted Readers have no detail link. This does not authorize changing
event meaning, timestamps or unrelated rows.

The original ID may be exposed only to Administrators already authorized for
Audit, as an exact filter and a deleted-account grouping label. The projection
must distinguish the deleted account from an active Reader and must never
interpret the internal redaction sentinel as a Request ID.

### Concurrency and failure risks

- An active deletion request is the effective suspension fence; the stored
  pre-request access state remains unchanged for an eventual rejection/cancel.
- Photo upload/removal/reconciliation can race with erasure. Keep the Reader
  suspended, acquire the fence insert-only before any R2 listing, never steal
  even an expired lock, and retain ownership through commit. Immediately before
  commit revalidate the exact unexpired token, deletion-request state/revision,
  Reader suspension, image reference, photo rows and cleanup rows. If the fence
  is unavailable/lost, abort and leave the operation retryable. A conditional
  D1 batch must gate every mutation on the same valid token and all preconditions;
  a zero-row result alone does not roll back earlier statements in a D1 batch.
- A concurrent reject/cancel or second erasure can race with confirmation.
  Conditional state/revision updates and the shared photo fence decide one
  winner; stale requests fail without partial erasure.
- R2 listing can fail, be truncated or observe unexpected keys. Treat all such
  cases as blocked; never interpret an exception or missing binding as an empty
  bucket. A discovered object is not deleted by this slice.
- Every statement in the D1 batch is guarded by a single conditional claim
  whose first statement must succeed; because D1 batch does not roll back merely
  for a zero-row statement, later statements must be structurally unable to
  mutate unless that claim token is present. SQL errors roll back the batch.
  Commit failure leaves the Reader, reservations and request/revision intact.
  The same commit redacts identifying ledger fields/correlations and stores only
  detached minimum evidence; success is reported only after commit.
- D1 does not mutate backups or external log systems. This is an explicit
  local/sandbox retention boundary, not a claim of universal or retroactive
  erasure.

## Consequences

- A Reader with any photo/cleanup activity cannot be erased by this first
  implementation, even if a best-effort deletion might appear possible. The
  #411 no-storage exception applies only to sandbox with verified empty D1
  inventory; operators must first reconcile/drain historical bucket contents.
- A failed proof or mutation leaves the request/revision intact and is safely
  retryable with the same confirmation; it never produces a success response.
  Identity reuse is possible only after the successful D1 commit releases its
  reservations.
- The exception and the ownership map must be revisited whenever a new
  Reader-owned table, external object type, or identity reference is added.
- The ID retained for Audit is the only Reader identifier permitted after
  erasure. It exists only to correlate redacted Audit events and is not identity
  restoration or a link to a subsequently created account.

## References

- Decisions #334 and #335; specification #352; implementation tickets #353
  and #356.
- ADR-0003 (object storage separation), ADR-0004 (D1), ADR-0007 (contracts),
  ADR-0011 (Worker/D1 test seam), ADR-0014 (Reader/Administrator isolation).
