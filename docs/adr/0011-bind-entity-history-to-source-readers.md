# Bind Entity history to responsible source readers

## Status

Accepted for the bounded read-only pilot. Applies to the reader in #319 and the projections in #322 and #323.

[ADR 0012](0012-own-durable-entity-identities.md) defines durable Entity ID
ownership for future identity and association work. This pilot's record
reference remains the locator for its existing reader.

## Decision

A configured Entity is an exact person or company record in one Knowledge agent and vault. The administrator selects evidence by current record hash, original hash and inclusive line range. For a Topic source the catalog also names the exact Topic, Source Reference and relative path. A retained Knowledge citation instead names its exact evidence path and returns only the owner-verified range. That path never confers Topic or Session access.

Command Center owns the bounded catalog projection. It uses the current Gateway operator request for Knowledge. It verifies the native vault snapshot again before releasing any rows and retains exact Note or filed-document leases through publication. A catalog uses one native agent and vault per configured source. A moved, revoked or changed source cannot contribute any label, claim, history count, cursor or related work.

Source coverage reports dates and counts for accessible originals. The source read limit is reported independently, including when original verification leaves fewer visible rows than the size of the window.

A confirmed exact Outlook quote issuer also places its source message in the company's history on the message's verified send day, when known. The message link carries the current quote revision as business evidence and uses the quote owner's exact mailbox and message locator. The confirmed sender, quote row and current work retain their independent identities. Several confirmed quotes on the same message contribute one message row per timeline.

An operator can filter a durable Entity's timeline to one source and continue past that window, including when more originals share the same day. The source reads its confirmed links in stable order and verifies each original before disclosure. The continuation rechecks the window it leaves and can advance after an empty window. The combined view groups authorized copies, and the source filter lists each exact original separately.

Date and kind filters on a single source apply to verified rows inside the same link windows. The availability and position of the next window do not depend on a withdrawn original matching those filters. The combined preview can select an older date range directly. Its email, Messenger and filed-document limits report the overall source bound independently of the selected date and kind.

The first protected claims cover phone, email, address and employment. Fields live in owner-supplied slots, so independent contacts and simultaneous roles can coexist. Effective dates are half-open day ranges. An unknown effective start never proves currentness, and an observed or imported date never substitutes for it. Purpose-scoped corrections apply to an exact assertion lineage. Competing applicable corrections remain conflicts. Preferences mark a current exact lineage without hiding other values. A derived copy retains lineage and never replaces the original as the current witness. The catalog only binds evidence already admitted by its owners.

The catalog carries separate related Open Loop references with exact stable subject and Topic ownership. Opening related work rereads the independent record. A Knowledge record or Topic citation cannot create, resolve or merge work.

For durable Entities, Current commitments also follows exact linked email
senders through accepted intake outcomes. A commitment needs current explicit
Open Loop evidence for the same source revision, outcome and retained Note.
History filters apply to the timeline. Current commitments have a separate
bounded view. The Workboard adapter verifies an already bound bill card using
its existing tenant, board and correlation. A Done card leaves this current
view while the independent payment state stays with the Open Loop. If native
readback is unavailable, the view can still report the authorized Open Loop
and shows the Workboard status as unavailable.

The commitment view applies its source limit after finding sources with
current work. Opening one commitment searches evidence for that exact Open
Loop before applying the limit. Both views still recheck the original.

A confirmed filed document can likewise lead to current work when the
commitment owner has explicitly captured its exact Source Reference, path
and byte revision under the original filing reader. History rechecks that
original before showing the work. A filing and a company issuer link alone
do not create or correlate commitments. A work detail can open its exact
file without changing the filing, payment status or Workboard state.

Capture can name one separate supporting Topic Note. When the user records
a decision, the existing Note owner records it there and cites the exact
filing reference and revision. The effect uses the decision's saved Note
revision and checks the filed original again before publication. An
unavailable Note effect can be resumed independently of the saved decision.

An operator can group an Outlook quote and a verified filed copy after confirming
they came from the same original. Both source owners verify the same byte
revision and the current issuer associations. The pairing refers to those
exact revisions and can be undone. Each original retains its own identifier
and access check. The timeline groups the pair while both destinations are
visible, and its coverage counts each source link separately. A copy decision
does not change any transaction, commitment, or Workboard item.

The filing owner's completed receipt can also prove that multiple current
filed records came from one native message attachment. History groups those
copies automatically when the confirmed issuer, document kind, and native
original revision agree. A file with identical bytes from a different
attachment stays separate. An explicit Outlook copy decision takes precedence
over grouping its filed copy with other native filings.

## Delivery boundary

Imported History can explicitly confirm the sender on a group of unlinked
messages selected from one preserved thread. Each selected original is
checked and retains its own association. The transaction commits all links
and one receipt together. An observed sender label can narrow the choices
shown for review, but only the checked originals are linked.

No broad discovery, automatic matching, information import, source mutation or Attention publication happens in this reader. Existing native transcript search and navigation remain authoritative. Direct native Session evidence needs a host-supported publication fence before it can be admitted as a Topic source. The retained citation can be opened under its own Knowledge authority. #321, #324 and #326 retain their separate matching, merge and creation decisions.
