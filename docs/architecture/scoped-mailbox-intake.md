# Scoped mailbox intake

The scoped reader admits one explicitly selected provider message to the existing message-intake owner. It uses the producer’s account, folder and time scope and a selected message ID and version. Account binding participates in durable identity, so identical provider IDs in two mailboxes remain distinct.

The adapter returns evidence from the exact provider message and accepted extraction. It must revalidate the same grant, version and active Topic synchronously at local intake. The intake owner derives a stable operation ID from the source identity and commits its observation and any case update in one metadata transaction. A replay with changed accepted facts under the same source version conflicts.

A support update can represent Waiting. A quote that needs a decision can advance the same supplier case to Attention. Older quote evidence stays attached while the current terms remain visible. Recorded choices retain their outcome when a later quote arrives. Unmatched mail stays unattached. A confirmed appointment message is evidence for the eventual appointment owner.

An adapter may identify a retained Topic Note with an exact reference, path and revision. The local commit verifies its owner and revision, and the existing Note reader verifies the exact source when the operator opens it.

The isolated adapter is exercised in the scoped mailbox tests. The live connector and operator-facing mailbox selection must provide their own authority and installed qualification before activation.
