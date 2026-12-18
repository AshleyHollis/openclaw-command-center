# OpenClaw Command Center

Command Center is an OpenClaw external plugin for a full-size personal command-centre interface inside OpenClaw's Control UI.

The first-release scope provides existing Topics, read-only Notes, preserved Imported History, and linked Conversations in OpenClaw's native Chat. Deferred features remain disabled.

## Native Topic workspace

This integration requires the matching host build with native plugin panels and the optional main-pane promotion contract; it is not enabled by installing an arbitrary upstream package with the same version label.

1. Open **Topics** and choose **Organize Conversations in native group** for a Topic. Setup groups its existing ungrouped linked Conversations, preserves manually assigned groups, and does not change Notes ownership.
2. Expand the Topic-named group under native **Sessions** and select a Conversation to continue in native Chat.
3. Choose **Topic Notes** from the native side-panel selector. The panel resolves that exact Conversation's existing Topic binding.
4. Click a Note to read it in the main pane, with Chat alongside. Use native swap, focus, and resize controls to arrange the panes.

Groups are presentation, not an ownership boundary. A new Chat created with the native group **+** is not automatically linked to a Topic. Use the Topic's **New Conversation** form for a linked Conversation, then run group setup again. Unbound Chats show an explanation rather than guessing a Notes folder. Ordinary Notes open read-only. Grouping preserves the existing Note folders.

### Pool treatment history

An existing Topic Note can opt into the Pool Log view with one fenced `pool-log` block. **Reading** shows the latest checks and treatments first, with older entries available on demand. **Source** shows the original Markdown. A configured household routine can open that Note by its exact Topic and Source Reference and return to the Dashboard for completion.

Start the block with ` ```pool-log ` and end it with ` ``` `. Leave it empty for a new log. Each record inside the block is a single JSON line with a unique UUID `id`, UTC ISO timestamp `at`, `kind` of `check` or `treatment`, an optional `readings` string, and an `additions` array. Each addition records `product`, numeric `amount`, and `unit`. An empty `additions` array represents a check with no treatment. The Pool Log form saves or corrects one record at a time through the Topic Note owner. **Create restock to-do** optionally sends one linked manual card to native Workboard for an entry with recorded additions.

For installed verification, run `test/real-host.acceptance.test.mjs` with `COMMAND_CENTER_ACCEPTANCE_SCENARIO=native-pool-log`, a sealed candidate, and the controller-issued isolated Linux host descriptor. The scenario creates a fictional Topic, Note, routine, and linked Conversation in a disposable Gateway. It verifies the Note bytes, conflict and save recovery behavior, and Workboard card readback.

### Conversation models

On hosts that support inherited catalog models, new Topic Conversations follow the target agent’s default model, including later changes. Set `conversationModel` to a full `provider/model` to pin new Topic Conversations.

Existing model-locked Conversations retain their selection, including Conversations created with the former GPT-5.6 Luna fallback. The Gateway currently refuses the Default selection for a locked Conversation, and there is no supported in-place unlock. Retain the original Conversation to keep its transcript and Topic placement. [Issue #426](https://github.com/AshleyHollis/openclaw-command-center/issues/426)

For dated checklists in Chat, see [Preview an Attention plan](docs/attention-plan-preview.md).

## Stock 2026.12.1 candidate limits

Native Workboard owns ordinary card creation, start, status and evidence. **Track this plan** requires authenticated transcript source admission at Workboard's commit. Guarded bill actions require the original source and operator guard to reach the Workboard update transaction. The stock candidate refuses both writes. Completed-result review also needs the native Workboard result-review methods.

Existing Note Folder validation and Recall require the host's durable filesystem identity reader. Filing original Chat attachments also needs the accepted attachment admission contract and an authenticated browser action surface. These workflows require further qualification before the stock candidate can replace a Life release.

Private General reads current Notes directly across active, non-archived Topics. Topic Chat searches its own Topic. Omit the limit for up to eight Note excerpts, or request fewer. Larger positive integer requests still return at most eight. Recall flags omitted matches as truncated. The fresh scan can cover up to 4,096 files and 32 MiB, with a 1 MiB limit per Note. Incomplete coverage leaves the result marked partial. Topic Chat returns unavailable while an existing Note index is explicitly invalidated or its artifacts cannot be verified.

## Intended direction

- A global Home dashboard
- PARA categories for projects, areas, resources, and archived material
- Context-aware messaging through OpenClaw sessions
- Views over work, agenda, routines, and operational attention items
- Navigation into authoritative OpenClaw and Workboard records rather than duplicated stores

Product fixtures such as Cooking, Household, Vehicle, and Technology are fictional examples. They do not represent private user configuration.

## Safety

This is a public repository. Do not add real configuration, credentials, conversations, identifiers, infrastructure details, logs, screenshots, databases, or absolute personal filesystem paths. See `docs/fixtures-and-privacy.md` and `AGENTS.md`.

## Development

Issue #19 resolved the initial licensing decision: this repository is MIT-licensed. Contributions are accepted under the same MIT terms (inbound equals outbound). The isolated test harness uses only disposable fictional fixtures and does not discover or connect to live OpenClaw state.

## License

MIT. See [LICENSE](LICENSE).
