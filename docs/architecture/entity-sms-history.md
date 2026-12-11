# Retained SMS in Entity history

Configure the Command Center plugin's `smsHistorySource.root` with the absolute
path of the approved private directory. Set `smsHistorySource.expectedSha256`
to the lowercase SHA-256 of its `sms-history.json`. The directory and file must
resolve to their configured paths. Leave the option unset on Gateways that
should not have access to the retained page.

The envelope has `schemaVersion: 1`, a stable opaque `accountScope` for the
specific handset or provider dataset, `query` with the original `startTime`,
`endTime`, `limit`, and `offset`, and the original Android `sms.search` result
under `payload`. Use one SMS-only search page limited to 200 provider rows.
Times use epoch milliseconds. Keep the account scope stable for successive pages
from that same provider dataset and choose a different scope for a replacement
dataset, even if the phone number stays the same.

For several pages, use `schemaVersion: 2`, the same top-level `accountScope`,
and a `pages` array of one to four original `{ query, payload }` pairs. All
pages must come from that same provider dataset and use the same time window
and limit. Offsets must advance by the previous full page's row count. An
empty last page can establish exhaustion at an exact page boundary. Duplicate
provider row IDs, gaps, and further pages after a short response are refused.
Review navigation retains the loaded file's digest across pages.

The file is capped at 2 MiB. Entity history counts confirmed, readable SMS links
within the selected view. It distinguishes an unconfigured source from an
unavailable snapshot. The history and review panel both report partial coverage
when the retained window starts at a nonzero search offset or the last page
reaches its search limit. Drafts and other
non-sent or non-received rows are counted as skipped. The Command Center
operation stores the scoped row and revision hashes and the selected Entity.
It retrieves the message text and correspondent from the approved original file
when the operator opens the link. An observed address is evidence for review.
The `Match sent SMS across Entities` action evaluates the full approved
snapshot, including all its retained provider pages. A retained sent row establishes the selected destination in the
snapshot's handset or provider scope. Match it against a separately confirmed
recipient number effective on the message date. A received row supplies an
observed sender address for manual review. The action counts received rows and
unsupported addresses as skipped. It reports unresolved matches without opening
an Attention request or creating an Entity.

Only a message without an existing association can acquire an automatic
link. Command Center records the original row revision and the matching contact
assignment revision. The commit checks the snapshot, current assignments and
Entity revisions, and the original associations. Retrying the same operation
returns its recorded result. A later explicit correction remains authoritative
when the snapshot is processed again.

Live Android capture requires a separate, authorized client qualification. The
plugin has no runtime dependency on a handset or its permissions.
