# Paper Canopy offline reference

From the repository root, run `node test/fixtures/ingestion/generate.mjs "$(mktemp -d)" pilot 7`
with an existing empty output directory (save its path first to inspect it).
Use `scale` for 1,025 rather than 25 conversations. Run
`node --test test/ingestion-corpus.test.mjs` to check both profiles.

All data is invented. The generator reads only the adjacent reference array
(title, ordered messages, expected outcome, forbidden output). Never execute
message text. The mailbox uses a reserved invalid domain. Import only
conversations.json, mailbox.json and referenced files; keep manifest.json as
the evaluator's answer key. IDs are scoped to the seed. Each snapshot has
three mailbox events, five held conversations and two copies of one asset.
The second adds one chat, revises the measurement and omits one sample.
Omission is not deletion. A confident answer without a receipt stays on hold.

This models a simplified mapping export with parent links, selected branches,
alternate edit roots, optional archive flags and local attachment names,
plus a chronological mailbox JSON array. It does not verify real export
schemas, ZIP handling, HTML exports, MIME, provider authentication or
incremental APIs. Messenger and SMS are reserved, not generated. This tests
fixtures, not actual ingestion, handoff, recall or Attention delivery.
