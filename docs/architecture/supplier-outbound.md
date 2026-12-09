# Supplier outbound requests

The outbound owner reviews an exact Topic revision, provider account, recipient, subject, body, attachment references and revisions, send window, and permitted provider outcome. The approval digest covers the operator and operation ID as well as those fields. The operator grant must still authorize that digest when the request is dispatched.

The first dispatch claims its logical operation in the existing SQLite journal. The provider receives the same operation ID and digest and must check the current grant and approved source revisions at its effect boundary. A duplicate caller reads the journal. It has no authority to send a second message or submit another ticket.

An uncertain dispatch is reconciled by operation ID and digest. An empty search leaves the effect uncertain. An authoritative refusal can close it only when the provider has closed the dispatch key. An exact acknowledgment must identify the provider result, result version, case, and acceptance time within the approved window.

The receipt and Waiting item publish together. The case identity uses the same provider account, Topic and case ID as scoped email intake. A matched quote can advance that case to Attention. An optional follow-up time brings a waiting case forward for review.

Supplier Requests opens from the Topic Page. The authenticated review API returns the exact draft and approval digest. The authenticated action API applies or reconciles that digest. Reloading the page retrieves an uncertain draft owned by that operator and Topic. The page offers reconciliation until a definitive result is recorded.

The isolated fixture uses a separate SQLite provider store and fictional recipients. The production adapter, confirmation of completed check-ins, and standing permission require separate qualification before activation.
