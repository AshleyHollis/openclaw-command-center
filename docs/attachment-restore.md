# Recover originals after a detached restore

Command Center can reopen a completed original attachment filing after an
explicit Note Folder rebind when the release owner supplies verified detached
restore evidence. The normal Gateway attachment Check, Open and document read
commands consume that evidence. They retain the original filing and filesystem
operation records. New filing, unresolved attempts and an ordinary unrelated
folder replacement use their existing authority.

The release owner's protected launch supplies
`COMMAND_CENTER_ATTACHMENT_RESTORE_PROOF_PATH` and
`COMMAND_CENTER_ATTACHMENT_RESTORE_SHA256`. Both must be set together. The
digest identifies the exact admitted UTF-8 file bytes and comes from verified
release evidence. A local file, matching content, or operator-selected digest
alone cannot establish the original filing's lineage. Keep the proof readable
by the Gateway and non-writable by its group or other users. Configure the
approved digest through the release owner. The proof file must be a single
regular file at a canonical absolute path. Use no environment variables for
normal startup without detached provenance.

The version 1 envelope has these fields:

| Field | Required value |
| --- | --- |
| `schemaVersion` | `1` |
| `purpose` | `command-center-attachment-restore` |
| `backupManifestSha256` | Exact verified backup manifest digest with the `sha256:` prefix |
| `captureSha256` | Exact capture witness digest with the `sha256:` prefix |
| `documents` | Between one and 1000 unique workspace-relative paths and operation-pair digests, with the entire file at most 2 MiB |

Each document has `workspacePath`, `attachmentDigest`,
`operationPairDigest`, `restoredWorkspace`, `restoredFile` and
`restoredChain`. Workspace, File and every Chain entry carry the persistent
filesystem identity fields `version`, `ino` and `birthtimeMs`. The chain
starts at the Note Folder and ends at the parent directory of the file. The
operation-pair digest is SHA-256 of the UTF-8 JSON array of the retained filing
and its applied Note filesystem operation, in that order. Each row is an array
of logical operation ID, Topic ID, operation kind, state, intent JSON string
and result JSON string. All digests use the `sha256:` prefix.

The backup owner must measure the original object in the immutable backup
source, verify its exact exported membership, and issue the replacement
identity after final staging. It must account for every eligible restored
filing it claims to cover. The plugin verifies the existing explicit rebind,
the saved source scope and terminal operations, and the current filesystem
object before returning a receipt or file bytes. Workspace-relative paths are
checked against the configured canonical Note root, including nested Topic
folders. Unrelated Topic edits can advance the Topic revision while the
original Session, Note Folder binding and exact restored file remain valid.
A copy with a matching path and digest requires this same verified restore
evidence. A backup that never
captured the original witness cannot reconstruct it from the detached copy.
