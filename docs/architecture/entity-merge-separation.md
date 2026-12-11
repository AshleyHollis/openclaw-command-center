# Reviewed Entity merges and guided separation

This is the owner contract for [#320](https://github.com/AshleyHollis/openclaw-command-center/issues/320) under the [agreed Entity design](https://github.com/AshleyHollis/openclaw-command-center/issues/247#issuecomment-7544720620). The [closed command and receipt shapes](entity-merge-separation.schema.json) are proposed integration interfaces. Command Center currently has the exact-source and Entity revision owners and an executable separation allocator. The review and publication owners are tracked in [#433](https://github.com/AshleyHollis/openclaw-command-center/issues/433) and [#434](https://github.com/AshleyHollis/openclaw-command-center/issues/434).

## Identity and provenance

The Command Center Entity owner records a revisioned merge between two established Entities of the same kind. The operator chooses the survivor in Attention. The absorbed ID, its exact Knowledge link history and its originally asserted associations survive. Store the active resolution between the two IDs independently of the Knowledge revision. Source reads resolve an old ID through the current approved merge and recheck access to each original. A redirect grants no access to either Entity's sources or protected decisions. An unavailable or uncertain destination is withheld.

The first journey reviews one pair at a time. Two same-name people are valid candidates. Each ID must be an independently established current root at the time of a merge, and separation targets an exact active merge. A pair already involved in a live merge needs a new reviewed plan for that lineage before any further topology change. This first journey leaves chained and overlapping topology changes unavailable. Deduplicated presentation preserves the source and role of each association. A person's role, a company issuer, an original file, and a Workboard card remain separately owned. Replaying prior source evidence retains its original ID and role even when the read projection resolves that role through a merge.

On separation, restore an independent projection for the absorbed ID. The local owner closes the exact merge resolution and records allocations for the source-role slots, affiliation endpoints, reusable contact assignments, claim assertions, corrections and preferences that require a decision. The plan references exact item IDs and revisions. Later user corrections apply in their original scope. A later claim with independently verified identity follows that evidence. Earlier association provenance can restore a link when it still describes the current item. Conflicting identity evidence stays unresolved. Several claims about different people in one source are allocated individually. The original document, transaction and work keep their separate owners.

The allocator in [entity-separation-plan.mjs](../../src/sources/entity-separation-plan.mjs) treats an applicable protected correction as stronger than earlier provenance. Competing protected corrections and a matching keep-separate decision require review. When no known candidate is proven, the material appears as an unresolved allocation, once. Entity history must withhold its resolved attribution until an allocation is accepted. The operation never reapplies a prior snapshot of facts, prices, payment status, a Note or work.

## Commands and ownership

Use the existing Entity metadata owner and operation journal for semantic effects. The preview exposes the exact Entity pair, the selected survivor, current local Entity and topology revisions, authorized evidence, protected decisions and the affected slots. The owning caller supplies the scoped and current evidence to the allocator. Intentionally bound the preview to at most 100 affected slots for the first delivery and refuse a plan that cannot cover the full effect. Keep the original selector and every reviewed revision as part of the plan. The plan digest covers the operation, membership and revisions, active merge when separating, sorted item effects, evidence and protections. UI labels alone carry no authority.

| Command | Owner behavior |
| --- | --- |
| Preview merge | Read both exact, authorized Entities and their local relationship state. Freeze scope, original revisions, affected associations and the evidence the operator can review. |
| Preview separation | Resolve the exact current merge and inspect the current slots and applicable protections. Preview separately shows proven allocations and unresolved items. |
| Request review | Persist or reconcile one immutable plan and a request to publish its review. The Attention owner projects the plan as one pending decision. An initial request expects no pending request for the pair. Changing a pending plan requires the exact request ID and revision from the earlier read. |
| Answer review | Accept a closed approve or reject choice for the exact review and revision, checked through the Attention owner. On approval verify the original plan digest and current authenticated authorization, source and Entity revisions, topology, association inventory and protected decisions. Commit the semantic decision and receipt together in the Entity transaction. On rejection persist the decision and receipt without changing Entity topology. |
| Reconcile review | Look up the exact operator, original operation ID and original intent. Return the accepted decision receipt, conflict, or an outcome indicating whether the owner can establish that a decision exists. Reconcile-only cannot apply a plan. |
| Read allocation | Read one pending placement for the exact separation and authorized slot. The current result carries the allowed Entity IDs, witness IDs and the request and allocation revisions. |
| Answer allocation | Apply an explicit placement to one exact unresolved association or claim using its target, allocation and review request revisions, the allowed member IDs and current source authority. A defer changes only eligibility under the request owner. A deletion, later correction, replaced source or newer plan fences a stale allocation. |
| Reconcile allocation | Read the exact allocation receipt under its original intent and authority. A retry cannot recreate the old merge request or countermand a later correction. |

The exact preview inventory remains local. If a relevant change cannot be shown to the reviewing operator without exposing unauthorized material, refuse that effect. Counts may describe the authorized bounded plan. Entity and topology revision checks are distinct from original access. Verify the source fences again after awaited work and at publication where the owner supports a synchronous fence. The operation journal binds the authenticated principal and canonical intent. An unchanged retry returns the original receipt. A changed intent under the same ID or an intervening change requires a new review; retries keep the original expected revisions.

## Attention publication and recovery

Use the [#313](https://github.com/AshleyHollis/openclaw-command-center/issues/313) manual-request contract and its [#331](https://github.com/AshleyHollis/openclaw-command-center/issues/331) owner. A stable review subject contains the exact pair and operation. For separation include the exact merge ID. An unresolved placement uses its separation receipt and exact slot as the subject. One pending decision remains visible as evidence is read or changes. An accepted response is keyed to the material revision. Card and authorized Chat enter the same closed answer command; a generic Workboard status change cannot answer an Entity decision.

The current Attention service has owner-scoped publication and reads through
`registerSourceCapability`, `ingestOccurrence` and `ownerEpisodes`. It
deliberately excludes owner-scoped episodes from generic actions. The new
integration can use those primitives and must provide the authorized Entity
projection and closed domain answers. The existing Conversation Plan request
family and the bill Handled action keep their own decisions and permissions.

The Entity transaction commits the plan effect, immutable operation receipt and durable pending allocation publications together. Any Attention acknowledgement or publication that crosses transaction boundaries uses a verified local receipt and a separately recoverable follow-up. A UI read checks for an accepted receipt before rendering a pending request. If acknowledgement is unavailable, preserve the accepted domain outcome and reconcile only the publication. An interrupted edit before the local commit leaves no accepted receipt. Source loss after commit leaves the immutable receipt intact while fresh reads recheck permission.

The Gateway offers `command-center.v1.entity-identity.review.preview`,
`command-center.v1.entity-identity.review.read` and
`command-center.v1.entity-identity.review.reconcile`. Operators submit
`request-review` and the `approve` or `reject` answer through
`command-center.v1.entity-identity.confirm`. A request stores an immutable
plan revision and publishes one owner-scoped Attention episode. Approval of an
initial merge commits the resolution, decision and receipt in one transaction.
The terminal Attention projection can recover from the local receipt.

The first merge preview checks two current, same-kind Knowledge links and
inventories retained email senders, explicitly confirmed email companies, exact
Graph quote issuers, Messenger senders, retained SMS roles, filed issuers,
reusable contact evidence and affiliations. It refuses the entire preview when any selected source is
unavailable, a legacy catalog binding or correction needs review, or the
inventory exceeds its bound. The request owner repeats these checks before
publishing or answering the review. A history request for either member checks
both Knowledge links before resolving to the survivor. Combined history and
current work use the original asserted source roles. Each original link keeps
its exact selector and source owner. If the absorbed member is unavailable,
the survivor can still show its own history.

The first guided separation uses the approved merge as its evidence baseline.
An unchanged, verified role returns to its asserted Entity. A confirmed later
revision of a reviewed source role or affiliation endpoint follows its current
assertion. A sent SMS matched after the merge stays with its asserted member
when the exact recipient assignment was reviewed before the merge and still
uniquely identifies that member on the message date. A new role without an
independently proven placement remains unresolved. The separation transaction
closes the exact merge and records each unresolved slot with its exact revision. Entity attribution withholds those
slots while the original owners retain their sources. A subsequent explicit
source correction applies to the next association revision.

A successful separation projects one owner-scoped Attention review for each
unresolved slot. The authenticated operator can read or recover it through
`command-center.v1.entity-identity.allocation.read` with the exact allocation
ID from the separation receipt. The owner checks the closed merge, both
Entity links, current authority and the specific original evidence before
publication. An interrupted publication can recover from that durable
allocation through `recover-review-publication` on
`command-center.v1.entity-identity.confirm`. That command requires current
write authority and the exact review or allocation revision. It retries
Attention publication without reapplying the Entity decision.

Submit an `answer-allocation` through
`command-center.v1.entity-identity.confirm`. It requires the exact target,
request and allocation revisions. Allocate appends the confirmed association
revision and preserves the earlier assertion. Defer records when the same
request becomes eligible again and leaves attribution unresolved. Both choices
record a durable receipt that
`command-center.v1.entity-identity.allocation.reconcile` reads by exact
original intent. Detail and inbox reads report the current pending review,
deferred time or terminal state, with a pending publication indicator when
Attention has not acknowledged that revision.

The Attention dashboard opens pending Entity decisions through the
authenticated review inbox. The inbox scopes request IDs to the operator
and verifies the original evidence before showing a card. It also surfaces
saved answers whose active Attention projection still needs repair, so the
operator can recover them after reopening the dashboard. Cards submit the
same protected owner commands and reconcile an uncertain delivery by its
original intent. Deferred and answered placements leave the active list.
Entity History starts reviews from the selected survivor or an exact active
merge. It shows the current plan before sending it to Attention and can
update a pending request only at the revision included by the preview.

The authenticated Chat composer offers the same Entity reviews in a docked
panel. Answer buttons dispatch the same exact Gateway command as Attention.
Opening a review leaves the conversation and its draft untouched.

Exact catalog citations now enter review as separate source or claim slots.
A correction or preference keeps its original subject, lineage and purpose
when a merged history shows both Entities. Separation can restore each
unchanged, authorized slot independently. A revoked citation fences approval.
An allocation answer can place an unresolved catalog claim without changing
the original citation. A correction or preference can be placed only with
its accessible referenced claim. Reads check that the original Knowledge
record still belongs to the Entity that asserted the citation.

An Open Loops decision correction stays attached to its exact observation.
Topic decisions require current Topic access. A citation to captured email
requires the accepted intake outcome, its exact observation and the retained
Note at its original revision. The review protects the correction receipt
without reassigning it. A later correction changes the review digest and
fences stale approval. Unsupported external citations still block review.
A placement review for an email sender shows current nonpayment commitments
only when the accepted intake outcome, Open Loop and retained original
agree. Resolving the work removes it from the review. Placing the sender
leaves the Open Loop's independent identity and state with its owner.

Qualification in the native host shell remains open.

Most ambiguity stays quiet. An unresolved placement after guided separation needs a specific decision, bounded to the exact relevant slot. A placement remains unresolved when deferred. Urgency and outward delivery do not govern attribution or correctness. No message, money, Workboard action, schedule or original-source mutation belongs to these commands.

## Qualification

The staged acceptance uses two same-name fictional people, an old retained sender role, later independently attributed evidence, a protected contradictory correction, an ambiguous merged-page preference and a future appointment. Two verified claims from one document resolve independently. Keep one separate previously paid obligation and a completed Workboard action through all reads.

Run the allocator and command schema checks first. Then qualify the actual SQLite owner and native Attention receipt through the installed isolated Gateway. Cover abandonment before commit, simultaneous approvals, stale original and scope, a later correction waiting on allocation publication, a lost response, process death after the Entity transaction and before Attention acknowledgement, duplicate and reordered publication, and resolution of an old link with and without original access. Repeat the closed decision from both card and authorized Chat. Verify the exact later work and payment state using their own owners. Source files, claims and original work receipts remain reachable through their existing authority.

## Sender review for a current commitment

From an unlinked retained email, the operator can ask Attention to confirm a
specific existing Entity as the sender for a current nonpayment commitment.
The accepted intake outcome, Open Loop revision, authorized retained Note
revision and Entity revision must agree. The question is scoped to the work
and sender role. Updated evidence can revise the same pending request. An
answer closes it, and an approved answer adds the email sender link and
receipt in one transaction. The Open Loop remains independently owned.
Historical work and completed work are ineligible. This path requires an
explicit request and is shared by the Attention card and the authorized Chat
review dock.
