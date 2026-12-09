---
status: accepted
date: 2026-09-23
issues: [260, 273]
---

# Preserve useful email originals and separate reader location

Useful correspondence remains in Outlook. An ordinary resolved message may be
archived; an outstanding action or review message remains accessible through the
existing folders. Resolving an Attention item does not delete its original
email, Topic Note or selected attachment. Existing junk and marketing rules keep
their current scope; this decision adds no deletion rule.

An email-derived obligation has three distinct identities: the upstream message
and source revision used for extraction, the retained Topic Note reference and
revision, and the current Outlook reader destination. A folder move can change
the last one without creating another obligation or changing a user decision.
The reader destination is recorded only for an already accepted source revision.
Each exact lookup adds an immutable reader observation; the newest observation
is the current-location projection and can also report that the original was
unavailable at the last lookup. It never rewrites an accepted intake receipt.
Command Center accepts a bounded, validated provider `webLink` and exposes it
only through an operator-authorized Attention read. The browser opens Outlook in
a separate tab; Outlook remains responsible for access. A link is explicitly
unverified until the user opens it. Missing or stale original access does not
invalidate a separately verified supporting Note.

The email collector's metadata and extracted body text may be truncated and are
not a complete archive. The source email remains the authoritative original;
Topic Notes retain selected useful knowledge, and the existing attachment store
retains selected important attachments.

Raw processing-file cleanup is a later, separate lifecycle decision. Before any
file is pruned, its owner must inventory and preserve the durable source plan,
accepted extraction and processor version, all outcome and run receipts,
resumable input/checkpoint needed after interruption, reader-location repair
evidence, and every user confirmation, correction, deferral and payment
assertion. A cleanup policy needs an explicit retention period, backup and
restore verification, reconciliation of incomplete runs, and a dry-run inventory.
This decision sets no retention period and authorizes no pruning.

The Topic Mailbox uses delegated Outlook reads from an installation-approved
grant. A grant pins one operator, one physical mailbox identity, and exact
Topics and folders. The credential is read from a private file maintained by
the installation's OAuth client. Its contents never enter the browser or the
intake receipt. The reader verifies the signed-in mailbox and the selected
folder, immutable message ID, change key and date window on each exact read.
The bounded text preview is transient. The operator confirms the case and
outcome before intake. Matched outcomes retain the original link in a separate
reader record, atomically with the intake receipt. Access to that reader
record still depends on the current Outlook grant for the original Topic and
folder.

An installation that deliberately enables `outlookMailboxes` supplies the
stable OpenClaw principal ID, the Microsoft Graph account ID returned by
`/me`, the exact Graph folder IDs, the allowed Topic IDs and an absolute path
to a private delegated access-token file. The OAuth client supplies
`User.Read` for account verification and `Mail.Read` for the message text
preview. Rotate the file through that client independently of Command Center.
The Mailbox performs reads only when the operator browses or reviews a
selected message. [Microsoft Graph delegated access](https://learn.microsoft.com/en-us/graph/auth-v2-user)

A reviewed booking email enters Planner after the operator records its
confirmation reference and confirmed start. The end is optional. The mailbox
namespace, message sender and booking reference identify the same appointment
across confirmations. Repeated evidence leaves one Planner entry. A conflicting
time remains visible as evidence and requires an explicit correction before an
accepted start changes. An earlier confirmation can still be recorded after the
correction without raising the same conflict again. Planner groups accepted
starts under the configured local day. Correcting an appointment with no
existing Reminder changes the Planner entry only.

An Outlook mailbox grant can separately enable individually reviewed supplier
email using `allowSend` and a delegated credential with `Mail.Send` in
addition to the existing read permissions. The approval pins the physical
sender mailbox. The delivery owner claims the operation locally before making
one Graph submission with an opaque delivery reference in a custom header.
An accepted submission stays uncertain until a bounded Sent Items lookup
finds one exact message and verifies its version, delivery reference, recipient,
subject and body. Reconciliation reads Sent Items and never submits the
payload again. [Microsoft Graph sendMail](https://learn.microsoft.com/graph/api/user-sendmail)

An incoming reply can link to the same Waiting item when Outlook provides the
exact `In-Reply-To` identity and the sender matches the original recipient.
The Topic, operator and mailbox grant must match the sent receipt. The operator
can review that relationship before recording the reply.

Supplier Requests can include files selected from the current Topic's active
Note folder. Review records the attachment name, exact Source Reference and
SHA-256 revision. The source owner reads and verifies the approved bytes from
that folder before the delivery owner claims the operation. The combined raw
file limit is 2 MiB. Missing, changed or oversized files stop the send before
submission. Verified Sent Items evidence includes matching names and byte
revisions for every file. The journal keeps identities and revisions. File
bytes stay in memory during submission and verification.
