# Supplier outbound requests

The outbound owner reviews an exact Topic revision, provider account, recipient, subject, body, attachment references and revisions, send window, and permitted provider outcome. The approval digest covers the operator and operation ID as well as those fields. The operator grant must still authorize that digest when the request is dispatched.

The first dispatch claims its logical operation in the existing SQLite journal. The provider receives the same operation ID and digest and must check the current grant and approved source revisions at its effect boundary. A duplicate caller reads the journal. It has no authority to send a second message or submit another ticket.

An uncertain dispatch is reconciled by operation ID and digest. An empty search leaves the effect uncertain. An authoritative refusal can close it only when the provider has closed the dispatch key. An exact acknowledgment must identify the provider result, result version, case, and acceptance time within the approved window.

The receipt and Waiting item publish together. The case identity uses the same provider account, Topic and case ID as scoped email intake. A matched quote can advance that case to Attention. An optional follow-up time brings a waiting case forward for review.

Supplier Requests opens from the Topic Page. The authenticated review API returns the exact draft and approval digest. The authenticated action API applies or reconciles that digest. Reloading the page retrieves an uncertain draft owned by that operator and Topic. The page offers reconciliation until a definitive result is recorded.

Quote acceptance includes the quote identity, revision, scope, terms, expiry, price and planned payment date in the approval. A supported provider must return the authorized current quote before dispatch and condition the acceptance on the same exact quote revision at its effect boundary. Its receipt must prove that quote and amount. An uncertain result stays outside the expected cash plan. An acknowledged result contributes one planned payment, with the receipt identity visible in Finances. A linked decision advances only if its original revision still matches. The receipt remains available when a competing decision needs review.

For an Outlook quote, the operator can prepare an acceptance email from the reviewed original. The approval covers the quote reference, exact Outlook message version, recipient, expiry, optional AUD amount and full text being sent. Outlook reads the selected mailbox and folder at review and immediately before dispatch. The sent receipt opens a Waiting item for supplier confirmation. The sent email leaves expected cash and the linked decision unchanged.

The operator reviews a reply to that exact verified acceptance in the same Outlook grant and Topic. The reply must come from the approved supplier, reference the same quote and match the approved amount entered by the operator. Recording the confirmation keeps the original sent receipt, saves the reviewed reply as evidence and resolves Waiting. The operator supplies the planned date and can choose an active Finances Topic. Its reviewed revision must still match at commit. One planned payment appears in the selected Topic. Its evidence disclosure resolves the original supplier reply through the current Outlook grant in the source Topic. An exact retry returns the original publication. A competing confirmation, date or destination leaves the saved plan intact.

Appointment calls require a provider with a calling adapter. The approved request identifies the provider, booking request, appointment type, time window, maximum fee and permitted disclosures. The adapter introduces Life as acting on the operator’s behalf and checks the exact proposed appointment before booking. Voicemail and offers outside the approval return for review. A definitive non-booking outcome must close the provider’s dispatch key.

A confirmed booking receipt identifies the exact appointment and slot. Its Planner entry and receipt publish together. An interrupted call remains uncertain until the original provider result can be checked, and another approval for the same unresolved booking request cannot place a second call.

The isolated fixture uses a separate SQLite provider store and fictional recipients. The production adapter, confirmation of completed check-ins, and standing permission require separate qualification before activation.
