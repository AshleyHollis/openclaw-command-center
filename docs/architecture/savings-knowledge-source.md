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
- Enter annual premiums and excesses in Australian cents. Use matching terms for the same cover across records. Use `null` when you have yet to verify cover, exclusions, excess, or effective dates. The coverage gap uses the last date of current cover and first date of proposed cover as inclusive dates.
- An `evidence` value can point to the exact provider evidence in the same Knowledge store. When omitted, the view links back to the selected comparison record.
- When the saved attachment disappears and its Knowledge record has one available verified comparison attachment, Savings Review can preview the replacement. **Watch this reviewed version instead** updates the existing watch. The replacement contributes to upcoming opportunities after that confirmation.
- The in-app review date determines what is due. Offers expiring within a week and renewals within 30 days appear under **Coming up**. The source records the review interval independently of any reminder schedule.
- Planner shows the next date for each active Topic with a review cadence saved by the signed-in operator. The dashboard shows due reviews. Both open the exact Topic's Savings Review. Completing a review advances the date and pausing it removes the entry. This calendar projection creates no Automation or Reminder.
- In **Native Savings Review Reminder**, explicitly schedule delivery from the saved cadence. The schedule uses a fixed interval of 24 hours per selected day, anchored at 9 am on the reviewed date in the displayed timezone. After a daylight-saving change, the local hour can shift. Command Center stages one disabled Reminder per operator and Topic through the Scheduler's declaration key and waits for a bound native receipt before enabling it. OpenClaw owns the native job and the main-session system event. Review the current native schedule in this panel. Changes to the in-app cadence take effect on the Reminder when you explicitly schedule them. Pause the Reminder here to stop delivery.
