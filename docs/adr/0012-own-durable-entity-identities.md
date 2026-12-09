# Own durable Entity identities in Command Center

**Accepted.** A person or company in OpenClaw Life may have records in several
systems, and an upstream upgrade or record replacement may change a source ID.
Command Center owns an opaque Entity ID scoped to its OpenClaw instance.
OpenClaw Knowledge owns its records, claims and citations.
[Decision in #319](https://github.com/AshleyHollis/openclaw-command-center/issues/319#issuecomment-7544016265)

Using the Knowledge record reference as the Entity ID would couple Entity
identity to the Knowledge record lifecycle. With a separate ID, Command Center
can retain the Entity and its link history when a Knowledge record becomes
unavailable. A replacement link needs explicit confirmation of the exact
scoped record and current revision. Original readers continue to authorize
their own evidence under [ADR 0011](0011-bind-entity-history-to-source-readers.md).
A prior Knowledge link reserves that scoped record in the original Entity's
lineage even after replacement. An explicit relink can restore it to that Entity.
Accounts, quotes, invoices and obligations retain their independent IDs.

The proposed first pilot uses one confirmed Knowledge link per established
person or company. The identity and link write contract still requires owner
qualification under #319.
