# Offline ChatGPT preview (proposed, fictional qualification only)

Follow the [official export procedure](https://help.openai.com/en/articles/7260999-exporting-your-chatgpt-history-and-data)
to request your own export. This release does not authorize real imports.
For testing, use the Paper Canopy generator and select one snapshot, not
the parent of both snapshots. On Linux with Python 3.11 or later run:

    python3 -I -B scripts/inspect-chatgpt-export.py "$selected_input"

Select a dedicated static directory or a single unencrypted, non-ZIP64
stored/deflated ZIP. No reading from a signed-in browser. No extraction,
HTML rendering, fetching attachments, ingesting messages or writing receipts.
The reader enumerates the selection; keep unrelated files outside it.
It reads conversations.json or numeric conversations-1.json (also underscore)
parts as UTF-8 arrays of objects with mapping objects and nonblank string
IDs without surrounding whitespace. If present, conversation_id must match
id. Duplicate JSON keys and non-finite numbers make that part unreadable;
the preview still accounts for the other parts.
Other file names are counted but ignored. Each part reports byte count,
record count, malformed message count and status in normalized name order.
A message without a content parts array is not supported. Empty arrays are
valid. Partial or rejected input exits nonzero. Do not treat counts as
verified Knowledge, complete provider history or approval to proceed.
No tree validation, identity reconciliation or remote recovery is implied.

Limits: 32 MiB ZIP and aggregate member size, 1 MiB central directory,
2,048 entries, expansion at most 200:1 per member, 8 MiB per conversation
part and 512 KiB per record. A refused input needs review, not silent skipping.
No support claimed for other providers or real-world format variants.

Run the offline checks with `python3 -I -B test/inspect_chatgpt_export.py`.
