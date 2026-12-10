# Savings Review Knowledge attachments

In Finances, open **Watched deals and insurance renewals**. Load a verified JSON attachment from an explicitly selected Knowledge record. Use product identifiers and pack sizes that match the original offer evidence.

```json
{
  "schemaVersion": 1,
  "review": {"lastOn": "2026-10-06", "everyDays": 14},
  "products": [
    {
      "productId": "example-soda", "name": "Example soda", "size": 250, "unit": "ml", "count": 4, "quantity": 3,
      "usual": {"productId": "example-soda", "size": 250, "unit": "ml", "count": 4, "provider": "Usual shop", "cents": 800, "available": true, "checkedOn": "2026-10-18", "expiresOn": "2026-10-22"},
      "offers": [{"productId": "example-soda", "size": 250, "unit": "ml", "count": 4, "provider": "Example shop", "cents": 650, "available": true, "checkedOn": "2026-10-18", "expiresOn": "2026-10-22", "evidence": "fictional-offer-record"}]
    }
  ],
  "policies": [
    {
      "name": "Example home policy", "renewalOn": "2026-11-06",
      "current": {"provider": "Example Mutual", "premiumCents": 120000, "excessCents": 50000, "cover": ["Storm", "Flood"], "exclusions": [], "endsOn": "2026-11-05"},
      "quotes": [{"provider": "Example Cover", "premiumCents": 98000, "excessCents": 80000, "cover": ["Storm"], "exclusions": ["Flood"], "checkedOn": "2026-10-18", "expiresOn": "2026-10-22", "startsOn": "2026-11-08", "evidence": "fictional-quote-record"}]
    }
  ]
}
```

- `quantity` is the planned number of packs. `count` is the number of items in one pack. The unit price is per litre, kilogram, or item based on `unit` (`ml`, `g`, or `each`). Available exact matches with a current usual price contribute to estimated savings.
- Set `cents` to `null` when the evidence does not show a pack price. The comparison retains the observation and its original evidence. It calculates no unit price, total, or saving for an unpriced offer. An unpriced usual price also leaves the saving unverified.
- Enter annual premiums and excesses in Australian cents. Use matching terms for the same cover across records. Use `null` when you have yet to verify cover, exclusions, excess, or effective dates. The coverage gap uses the last date of current cover and first date of proposed cover as inclusive dates.
- An `evidence` value can point to the exact provider evidence in the same Knowledge store. When omitted, the view links back to the selected comparison record.
- For a local retailer comparison, set the product's `market` to its shopping `area` and fulfilment `channel`. Use `in-store`, `pickup`, or `delivery`. Each local usual price and offer also records the checked `store` in its `market`. A price with a missing or different area or channel stays visible with its savings unverified. `listingUrl` can link to the original HTTPS retailer listing.
- For a store-specific watch, add the displayed `store` to the product's `market`. Both the usual price and offer must match that store, area and channel to establish a saving. A different store's offer remains visible with its source in Savings Review. Cooking and Coming up use the selected store when filtering offers.
- Open a watched comparison to choose its exact listing, a connected Computer Use node for Edge, and a local daily check time under **Daily retailer collection**. Life checks the referenced attachment in the current Knowledge store and verifies the chosen node's advertised Computer Use commands before saving. If a saved node disconnects, reconnect it or select another eligible node after refreshing. Older settings can be opened before a node has been selected. Collection settings are independent of the review cadence. A compatible reviewed version advances the configuration's attachment reference. Stopping the configured watch removes its collection settings. Saved settings await activation.
- **Review daily schedule** uses the authenticated Savings Review request and the saved Topic and watch revisions. It rechecks the exact Knowledge attachment, listing and connected node before showing the pack, store, fulfilment and daily local time. Review is a read-only preflight for activation.
- **Stage disabled schedule** records approval against the reviewed watch and open Primary Conversation. That operator's native turn can stage the exact disabled job. The Conversation's model needs image support and its tool policy must admit Computer Use and `command_center_prepare_retailer_refresh`. **Check staged schedule** verifies the stored native creation receipt against the current Scheduler job and revision. Staging leaves daily collection paused.
- **Enable daily collection** rechecks the saved source, connected node and original staged revision. OpenClaw saves the enable operation's identifier with its conditional job update. If the response is interrupted, **Verify schedule activation** can recover the original request from that identifier. Scheduled capture requires the verified enabled revision.
- For a delivery observation, record the verified fee per order in `deliveryFeeCents`. Use `0` for verified free delivery and `null` or omit the field when the fee depends on an unverified order total or delivery slot. Savings Review and Cooking display the fee beside the item total. Pack totals, unit prices and estimated savings are item amounts.
- If a promotion applies to multiple packs of the exact watched product, keep the regular single-pack price in `cents`. Add `multibuy` with `packCount`, the bundle's `totalCents`, and its `maxBundles` per purchase. Use `null` for `maxBundles` only when the terms verify there is no cap. Life applies the price to whole eligible bundles and prices remaining packs at the regular price from the same offer.
- When the saved attachment disappears and its Knowledge record has one available verified comparison attachment, Savings Review can preview the replacement. **Watch this reviewed version instead** updates the existing watch. The replacement contributes to upcoming opportunities after that confirmation.
- Offers expiring within a week and renewals within 30 days appear under **Coming up across watched sources**. **Open comparison** takes you to that offer or renewal using the current review date. The adjacent link opens the original Knowledge record. The source records the review interval independently of any reminder schedule.
- Planner shows the next date for each active Topic with a review cadence saved by the signed-in operator. The dashboard shows due reviews. Both open the exact Topic's Savings Review. Completing a review advances the date and pausing it removes the entry. This calendar projection creates no Automation or Reminder.
- In **Native Savings Review Reminder**, explicitly schedule delivery from the saved cadence. The schedule uses a fixed interval of 24 hours per selected day, anchored at 9 am on the reviewed date in the displayed timezone. After a daylight-saving change, the local hour can shift. Command Center stages one disabled Reminder per operator and Topic through the Scheduler's declaration key and waits for a bound native receipt before enabling it. OpenClaw owns the native job and the main-session system event. Review the current native schedule in this panel. Changes to the in-app cadence take effect on the Reminder when you explicitly schedule them. Pause the Reminder here to stop delivery.

## Publish a refresh

Life can use the optional `command_center_prepare_retailer_refresh` tool with an exact watched attachment and a retained observation. The watched product must specify the checked store and have a single matching offer for the exact listing, pack and fulfilment. Supply the original attachment text and digest, the shopping timezone, the observed time, and the retained observation's record and digest. A current in-scope observation with known stock status returns candidate bytes, an attachment digest and a filename. An unavailable or unpriced offer remains available for review without contributing to savings. Stale observations and listings with a mismatched scope or unknown stock status return a status instead.

In a scheduled run, `collection-scope` returns the approved listing, Knowledge record and digest, node and time zone for that native job. Pass the returned node and digest to `begin-capture`. Life checks the job's original staging receipt, enabled declaration, current watch and exact Primary Conversation before admitting capture. The job can list windows on the approved node and read one of its observed Edge windows. Other Computer Use calls are refused. `capture-status` rechecks the approval before returning the current receipt and observed time. Supply that receipt's `captureRef` and time when preparing the candidate. A later desktop call invalidates the receipt. A candidate must match the exact listing, pack, store, fulfilment and time zone selected for the job. Preparation still uses the supplied listing facts and retained Knowledge evidence. The publishing owner must recheck the collection grant, current watched attachment and Knowledge record at commit.

1. Use the same Knowledge store and record as the watched comparison. Get the watched attachment's SHA-256 and read the current record revision, hash, and attachments.
2. Prepare a complete version 1 comparison. Set `refresh.replacesSha256` to the watched attachment's lowercase SHA-256 and `refresh.observedOn` to the observation date as `YYYY-MM-DD`. Use the exact product and fulfilment scope in the supporting evidence. Retain the evidence links and record the provider's checked date and any verified expiry.
3. Attach the comparison as `application/json` with a name ending in `.<watched-sha256>.savings-refresh.json`. Check that the attachment receipt matches the new bytes. Publish to the same record with its expected revision and hash, including the existing attachments and the new receipt. Reopen the published record to verify both versions are available.
4. Open **Refresh watched sources** in Savings Review and preview the candidate. **Watch this reviewed version instead** advances the watch to that exact version. Until approval, the upcoming offers and renewals continue to use the currently watched attachment.

Opening an update directly from Knowledge also previews it. Saving it requires a match against the current watched version, including its Knowledge store, record and attachment digest. A future observation or an update for a version that has since been replaced remains available for inspection.
