# Proposal: source and destination authority for ingestion

Proposed for [#610](https://github.com/AshleyHollis/openclaw-command-center/issues/610).
Not an accepted ADR, migration or grant. Only fictional input is in scope for the pilot.
Access to an original, use of its contents, delivery to another instance and
cleanup are four independent decisions. A desktop login grants none of them.

## Capabilities by instance

| Source | Personal read boundary | Separate engineering read boundary | Archive | Delete |
| --- | --- | --- | --- | --- |
| Email | Existing scoped Outlook reader: exact operator, physical mailbox, collection, Topic and revision (ADR 0009) | No inherited mailbox access | No intake action; separate reviewed mailbox workflow only | No |
| ChatGPT | Proposed explicitly selected local export, pinned account, snapshot and member inventory; no online access | Only independently admitted fictional export or approved technical excerpt | No; preserve known or unknown archive flag | No |
| Messenger | Proposed selected export only, identity and participant consent unresolved; disabled | None | No | No |
| SMS | Proposed selected export only, device/account scope and consent unresolved; disabled | None | No | No |

No credential extraction, browser session reuse, private APIs or inference of permission
from file visibility. Each instance must separately authorize its own vault, Note
Folder and recipients. Neither may query the other's private evidence by link.
A technical handoff needs explicit selection, minimization, destination approval
and a separate receiving receipt. Mixed personal content stays behind. Until the
transfer policy is decided, exercise the handoff with synthetic data only.

## Existing owners before #632

- The provider or selected read-only export remains the original. Preserve message
  IDs, edits, branches, attachments and gaps; never replace native active Sessions
  or turn automation reports into knowledge Topics (ADR 0005).
- The adapter validates a snapshot manifest and checks source-specific grants.
  Reuse Intake (#260) for durable admission by scope, source identity and revision,
  exact outcome IDs, review status and exceptions. Store references, digests and
  coverage, not raw bodies or file copies in plugin metadata. Keep discovery
  progress separate from successful extraction: advance only after admission.
  Reconcile overlap and continuation positions (#262); absence is not deletion.
- Native Knowledge owns claims in the selected agent and vault. Reopen evidence
  at the exact revision, original hash and cited range before answering (ADR 0011).
  Extraction alone never verifies a claim. The bound Obsidian Note Folder owns
  Note content. Require separate write permission and current binding or leave
  a proposal in Intake. Never overwrite a user correction on replay.
- Command Center Activity records execution results, not source content or tasks.
  Keep unresolved technical failures in Intake. The Open Loop owner retains
  assertions, corrections, suppression and review decisions; quiet Attention
  projects only a concrete actionable decision (ADR 0006). Neither review nor
  dismissal authorizes source mutation.
- Original and attachment owners control retention independently. Intake can
  reference their verification receipts, not declare a copy durable on their
  behalf. Keep outcome lineage and human decisions across replay. Missing
  originals invalidate verification; never prune on successful delivery, an
  expired selection or a missing snapshot member.

## From export to cited answer

In Paper Canopy, the assistant suggests red. The user rejects red and confirms
blue. The selected branch's user message, not the suggestion or a title match,
supports “blue” (fixture seed 7, chat paper-7-0, message paper-7-0-m2).
Keep this quiet; there is no outstanding action.

```mermaid
sequenceDiagram
  actor Operator
  participant Source as Selected export reader
  participant Intake
  participant Vault as Knowledge owner
  Operator->>Source: Select snapshot and scope
  Source->>Intake: Admit revision and branch evidence
  Intake->>Vault: Request separately authorized claim
  alt Source and vault still current
    Vault-->>Intake: Exact claim receipt
    Operator->>Vault: Request cited answer
    Vault->>Source: Recheck authorized original and range
    Source-->>Vault: Confirm revision and user message
    Vault-->>Operator: Blue with citation
  else Grant revoked or binding changed
    Source-->>Intake: Access unavailable
    Intake-->>Operator: Authorized status only; hold outcome
  end
```

Check the signed-in request's authority at read and publication. Missing,
changed or revoked account, selection, source grant, vault or destination:
stop the affected operation, withhold stale evidence and unpublished results,
retain only permitted recovery metadata and require fresh admission. Do not
silently substitute the default account or retry under broader access.
A worker cannot inherit a signed-in request. Existing scoped mailbox operations,
Intake review, authorized exact operator Knowledge reads and fictional parsing
need no new host primitive. Scheduled Knowledge access remains disabled unless
the owner enforces the exact per-occurrence record set through publication,
including plugin retirement (#526); a plugin hook or general audience is not
equivalent. Direct native transcript publication likewise needs its owner fence.

## Decisions still needed

Record in #610 before implementation: export identity and consent, retention
periods and receipt ownership for imported files, permitted cross-instance
redaction and withdrawal, and exact worker authority. No new durable state is
proposed here. If existing receipts cannot represent an accepted boundary,
require a separate versioned, restart-safe migration (ADR 0002), verified backup,
read compatibility and tested restoration before enabling writes. Roll back a
reader by disabling new admissions, preserving receipts and reconciling pending
outcomes; never delete originals or replay external effects on downgrade.
