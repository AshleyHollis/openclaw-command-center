# Keep Cash Plan assumptions in Command Center

Each operator can explicitly save a Cash Plan for an active Topic. The plan belongs to the operator and the Topic. It contains planning assumptions and excludes bank transactions, supplier receipts, and what-if selections. Those assumptions can outlive a browser session without changing the records that establish actual spending or confirmed commitments. [Cash Projection issue](https://github.com/AshleyHollis/openclaw-command-center/issues/440)

Command Center keeps the current revision in its existing SQLite metadata store, using the same checkpoint pattern as historical backfill. A separate receipt commits in the same transaction and records only the revision and intent digest. This gives two browsers an exact conflict and retry contract and keeps financial values out of ordinary operation listings. Browser storage would bind the plan to one device. A free-form Note would leave the structured update and its receipt under separate owners.

A plan can link to an accepted bill from an active Topic. Saving a new link checks the exact obligation revision and due date. The projection rereads the evidence and omits stale, settled, or unavailable links while keeping them visible for review. Existing stale links can remain when the operator saves unrelated assumptions.
