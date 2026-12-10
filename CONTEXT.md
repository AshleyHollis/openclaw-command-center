# Command Center

Vocabulary for the OpenClaw plugin that provides a global attention surface and focused PARA Topics inside the Control UI.

## MVP delivery scope

The approved supervised reader-MVP delivery is existing Topics, read-only Notes and native Topic conversations: filename/path filtering, formatted Reading with authoritative Source, centre-pane promotion beside native Chat, read-only history and ordinary desktop keyboard/error states. Permanent filing is deferred to #213 and automatic Note maintenance to #214; their entry points and triggers remain unavailable. Domain definitions below describe the full product, not a promise that every workflow is enabled in this delivery. See [ADR 0004](docs/adr/0004-first-live-release-core-topics-notes-chat.md) and [topic document workflow delivery](docs/research/topic-document-workflow-delivery.md) for the current decision; the earlier desktop finish plan is historical. A first-delivery Note Folder recovery batch is an operator-approved, private, digest-pinned manifest of exact existing bindings. It never discovers folders, infers ownership from names or groups, or creates a new recovery owner. A native sidebar group is presentation only: it never establishes Topic, Note Folder, or Conversation ownership.

## Reader workspace correction

The next reader candidate (#236) keeps an independently scrolling nested Files
explorer beside its document reader and native Chat. Browsing preferences are
activation-local, keyed by the exact Topic/Note Folder binding, and never grant
access to a source. Reading may collapse raw document metadata; Source remains
authoritative and unchanged. Authorized original-file previews cover raster
images and PDFs using a separately bounded viewer; they do not enable document
scripts, automatic filing, editing, maintenance or arbitrary remote resources.
Native OpenClaw still owns the outer pane arrangement, Conversation and draft.
This correction is candidate-only until visual review and deployment approval;
the earlier deployed reader evidence does not qualify its new interactions.

## Restart-stable Note Folder identity

Note Folder identity version 2 excludes volatile mount device numbers and binds the marker to a stable filesystem/subvolume witness plus object identity. Version-1 bindings migrate only through the digest-pinned Source Recovery batch. A Notes recovery condition remains visible under its Topic's PARA category and does not hide independently verified Conversations. See [ADR 0006](docs/adr/0006-versioned-note-folder-identity.md).

## Navigation and context

**Command Center**:
The full-size personal command-centre interface provided inside OpenClaw's Control UI.
_Avoid_: standalone app, sidebar dashboard

**Global Dashboard**:
The pull-based overview whose primary content is the attention inbox and whose secondary content includes upcoming items, global activity, and Topic navigation.
_Avoid_: activity feed, notification feed

**PARA Category**:
The user-selected classification of a Topic as Project, Area, Resource, or Archive.

**Topic**:
A durable PARA context boundary for one subject or purpose, with one dedicated Note Folder, one Primary Session, and any number of Topic Conversations. Its identity persists across renaming, PARA recategorization, Note Folder relocation, Primary Session replacement, archiving, and restoration.
_Avoid_: Space, Workspace, Hub, channel, domain, folder, session

**Provisioning Topic**:
A reserved Topic identity whose conventional Note Folder and Primary Session have not both been bound. It is recoverable but not yet usable as a Topic.
_Avoid_: partial Topic, broken Topic

**Archived Topic**:
A reversible, read-only Topic whose PARA Category is Archive. It retains its identity, history, and searchability until restored to another PARA Category.
_Avoid_: Retired Topic, deleted Topic

**Retired Topic**:
A terminal provenance record for a Topic absorbed by a merge or dissolved by a split. It retains identity and lineage but owns no active context and cannot be restored directly.
_Avoid_: Archived Topic, deleted Topic

**Topic Lineage**:
The recorded predecessor-and-successor relationship created by a Topic merge or split. It keeps historical links and provenance resolvable across topology changes.

**Topic Page**:
The focused Command Center destination for one Topic, combining its overview, Notes, search, and linked Conversations. Its Chat action opens the exact linked native OpenClaw conversation; Command Center does not own an active Chat composer or transcript renderer. Closed Conversations and Archived Topics retain a history-only source view because native Chat does not provide a read-only navigation contract.
_Avoid_: channel page

## Knowledge and conversation

**Entity**

A person or company with a durable Command Center identity in one OpenClaw instance. Its identity persists when a linked source record is replaced.

**Provisional identity**

An unresolved person or company role on an exact source observation. Its source and role remain available for later attribution while evidence for a durable Entity is incomplete.

**Entity source link**

A verified association between an Entity and an exact, scoped record in another system, with provenance for how the link was established.

**Entity association**

The resolved Entity for one role on an original source observation. The sender, a referenced subject, and a document issuer can resolve independently.

**Email sender review**

A non-urgent Attention review requested by an operator who marks the sender of an exact accepted email as necessary for a current accepted commitment. The operator can confirm an eligible Entity or leave the sender unresolved. The commitment retains its identity and state. Routine email intake creates no sender review.

**Entity merge**

A reviewed resolution from an established absorbed Entity to an established surviving Entity. Both original identities and their evidence remain part of the lineage.

**Guided separation**

A reviewed change that restores independent Entity identities and resolves the associations supported by evidence. An uncertain association becomes an unresolved allocation.

**Unresolved allocation**

A specific association or claim whose Entity remains uncertain after guided separation. Its original evidence and any protected decision remain available for review.

**Verified identifier**

An identifier whose responsible source owner or explicit confirmation establishes the assignment, its scope, and its applicability to the selected role and time.

**Note**:
A durable knowledge document whose authoritative content lives in the user's Obsidian vault and belongs to exactly one Topic through its Note Folder. OpenClaw may create, update, or freely rewrite it without per-write approval.

**Note Folder**:
The single Obsidian folder that forms the authoritative boundary for a Topic's Notes.

**Note Draft**:
Unsaved editing state for one exact Topic-owned Note. It retains the authoritative content revision on which editing began until a confirmed save or identity-preserving relocation advances that base. Opening another Note does not transfer the draft.
_Avoid_: authoritative Note, cached Note

**Source Locator**:
The verified current location of a source. Explicit Source Recovery may change a Session's locator without rewriting the durable Source Reference that identifies its Topic ownership and provenance.
_Avoid_: source identity

**Primary Session**:
The replaceable Topic Conversation selected by default for a Topic's native Chat action. A former Primary remains linked as an ordinary Topic Conversation; separately imported historical Conversations do not replace the active Primary.

**Imported History**:
Read-only conversation history preserved from an approved source with its original content, identities and provenance. It may be associated with a Topic, but reporting history does not require a Topic or a Note Folder.

**Conversation Group**:
A presentation grouping of separately addressable conversations around a shared purpose. It is not an agent, a shared transcript, or a Topic and does not require its own Note Folder.

**Reporting Conversation**:
An ongoing conversation in which the user can read an automation's reports and discuss them with an agent. It remains distinct from each automation execution and from separately preserved Imported History.

**Main-agent Chat**:
The existing cross-context conversation with the main agent, retaining that agent's configured access to other Sessions. It is not an exclusively Topic-owned Primary Session.

**Topic Conversation**:
An isolated OpenClaw session associated with exactly one Topic at a time. Reassignment preserves its identity, transcript, and originating-Topic provenance without inheriting another Topic Conversation's transcript.

**Closed Conversation**:
A read-only Topic Conversation omitted from active Chat defaults while remaining searchable and reopenable. A Primary Session must be replaced before it can be closed.
_Avoid_: Archived Conversation, deleted Conversation

**Topic Search**:
A search across a Topic's Notes and Topic Conversations, including migrated history in its Primary Session, whose results identify their authoritative source.

**Topic Analysis**:
The scheduled or manual background process that evaluates eligible Topics for potential Structural Changes. A quiet run creates an Activity Record only; decision-ready findings become proposals in Topic Review.
_Avoid_: Topic Review, Space Analysis, Space Gardening, gardening

**Topic Review**:
The single grouped Action Card through which the user reviews one or more Structural Change Proposals produced by Topic Analysis. The Topic Review is one Attention Item; its proposals are not separate Attention Items.
_Avoid_: Topic Analysis, Space Review, Space Gardening, gardening

## Lifecycle and structure

**Convention-managed Source**:
A Note Folder name, location, or Session display label that follows the Topic creation convention until explicitly customized. Confirmed Topic renames and recategorizations update it without changing source identity.

**Source Recovery**:
The visible condition in which a Topic retains its identity while a referenced Note Folder or Session cannot be resolved safely. Dependent writes remain blocked until the source is verified and relinked, restored, or explicitly replaced.
_Avoid_: automatic repair, inferred rebinding

**Structural Change**:
A confirmed change to Topic classification, source ownership, Primary Session selection, archival state, or merge-and-split topology. Agent-proposed Structural Changes require a gated Action Card; direct user actions receive an immediate preview and confirmation.
_Avoid_: maintenance, background cleanup

**Structural Change Proposal**:
A decision-ready recommendation produced by Topic Analysis for one exact Structural Change. Multiple independently decidable proposals may appear within one Topic Review.
_Avoid_: suggestion, recommendation, Attention Item, Action Card

## Attention and activity

**Automation Report**:
An automation's reported output, distinct from a durable knowledge Topic. It may relate to a Topic without owning a Note Folder or becoming an Attention Item merely because it was delivered.

**Attention**:
The user-facing Global Dashboard inbox of non-terminal Attention Items that currently require a decision or action.
_Avoid_: notifications, activity feed

**Attention Item**:
A deduplicated representation of something that currently requires the user's attention, including an operational condition or due Reminder.
_Avoid_: notification, activity

**Action Card**:
The Global Dashboard presentation of an Attention Item, exposing source-appropriate actions and navigation.

**Activity**:
The user-facing, read-only global history of Activity Records.
_Avoid_: Attention, notification feed, audit log

**Activity Record**:
One execution, maintenance, or outcome record presented in Activity. When its condition requires user action, Command Center creates or updates a separate Attention Item rather than making the Activity Record actionable.
_Avoid_: Topic task, To-do

**Reminder**:
A lightweight commitment associated with a Topic and scheduled through OpenClaw's internal scheduler. It becomes an Attention Item when due.
_Avoid_: Workboard item, OpenClaw Task

**Renovation Requirement**:
An unresolved renovation commitment identified by an exact durable subject, such as buying one specified item, returning its predecessor, or completing installation. A purchase may satisfy only the Requirement it explicitly names.
_Avoid_: shopping-list text, inferred match

**Replacement Purchase**:
A purchase explicitly recorded as a substitute for an existing item. It does not itself resolve the separate return, refund, or resale commitment for the replaced item.
_Avoid_: exchange, completed replacement

**Activated Stage**:
A renovation stage the user has explicitly marked as underway. Its exact outstanding prerequisites may qualify for Attention as blockers until the stage is deactivated or each Requirement is resolved.
_Avoid_: inferred stage, planned stage
