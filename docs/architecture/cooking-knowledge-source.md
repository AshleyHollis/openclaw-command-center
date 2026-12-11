# Cooking and Pantry Knowledge attachments

Publish a JSON attachment to a Knowledge record. In the Topic’s Cooking and Pantry view, paste the record ID or link and load the verified attachment. You can load recipe, pantry and price records independently or include them in one file.

```json
{
  "schemaVersion": 1,
  "recipes": [
    {"name": "Example rice bowl", "ingredients": [{"ingredient": "Rice", "quantity": 0.7, "unit": "kg"}]}
  ],
  "pantry": [{"ingredient": "Rice", "quantity": 200, "unit": "g"}],
  "prices": [{"ingredient": "Rice", "quantity": 500, "unit": "g", "cents": 320, "available": true, "checkedOn": "2026-10-18", "validThrough": "2026-10-21"}]
}
```

- Each listed recipe describes the quantities for one meal. Use the same ingredient name across sources. The planner accepts `g`, `kg`, `ml`, `l`, and `each` and converts comparable quantities.
- Use `0` for confirmed empty pantry stock and `null` for unknown quantities. Select the intended pantry records. If selected records disagree, the grocery list flags the affected item for review.
- A price applies to one pack. State availability as `true`, `false`, or `null` and use `null` for an unchecked amount. A price check applies on its checked date and through `validThrough` when provided. The estimate buys whole packs.
- Meal changes update the current grocery estimate. If some ingredients need checking, the view shows a priced subtotal and the affected items.
