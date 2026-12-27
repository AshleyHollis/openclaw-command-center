# Offline intake conformance findings (#632)

This is a test of the existing owner, not a new production source type.
The synthetic adapter carries provider, account, collection, scoped read
description, original ID, revision, actor, time and precision, thread or
selected message lineage, attachment availability and coverage. Only the
scoped identity digest, kind and revision identify the SQLite account.
A label does not grant a read; each real adapter must reauthorize its
specific source and separately authorize each destination at publication.

The SQLite test exercises identical message IDs in different accounts,
reopen after accepted plan, retry with unchanged plans, unresolved decision,
missing siblings and explicit no-action. It does not prove durability before
extraction: the existing plan contains an accepted extraction. Do not call
a pending producer run an admitted, independently replayable source item.

The export adapter deliberately hits the existing chat guard. A native
accepted chat requires a live authenticated command frame, exact accepted
plan and current Session authority. A selected export has none of these.
Do not make one up, treat it as mail or use a private journal write.
Before any real effect, resolve the imported evidence locator and authority
boundary (#273) and a closed admission command with restart-safe outcomes
before extraction (#274). Both are deferred. Keep external writes, scheduled
reads and the paired pilot on hold until explicitly resolved. No new store,
grant, source cleanup or cross-instance transfer follows from these tests.

## Fictional adapter evidence

Run `node --test --test-concurrency=1 test/ingestion-{source,corpus,conformance}.test.mjs`
in Bash with the pinned development dependencies. The test helper consumes only
generated records, not a real archive. It separates the hash of the supplied
conversation JSON bytes from a revision over the same parsed row with sorted
object keys (including alternate branches; array order matters). Neither is
a whole-archive digest. The scoped identity excludes the title, revision and
grant description. An attachment digest covers only the supplied fictional
file contents and is not proof of durable retention.

Both 25-record snapshots have three structural gaps: a missing parent, an
unavailable file and malformed message parts. The ambiguous date and unsupported
price are separate evidence holds, not structural failures. A selected assistant
reply is not proof of a user decision. No extraction or answer verification
is claimed. A plan without extraction is rejected and remains absent after
SQLite reopen. This is a negative check, not successful pre-extraction recovery.

## Offline conversation mapping (#613)

Run `node --test test/chatgpt-conversation.test.mjs test/ingestion-source.test.mjs`
with the pinned development dependencies. The mapper takes a named account,
one bounded UTF-8 conversation record (up to 512 KiB) and an optional in-memory
map of verified file hashes. The fictional harness supplies those inputs.
This is not an archive reader, permission grant or native Session import.

Duplicate decoded JSON keys and non-finite numbers are rejected before
revision hashing. Preserve the original timestamp, but report unknown
precision for impossible dates, invalid clock times and missing offsets.

The raw hash covers the exact supplied record, including whitespace. The
revision uses the existing occurrence payload digest, including the title,
attachment references and unselected messages. It does not hash the contents
of external files. A rename changes the revision, not the scoped source ID.
The transcript helper supplies message entries; the Discord occurrence ID
and imported-user format would misidentify this source and are not used.

The selected path is ordered by parent links, never by JSON object order,
timestamps or title. Message inventory is sorted by node ID. Preserve node,
message and original part index when citing a revision. Null placeholders
are not authored messages. Unselected branches remain evidence, not a
decision. Unknown roles and dates stay unknown. Incomplete input, unsupported
parts or an ambiguous selection require review. Even complete text is
untrusted and cannot trigger an action. Do not log or persist the returned
message content. Only the fictional corpus has been exercised; the reader
and this projection have not been connected to private data or destinations.

## Interrupted fictional inventory (#632)

Run `node --test test/ingestion-inventory.test.mjs` on the pinned development
dependencies. Each generated document describes one inventory entry using
scoped identity, revision, the supplied conversation record hash when present
and attachment evidence. It contains no transcript or mailbox body. Its time
is the inventory cut, not a claim about when the original was written.

The test interrupts a child after 29 informational observations (25 exports,
three mailbox items and one second-account control). SQLite must recover the
exact set, reject a substituted attachment and deduplicate unchanged entries.
The second snapshot adds a revision and a new entry without erasing history.

After restart, the test independently selects one fictional conversation by
provider, account, collection and original ID. A test-only permission check
runs before the read and after it returns. The test rejects a missing or
revoked grant, an existing copy in another account and a changed revision.
For unchanged revisions the SQLite owner rejects different record bytes;
an exact reread returns the selected message ID without adding observations,
journal operations or open loops.

These receipts belong to the index documents only. No source plan, grant,
task or accepted extraction results. They cannot replace the missing source
admission command or authorize a paired pilot. The #273 and #274 holds remain.

## Fictional mailbox outcome recovery (#632)

Run `node --test test/ingestion-conformance.test.mjs` on Linux. The same
fictional message appears in two accounts, each with its own accepted plan.
After both outcome commits the writer stops by SIGKILL. A new SQLite owner
must recover exactly four journal entries: two plans, an unresolved decision
with two missing siblings in one account, and an explicit no-action outcome
in the other. Retrying later must preserve the original receipts. A changed
summary or the other account's identity must not replace a result.

This covers committed mailbox outcomes, not interruption inside a transaction,
admission before extraction, or authorization to import a conversation.
