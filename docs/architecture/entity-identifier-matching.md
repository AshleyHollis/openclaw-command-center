# Verified Entity identifiers

The approved policy in [#247](https://github.com/AshleyHollis/openclaw-command-center/issues/247#issuecomment-7544720620) separates an established Entity, original evidence, the role an Entity has on that original, and the independently owned work or transaction. [ADR 0011](../adr/0011-bind-entity-history-to-source-readers.md) covers original access and claims. [ADR 0012](../adr/0012-own-durable-entity-identities.md) covers durable Entity IDs.

The [#319](https://github.com/AshleyHollis/openclaw-command-center/issues/319) contract supplies inputs for the pure matcher in [#321](https://github.com/AshleyHollis/openclaw-command-center/issues/321). The [schema](entity-identifier-matching.schema.json) and [fictional cases](../../test/fixtures/entity-identifier-matching.json) describe its input and output. Cases marked `approved` cover exact original confirmations. Cases marked `proposed` exercise contact and account matching with fictional witnesses. The production source owners still need to qualify how they obtain those witnesses. A schema-valid claim of verification grants no authority.

## Issuer and role table

| Source or issuer | Scoped identity in the existing owner | Eligible identity evidence | Status |
| --- | --- | --- | --- |
| Command Center and OpenClaw Knowledge | Command Center instance and Entity ID. A Knowledge link is scoped by agent, vault, kind, exact opaque record ID and confirmed record revision. Compare opaque IDs exactly. | The locally confirmed Knowledge link supports a current established Entity. An explicit confirmation names one exact original observation and revision and binds its selected role to that Entity. It can be reused for that original and role across replay. | Approved in #319 and #432. |
| Microsoft Graph and email | The ingest account namespaces the accepted source ID and source version. A configured mailbox and immutable Graph message ID resolve the original. An attachment additionally has its own immutable ID and verified bytes. | The approved confirmation can bind the sender on that original or the issuer of the exact selected quote independently. Graph `from` and `sender` describe message roles. The available reader supplies an address and exact message, with no separate attestation of its exclusive assignment to an Entity. [Graph message resource](https://learn.microsoft.com/en-us/graph/api/resources/message?view=graph-rest-1.0) | The original and explicit confirmation are qualified with fictional mail. Automatic mailbox address assignments remain gated on an owner supplying the proof below. |
| Messenger Imported History | The authorized archive and thread locators, source member and ordinal identify an imported message. The admitted readers supply participant names. | Keep source locators for readback. Display names and export-derived locators do not supply the participant assignment required for automatic matching. A future verified participant ID needs an explicit provider and account scope and an independently qualified source owner. | Original identity only for the current export readers. |
| Android SMS | The provider message identity belongs to the authorized phone and source account. It identifies the original SMS. | An address in the provider row can help select the sender of an incoming SMS or the recipient of an outgoing SMS. The retained snapshot attests the exact row and direction. Reusable assignment of the number requires independent evidence. | Exact retained SMS confirmation is qualified on an isolated Gateway with fictional messages. Phone permissions and live reader qualification remain separate. |
| Filed quotes, invoices and receipts | The verified filing and exact file revision identify the original document. | A confirmed company issuer belongs to the selected document or quote. An extracted header, business name or remittance address alone is a claim. A document number identifies a transaction within the verified issuer scope. | Original access stays with filing. The #432 quote issuer link qualifies the exact quote, with no inference from its other fields. |
| Customer-account providers | Keep issuer, issuer account scope, reference kind and exact provider value together. The Account and any related obligation keep their own identities. | A proposed match requires an authoritative holder assignment to a person or company for the selected referenced-subject role and date. Account text carried across a supplier boundary or printed in a document cannot attest who holds it. | Proposed rule. No provider-specific holder verifier has been qualified. |

The first Graph locator anchors an accepted email source version to its mailbox and immutable message ID. Refreshes can update the web link and mutable message ID within that mailbox. An unavailable refresh preserves the anchor. If older locator records disagree about the anchor, the retained Note remains available and the original reader withholds the Graph location.

## Proposed contact and account assignment rules

- Use an owner-supplied authority namespace and account scope. The authority must vouch for the assignment itself. A Note extract, a display name, forwarded content, a source search hit, a message address or a legacy typed reference can help find evidence. Each remains an assertion until independently verified. Confirming one role on one original does not implicitly confirm an address assignment for later messages.
- For email, the proposed first form is a plain ASCII mailbox address. Preserve local-part case and characters. Lowercase the domain. The owner must supply the canonical ASCII domain for internationalized domains. Do not collapse provider aliases, dots, tags or shared mailboxes. Any account-specific equivalence needs a separate owner contract. An address can identify a company in the verified company-assignment role. A shared inbox does not identify an individual employee. [RFC 5321 mailbox syntax and casing](https://www.rfc-editor.org/rfc/rfc5321#section-2.4)
- For telephone numbers, take an owner-verified international number in E.164 form with `+` and up to 15 digits. Do not infer a missing country code, remove an extension, or alter the value based on a device locale. The source owner attests the assignment to the selected role. Numbers can be reassigned. [ITU E.164](https://www.itu.int/rec/T-REC-E.164/en) [FCC number reassignment](https://docs.fcc.gov/public/attachments/DA-25-885A1.pdf)
- Preserve account references exactly, including leading zeroes and case. The issuer and account scope come from the provider contract. An identical number from a different issuer stays a different Account. Only a verified holder assignment can provide evidence about an Entity.
- Evaluate an assignment at the observation's effective date, using a half-open range. The start and observation date must be known. A null end means an ongoing assignment attested by the owner. It does not stand for an unknown end. A record copied or imported today retains the original effective date. Unknown assignment or reuse boundaries require review if the ambiguity affects a current decision.

## Inputs and outcomes

The owning caller supplies one authorized original, its exact revision, one role, its independently known effective date, and an eligible set of established Entities. Each confirmation or observed identifier has provenance in an exact witness. A forwarded or extracted copy can point back to the original witness if the owner authorizes it again. Copies cannot supply fresh identity verification.

Explicit confirmation is scoped to the exact original and role. Its Entity revision must agree with the current eligible candidate supplied by the owner. For an eligible issuer assignment, compare identifier kind, issuer, account scope, role and canonical value together. Both the observed identifier and candidate assignment must have an applicable witness for the same date. The owner supplies normalized values and calendar dates. The matcher compares within one Command Center instance. Multiple witnesses for the same eligible Entity still identify one candidate.

| Decision | Result |
| --- | --- |
| No eligible Entity | `unmatched`. The creation owner must separately establish relevance and uniqueness before quiet creation. |
| One eligible Entity and no applicable protection | `match` with the exact Entity revision and verified witness IDs. |
| Multiple eligible Entities or applicable protection against a match | `review-needed`. Expose only the authorized candidates. An applicable keep-separate decision prevents automatic association. |
| A verified scoped assignment could identify an Entity, but its applicability is unknown | The proposed assignment rule returns `review-needed` when unknown timing prevents a decision or could change an otherwise eligible match. Distinct candidates and their authorized witness remain available to the owner for review. |
| Stale original or caller no longer authorized | The owner refuses to run or publish the match. Treat it as an owner failure rather than an unmatched result. |

The owner checks current source and caller authority and uses the originally selected local revisions or absence in the commit. Replay returns the prior operation receipt. Corrections and keep-separate decisions remain effective against replay and copied assertions. The owner evaluates which protected decisions apply to the selected original and role before passing them into the matcher. A fact correction, such as a preferred office phone value, remains in its claim lineage and does not erase an otherwise verified company association. The matcher cannot publish Attention, create or merge Entities, or alter a quote, purchase, Workboard item, Open Loop or paid obligation.

The helper accepts canonical values and proves nothing about their origin. It returns sorted Entity IDs and witness IDs so observation order has no effect. Invalid input or a supplied exact confirmation with a stale or unavailable Entity revision fails the request. This prevents falling through to a different candidate when a previous confirmation needs to be resolved. If a verified but uncertain period can introduce a competing Entity, the result requires review. Uncertain additional evidence for the same already-proven Entity does not by itself make the identity ambiguous.

## Proposed first publication contract

Explicit operator confirmation supplies the first reusable contact assignment. Offer it while reviewing an exact original and keep the choice distinct from confirming that message. Show the exact canonical address or number, the selected Entity, the role, the scope where Command Center may reuse it, and the effective period. A shared mailbox may be confirmed for a company without drawing any conclusion about the employees who use it. An outgoing SMS recipient assignment applies to that role.

| Owner | Supplies |
| --- | --- |
| Existing Entity identity owner | Current Entity ID and revision, closed assignment confirmation and correction, and the operation receipt. Store scoped assignment revisions with the exact verified evidence and responsible operator. |
| Existing original reader | Authorized source ID and revision, canonical identifier observed in the selected role, and original occurrence day. Graph mailbox and retained SMS source scope come from the reader and plugin configuration. The caller cannot substitute another provider, role, address, or number. |
| Responsible observation verifier | A witness for an eligible identifier on the later original. An authorization to read an original establishes source custody. An address written into that source remains raw observation evidence until the verifier can vouch for the role and identifier itself. |
| Entity association owner | Loads applicable assignments and protected decisions, confirms that the original and Entity stay current, runs the pure matcher and publishes the exact source association with its receipt. |

For the confirmed assignment, use a create precondition of no prior revision for its exact identity. Changes to applicability or withdrawal use that assignment's durable ID and original expected revision. Retain prior evidence and receipts. An overlapping assignment for a different Entity must stay visible as a conflict, including a late or concurrently submitted overlap. Ending one holder's assignment does not move past associations or overwrite a separately confirmed original. Recycled numbers need a bounded former period and a separately verified assignment for the successor. The dates supplied for the old message never come from its import date.

For publication, the local commit checks the original association revision or absence, latest assignment revisions, current Entity revision and protection decisions together. If any changed after preparation, require review or fresh evaluation under a new operation. Reconciliation reads the durable receipt only. A user-confirmed original has its own revision and protection. Automatic processing of a copy or retry cannot supersede it.

The exact Graph reader returns `from` on the approved immutable original, and the SMS reader returns the address and direction from the approved retained row. The implemented review command `command-center.v1.entity-identity.contact.review` returns this selected contact and its evidence revision for the selected Entity. The existing `entity-identity.confirm` command accepts `contact-assignment` and `contact-assignment-withdraw`. Correction keeps the same Entity, scope, role and identifier, using the originally selected assignment revision. An effective period must include the original being reviewed. Withdrawal is a revisioned decision that can be recorded without reopening the original. The journal, selected Entity revision and assignment revisions live on the existing Command Center metadata owner. The stored comparison key covers the reader-derived scope, role, kind and canonical value. The receipt carries the assignment ID and revision. The operator can reopen the source to read the address or number itself.

The retained SMS owner admits a sent provider row as evidence of the
destination selected by the local sender. The separate reusable confirmation
establishes which Entity the destination number represents in that scope on the
message's date. The `sms-match-recipients` action on `entity-identity.confirm`
performs that comparison across one approved snapshot and commits only absent
message links. Current message associations, all considered assignment sets
and the selected Entity revisions are checked again inside the transaction.
Received SMS, email and customer-account references still need qualified
observation verification for this publication path. [#326](https://github.com/AshleyHollis/openclaw-command-center/issues/326) owns quiet creation. [#325](https://github.com/AshleyHollis/openclaw-command-center/issues/325) and [#331](https://github.com/AshleyHollis/openclaw-command-center/issues/331) own consequential review.

## Confirming a new company on a filed document

The issuer review can use an existing company Entity or an exact current
Knowledge company record with no prior Entity link. Explicitly confirming
the Knowledge company as the issuer of an unlinked original commits the new
Entity, document issuer link and operation receipt together. The confirmation
checks the current original, its initial absence of an issuer and the
Knowledge revision. The filing, transaction and related work keep their
existing identities. This path supplies explicit confirmation. Automatic
creation requires the separate verified party anchor in #319 and #326.

## Establishing a confirmed recipient from retained sent SMS

One exact sent SMS, an unlinked Knowledge person or company, and a confirmed
number and effective period can establish an Entity and its reusable recipient
assignment in one operation. Command Center also links other eligible sent
messages in that approved snapshot. The selected message records explicit
confirmation. Later snapshots use the ordinary reusable assignment matcher.
The operation checks the original, scoped Knowledge history, existing links
and overlapping confirmed assignments at commit. It preserves received
messages, earlier explicit links and unrelated recipients. This path requires
a reviewed recipient and effective period before establishing the Entity.

### Establishment during a later matching run

The operator may confirm the same recipient for future matching while leaving
the Entity and SMS links uncreated. The Entity owner retains the exact
Knowledge revision, original recipient witness, source scope, operator and
effective period. The approval can be withdrawn while pending. An approved
matching run can consume it for a later eligible sent message in that exact
scope. It creates one Entity and reusable recipient assignment, links the
eligible messages and saves the result in one transaction. The original
authorization stays in the audit history.

An earlier message, an incoming message, a different number or an out-of-range
message cannot trigger this creation. The owner compares current Knowledge,
recipient assignments, original links and pending confirmations at
publication. Creation stays pending when the original changes or when a
complete retained search covers its timestamp but omits it. A later or
partial search can omit the original and still use the saved authorization
if no row in that search contradicts it. Earlier authorizations without a
provider row key require the exact original. The current
implementation requires an approved retained snapshot and an operator-run
matching command. It does not schedule background access or expand phone
permissions.


### Retained sent SMS keep-separate decisions

From retained SMS review, choose the exact sent message and the established
Entity to keep separate. Command Center records the source scope, stable native
message identity, reviewed message revision and excluded Entity. The operator
can withdraw the decision against its current revision. Once a message has
been explicitly linked to that Entity, review and correct the existing link
before recording the exclusion.

A retained copy of the same provider row remains covered after a correction
to the timestamp or the sent message contents. Keep its exact public message
ID and revision for original readback and operation replay. Older exclusions
stored with only the exact message ID remain effective for that ID until an
explicit decision for the same scoped provider row replaces them. The review
carries the exact decision ID so equal revision numbers cannot substitute
one decision for another. Another
SMS to the same number can qualify independently. A competing keep-separate decision for an otherwise verified
recipient requires review and creates no link or Attention item by itself.
Matching rechecks the decision inventory in the association transaction.
Merge review includes exclusions for affected source roles. Separation uses
them as placement exclusions alongside the confirmed source evidence.
