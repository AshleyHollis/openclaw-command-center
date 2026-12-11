# Research and Purchases Knowledge attachments

Publish the shortlist as a JSON attachment on a Knowledge record, then load it from Research and Purchases on the Topic Page. Use Knowledge record IDs to link supporting documents and prior equipment events.

```json
{
  "schemaVersion": 1,
  "options": [
    {
      "id": "example-water-system",
      "name": "Example water system",
      "compatibility": "uncertain",
      "finding": "The supplier has yet to confirm the connection size.",
      "evidence": "fictional-specification-record",
      "quote": {
        "version": "Q-17",
        "cents": 80000,
        "checkedOn": "2026-10-18",
        "expiresOn": "2026-10-25",
        "deliveryOn": "2026-11-22",
        "evidence": "fictional-quote-record"
      }
    }
  ],
  "equipment": [
    {
      "name": "Existing example system",
      "installed": {"date": "2024-05-22", "evidence": "fictional-installation-record"},
      "manual": "fictional-manual-record",
      "warranty": "fictional-warranty-record"
    }
  ]
}
```

- Record compatibility as `verified`, `uncertain`, or `incompatible` and describe the supporting finding. References in `evidence` point to records in the selected Knowledge store.
- A quote uses Australian cents and the supplier's version or another explicit revision label. Leave unverified expiry and delivery dates empty. The review date controls expiry in the comparison. Expired and incompatible options stay visible for review.
- Record `purchased`, `delivered`, and `installed` events independently. Each event includes its own date and evidence ID.
- A purchase preview carries the quoted amount into the Topic’s Finances view for the current visit. Finances rechecks the selected attachment digest before displaying the amount. The expected cash plan stays intact while you compare timing.
