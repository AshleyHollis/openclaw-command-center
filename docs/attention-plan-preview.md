# Review and follow through on an Attention plan from Chat

`command_center_preview_attention_plan` is optional. On a compatible installation, allow the
exact tool name in the intended Chat agent's tool policy. The host must supply current V2
tool invocation authority. The tool has no Topic, Note, workspace, or scheduler access.
To disable preview, remove the tool from the agent policy.

On a host that supplies individual Conversation read authority,
`command_center_discover_attention` can identify the current Topic, list its
linkable Notes and Attention cards, and find plans saved from this Conversation.
Use `planId` to look up a particular plan. Operators with workspace access can
find other Topics through Topics and open the intended Conversation there.
Allow the exact tool name in the agent policy. Ask
in a direct turn in the signed-in Topic Conversation. The host requires a
current Conversation grant and a transcript without an active public share. A shared
token alone does not establish individual Conversation authority. OpenClaw may
keep the tool definition in the conversation's cached prompt and refuse its use
on a turn without the grant. Card results support state, source kind, and due-time filters.
Note results include the exact reference and current
revision for review. For verified notification and delivery status, use the
card's reminder review in Attention.

Ask the agent to preview a plan in a named timezone, then review the proposed steps. Use
the same draft plan and step IDs when requesting edits. Each step has a title, a completion
condition, an optional dependency or deferral reason, an optional planned field, a due field,
and a reminder field.
The preview reads the draft in the current call and has no persistence or external effects.

- Use the planned field for when to do the work and the due field for its deadline.
  Each accepts a calendar date, a local date and time, or none.
- A reminder field can have no reminder, one occurrence, or a daily range of up to
  90 calendar days with a proposed channel and an optional early stop condition.
  The channel and stop condition need verification before any future scheduling.
- Review the local time, timezone, UTC offset and exact instant for one-off times.
  Supply a displayed offset for an ambiguous one-off time. Change a nonexistent local
  time or a daily time that encounters a gap or fold.
- A draft holds up to 20 steps. A dependency remains blocked in the draft. A deferred
  step retains the reason. To apply a draft, review and confirm it in the signed
  Attention controls for the original Conversation.

## Current compatibility

| Path | Existing owner | Supported workflow | Limit or prerequisite |
| --- | --- | --- | --- |
| Topic, Conversation and Notes | Topics, native Sessions and Topic Notes | Page the current Topic's authorized cards and linkable Notes. Review validates the exact Note reference, revision and optional unique top-level heading. | Conversation discovery requires an individual read grant on a host that exposes it. Active public shares suspend discovery. Note bodies stay with the Note owner. |
| Review and capture | Attention Inbox, Quick capture and Open Loops | Review a plan or a batch organization request, then apply the authorized changes and inspect the per-item receipts. | Applying changes requires Conversation write access and the native permission for the selected action. A batch can contain up to 20 items. |
| Conversation Plan tracking | Native Workboard and Open Loops | Revise selected unfinished Attention steps while preserving completed history and manual edits. Existing Workboard tracking has its own controls. | A dependent step can be created after its prerequisite completes and the operator confirms the refreshed plan. |
| Reminders and delivery | Native Reminder and Cron | Schedule one-off or bounded daily reminders, review delivery evidence, reschedule or snooze pending notifications, skip a daily occurrence, and stop a series. | This path supports `main-session` delivery. A daily snooze stays on the reviewed calendar day. The operator confirms that an early stop condition occurred. Use the linked reminder review for verified delivery status. |
| Completion and observations | Inbox actions, Open Loop decisions and Pool Log | Review and record reported outcomes. A linked Pool Log entry has its own save status and recovery path. | Pool Log entries record validated reports of checks or treatment already performed. Other external actions remain outside this workflow. |

The existing authenticated Open Loop inventory RPC accepts optional filters for exact
Topic ID, lifecycle state, linked evidence kind, and a due-instant range. The range
includes its start and excludes its end. Send the same filters with the next cursor.
Calendar-only due dates retain their existing representation. This RPC uses the same
operator policy as the existing inventory. A signed native request can instead supply
both the Conversation key and its current Session ID. OpenClaw must admit the Session
read for that caller. Command Center then derives the exact linked Topic and pages
the Topic's shared cards and plan cards from that exact Conversation. In this
mode the request cannot supply a Topic filter.
The Chat tool uses the read authority granted to the signed-in Conversation.
Install a Gateway with native Session read registration and request-scoped
Session management to use the full workflow. The pinned predecessor can attest
its shared-credential system owner for workspace access. Individual workspace
access requires the newer Gateway's role decision. Maintaining a plan card from
Inbox requires a current native management grant for its original Conversation.

For signed review, call `command-center.v1.attention.plan-preview` with the exact
Conversation key and current Session ID. Without a draft, it loads the latest
assistant proposal in a fenced `attention-plan` block from the signed native Chat
history. The Topic’s Conversation row offers **Review Attention draft**. Expand
**Edit draft** and run **Preview edits** before confirming any changes. A step can name an existing Note
by its `referenceId` and `observedRevision`, optionally with an exact heading.
The response includes the reviewed digest, Topic revision and verified Note labels.
The Note data stays in its existing owner. Heading names must identify one top-level
Markdown heading in that revision. Missing, foreign or changed sources prevent a
new confirmation. A linked Note may be up to 256 KiB.

A signed Gateway operator with current read and write access to the Conversation can submit
`command-center.v1.attention.plan-confirm` after review. Include the original
Conversation key and Session ID, the Topic revision
from the scoped inventory, the reviewed draft and its `previewDigest`, and one stable
`logicalOperationId` for retries. Command Center records ready cards and the receipt
atomically. Blocked and deferred steps stay visible in the receipt.
An invited reader can inspect the shared review. Applying a plan or changing
its cards from Inbox requires full Conversation write access.
When the Gateway requires a Session target for reads, use the authorized
Conversation for Attention inventory and review. Workspace-wide Inbox,
Dashboard, and other unscoped workspace views require workspace access.
After an exact prerequisite card in the same Conversation is completed, review
the plan again to release the dependent step. Reviewed completion does not
create a dependent card until the operator confirms the refreshed plan. A
skipped or reopened prerequisite keeps its dependents blocked.

To revise a saved draft, keep its plan and step IDs and add `"revise": true`
to each step you want to change. Preview the edits before confirming. An
eligible step can change its title, completion condition, planned time and due
date. The review preserves completed or skipped cards and cards changed
outside the plan. If an Inbox edit lands after review, refresh the review
before confirming. Use the linked Reminder controls to change notification
times.

From the Dashboard's pinned Topic or a Topic's Planner, choose **Organize Topic
cards**. Select **Organize Attention cards** beside the intended Conversation.
Choose one action and up to 20 cards, then select **Preview selected cards**.
Review the card states and linked reminder effects before confirming. For planned
work and review times, enter a UTC time or a date and time with an explicit
offset. Use **Reschedule notification** for a notification time change.

To start in Chat, ask the agent for a batch change in the original Topic
Conversation. The assistant can propose an `attention-organization` JSON block
with a `selection` of exact card IDs and revisions and one `organization`
action. Choose **Load batch from Chat** to review that proposal against the
current cards. Select **Confirm selected changes** to apply the reviewed batch.

The batch receipt gives each card's result. If another edit changed a reviewed
card, refresh and review that card again. If the reply was lost or a reminder
needs reconciliation, **Retry same batch** uses the original review and
confirmation ID. To reopen a single completed or cancelled task, use
**Reopen task** from the Inbox inventory or Planner. A reopened card keeps its
prior reminder history and any accepted reminder stop.

The candidate schedules one-off and bounded daily reminders through native Cron for
an authenticated operator with `operator.admin`. The available channel is `main-session`.
Each daily occurrence retains the reviewed local time and has a separate native job ID
and receipt. Retrying repairs or verifies the exact occurrences. Attention keeps the
linked card as the work item and suppresses an additional Reminder projection when it
can verify the original native job binding.

If the reviewed stop condition happens early, use **Stop daily reminders** in the
confirmation receipt or reopen the original draft review. This records the stop before disabling the exact scheduled jobs.
The operator confirms the condition, and the stop keeps the card and any earlier jobs
or delivery history. Use **Check reminder status** to see the card state, the latest
native schedule state and delivery evidence separately. A completed native run can
have no confirmed delivery. **Posted in Chat** requires a visible assistant reply
with native provenance for that exact Cron occurrence. The status check uses the original Conversation and only
reads the Cron occurrences owned by the card.
If the card saved and a future notification is still unconfirmed after
reopening the page, use **Check reminder status**. Review the full future count
and date range before selecting **Approve notification repair**. The action
checks the linked series and schedules only missing notifications. It uses the
retained occurrence times and native job IDs.

When the review shows **Card only**, confirmation saves the card and retains the
proposed times. A scheduler administrator can review those times and approve
scheduling under **Check reminder status**.

For a pending one-off notification, open **Reschedule notification** within
**Check reminder status**. Review the new UTC time and confirm it. The existing
Reminder keeps its native job ID, and the card keeps its due date. If the save
is unconfirmed, retry the same reschedule.

To start that change in Chat, ask the agent for a new notification time in the
original Topic Conversation. Choose **Load notification change from Chat** on
the card. Compare the current and proposed times, then confirm the notification
time. A draft for an earlier card revision needs a fresh review.

For a pending daily reminder, choose **Skip this notification** beside the
specific time in **Check reminder status**. This disables that native occurrence
and preserves the task and the rest of the schedule. If the outcome is
unconfirmed, retry the same skip. Use **Stop daily reminders** for the entire
series.

Use **Snooze this notification** to move a pending daily occurrence later on the
same day in the reminder's timezone. This keeps each occurrence on its approved
calendar day and keeps the task's due date. To propose the change in Chat,
include the exact original occurrence time and the new time, then choose
**Load notification change from Chat** to review and confirm.

Use **Review outcome from Chat** on a confirmed card to load the latest assistant
proposal for that exact card. The assistant can propose a fenced
`attention-outcome` JSON object with `loopId` and `report`. The report includes a
kind and a short account of what happened. Supported kinds are `done`,
`checked-no-action`, `observed`, `deferred`, `skipped`, and `blocked`.
Deferred reports include the next review time. The operator reviews the report
and explicitly confirms it before the card changes.
A daily check with no action records the observation and keeps the repeating
card open. Completing or skipping the card records a stop for its linked
notifications. The receipt reports whether the native jobs have stopped.
When the card saved and the original Pool Log write is known to be absent,
reopen the outcome review after refreshing the linked Note. Confirming the
unchanged entry against the new Note revision preserves the saved card outcome.
If a stop remains unconfirmed, use **Check reminder status** and **Retry
reminder stop**. Reopening a card preserves the earlier reminder history.

For a card linked to a Pool Log, the operator can approve an entry for an
observed check or a treatment already performed. A check with no action has
no additions. The receipt reports whether the entry was saved after the card
decision. If the save cannot be verified, retry the same outcome to inspect or
finish the original entry.

## Enablement and rollback

Enable the approved Command Center build on OpenClaw Life. OpenClaw Code uses
native workflows. Qualify the target Gateway's exact host package and receipt
through the [release checks](agents/release-policy.md). Verify the intended
sign-in path and tool availability with synthetic data before enabling discovery.

Remove the corresponding tool name from the agent policy to disable Chat preview
or discovery. Use the original Conversation's **Check reminder status** and
**Stop daily reminders** to reconcile or retire notifications the operator
previously approved. A tool-policy change has no effect on existing Cron jobs.

The release requires no migration or backfill. Before cutover, retain the
previous immutable build and rehearse its restore. During rollback, use the
installed release owner's stopped rollback procedure. After restore, check
existing card and native reminder receipts before retrying an uncertain operation.
