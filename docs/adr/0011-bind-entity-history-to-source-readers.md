# Bind Entity history to responsible source readers

## Status

Accepted for the bounded read-only pilot. Applies to the reader in #319 and the projections in #322 and #323.

## Decision

A configured Entity is an exact person or company record in one Knowledge agent and vault. The administrator selects evidence by current record hash, original hash and inclusive line range. For a Topic source the catalog also names the exact Topic, Source Reference and relative path. A retained Knowledge citation instead names its exact evidence path and returns only the owner-verified range. That path never confers Topic or Session access.

Command Center owns the bounded catalog projection. It uses the current Gateway operator request for Knowledge. It verifies the native vault snapshot again before releasing any rows and retains exact Note or filed-document leases through publication. A catalog uses one native agent and vault per configured source. A moved, revoked or changed source cannot contribute any label, claim, history count, cursor or related work.

The first protected claims cover phone, email, address and employment. Fields live in owner-supplied slots, so independent contacts and simultaneous roles can coexist. Effective dates are half-open day ranges. An unknown effective start never proves currentness, and an observed or imported date never substitutes for it. Purpose-scoped corrections apply to an exact assertion lineage. Competing applicable corrections remain conflicts. Preferences mark a current exact lineage without hiding other values. A derived copy retains lineage and never replaces the original as the current witness. The catalog only binds evidence already admitted by its owners.

The catalog carries separate related Open Loop references with exact stable subject and Topic ownership. Opening related work rereads the independent record. A Knowledge record or Topic citation cannot create, resolve or merge work.

## Delivery boundary

No broad discovery, automatic matching, information import, source mutation or Attention publication happens in this reader. Existing native transcript search and navigation remain authoritative. Direct native Session evidence needs a host-supported publication fence before it can be admitted as a Topic source. The retained citation can be opened under its own Knowledge authority. #321, #324 and #326 retain their separate matching, merge and creation decisions.
