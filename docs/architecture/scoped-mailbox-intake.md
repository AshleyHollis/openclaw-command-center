# Scoped mailbox intake

The scoped reader admits one explicitly selected provider message to the existing message-intake owner. It uses the producer’s account, folder and time scope and a selected message ID and version. Account binding participates in durable identity, so identical provider IDs in two mailboxes remain distinct.

The adapter returns evidence from the exact provider message and accepted extraction. It must revalidate the same grant, version and active Topic synchronously at local intake. The intake owner derives a stable operation ID from the source identity and commits its observation and any case update in one metadata transaction. A replay with changed accepted facts under the same source version conflicts.

A support update can represent Waiting. A quote that needs a decision can advance the same supplier case to Attention. Older quote evidence stays attached while the current terms remain visible. Recorded choices retain their outcome when a later quote arrives. Unmatched mail stays unattached. A confirmed appointment message can create a Planner appointment. When the original shows the booking reference of a confirmed call belonging to the signed-in operator and Topic, the operator can instead select that exact appointment and revision. The picker shows the recorded call provider, destination, booking reference and time. For a call addressed to an email, the reviewed Outlook sender must match that address. For other call contacts, the sender remains unverified until the operator explicitly records their provider verification. The association retains both source records and the original booking identity. A different time becomes conflict evidence while the saved slot stays in Planner. The commit records the association and an exact replay receipt together.

An adapter may identify a retained Topic Note with an exact reference, path and revision. The local commit verifies its owner and revision, and the existing Note reader verifies the exact source when the operator opens it.

The isolated adapter is exercised in the scoped mailbox tests. The live connector and operator-facing mailbox selection must provide their own authority and installed qualification before activation.

## Exact quote selection (#432)

Review digests bind the physical Outlook account and operator, including
message-only reviews. Older previews must be reviewed again. A private
domain caller can select a file ID for quote review and acceptance. The
existing browser requests do not accept an attachment selector.
The Graph owner reads that file on the exact immutable message version. It
rejects inline, non-file and over-2-MiB attachments. The existing receipt
records the file ID and an evidence selector over the physical grant, ID and
verified byte revision. Acceptance repeats the provider read; changing any
of these inputs requires another review. Existing message-only receipts do
not acquire attachment rights. No email text or file bytes enter this receipt.

Reopening an original is a domain operation, not a new UI or HTTP endpoint.
Both the original folder and the selected current folder must still be
authorized. A move is supported only if the immutable message identity and
version still match. An unavailable original is not permission to select a
replacement, or to disclose an independently retained Note. The caller must
separately authorize that Note. The tests use a fictional Graph transport
and real isolated SQLite, not an installed Gateway or a live Outlook grant.
