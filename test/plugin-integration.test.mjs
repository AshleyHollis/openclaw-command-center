import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { chromium } from 'playwright';
import plugin from '../src/plugin.mjs';
import { createMetadataService } from '../src/plugin-service.mjs';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';
import { createNotificationService } from '../src/notifications/service.mjs';
import { invokeBridgeMethod } from '../src/bridge/register.mjs';
import { fixtureGatewayApi, registerBridgeMethods } from './support/gateway-request-authority.mjs';
import { createHostFileAccessFixture, installHostFileAccessFixture } from './support/host-file-access-fixture.mjs';
import { withNoteFilesystemOwner } from '../src/sources/note-filesystem-owner.mjs';
import { createCommitmentCaptureService } from '../src/open-loops/commitment-capture.mjs';
import { createScopedMailboxIntake } from '../src/open-loops/scoped-mailbox-intake.mjs';
import { createGraphMailboxReader } from '../src/open-loops/graph-mailbox-reader.mjs';
import { outlookMailboxGrantRevision } from '../src/open-loops/graph-supplier-provider.mjs';
import { reviewSupplierOutbound } from '../src/open-loops/supplier-outbound.mjs';
import { enrollFixtureFolder } from './support/note-folder-fixture.mjs';
import { revisionForBytes } from '../src/sources/reference.mjs';
import { build, distRoot } from '../src/build.mjs';
import { seedFinanceBill } from './support/finance-bill-fixture.mjs';

const qualifyOpenLoop = (service, method, params) => invokeBridgeMethod(service, method, params, 'fictional-qualification-request', 'fictional-operator');
const qualifyRegisteredOpenLoop = async (host, method, params) => (await host.authenticatedGatewayRequest(method, params)).result;
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, canonical(item)]))
  : value;
const operationDigest = value => `sha256:${createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')}`;
function fictionalTextPdf(lines) {
  const content = ['BT', '/F1 11 Tf', '50 740 Td', ...lines.flatMap((line, index) => index === 0 ? [`(${line.replaceAll('\\', '\\\\').replaceAll('(', '\\(').replaceAll(')', '\\)')}) Tj`] : ['0 -18 Td', `(${line.replaceAll('\\', '\\\\').replaceAll('(', '\\(').replaceAll(')', '\\)')}) Tj`]), 'ET'].join('\n');
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>', `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  let pdf = '%PDF-1.4\n'; const offsets = [0];
  objects.forEach((object, index) => { offsets.push(Buffer.byteLength(pdf)); pdf += `${index + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(pdf, 'ascii');
}
const removePersistedSourceReference = (stateDir, referenceId) => {
  const database = new DatabaseSync(path.join(stateDir, 'plugins', 'command-center', 'metadata.sqlite'));
  try {
    database.exec('PRAGMA foreign_keys = OFF');
    database.prepare('DELETE FROM source_references WHERE reference_id = ?').run(referenceId);
  } finally { database.close(); }
};

test('Supplier Requests reviews exact details and reconciles a lost result after page reload', { timeout: 120000 }, async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-supplier-panel-'));
  const topicId = 'fictional-supplier-panel-topic';
  const outlookGrant = { id: 'fictional-outlook', name: 'Example Outlook', principalId: 'fictional-operator', topicIds: [topicId],
    mailboxId: 'fictional-outlook-mailbox', accessTokenFile: 'fixture-secret-source', folders: [{ id: 'ExampleFolder', name: 'Example inbox' }] };
  const scheduler = fictionalSchedulerGateway();
  let edgeConnected = true;
  const nodeList = () => ({ nodes: [
    { nodeId: 'fictional-edge-node', displayName: 'Fictional Edge desktop', connected: edgeConnected, commands: ['computer.act', 'screen.snapshot'] },
    { nodeId: 'fictional-snapshot-node', displayName: 'Fictional snapshot-only desktop', connected: true, commands: ['screen.snapshot'] },
    { nodeId: 'fictional-offline-node', displayName: 'Fictional offline desktop', connected: false, commands: ['computer.act', 'screen.snapshot'] }
  ] });
  const host = fakePublishedApi(stateDir, { gateway: scheduler, knowledgeAction: readKnowledgeFixture, nodeList,
    pluginConfig: { outlookMailboxes: [outlookGrant] } });
  const outlookMessage = { id: 'ExampleMessage', changeKey: 'ExampleVersion', parentFolderId: 'ExampleFolder',
    receivedDateTime: '2026-10-05T01:00:00Z', lastModifiedDateTime: '2026-10-05T01:00:00Z', subject: 'Fictional support update',
    body: { contentType: 'text', content: 'Case EX-1 is awaiting a replacement part.' },
    webLink: 'https://outlook.office.com/mail/inbox/id/ExampleMessage', from: { emailAddress: { address: 'shop@example.test' } } };
  const outlookAppointment = { ...outlookMessage, id: 'ExampleAppointment', subject: 'Fictional email appointment',
    webLink: 'https://outlook.office.com/mail/inbox/id/ExampleAppointment',
    body: { contentType: 'text', content: 'Your fictional maintenance visit is confirmed. Booking EX-2.' } };
  const outlookCallConfirmation = { ...outlookMessage, id: 'ExampleCallConfirmation', subject: 'Email confirmation fictional-visit-43',
    body: { contentType: 'text', content: 'Booking fictional-visit-43 is confirmed.' },
    webLink: 'https://outlook.office.com/mail/inbox/id/ExampleCallConfirmation' };
  const outlookQuoteReply = { ...outlookMessage, id: 'ExampleQuoteReply', subject: 'Fictional confirmation EX-15',
    webLink: 'https://outlook.office.com/mail/inbox/id/ExampleQuoteReply',
    body: { contentType: 'text', content: 'We confirm quote EX-15 for $360.00 AUD.' },
    internetMessageHeaders: [{ name: 'In-Reply-To', value: '<fixture-acceptance@example.test>' }] };
  const quoteConfirmationAttempts = [];
  let quoteReplyAvailable = true;
  const mailboxReader = createGraphMailboxReader({ loadAccessToken: async () => 'demo-seven', async fetchGraph(url) {
    if (url.pathname === '/v1.0/me') return Response.json({ id: outlookGrant.mailboxId });
    if (url.pathname.endsWith('/messages')) return Response.json({ value: [outlookMessage, outlookAppointment, outlookQuoteReply, outlookCallConfirmation] });
    if (url.pathname.endsWith('/ExampleAppointment')) return Response.json(outlookAppointment);
    if (url.pathname.endsWith('/ExampleCallConfirmation')) return Response.json(outlookCallConfirmation);
    if (url.pathname.endsWith('/ExampleQuoteReply')) return quoteReplyAvailable ? Response.json(outlookQuoteReply) : new Response(null, { status: 404 });
    return Response.json(outlookMessage);
  } });
  const receipts = new Map();
  const sent = [];
  const later = new Date(Date.now() + 3 * 86_400_000);
  const expiresAt = new Date(later.getTime() - later.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  const paymentOn = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
  const slotLabel = hours => {
    const slot = new Date(later.getTime() + hours * 3_600_000);
    return new Date(slot.getTime() - slot.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  };
  const quote = { id: 'fixture-quote', revision: 'fixture-q3', scope: 'Install the fictional pump.', terms: 'Price includes parts and tax.', cents: 80_000, currency: 'AUD' };
  const supplierProvider = {
    authorize: intent => intent.principalId === 'fictional-operator' && intent.draft.provider === 'fictional-provider' && intent.draft.mailboxBinding === 'fictional-account',
    readQuote: intent => ({ ...quote, recipient: 'fictional-support-queue', expiresAt: new Date(expiresAt).toISOString() }),
    callAppointment(intent, controls) {
      controls.beforeCall();
      assert.match(controls.introduction, /on behalf/);
      const booking = { id: 'fictional-visit-43', type: 'Fictional maintenance visit', startsAt: new Date(slotLabel(1)).toISOString(),
        endsAt: new Date(slotLabel(2)).toISOString(), feeCents: 1500, currency: 'AUD', disclosures: ['Fictional customer name'] };
      controls.approveBooking(booking);
      sent.push(intent);
      receipts.set(intent.operationId, { operationId: intent.operationId, intentDigest: intent.intentDigest, provider: intent.draft.provider,
        outcome: 'appointment-booked', id: 'fictional-call-43', version: 'fixture-v1', caseId: 'fictional-call-visit', acceptedAt: new Date().toISOString(), booking });
      throw new Error('Fictional call result lost');
    },
    dispatch(intent, current) {
      current();
      sent.push(intent);
      receipts.set(intent.operationId, { operationId: intent.operationId, intentDigest: intent.intentDigest, provider: intent.draft.provider,
        outcome: intent.draft.allowedOutcome, id: intent.draft.quote ? 'fictional-acceptance-8' : 'fictional-ticket-7', version: 'fixture-v1', caseId: 'fictional-case-7', acceptedAt: new Date().toISOString(),
        ...(intent.draft.quote ? { quoteId: quote.id, quoteRevision: quote.revision, cents: quote.cents, currency: quote.currency } : {}) });
      throw new Error('Fictional provider response lost');
    },
    reconcile: intent => receipts.get(intent.operationId)
  };
  const service = createMetadataService(host.api, { supplierProvider, mailboxReader });
  const planSaves = [];
  const statementSaves = [];
  const reviewSaves = [];
  const chargeObservations = [];
  const watchSaves = [];
  const shoppingSaves = [];
  const equipmentSaves = [];
  const statement = rows => {
    const bytes = Buffer.from(['transaction_id,date,account,amount,description,direction,category,kind', ...rows].join('\n'));
    return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
  };
  const statements = new Map([
    ['fictional-music-first', statement([
      ...['10', '07', '09', '08'].map(month =>
        `music-${month},2026-${month}-08,fictional-subscriptions,-75.00,Example Music,debit,Entertainment,expense`),
      'paypal-debit,2026-10-08,fictional-subscriptions,-15.50,PAYPAL *EXAMPLE,debit,Other,unclassified'
    ])],
    ['fictional-music-disputed', statement(['music-later,2026-10-12,fictional-subscriptions,-95.00,Example Music,debit,Entertainment,expense'])],
    ['fictional-music-later', statement(['music-later,2026-11-10,fictional-subscriptions,-82.00,Example Music,debit,Entertainment,expense'])]
  ]);
  const firstEvidence = { ...statement(['first,2026-10-05,fixture-account-a,-125.00,Fictional first vendor,debit,Household,expense']),
    filename: 'fictional-first.csv' };
  const secondEvidence = { ...statement(['second,2026-10-05,fixture-account-b,-75.00,Fictional second vendor,debit,Transport,expense']),
    filename: 'fictional-second.csv' };
  const sameRecordFiles = [firstEvidence, secondEvidence];
  statements.set('fictional-shared-bank-record', firstEvidence);
  const anzBytes = Buffer.from('3/7/2026,-15.50,"Fictional merchant, West",Example account,Example payee,12.34,Example note,10.10');
  statements.set('fictional-anz-extended', { bytes: anzBytes, sha256: createHash('sha256').update(anzBytes).digest('hex'),
    filename: 'fictional-anz-extended.csv' });
  const rawSubscriptionDebit = Buffer.from('12/11/2026,-83.00,Fictional renamed streaming payee');
  statements.set('fictional-headerless-debit', { bytes: rawSubscriptionDebit,
    sha256: createHash('sha256').update(rawSubscriptionDebit).digest('hex'), filename: 'fictional-headerless.csv' });
  const paypalBytes = Buffer.from([
    'Date,Name,Type,Status,Currency,Amount,Fees,Total,Transaction ID',
    '8/10/2026,Example purchase,Payment,Completed,AUD,-15.50,0,-15.50,fictional-payment-01',
    '8/10/2026,Example USD payment,Payment,Completed,USD,-15.50,0,-15.50,fictional-payment-02',
    '8/10/2026,Example pending payment,Payment,Pending,AUD,-15.50,0,-15.50,fictional-payment-03',
    '8/10/2026,Example update one,Payment,Completed,AUD,-15.50,0,-15.50,fictional-repeated',
    '8/10/2026,Example update two,Payment,Reversed,AUD,-15.50,0,-15.50,fictional-repeated',
    ...Array.from({ length: 24 }, (_, index) =>
      '8/10/2026,Example extra entry ' + index + ',Funding,Pending,AUD,5,0,5,fictional-extra-' + index)
  ].join('\n'));
  statements.set('fictional-paypal-source', { bytes: paypalBytes, sha256: createHash('sha256').update(paypalBytes).digest('hex'),
    filename: 'fictional-paypal.csv' });
  const paypalOverlap = Buffer.from([
    'Date,Name,Type,Status,Currency,Amount,Fees,Total,Transaction ID',
    '8/10/2026,Example purchase,Payment,Reversed,AUD,-15.50,0,-15.50,fictional-payment-01',
    '8/10/2026,Example USD payment,Payment,Completed,USD,-15.50,0,-15.50,fictional-payment-02',
    '8/10/2026,Distinct AUD payment,Payment,Completed,AUD,-15.50,0,-15.50,fictional-payment-alternate'
  ].join('\n'));
  statements.set('fictional-paypal-overlap', { bytes: paypalOverlap, sha256: createHash('sha256').update(paypalOverlap).digest('hex'),
    filename: 'fictional-paypal-overlap.csv' });
  const localDay = offset => {
    const day = new Date();
    day.setDate(day.getDate() + offset);
    return new Date(day.getTime() - day.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
  };
  const pack = { productId: 'fictional-soda', unit: 'ml', size: 250, count: 4 };
  const market = { area: 'Fictional North', channel: 'pickup' };
  const offer = { ...pack, provider: 'Fictional Grocer', cents: 650, available: true, checkedOn: localDay(-1), expiresOn: localDay(2) };
  const savingsSource = (saving, { filename = 'fictional-savings.json', refresh, otherOffers = [], policies, selectedStore } = {}) => {
    const productMarket = selectedStore ? { ...market, store: selectedStore } : market;
    const bytes = Buffer.from(JSON.stringify({ schemaVersion: 1, refresh, policies, products: [{ ...pack, name: 'Fictional Soda', quantity: 3, market: productMarket,
      usual: { ...offer, provider: 'Usual shop', cents: 800, market: { ...market, store: selectedStore ?? 'Fictional usual store' } },
      offers: [{ ...offer, cents: saving, market: { ...market, store: 'Fictional North shop' },
        listingUrl: 'https://grocer.example.test/products/fictional-soda' },
      { ...offer, provider: 'Fictional South offer', cents: 200, market: { ...market, area: 'Fictional South', store: 'Fictional South shop' } },
      { ...offer, provider: 'Fictional unscoped listing', cents: 100 },
      ...otherOffers] }] }));
    return { bytes, sha256: createHash('sha256').update(bytes).digest('hex'), filename };
  };
  const watchedStore = 'Fictional North shop';
  statements.set('fictional-savings-record', savingsSource(650, { selectedStore: watchedStore }));
  statements.set('fictional-store-specific-savings', savingsSource(650, { selectedStore: 'Fictional North shop', otherOffers: [
    { ...offer, provider: 'Fictional nearby store', cents: 200, market: { ...market, store: 'Fictional North branch' } }
  ] }));
  statements.set('fictional-savings-preview', savingsSource(500, { policies: [{
    name: 'Fictional home policy', renewalOn: localDay(8),
    current: { provider: 'Fictional Mutual', premiumCents: 120000, excessCents: 50000, cover: ['Storm', 'Flood'], endsOn: localDay(7) },
    quotes: [
      { provider: 'Fictional Quote', premiumCents: 98000, excessCents: 80000, cover: ['Storm'], exclusions: ['Flood'],
        startsOn: localDay(10), checkedOn: localDay(-1), expiresOn: localDay(2), evidence: 'fictional-excess-quote' },
      { provider: 'Fictional Missing', premiumCents: 96000, checkedOn: localDay(-1), expiresOn: localDay(2) },
      { provider: 'Fictional Expired', premiumCents: 80000, excessCents: 0, checkedOn: localDay(-3), expiresOn: localDay(-2) }
    ]
  }], otherOffers: [
    { ...offer, provider: 'Fictional bundle', cents: 850, market: { ...market, store: 'Fictional North bundle shop' },
      multibuy: { packCount: 2, totalCents: 1300, maxBundles: 1 } },
    { ...offer, provider: 'Fictional stock check', cents: null, available: false,
      market: { ...market, store: 'Fictional North stock check' }, evidence: 'fictional-store-stock' },
    { ...offer, provider: 'Fictional delivery check', cents: 400, deliveryFeeCents: 900,
      market: { ...market, store: 'Fictional delivery store', channel: 'delivery' } }
  ] }));
  const appendedSavingsSources = [];
  const kitchenTopicId = 'fictional-kitchen-topic';
  const financeTopicId = 'fictional-home-bills';
  const acceptanceId = randomUUID();
  function equipmentEvidence(id, filename, value) {
    const bytes = Buffer.from(value);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    statements.set(id, { bytes, sha256, filename });
    return { id, path: filename, sha256 };
  }
  const deliveryEvidence = equipmentEvidence('fictional-equipment-delivery', 'fictional-delivery.txt', 'The fictional pump arrived.');
  const warrantyEvidence = equipmentEvidence('fictional-equipment-warranty', 'fictional-warranty.txt', 'Fictional warranty terms.');
  equipmentEvidence('fictional-equipment-research', 'fictional-research.json', JSON.stringify({
    schemaVersion: 1, options: [{ id: 'example-pump', name: 'Fictional replacement pump', compatibility: 'uncertain', finding: 'Check the fictional pump connections.' }],
    equipment: [{ name: 'Fictional replacement pump', acceptedQuote: { purchaseId: acceptanceId, quoteRevision: 'QuoteVersion1' },
      delivered: { date: '2026-10-08', evidence: deliveryEvidence }, manual: 'fictional-manual-record', warranty: warrantyEvidence },
    { name: 'Wrong quote revision', acceptedQuote: { purchaseId: acceptanceId, quoteRevision: 'QuoteVersion2' } },
    { name: 'Equipment to link' }]
  }));
  const quoteOption = (id, name, cents, extra = {}, compatibility = 'verified') => ({
    id, name, compatibility, finding: 'Fictional equipment specification.',
    quote: { version: id, cents, checkedOn: '2026-10-01', expiresOn: '2026-10-31', ...extra }
  });
  equipmentEvidence('fictional-quote-comparison', 'fictional-quote-comparison.json', JSON.stringify({
    schemaVersion: 1, options: [
      quoteOption('delivery', 'Fictional Express', 72500, { deliveryOn: '2026-11-04' }),
      quoteOption('value', 'Fictional Value', 60000, { expiresOn: '2026-11-15' }),
      quoteOption('expired', 'Fictional Expired', 45000, { expiresOn: '2026-10-02' }),
      quoteOption('wrong', 'Fictional Wrong Fit', 50000, {}, 'incompatible')
    ]
  }));
  const ricePack = { productId: 'fictional-rice-packs', unit: 'g', size: 125, count: 2 };
  const riceOffer = { ...ricePack, market: { ...market, store: 'Fictional market' }, provider: 'Fictional North offer',
    cents: 320, available: true, checkedOn: localDay(-1), expiresOn: localDay(1) };
  const deliveryMarket = { ...market, channel: 'delivery' };
  const riceDelivery = { ...riceOffer, market: { ...riceOffer.market, channel: 'delivery' }, deliveryFeeCents: 700 };
  equipmentEvidence('fictional-grocery-offers', 'fictional-grocery-offers.json', JSON.stringify({
    schemaVersion: 1, products: [{ ...ricePack, name: 'Fictional bagged rice', quantity: 1, market: riceOffer.market,
      usual: { ...riceOffer, cents: 375 },
      offers: [{ ...riceOffer, evidence: 'fictional-rice-original', multibuy: { packCount: 2, totalCents: 500, maxBundles: 1 } },
        { ...riceOffer, provider: 'Fictional out-of-area offer', cents: 100, market: { ...riceOffer.market, area: 'Other area' } },
        { ...riceOffer, provider: 'Fictional other store offer', cents: 90, market: { ...riceOffer.market, store: 'Fictional nearby branch' } }]
    }, { ...ricePack, name: 'Fictional delivery rice', quantity: 1, market: deliveryMarket,
      usual: { ...riceDelivery, cents: 375 }, offers: [riceDelivery] }]
  }));
  const kitchenBytes = Buffer.from(JSON.stringify({ schemaVersion: 1, recipes: [
    { name: 'Fictional rice dinner', ingredients: [{ ingredient: 'Rice', unit: 'g', quantity: 500 }] },
    { name: 'Fictional pantry dinner', ingredients: ['Rice', 'Beans', 'Lentils', 'Oil'].map(ingredient => ({ ingredient, unit: 'g', quantity: 500 })) },
    { name: 'Fictional herb toast', ingredients: [{ ingredient: 'Herbs', unit: 'g', quantity: 30 }] }
  ], pantry: [
    ...['Rice', 'Beans', 'Lentils', 'Oil'].map(ingredient => ({ ingredient, unit: 'g', quantity: 0 })),
    { ingredient: 'Herbs', unit: 'g', quantity: 40 },
    { ingredient: 'Salt', unit: 'g', quantity: null }
  ], prices: [
    { ingredient: 'Rice', unit: 'g', quantity: 250, checkedOn: localDay(-1), validThrough: localDay(2), cents: 285, available: true },
    { ingredient: 'Lentils', unit: 'g', quantity: 250, checkedOn: localDay(-1), validThrough: localDay(2), cents: 200, available: false },
    { ingredient: 'Oil', unit: 'g', quantity: 500, checkedOn: localDay(-4), validThrough: localDay(-3), cents: 100, available: true }
  ] }));
  statements.set('fictional-kitchen-record', { bytes: kitchenBytes, sha256: createHash('sha256').update(kitchenBytes).digest('hex'),
    filename: 'fictional-kitchen.json' });
  const alternateKitchen = Buffer.from(JSON.stringify({ schemaVersion: 1, pantry: [{ ingredient: 'Beans', unit: 'g', quantity: 250 }] }));
  statements.set('fictional-kitchen-other', { bytes: alternateKitchen, sha256: createHash('sha256').update(alternateKitchen).digest('hex'),
    filename: 'fictional-kitchen.json' });
  const pageFiles = new Set(['topic-navigation.mjs', 'supplier-outbound-page.mjs', 'topic-mailbox-panel.mjs', 'linked-topic-view.mjs', 'cooking.css', 'finance-topic-page.mjs', 'finance-paypal-panel.mjs', 'finance-paypal-evidence.mjs', 'finance-knowledge-source.mjs',
    'finance-statement-evidence.mjs', 'finance-statement-selection-controls.mjs', 'finance-cash-panel.mjs', 'finance-cash-chart.mjs', 'finance-cash-projection.mjs', 'finance-subscription-impact.mjs',
    'finance-dashboard.mjs', 'finance-dashboard.css', 'finance-csv.mjs', 'topic-knowledge.mjs',
    'finance-plan-controls.mjs', 'finance-bill-controls.mjs',
    'subscription-review-controls.mjs', 'subscription-review.mjs',
    'finance-recurring.mjs', 'finance-spending.mjs', 'savings-comparison-panel.mjs', 'savings-comparison.mjs',
    'savings-watch-controls.mjs', 'savings-collection-settings.mjs', 'retailer-nodes.mjs', 'topic-attachment-picker.mjs', 'topic-purchase-preview.mjs',
    'research-topic-page.mjs', 'research-options.mjs',
    'cooking-topic-page.mjs', 'cooking-offer-comparison.mjs', 'cooking-plan.mjs', 'shopping-plan-controls.mjs',
    'selected-capture.mjs', 'shared-selection.mjs', 'attention-page.mjs', 'attention-styles.mjs', 'outlook-web-link.mjs', 'bill-action-cards.mjs', 'bill-action-time.mjs',
    'conversation-plan.mjs', 'conversation-plan-workspace.mjs', 'intake-coverage.mjs', 'intake-review.mjs',
    'topic-source-navigation.mjs', 'topic-overview.mjs', 'release-scope.mjs']);
  let insuranceRecordAvailable = true;
  function readKnowledgeFixture({ actionId, payload }) {
    const primary = statements.get(payload.id);
    const files = payload.id === 'fictional-shared-bank-record' ? sameRecordFiles
      : primary ? [primary, ...(payload.id === 'fictional-savings-record' ? appendedSavingsSources : [])] : [];
    const filenameOf = file => file.filename ?? 'fictional-statement.csv';
    const file = files.find(entry => payload.sha256 === entry.sha256 && payload.path === filenameOf(entry));
    let result;
    if (actionId === 'status') result = { store: 'ready', agent: 'fictional-agent', vault: 'fictional-vault' };
    if (actionId === 'grep') {
      assert.equal(payload.kind, 'page');
      assert.equal(payload.limit, 12);
      result = { index: { state: payload.query === 'unavailable' ? 'unavailable' : 'ready' }, hits: payload.query === 'music statements'
        ? [{ record: { id: 'fictional-music-first', title: 'Fictional music statements', updatedAt: '2026-10-20T12:00:00Z' } }] : [] };
    }
    if (actionId === 'record_detail' && files.length) result = { record: { id: payload.id },
      sourceFiles: files.map(file => ({ evidence: { verified: true, filename: filenameOf(file), path: filenameOf(file), sha256: file.sha256 } })) };
    if (actionId === 'record_detail' && payload.id === 'fictional-excess-quote' && insuranceRecordAvailable) {
      assert.equal(payload.includeEvidence, false);
      result = { record: { id: payload.id, revision: 3, hash: '9'.repeat(64) } };
    }
    if (actionId === 'attachment' && file) {
      const data = file.bytes.subarray(payload.offset, payload.offset + 32768);
      result = { sha256: file.sha256, offset: payload.offset, size: file.bytes.length, data: data.toString('base64'),
        nextOffset: payload.offset + data.length === file.bytes.length ? null : payload.offset + data.length };
    }
    return result ? { ok: true, result } : { ok: false, error: 'No fictional Knowledge evidence.' };
  }
  const server = createServer(async (request, response) => {
    try {
      if (new URL(request.url, 'http://127.0.0.1').pathname === '/') {
        response.setHeader('content-type', 'text/html');
        response.end(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width, initial-scale=1"><main></main><script type="module">
          import { mountLinkedSupplierOutbound } from '/supplier-outbound-page.mjs';
          import { mountLinkedFinanceTopicPage } from '/finance-topic-page.mjs';
          import { mountLinkedCookingTopicPage } from '/cooking-topic-page.mjs';
          import { mountLinkedResearchTopicPage } from '/research-topic-page.mjs';
          import { mountAttentionPage, mountPlannerPage } from '/attention-page.mjs';
          const query = new URLSearchParams(location.search);
          const signal=new AbortController().signal;
          const callbacks = new Set();
          const host={signal,connection:{connected:true,canRead:true,canWrite:true},redact: text=>text,subscribe(callback){
            callbacks.add(callback);
            return () => callbacks.delete(callback);
          },navigation:{openPage(target){
            if (target.id === 'planner') location.href = '/?planner&' + new URLSearchParams(target.params);
            if (['finances', 'cooking'].includes(target.id)) location.href = '/?' + (target.id === 'finances' ? 'finance' : 'cooking') + '&' + new URLSearchParams(target.params);
          }},async request(method,params){
            const response=await fetch('/rpc',{method:'POST',body:JSON.stringify({method,params})});
            const body=await response.json(); if(!response.ok)throw Object.assign(new Error(body.message), {code:body.code}); return body;
          }};
          window.setFixtureConnected = connected => {
            host.connection.connected = connected;
            for (const callback of callbacks) callback();
          };
          const mount=query.has('planner') ? mountPlannerPage : query.has('dashboard') ? mountAttentionPage : query.has('finance') ? mountLinkedFinanceTopicPage :
            query.has('cooking') ? mountLinkedCookingTopicPage : query.has('research') ? mountLinkedResearchTopicPage : mountLinkedSupplierOutbound;
          const linkedTopic = mount !== mountPlannerPage && mount !== mountAttentionPage ? ${JSON.stringify(topicId)} : undefined;
          mount(document.querySelector('main'),{host,props:{topicId:query.get('topicId') ?? linkedTopic,
            shoppingPlanId:query.get('shoppingPlanId'), section:query.get('section'), purchaseReceipt:query.get('purchaseReceipt'), appointment:query.get('appointment') ?? undefined,
            supplierRequest:query.get('supplierRequest') ?? undefined},presented:true,signal});
        </script></html>`);
        return;
      }
      if (request.method === 'POST' && request.url === '/rpc') {
        let raw = '';
        for await (const part of request) raw += part;
        const { method, params } = JSON.parse(raw);
        if (method === 'plugins.sessionAction' && params.pluginId === 'knowledge') {
          response.setHeader('content-type', 'application/json');
          response.end(JSON.stringify(readKnowledgeFixture(params)));
          return;
        }
        if (method === 'node.list') {
          response.setHeader('content-type', 'application/json');
          response.end(JSON.stringify(nodeList()));
          return;
        }
        if (method === 'command-center.v1.notes.browse' && params.topicId === topicId) {
          assert.equal(params.includeDocuments, true);
          response.setHeader('content-type', 'application/json');
          response.end(JSON.stringify({ result: { notes: [
            { path: 'Manuals/Fictional pump.pdf', revision: `sha256:${'a'.repeat(64)}`, sourceReference: { referenceId: 'fictional-source-pump' } },
            { path: 'Unverified.pdf', revision: 'unverified', sourceReference: { referenceId: 'fictional-unverified' } }
          ], hasMore: false } }));
          return;
        }
        const result = await host.authenticatedGatewayRequest(method, params);
        if (method === 'command-center.v1.mailbox.record' && params.input.outcome.kind === 'quote-confirmed' &&
            quoteConfirmationAttempts.push(params) === 1) {
          quoteReplyAvailable = false;
          response.writeHead(503, { 'content-type': 'application/json' })
            .end(JSON.stringify({ code: 'unknown', message: 'Fixture lost the quote confirmation receipt.' }));
          return;
        }
        if (method === 'command-center.v1.finance-plan.save' && planSaves.push(params) === 1) {
          response.writeHead(503, { 'content-type': 'application/json' })
            .end(JSON.stringify({ code: 'unknown', message: 'Fixture lost the save receipt.' }));
          return;
        }
        if (method === 'command-center.v1.finance-plan.statement-selections-save' && statementSaves.push(params) === 1) {
          response.writeHead(503, { 'content-type': 'application/json' })
            .end(JSON.stringify({ code: 'unknown', message: 'Fixture lost the statement selection receipt.' }));
          return;
        }
        if (method === 'command-center.v1.finance-plan.subscription-observe') chargeObservations.push(params);
        if (method === 'command-center.v1.finance-plan.subscription-save' && reviewSaves.push(params) === 1) {
          response.writeHead(503, { 'content-type': 'application/json' })
            .end(JSON.stringify({ code: 'unknown', message: 'Fixture lost the subscription review receipt.' }));
          return;
        }
        if (method === 'command-center.v1.finance-plan.savings-watch-save' && (watchSaves.push(params) === 1 ||
            (params.input.action === 'replace' && watchSaves.filter(saved => saved.input.action === 'replace').length === 1))) {
          response.writeHead(503, { 'content-type': 'application/json' })
            .end(JSON.stringify({ code: 'unknown', message: 'Fixture lost the Savings Review settings receipt.' }));
          return;
        }
        if (method === 'command-center.v1.finance-plan.shopping-plan-save' && shoppingSaves.push(params) === 1) {
          response.writeHead(503, { 'content-type': 'application/json' })
            .end(JSON.stringify({ code: 'unknown', message: 'Fixture lost the shopping plan receipt.' }));
          return;
        }
        if (method === 'command-center.v1.research.equipment-link-save' && equipmentSaves.push(params) === 1) {
          response.writeHead(503, { 'content-type': 'application/json' })
            .end(JSON.stringify({ code: 'unknown', message: 'Fixture lost the equipment link receipt.' }));
          return;
        }
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify(result));
        return;
      }
      const file = request.url?.slice(1);
      if (!pageFiles.has(file)) { response.writeHead(404).end(); return; }
      response.setHeader('content-type', file.endsWith('.css') ? 'text/css' : 'text/javascript');
      response.end(await readFile(new URL(`../src/native-ui/${file}`, import.meta.url)));
    } catch (error) { response.writeHead(400).end(JSON.stringify({ code: error?.code, message: error?.message ?? String(error) })); }
  });
  let browser;
  try {
    const seed = openCommandCenterMetadataService({ stateDir });
    let bill;
    try {
      seed.createTopic({ topicId, name: 'Fictional supplier panel', paraCategory: 'project', lifecycle: 'active' });
      const acceptance = reviewSupplierOutbound({ topicId, expectedTopicRevision: 0, kind: 'supplier-email', provider: 'microsoft-graph',
        mailboxBinding: outlookGrant.id, mailboxGrant: outlookMailboxGrantRevision(outlookGrant), recipient: 'shop@example.test',
        subject: 'Acceptance of quote EX-15', body: 'I accept quote EX-15 for $360.00 AUD.', attachments: [],
        sendAfter: '2026-10-04T01:00:00Z', sendBefore: '2026-10-05T00:00:00Z',
        quoteEmail: { scope: { accountBinding: outlookGrant.id, folders: ['ExampleFolder'], sinceUtc: '2026-10-02T00:00:00Z',
          beforeUtc: '2026-10-05T00:00:00Z', maxMessages: 10, batchKind: 'bounded' }, externalId: 'OriginalQuote15', version: 'QuoteVersion1',
          reference: 'EX-15', expiresAt: '2026-10-05T00:00:00Z', cents: 36_000 } },
      { principalId: 'fictional-operator', logicalOperationId: acceptanceId });
      seed.claimSupplierOutbound(acceptance, '2026-10-04T01:05:00.000Z', () => {});
      seed.finishSupplierOutbound(acceptance, { outcome: 'sent', id: 'FictionalAcceptance', version: 'FixtureSentV1',
        caseId: 'fictional-acceptance-case', internetMessageId: '<fixture-acceptance@example.test>', acceptedAt: '2026-10-04T01:15:00.000Z' }, () => {});
      seed.createTopic({ topicId: kitchenTopicId, name: 'Fictional Kitchen', paraCategory: 'area', lifecycle: 'active' });
      const home = seed.createTopic({ topicId: financeTopicId, name: 'Fictional Home', paraCategory: 'area', lifecycle: 'active' });
      bill = seedFinanceBill(seed, { topicId: home.topicId, dueAt: new Date(Date.now() + 2 * 86_400_000).toISOString() }).loop;
    }
    finally { seed.close(); }
    await service.start();
    registerBridgeMethods(host.api, new Proxy(service, { get(target, name) { return name === 'topics' ? service.topicService : target[name]; } }));
    const initialStatements = await host.authenticatedGatewayRequest('command-center.v1.finance-plan.statement-selections', {
      schemaVersion: 1, topicId
    });
    assert.deepEqual(initialStatements.result, { revision: 0, sources: [] });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    browser = await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {});
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    page.on('response', response => {
      if (!response.ok()) pageErrors.push(`${response.status()} ${new URL(response.url()).pathname}`);
    });
    page.setDefaultTimeout(12000);
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.getByRole('heading', { name: 'Supplier Requests · Fictional supplier panel' }).waitFor()
      .catch(async error => {
        throw new Error([error.message, ...pageErrors, await page.locator('main').innerText()].join('\n'), { cause: error });
      });
    await page.getByText('Choose Topic files', { exact: true }).press('Enter');
    await page.getByRole('button', { name: 'Load Topic files' }).click();
    await page.getByLabel('Verified Topic file').selectOption({ label: 'Manuals/Fictional pump.pdf' });
    assert.equal(await page.getByRole('option', { name: 'Unverified.pdf', exact: true }).count(), 0);
    await page.getByRole('button', { name: 'Add selected Topic file' }).click();
    assert.equal(await page.getByLabel('Attachment name').inputValue(), 'Fictional pump.pdf');
    assert.equal(await page.getByLabel('Attachment reference').inputValue(), 'fictional-source-pump');
    assert.equal(await page.getByLabel('Attachment revision').inputValue(), `sha256:${'a'.repeat(64)}`);
    await page.getByRole('button', { name: 'Remove attachment' }).click();
    await page.getByText('Incoming email', { exact: true }).press('Enter');
    await page.getByLabel('Mailbox', { exact: true }).selectOption(outlookGrant.id, { timeout: 5000 }).catch(async error => {
      throw new Error(`Mailbox scope did not load. Status: ${(await page.getByRole('status').allTextContents()).join(' · ')}`, { cause: error });
    });
    await page.getByLabel('Folder', { exact: true }).selectOption('ExampleFolder');
    await page.getByLabel('From date (UTC)', { exact: true }).fill('2026-10-01');
    await page.getByLabel('Through date (UTC)', { exact: true }).fill('2026-10-10');
    await page.getByRole('button', { name: 'Find messages', exact: true }).press('Enter');
    await page.getByLabel('Message', { exact: true }).selectOption({ label: 'Fictional support update · shop@example.test · 2026-10-05' });
    await page.getByRole('button', { name: 'Review selected message', exact: true }).press('Enter');
    await page.getByText('Case EX-1 is awaiting a replacement part.', { exact: true }).waitFor();
    assert.equal(await page.getByRole('link', { name: 'Open reviewed message in Outlook' }).getAttribute('href'), outlookMessage.webLink);
    await page.getByLabel('Outcome for this email').selectOption('quote');
    await page.getByLabel('Original quote deadline (optional)').fill(expiresAt);
    await page.getByLabel('Quoted amount (AUD, optional)').fill('360');
    await page.getByLabel('Quote number for the acceptance email').fill('EX-1');
    await page.getByRole('button', { name: 'Prepare Outlook acceptance email' }).click();
    assert.equal(await page.getByLabel('Recipient', { exact: true }).inputValue(), 'shop@example.test');
    assert.equal(await page.getByLabel('Provider account', { exact: true }).inputValue(), outlookGrant.id);
    assert.match(await page.getByLabel('Message body', { exact: true }).inputValue(), /EX-1.*360\.00.*confirm/);
    await page.getByRole('button', { name: 'Remove quote from email draft' }).click();
    await page.getByLabel('Outcome for this email').selectOption('support-waiting');
    await page.getByLabel('Supplier case reference from the message').fill('EX-1');
    await page.getByRole('button', { name: 'Record reviewed outcome', exact: true }).press('Enter');
    await page.getByText('Support update recorded in Waiting.', { exact: true }).waitFor();
    const mailboxState = (await host.authenticatedGatewayRequest('command-center.v1.dashboard.get',
      { schemaVersion: 1, activityOffset: 0, activityLimit: 10 })).result;
    const mailboxLoop = mailboxState.openLoops.workspace.waiting.find(item => item.title === outlookMessage.subject);
    assert.ok(mailboxLoop);
    const exactMailboxEvidence = (await host.authenticatedGatewayRequest('command-center.v1.open-loops.get',
      { schemaVersion: 1, loopId: mailboxLoop.loopId })).result.evidence;
    assert.equal(exactMailboxEvidence[0].originalEmailUrl, outlookMessage.webLink);
    await page.getByLabel('Message', { exact: true }).selectOption({ label: 'Fictional email appointment · shop@example.test · 2026-10-05' });
    await page.getByRole('button', { name: 'Review selected message', exact: true }).press('Enter');
    await page.getByText('Your fictional maintenance visit is confirmed. Booking EX-2.', { exact: true }).waitFor();
    await page.getByLabel('Outcome for this email').selectOption('appointment-confirmed');
    await page.getByLabel('Booking confirmation reference').fill('EX-2');
    await page.getByLabel('Confirmed start (local time)', { exact: true }).fill(slotLabel(1));
    await page.getByRole('button', { name: 'Record reviewed outcome', exact: true }).press('Enter');
    await page.getByText(/Confirmed appointment in Planner/).waitFor();
    await page.getByRole('button', { name: 'Open appointment in Planner', exact: true }).press('Enter');
    await page.getByRole('heading', { name: 'Fictional email appointment', exact: true, level: 2 }).waitFor();
    assert.ok(new URL(page.url()).searchParams.get('appointment'));
    const exactEmailSource = page.getByRole('link', { name: 'Open original email in Outlook', exact: true });
    await exactEmailSource.waitFor();
    assert.equal(await exactEmailSource.getAttribute('href'), outlookAppointment.webLink);
    await page.getByRole('button', { name: 'Back to Planner', exact: true }).press('Enter');
    await page.getByRole('button', { name: 'Agenda', exact: true }).click();
    await page.getByText(/appointment · Fictional email appointment/).waitFor();
    await page.getByRole('button', { name: 'Review appointment evidence for Fictional email appointment', exact: true }).press('Enter');
    const mailboxOriginal = page.getByRole('link', { name: 'Open original email in Outlook', exact: true });
    await mailboxOriginal.waitFor();
    assert.equal(await mailboxOriginal.getAttribute('href'), outlookAppointment.webLink);
    assert.equal(await page.getByText('This evidence has no currently authorized exact reader destination.', { exact: false }).count(), 0);
    const appointmentAgenda = page.locator('.cc-planner-agenda');
    await appointmentAgenda.getByText('Correct appointment time', { exact: true }).press('Enter');
    await appointmentAgenda.getByLabel('Corrected appointment start (local time)', { exact: true }).fill(slotLabel(2));
    await appointmentAgenda.getByLabel('Rationale', { exact: true }).fill('Confirmed newer fictional timing with the supplier.');
    await appointmentAgenda.getByRole('button', { name: 'Save action', exact: true }).press('Enter');
    await page.getByText('The confirmed start was updated in Planner.', { exact: true }).waitFor();
    const correctedAppointment = (await host.authenticatedGatewayRequest('command-center.v1.dashboard.get',
      { schemaVersion: 1, activityOffset: 0, activityLimit: 10 })).result.openLoops.workspace.agenda
      .filter(entry => entry.kind === 'appointment' && entry.item.title === outlookAppointment.subject);
    assert.equal(correctedAppointment.length, 1);
    assert.equal(correctedAppointment[0].at, new Date(slotLabel(2)).toISOString());
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.getByRole('heading', { name: 'Supplier Requests · Fictional supplier panel' }).waitFor();
    await page.getByLabel('Request type').selectOption('support-request');
    await page.getByLabel('Provider', { exact: true }).fill('fictional-provider');
    await page.getByLabel('Provider account', { exact: true }).fill('fictional-account');
    await page.getByLabel('Recipient', { exact: true }).fill('fictional-support-queue');
    await page.getByLabel('Subject', { exact: true }).fill('Fictional support request');
    await page.getByLabel('Message body', { exact: true }).fill('The fictional pump needs a service quote.');
    await page.getByRole('button', { name: 'Review exact request' }).press('Enter');
    const preview = page.getByRole('region', { name: 'Reviewed supplier request' });
    await preview.getByText('The fictional pump needs a service quote.').waitFor();
    await preview.getByText('Create one support ticket', { exact: true }).waitFor();
    assert.equal(sent.length, 0);
    await page.getByRole('button', { name: 'Approve and send' }).press('Enter');
    await page.getByText('Outcome uncertain. Check the provider result before sending again.', { exact: true }).waitFor();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].draft.recipient, 'fictional-support-queue');
    assert.equal(await page.getByRole('button', { name: 'View request in Planner' }).count(), 0);
    await page.reload();
    await page.getByText('An earlier request needs reconciliation.', { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Approve and send' }).count(), 0);
    await page.getByRole('button', { name: 'Reconcile provider result' }).press('Enter');
    await page.getByText('Support ticket created · fictional-ticket-7', { exact: true }).waitFor();
    assert.equal(sent.length, 1);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
    const loops = (await host.authenticatedGatewayRequest('command-center.v1.open-loops.list', { schemaVersion: 1 })).result;
    const supplierLoop = (loops.items ?? loops.loops).find(loop => loop.topicId === topicId && loop.title === 'Fictional support request');
    assert.equal(supplierLoop?.state, 'waiting');
    if (process.env.COMMAND_CENTER_SUPPLIER_SCREENSHOT) await page.screenshot({ path: process.env.COMMAND_CENTER_SUPPLIER_SCREENSHOT });
    await page.getByRole('button', { name: 'View request in Planner', exact: true }).press('Enter');
    const requestHeading = page.getByRole('heading', { name: 'Fictional support request', exact: true, level: 2 });
    await requestHeading.waitFor();
    assert.equal(await requestHeading.evaluate(heading => heading === document.activeElement), true);
    await page.getByText('Waiting for a supplier reply', { exact: true }).waitFor();
    await page.getByText(/supplier-dispatch/).waitFor();
    const requestUrl = new URL(page.url());
    assert.equal(requestUrl.searchParams.get('supplierRequest'), supplierLoop.loopId);
    assert.equal(requestUrl.searchParams.get('topicId'), topicId);
    await page.reload();
    await requestHeading.waitFor();
    const wrongScope = new URL(requestUrl);
    wrongScope.searchParams.set('topicId', kitchenTopicId);
    await page.goto(wrongScope.href);
    await page.getByRole('status').getByText('This supplier request is unavailable in the selected Topic.').waitFor();
    assert.equal(await requestHeading.count(), 0);
    assert.equal(await page.getByText(/supplier-dispatch/).count(), 0);
    await page.goto(requestUrl.href);
    await page.getByText('Waiting for a supplier reply', { exact: true }).waitFor();
    await host.authenticatedGatewayRequest('command-center.v1.open-loops.decide', { schemaVersion: 1, logicalOperationId: randomUUID(),
      loopId: supplierLoop.loopId, expectedRevision: supplierLoop.revision, decision: 'resolve',
      rationale: 'The fictional supplier confirmed the support request was handled.' });
    await page.getByRole('button', { name: 'Refresh supplier request', exact: true }).press('Enter');
    await page.getByText('Supplier request resolved', { exact: true }).waitFor();
    await page.getByText(/supplier-dispatch/).waitFor();
    assert.equal(sent.length, 1);
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.getByLabel('Request type').selectOption('quote-acceptance');
    await page.getByLabel('Provider', { exact: true }).fill('fictional-provider');
    await page.getByLabel('Provider account', { exact: true }).fill('fictional-account');
    await page.getByLabel('Recipient', { exact: true }).fill('fictional-support-queue');
    await page.getByLabel('Subject', { exact: true }).fill('Fictional pump replacement');
    await page.getByLabel('Message body', { exact: true }).fill('I accept the exact fictional quote reviewed.');
    await page.getByLabel('Quote identifier').fill(quote.id);
    await page.getByLabel('Quote revision').fill(quote.revision);
    await page.getByLabel('Quoted work').fill(quote.scope);
    await page.getByLabel('Quote terms').fill(quote.terms);
    await page.getByLabel('Quote amount (AUD)').fill('800');
    await page.getByLabel('Quote expiry').fill(expiresAt);
    await page.getByLabel('Planned payment date', { exact: true }).fill(paymentOn);
    await page.getByRole('button', { name: 'Review exact request' }).click();
    await page.getByRole('heading', { name: `Quote ${quote.id} · revision ${quote.revision}` }).waitFor();
    await page.getByText(`Planned payment ${paymentOn} · $800.00`, { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Approve and send' }).click();
    await page.getByRole('button', { name: 'Reconcile provider result' }).click();
    await page.getByText(/Quote accepted · fictional-acceptance-8/).waitFor();
    await page.goto(`http://127.0.0.1:${server.address().port}/?finance`);
    await page.getByText(new RegExp(`Planned payment \\$800\\.00 on ${paymentOn}`)).waitFor();
    await page.getByLabel('Projection start', { exact: true }).fill(new Date().toISOString().slice(0, 10));
    await page.getByLabel('Available cash (AUD)', { exact: true }).fill('1000');
    await page.getByLabel('Monthly cash after regular income and costs (AUD)', { exact: true }).fill('0');
    await page.getByRole('region', { name: 'Expected plan', exact: true }).getByText(`Lowest first-year cash $200.00 on ${paymentOn}`, { exact: true }).waitFor();
    await page.getByLabel('Optional purchase (AUD)').fill('50');
    await page.getByRole('button', { name: 'Save Cash Plan', exact: true }).click({ timeout: 5000 });
    const retry = page.getByRole('button', { name: 'Retry saving Cash Plan', exact: true });
    await retry.waitFor({ timeout: 5000 }).catch(async error => {
      throw new Error(`No Cash Plan retry. Status: ${(await page.getByRole('status').allTextContents()).join(' · ')}`, { cause: error });
    });
    await retry.click();
    await page.getByText('Cash Plan saved.', { exact: true }).waitFor();
    assert.deepEqual(planSaves[0], planSaves[1]);
    await page.reload();
    await page.getByText('Saved Cash Plan loaded.', { exact: true }).waitFor();
    await page.getByRole('region', { name: 'Expected plan', exact: true }).getByText(`Lowest first-year cash $200.00 on ${paymentOn}`, { exact: true }).waitFor();
    assert.equal(await page.getByLabel('Optional purchase (AUD)').inputValue(), '');
    const heldPurchase = Promise.withResolvers();
    const releasePurchase = Promise.withResolvers();
    const staleDelivered = Promise.withResolvers();
    let holdNext = true;
    const purchaseRequests = async route => {
      if (route.request().postDataJSON().method !== 'command-center.v1.supplier-outbound.purchases' || !holdNext) {
        return route.continue();
      }
      holdNext = false;
      heldPurchase.resolve();
      await releasePurchase.promise;
      await route.fulfill({ json: { result: { purchases: [] } } });
      staleDelivered.resolve();
    };
    await page.route('**/rpc', purchaseRequests);
    const currentPayment = page.getByText(`Planned payment $800.00 on ${paymentOn}`, { exact: false });
    const lowestCash = page.getByRole('region', { name: 'Expected plan', exact: true })
      .getByText(`Lowest first-year cash $200.00 on ${paymentOn}`, { exact: true });
    try {
      await page.evaluate(() => window.setFixtureConnected(false));
      await page.getByText('Confirmed purchase plans are unavailable.', { exact: true }).waitFor();
      assert.equal(await currentPayment.count(), 0);
      await page.evaluate(() => window.setFixtureConnected(true));
      await page.getByText('Checking confirmed purchase plans...', { exact: true }).waitFor();
      await heldPurchase.promise;
      await page.evaluate(() => window.setFixtureConnected(false));
      await page.evaluate(() => window.setFixtureConnected(true));
      await currentPayment.waitFor();
      await lowestCash.waitFor();
      const stale = page.waitForResponse(response => response.request().postDataJSON()?.method ===
        'command-center.v1.supplier-outbound.purchases' && response.headers()['content-type']?.includes('application/json'));
      releasePurchase.resolve();
      await staleDelivered.promise;
      const staleResponse = await stale;
      assert.deepEqual(await staleResponse.json(), { result: { purchases: [] } });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await currentPayment.count(), 1);
      await lowestCash.waitFor();
    } finally {
      releasePurchase.resolve();
      await page.unroute('**/rpc', purchaseRequests);
    }
    const otherTab = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await otherTab.goto(page.url());
    await otherTab.getByText('Saved Cash Plan loaded.', { exact: true }).waitFor();
    await otherTab.getByLabel('Available cash (AUD)', { exact: true }).fill('1200');
    await otherTab.getByRole('button', { name: 'Save Cash Plan', exact: true }).click();
    await otherTab.getByText('Cash Plan saved.', { exact: true }).waitFor();
    await otherTab.close();
    await page.getByLabel('Available cash (AUD)', { exact: true }).fill('1100');
    await page.getByRole('button', { name: 'Save Cash Plan', exact: true }).click();
    await page.getByText('The saved Cash Plan changed. Reload it before saving.', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Reload saved Cash Plan', exact: true }).click();
    await page.getByText('Saved Cash Plan loaded.', { exact: true }).waitFor();
    assert.equal(await page.getByLabel('Available cash (AUD)', { exact: true }).inputValue(), '1200.00');
    await page.getByText('Bills from Attention', { exact: true }).press('Enter');
    await page.getByLabel('Bill from an active Topic').selectOption(bill.loopId);
    await page.getByRole('button', { name: 'Review bill evidence', exact: true }).press('Enter');
    await page.getByText('Original evidence for the fictional utility bill.', { exact: true }).waitFor();
    const expectedPlan = page.getByRole('region', { name: 'Expected plan', exact: true });
    await page.getByRole('button', { name: 'Compare this bill', exact: true }).press('Enter');
    await expectedPlan.getByText(`Lowest first-year cash $400.00 on ${paymentOn}`, { exact: true }).waitFor();
    await page.getByRole('region', { name: `Include ${bill.title}`, exact: true })
      .getByText(`Lowest first-year cash $150.00 on ${paymentOn}`, { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Include as an extra bill', exact: true }).press('Enter');
    await expectedPlan.getByText(`Lowest first-year cash $150.00 on ${paymentOn}`, { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Save Cash Plan', exact: true }).click();
    await page.getByText('Cash Plan saved.', { exact: true }).waitFor();
    await page.reload();
    await expectedPlan.getByText(`Lowest first-year cash $150.00 on ${paymentOn}`, { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Add a bill or commitment', exact: true }).press('Enter');
    const duplicate = page.getByRole('group', { name: 'Commitment', exact: true });
    await duplicate.getByLabel('Name', { exact: true }).fill(bill.title);
    await duplicate.getByLabel('Amount (AUD)', { exact: true }).fill('250');
    await duplicate.getByLabel('Due date', { exact: true }).fill(bill.dueAt.slice(0, 10));
    await page.getByText(/match commitments already counted by title, amount and date/).waitFor();
    await expectedPlan.getByText(`Lowest first-year cash $150.00 on ${paymentOn}`, { exact: true }).waitFor();
    await duplicate.getByRole('button', { name: 'Remove commitment', exact: true }).press('Enter');
    const billStore = openCommandCenterMetadataService({ stateDir });
    try {
      billStore.recordOpenLoopPaymentStatus({ schemaVersion: 1, logicalOperationId: randomUUID(), loopId: bill.loopId,
        expectedRevision: bill.revision, paymentState: 'paid', actorId: 'fictional-operator',
        rationale: 'A fictional receipt showed the utility bill was paid.', updatedAt: new Date().toISOString() });
    } finally { billStore.close(); }
    await page.getByRole('button', { name: 'Refresh bills', exact: true }).click();
    await expectedPlan.getByText(`Lowest first-year cash $400.00 on ${paymentOn}`, { exact: true }).waitFor();
    await page.getByText('Linked bills excluded from the projection', { exact: true }).waitFor();
    const evidencePanel = page.getByRole('region', { name: 'Statement evidence', exact: true });
    await page.getByLabel('Knowledge record ID or link', { exact: true }).fill('fictional-shared-bank-record');
    await page.getByRole('button', { name: 'Find CSV attachments', exact: true }).press('Enter');
    await page.getByText('2 verified CSV attachments found.', { exact: true }).waitFor();
    await page.getByLabel('Verified CSV attachment', { exact: true }).selectOption({ label: 'fictional-first.csv' });
    await page.getByRole('button', { name: 'Read selected CSV', exact: true }).press('Enter');
    await page.getByLabel('fixture-account-a statement from', { exact: true }).fill('2026-07-01');
    await page.getByLabel('fixture-account-a statement through', { exact: true }).fill('2026-10-20');
    sameRecordFiles[0] = { ...secondEvidence, filename: firstEvidence.filename };
    try {
      await page.getByRole('button', { name: 'Add statement', exact: true }).press('Enter');
      await page.getByText('The original statement version changed. Find its CSV attachment and read it again.', { exact: true }).waitFor();
      assert.equal(await page.getByRole('button', { name: /Remove statement fictional-first.csv/ }).count(), 0);
      assert.equal(await page.getByRole('button', { name: 'Read selected CSV', exact: true }).isDisabled(), true);
      assert.equal(await page.getByRole('button', { name: 'Find CSV attachments', exact: true }).isEnabled(), true);
    } finally { sameRecordFiles[0] = firstEvidence; }
    await page.getByRole('button', { name: 'Find CSV attachments', exact: true }).press('Enter');
    await page.getByText('2 verified CSV attachments found.', { exact: true }).waitFor();
    for (const [file, account] of [['fictional-first.csv', 'fixture-account-a'], ['fictional-second.csv', 'fixture-account-b']]) {
      await page.getByLabel('Verified CSV attachment', { exact: true }).selectOption({ label: file });
      await page.getByRole('button', { name: 'Read selected CSV', exact: true }).press('Enter');
      await page.getByRole('group', { name: account, exact: true }).getByText('CSV postings 2026-10-05 · 1 row', { exact: true }).waitFor();
      await page.getByLabel(account + ' statement from', { exact: true }).fill('2026-07-01');
      await page.getByLabel(account + ' statement through', { exact: true }).fill('2026-10-20');
      const reachedVerification = Promise.withResolvers();
      const finishVerification = Promise.withResolvers();
      const deliveredVerification = Promise.withResolvers();
      let verifying = false;
      const holdStatementVerification = async route => {
        const request = route.request().postDataJSON();
        if (request.params?.actionId !== 'record_detail' || request.params.payload.id !== 'fictional-shared-bank-record') {
          await route.fallback();
          return;
        }
        verifying = true;
        reachedVerification.resolve();
        await finishVerification.promise;
        try { await route.fulfill({ response: await route.fetch() }); }
        finally { deliveredVerification.resolve(); }
      };
      const held = file === 'fictional-first.csv';
      if (held) await page.route('**/rpc', holdStatementVerification);
      try {
        await page.getByRole('button', { name: 'Add statement', exact: true }).press('Enter');
        if (held) {
          await reachedVerification.promise;
          await page.getByText('Verifying fictional-first.csv before adding it…', { exact: true }).waitFor();
          assert.equal(await page.getByLabel('Verified CSV attachment', { exact: true }).isDisabled(), true);
          assert.equal(await page.getByLabel(account + ' statement through', { exact: true }).isDisabled(), true);
          assert.equal(await page.getByLabel('Knowledge record ID or link', { exact: true }).isDisabled(), true);
          const reloadStatements = page.getByRole('button', { name: 'Reload saved statements', exact: true });
          await reloadStatements.press('Enter');
          await reloadStatements.and(page.locator('button:enabled')).waitFor();
          assert.equal(await page.getByRole('button', { name: /Remove statement fictional-first.csv/ }).count(), 0);
        }
      } finally {
        finishVerification.resolve();
        if (verifying) await deliveredVerification.promise;
        if (held) await page.unroute('**/rpc', holdStatementVerification);
      }
      if (held) {
        await page.getByRole('button', { name: 'Find CSV attachments', exact: true }).and(page.locator('button:enabled')).press('Enter');
        await page.getByLabel('Verified CSV attachment', { exact: true }).selectOption({ label: file });
        await page.getByRole('button', { name: 'Read selected CSV', exact: true }).and(page.locator('button:enabled')).press('Enter');
        await page.getByLabel(account + ' statement from', { exact: true }).fill('2026-07-01');
        await page.getByLabel(account + ' statement through', { exact: true }).fill('2026-10-20');
        await page.getByRole('button', { name: 'Add statement', exact: true }).and(page.locator('button:enabled')).press('Enter');
      }
      await page.getByText(`Added ${file}.`, { exact: true }).waitFor();
      assert.equal(await page.getByLabel('Verified CSV attachment', { exact: true }).isEnabled(), true);
      await page.getByRole('button', { name: 'Remove statement ' + file, exact: false }).waitFor();
    }
    await page.getByRole('button', { name: 'Save statement selections', exact: true }).press('Enter');
    await page.getByText('Fixture lost the statement selection receipt.', { exact: true }).waitFor().catch(async error => {
      throw new Error('Expected a lost statement selection receipt. Status: ' +
        (await page.getByRole('status').allTextContents()).join(' / '), { cause: error });
    });
    await page.getByRole('button', { name: 'Retry saving statements', exact: true }).press('Enter');
    await page.getByText('Statement selections saved.', { exact: true }).waitFor();
    assert.deepEqual(statementSaves[0], statementSaves[1]);
    await page.reload();
    await page.getByText('Saved statements verified in Knowledge.', { exact: true }).waitFor();
    assert.equal(await page.getByLabel('Compare spending through', { exact: true }).inputValue(), '2026-10-20');
    const originalViewport = page.viewportSize();
    for (const [category, vendor, attachment, cents, width] of [
      ['Household', 'Fictional first vendor', firstEvidence, '-$125.00', 1280],
      ['Transport', 'Fictional second vendor', secondEvidence, '-$75.00', 390]
    ]) {
      await page.setViewportSize({ width, height: 844 });
      await page.getByRole('button', { name: new RegExp('^' + category) }).press('Enter');
      const charge = page.getByRole('button', { name: 'Open source for ' + vendor, exact: true }).first();
      await charge.press('Enter');
      await evidencePanel.getByText(attachment.filename + ' · CSV row 1', { exact: true }).waitFor();
      await evidencePanel.getByText('2026-10-05 · ' + cents + ' · ' + vendor, { exact: true }).waitFor();
      await evidencePanel.getByText('Attachment version', { exact: true }).press('Enter');
      await evidencePanel.getByText(attachment.filename + ' · SHA-256 ' + attachment.sha256, { exact: true }).waitFor();
      const original = evidencePanel.getByRole('link', { name: 'Open Knowledge source record for CSV row 1', exact: true });
      assert.equal(new URL(await original.getAttribute('href')).searchParams.get('p.record'), 'fictional-shared-bank-record');
      await original.press('Tab');
      const returnButton = evidencePanel.getByRole('button', { name: 'Back to spending', exact: true });
      assert.ok(await returnButton.evaluate(node => node.getRootNode().activeElement === node));
      await page.keyboard.press('Enter');
      assert.ok(await charge.evaluate(node => node.getRootNode().activeElement === node));
      assert.equal(await evidencePanel.isVisible(), false);
    }
    await page.setViewportSize(originalViewport);
    await page.getByRole('button', { name: 'Open source for Fictional second vendor', exact: true }).first().press('Enter');
    await evidencePanel.getByRole('link').waitFor();
    const household = page.getByRole('button', { name: /^Household/ });
    await household.press('Enter');
    await evidencePanel.getByRole('button', { name: 'Back to spending', exact: true }).press('Enter');
    assert.ok(await household.evaluate(node => node.getRootNode().activeElement === node));
    await page.getByRole('button', { name: /^Transport/ }).press('Enter');
    const heldEvidence = Promise.withResolvers();
    const releaseEvidence = Promise.withResolvers();
    const deliveredEvidence = Promise.withResolvers();
    const pauseEvidence = async route => {
      const request = route.request().postDataJSON();
      if (request.params?.actionId !== 'attachment' || request.params.payload.id !== 'fictional-shared-bank-record') {
        await route.fallback();
        return;
      }
      heldEvidence.resolve();
      await releaseEvidence.promise;
      try { await route.fulfill({ response: await route.fetch() }); }
      catch (error) {
        if (!error.message.includes('Route is already handled!')) throw error;
      } finally { deliveredEvidence.resolve(); }
    };
    await page.route('**/rpc', pauseEvidence);
    try {
      await page.getByRole('button', { name: 'Open source for Fictional second vendor', exact: true }).first().press('Enter');
      await heldEvidence.promise;
      const comparison = page.getByLabel('Compare spending through', { exact: true });
      await comparison.evaluate(input => {
        input.value = '2026-10-19';
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      assert.ok(await comparison.evaluate(node => node.getRootNode().activeElement === node));
      releaseEvidence.resolve();
      await deliveredEvidence.promise;
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await evidencePanel.isVisible(), false);
      assert.ok(await comparison.evaluate(node => node.getRootNode().activeElement === node));
    } finally {
      releaseEvidence.resolve();
      await page.unroute('**/rpc', pauseEvidence);
    }
    await page.getByRole('button', { name: /^Transport/ }).press('Enter');
    sameRecordFiles[1] = { ...statement(['second-edited,2026-10-05,fixture-account-b,-95.00,Fictional replacement vendor,debit,Transport,expense']),
      filename: secondEvidence.filename };
    await page.getByRole('button', { name: 'Open source for Fictional second vendor', exact: true }).first().press('Enter');
    await evidencePanel.getByText('The original statement version is unavailable. Select the statement again.', { exact: true }).waitFor();
    assert.equal(await evidencePanel.getByRole('link').count(), 0);
    assert.equal(await page.getByRole('heading', { name: 'Spending changes', exact: true }).count(), 0);
    await evidencePanel.getByRole('button', { name: 'Back to spending', exact: true }).press('Enter');
    assert.ok(await page.getByLabel('Compare spending through', { exact: true }).evaluate(node => node.getRootNode().activeElement === node));
    await page.getByRole('button', { name: 'Reload saved statements', exact: true }).press('Enter');
    await page.getByText('A saved statement is unavailable. Replace or remove it to resume the spending comparison.', { exact: true }).waitFor();
    await page.getByText(/fictional-second.csv · Original unavailable/).waitFor();
    assert.equal(await page.getByRole('heading', { name: 'Spending changes', exact: true }).count(), 0);
    await page.getByRole('button', { name: /Remove statement fictional-first.csv/ }).press('Enter');
    await page.getByRole('button', { name: /Remove statement fictional-second.csv/ }).press('Enter');
    await page.getByRole('button', { name: 'Save statement selections', exact: true }).press('Enter');
    await page.getByText('Statement selections saved.', { exact: true }).waitFor();
    await page.getByLabel('Knowledge record ID or link', { exact: true }).fill('fictional-anz-extended');
    await page.getByRole('button', { name: 'Find CSV attachments', exact: true }).press('Enter');
    await page.getByText('1 verified CSV attachment found.', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Read selected CSV', exact: true }).press('Enter');
    await page.getByRole('group', { name: 'ANZ export', exact: true }).getByText('CSV postings 2026-07-03 · 1 row', { exact: true }).waitFor();
    await page.getByLabel('ANZ account label', { exact: true }).fill('Fictional spending account');
    await page.getByLabel('Statement from', { exact: true }).fill('2026-07-01');
    await page.getByLabel('Statement through', { exact: true }).fill('2026-10-20');
    await page.getByRole('button', { name: 'Add statement', exact: true }).press('Enter');
    const extendedStatement = page.getByRole('button', { name: /Remove statement fictional-anz-extended.csv.*Fictional spending account/ });
    await extendedStatement.waitFor();
    await page.getByText('1 unclassified transaction is excluded from this comparison.', { exact: true }).waitFor();
    await extendedStatement.press('Enter');
    await page.getByLabel('Knowledge record ID or link', { exact: true }).fill('');
    async function addStatement(id, from, through) {
      if (id) {
        await page.getByLabel('Knowledge record ID or link', { exact: true }).fill(id);
        await page.getByRole('button', { name: 'Find CSV attachments', exact: true }).click();
      }
      await page.getByText('1 verified CSV attachment found.', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Read selected CSV', exact: true }).click();
      const postingRange = id === 'fictional-music-later' ? 'CSV postings 2026-11-10 · 1 row'
        : id === 'fictional-music-disputed' ? 'CSV postings 2026-10-12 · 1 row'
          : 'CSV postings 2026-07-08 to 2026-10-08 · 5 rows';
      await page.getByRole('group', { name: 'fictional-subscriptions', exact: true }).getByText(postingRange, { exact: true }).waitFor();
      await page.getByLabel('fictional-subscriptions statement from', { exact: true }).fill(from);
      await page.getByLabel('fictional-subscriptions statement through', { exact: true }).fill(through);
      await page.getByRole('button', { name: 'Add statement', exact: true }).click();
      await page.getByRole('button', { name: new RegExp('Remove statement.*' + from + ' to ' + through) }).last().waitFor();
    }
    const statementSearch = page.getByLabel('Search Knowledge for statements', { exact: true });
    await statementSearch.fill('unavailable');
    await statementSearch.press('Enter');
    await page.getByText('Knowledge search is unavailable.', { exact: true }).waitFor();
    await statementSearch.fill('no match');
    await statementSearch.press('Enter');
    await page.getByText('No matching records. Try another search.', { exact: true }).waitFor();
    await statementSearch.fill('music statements');
    await statementSearch.press('Enter');
    const statementResult = page.getByRole('button', { name: 'Fictional music statements', exact: true });
    await statementResult.waitFor();
    assert.equal(await page.getByRole('button', { name: 'Read selected CSV', exact: true }).isDisabled(), true);
    await page.getByText('2026-10-20', { exact: true }).waitFor();
    await statementResult.press('Enter');
    await addStatement(null, '2026-07-01', '2026-10-20');
    const paypal = page.locator('details.cc-paypal-evidence');
    await paypal.locator('summary').press('Enter');
    await paypal.getByLabel('PayPal export date order').selectOption('dmy');
    await paypal.getByLabel('Knowledge record for PayPal activity').fill('fictional-paypal-source');
    await paypal.getByRole('button', { name: 'Find PayPal attachments', exact: true }).press('Enter');
    await paypal.getByText('Select a verified PayPal attachment.', { exact: true }).waitFor();
    await paypal.getByRole('button', { name: 'Load PayPal activity', exact: true }).and(page.locator('button:enabled')).press('Enter');
    await paypal.getByText('Showing 1 to 25 of 28 entries', { exact: true }).waitFor({ timeout: 5000 }).catch(async error => {
      throw new Error('Expected verified PayPal evidence. Status: ' + (await paypal.getByRole('status').allTextContents()).join(' / '), { cause: error });
    });
    const bankLink = paypal.getByRole('link', { name: 'Open bank CSV row 5', exact: true });
    const paymentLink = paypal.getByRole('link', { name: 'Open PayPal CSV row 2', exact: true });
    assert.equal(new URL(await bankLink.getAttribute('href')).searchParams.get('p.record'), 'fictional-music-first');
    assert.equal(new URL(await paymentLink.getAttribute('href')).searchParams.get('p.record'), 'fictional-paypal-source');
    assert.equal(await paypal.getByRole('link', { name: /Open bank CSV row/ }).count(), 1);
    await paypal.getByRole('button', { name: 'View exact bank row', exact: true }).press('Enter');
    await evidencePanel.getByText('fictional-statement.csv · CSV row 5', { exact: true }).waitFor();
    await evidencePanel.getByText('2026-10-08 · -$15.50 · PAYPAL *EXAMPLE', { exact: true }).waitFor();
    await paypal.getByText('The selected PayPal rows disagree for this transaction ID.', { exact: true }).first().waitFor();
    await paypal.getByRole('button', { name: 'Next PayPal entries' }).press('Enter');
    await paypal.getByText('Showing 26 to 28 of 28 entries', { exact: true }).waitFor();
    await paypal.getByLabel('Filter PayPal activity').fill('USD');
    await paypal.getByText('2026-10-08 · USD', { exact: true }).waitFor();
    assert.equal(await paypal.getByRole('link', { name: /Open bank CSV row/ }).count(), 0);
    await paypal.getByLabel('Knowledge record for PayPal activity').fill('fictional-paypal-overlap');
    await paypal.getByRole('button', { name: 'Find PayPal attachments', exact: true }).press('Enter');
    await paypal.getByText('Select a verified PayPal attachment.', { exact: true }).waitFor();
    await paypal.getByRole('button', { name: 'Load PayPal activity', exact: true }).and(page.locator('button:enabled')).press('Enter');
    await paypal.getByText('Loaded fictional-paypal-overlap.csv.', { exact: true }).waitFor();
    const paymentEvidence = paypal.getByRole('link', { name: /Open PayPal CSV row/ });
    const bankEvidence = paypal.getByRole('link', { name: /Open bank CSV row/ });
    const sourceIds = async links => (await links.evaluateAll(anchors => anchors.map(anchor =>
      new URL(anchor.href).searchParams.get('p.record')))).sort();
    await paypal.getByText('1 PayPal entry', { exact: true }).waitFor();
    assert.deepEqual(await sourceIds(paymentEvidence), ['fictional-paypal-overlap', 'fictional-paypal-source']);
    await paypal.getByLabel('Filter PayPal activity').fill('fictional-payment-01');
    await paypal.getByText('The selected PayPal rows disagree for this transaction ID.', { exact: true }).waitFor();
    assert.deepEqual(await sourceIds(paymentEvidence), ['fictional-paypal-overlap', 'fictional-paypal-source']);
    assert.equal(await bankEvidence.count(), 0);
    await paypal.getByLabel('Filter PayPal activity').fill('fictional-payment-alternate');
    await bankEvidence.waitFor();
    await paypal.getByRole('button', { name: /Remove PayPal export fictional-paypal-overlap\.csv/ }).press('Enter');
    await paypal.getByText('No PayPal entries match this filter.', { exact: true }).waitFor();
    await paypal.getByLabel('Filter PayPal activity').fill('fictional-payment-01');
    await bankEvidence.waitFor();
    await paypal.locator('summary').press('Enter');
    await page.getByRole('checkbox', { name: /Example Music/ }).waitFor();
    await page.getByRole('button', { name: 'Compare all subscription impacts', exact: true }).press('Enter');
    await page.locator('.cc-finance-subscription-impact').getByText('Enter your savings goal and Cash Plan assumptions to compare funding dates.', { exact: true }).waitFor();
    assert.equal(await page.getByRole('checkbox', { name: /Example Music/ }).isChecked(), false);
    await page.getByText('Saved subscription reviews', { exact: true }).press('Enter');
    await page.getByLabel('Subscription to review').selectOption({ label: 'Example Music' });
    await page.getByLabel('Review decision').selectOption('keep');
    await page.getByRole('button', { name: 'Save review', exact: true }).click();
    await page.getByText('Fixture lost the subscription review receipt.', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Retry saving review', exact: true }).click();
    await page.getByText('Subscription review saved.', { exact: true }).waitFor();
    assert.deepEqual(reviewSaves[0], reviewSaves[1]);
    assert.equal(await page.getByRole('checkbox', { name: /Example Music/ }).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Compare all subscription impacts', exact: true }).count(), 0);
    await page.getByLabel('Review decision').selectOption('act');
    await page.getByRole('button', { name: 'Save review', exact: true }).click();
    await page.getByText('Saved decision · Plan to cancel.', { exact: true }).waitFor();
    assert.equal(await page.getByText(/Expected plan includes confirmed cancellations/).count(), 0);
    await page.getByLabel('Review decision').selectOption('cancelled');
    await page.getByLabel('First charge avoided', { exact: true }).fill('2026-11-08');
    await page.getByLabel('This old charge is still in my monthly cash assumptions', { exact: true }).check();
    await page.getByRole('button', { name: 'Save review', exact: true }).click();
    await page.getByText(/Expected plan includes confirmed cancellations for Example Music/).waitFor();
    await page.getByRole('button', { name: 'Save statement selections', exact: true }).press('Enter');
    await page.getByText('Statement selections saved.', { exact: true }).waitFor();
    const originalMusicStatement = statements.get('fictional-music-first');
    statements.delete('fictional-music-first');
    try {
      await page.reload();
      await page.getByText('Subscription savings are withheld while an original statement is unavailable.', { exact: true }).waitFor();
      assert.equal(await page.getByText(/Expected plan includes confirmed cancellations/).count(), 0);
      await page.getByText('Saved subscription reviews', { exact: true }).press('Enter');
      await page.getByLabel('Subscription to review').selectOption({ label: 'Example Music' });
      assert.equal(await page.getByLabel('Review decision').inputValue(), 'cancelled');
      await page.getByRole('button', { name: /Remove statement .*Original unavailable/ }).press('Enter');
      await page.getByRole('button', { name: 'Save statement selections', exact: true }).press('Enter');
      await page.getByText('Statement selections saved.', { exact: true }).waitFor();
      await page.reload();
      await page.getByText('Subscription savings are withheld while an original statement is unavailable.', { exact: true }).waitFor();
      assert.equal(await page.getByRole('button', { name: /Remove statement .*Original unavailable/ }).count(), 0);
      assert.equal(await page.getByText(/Expected plan includes confirmed cancellations/).count(), 0);
    } finally {
      statements.set('fictional-music-first', originalMusicStatement);
    }
    await page.reload();
    await page.getByText(/Expected plan includes confirmed cancellations for Example Music/).waitFor();
    const compareThrough = page.getByLabel('Compare spending through', { exact: true });
    await compareThrough.fill('2026-10-20');
    await addStatement('fictional-music-disputed', '2026-10-01', '2026-11-30');
    await addStatement('fictional-music-later', '2026-11-01', '2026-11-30');
    await page.getByRole('button', { name: /Remove statement.*2026-11-01 to 2026-11-30.*Latest CSV posting 2026-11-10/ }).waitFor();
    assert.equal(await compareThrough.inputValue(), '2026-10-20');
    await page.getByRole('button', { name: 'Use newest statement end · 2026-11-30', exact: true }).press('Enter');
    assert.equal(await compareThrough.inputValue(), '2026-11-30');
    await compareThrough.fill('2026-10-20');
    await page.getByText('The exports disagree about a transaction. Review the sources before comparing spending.', { exact: true }).waitFor();
    assert.equal(chargeObservations.length, 0);
    await page.getByText(/Expected plan includes confirmed cancellations for Example Music/).waitFor();
    await page.reload();
    const confirmedSavings = page.getByText(/Expected plan includes confirmed cancellations for Example Music/);
    await confirmedSavings.waitFor();
    await page.getByLabel('Knowledge record ID or link', { exact: true }).fill('fictional-headerless-debit');
    await page.getByRole('button', { name: 'Find CSV attachments', exact: true }).press('Enter');
    await page.getByRole('button', { name: 'Read selected CSV', exact: true }).click();
    await page.getByLabel('ANZ account label', { exact: true }).fill('fictional-subscriptions');
    await page.getByLabel('Statement from', { exact: true }).fill('2026-11-01');
    await page.getByLabel('Statement through', { exact: true }).fill('2026-11-30');
    await page.getByRole('button', { name: 'Add statement', exact: true }).press('Enter');
    await page.getByLabel('Transaction group', { exact: true }).selectOption({
      label: 'Fictional renamed streaming payee · fictional-subscriptions · debit'
    });
    await page.getByLabel('Classification', { exact: true }).selectOption('expense');
    await page.getByLabel('Spending category', { exact: true }).fill('Entertainment');
    await page.getByLabel('Recurring payee (optional)', { exact: true }).fill('Example Music');
    await page.getByRole('button', { name: 'Apply classification', exact: true }).press('Enter');
    await page.getByLabel('Subscription to review').selectOption({ label: 'Example Music · needs review' });
    await page.getByText(/This temporary pause applies in the current Finances view/).waitFor();
    assert.equal(await confirmedSavings.count(), 0);
    assert.equal(chargeObservations.length, 0);
    await page.getByRole('button', { name: 'Open later charge source', exact: true }).press('Enter');
    await evidencePanel.getByText('2026-11-12 · -$83.00 · Fictional renamed streaming payee', { exact: true }).waitFor();
    await evidencePanel.getByText('This export does not contain an account identifier.', { exact: true }).waitFor();
    await evidencePanel.getByText('Account in subscription review · fictional-subscriptions', { exact: true }).waitFor();
    await evidencePanel.getByText('Subscription in review · Example Music', { exact: true }).waitFor();
    assert.equal(await evidencePanel.getByText(/^Account in export/).count(), 0);
    await evidencePanel.getByText('Transaction direction · Debit', { exact: true }).waitFor();
    await page.getByLabel('Subscription to review').selectOption('');
    assert.equal(await evidencePanel.isVisible(), false);
    await page.reload();
    await confirmedSavings.waitFor();
    await addStatement('fictional-music-later', '2026-11-01', '2026-11-30');
    await page.getByText('Saved subscription reviews (1 needs review)', { exact: true }).waitFor();
    await page.getByLabel('Subscription to review').selectOption({ label: 'Example Music · needs review' });
    await page.getByText(/A charge of \$82\.00 posted on 2026-11-10/).waitFor();
    assert.equal(await page.getByText(/Expected plan includes confirmed cancellations/).count(), 0);
    await page.getByRole('button', { name: 'Open later charge source', exact: true }).press('Enter');
    assert.equal(new URL(await page.getByRole('link', { name: 'Open Knowledge source record for CSV row 1' }).getAttribute('href')).searchParams.get('p.record'),
      'fictional-music-later');
    await page.getByText('Later charge recorded for review.', { exact: true }).waitFor();
    assert.equal(chargeObservations.length, 1);
    const observation = chargeObservations[0];
    const observe = input => host.authenticatedGatewayRequest('command-center.v1.finance-plan.subscription-observe', input);
    await assert.rejects(observe({ ...observation, logicalOperationId: randomUUID() }), { code: 'conflict' });
    await assert.rejects(observe({ ...observation, expectedRevision: observation.expectedRevision + 1 }), { code: 'conflict' });
    const originalLater = statements.get('fictional-music-later');
    statements.delete('fictional-music-later');
    try { assert.equal((await observe(observation)).result.revision, observation.expectedRevision + 1); }
    finally { statements.set('fictional-music-later', originalLater); }
    await page.reload();
    await page.getByText('Saved subscription reviews (1 needs review)', { exact: true }).waitFor();
    await page.getByLabel('Subscription to review').selectOption({ label: 'Example Music · needs review' });
    await page.getByText(/A charge of \$82\.00 posted on 2026-11-10/).waitFor();
    assert.equal(await page.getByText(/Expected plan includes confirmed cancellations/).count(), 0);
    const previousStatement = statements.get('fictional-music-later');
    statements.set('fictional-music-later', statement(['replacement,2026-11-10,fictional-subscriptions,-95.00,Example Music,debit,Entertainment,expense']));
    await page.getByRole('button', { name: 'Open later charge source', exact: true }).press('Enter');
    await page.getByText('The saved statement version is unavailable.', { exact: true }).waitFor();
    assert.equal(await page.getByRole('link', { name: 'Open Knowledge source record for CSV row 1' }).count(), 0);
    statements.set('fictional-music-later', previousStatement);
    await page.getByRole('button', { name: 'Open later charge source', exact: true }).press('Enter');
    const restoredSource = page.getByRole('link', { name: 'Open Knowledge source record for CSV row 1', exact: true });
    await restoredSource.waitFor();
    assert.equal(new URL(await restoredSource.getAttribute('href')).searchParams.get('p.record'), 'fictional-music-later');
    await page.getByLabel('Revisit on', { exact: true }).fill('2030-01-02');
    await page.getByRole('button', { name: 'Save review', exact: true }).click();
    await page.getByText('Revisit on 2030-01-02.', { exact: true }).waitFor();
    await page.reload();
    await page.getByText('Saved subscription reviews', { exact: true }).press('Enter');
    await page.getByLabel('Subscription to review').selectOption({ label: 'Example Music' });
    await page.getByText('Revisit on 2030-01-02.', { exact: true }).waitFor();
    assert.equal(await page.getByText(/Expected plan includes confirmed cancellations/).count(), 0);
    const savings = page.locator('details.cc-savings-comparison');
    const summary = savings.locator(':scope > summary');
    await summary.press('Enter');
    await savings.getByLabel('Knowledge record for savings comparisons').fill('fictional-savings-preview');
    await savings.getByRole('button', { name: 'Find savings attachments' }).click();
    await savings.getByRole('button', { name: 'Load savings options' }).click();
    await savings.getByText('$9.00 estimated saving', { exact: true }).waitFor();
    await savings.getByText('Shopping area or fulfilment channel differs or is unverified', { exact: true }).first().waitFor();
    const unscoped = savings.getByRole('listitem').filter({ hasText: 'Fictional unscoped listing' });
    await unscoped.getByText('Shopping area or fulfilment channel differs or is unverified', { exact: true }).waitFor();
    assert.equal(await unscoped.getByText(/estimated saving/).count(), 0);
    const missingPrice = savings.getByRole('listitem').filter({ hasText: 'Fictional stock check' });
    await missingPrice.getByText('4 × 250 ml · Price unverified', { exact: true }).waitFor();
    await missingPrice.getByText('Comparable saving unverified', { exact: true }).waitFor();
    await missingPrice.getByText(/Unavailable at check/).waitFor();
    assert.equal(new URL(await missingPrice.getByRole('link', { name: 'Open offer evidence' }).getAttribute('href'))
      .searchParams.get('p.record'), 'fictional-store-stock');
    const deliveredOffer = savings.getByRole('listitem').filter({ hasText: 'Fictional delivery check' });
    await deliveredOffer.getByText('Delivery fee $9.00 per order', { exact: true }).waitFor();
    await deliveredOffer.getByText('Shopping area or fulfilment channel differs or is unverified', { exact: true }).waitFor();
    const listing = savings.getByRole('link', { name: 'Open retailer listing', exact: true });
    assert.equal(await listing.getAttribute('href'), 'https://grocer.example.test/products/fictional-soda');
    await savings.getByText('2 of 3 planned packs qualify · $21.50 total', { exact: true }).waitFor();
    const plannedPacks = savings.getByLabel('Planned packs for Fictional Soda');
    await plannedPacks.fill('1');
    await savings.getByText('0 of 1 planned packs qualify · $8.50 total', { exact: true }).waitFor();
    await plannedPacks.fill('5');
    await savings.getByText('2 of 5 planned packs qualify · $38.50 total', { exact: true }).waitFor();
    const insuranceTable = savings.getByRole('table', { name: 'Annual premium and excess', exact: true });
    assert.deepEqual(await insuranceTable.getByRole('row').allTextContents(), [
      'PolicyPremiumExcessWith one excess', 'Fictional MutualCurrent$1,200.00$500.00$1,700.00',
      'Fictional Quote$980.00$800.00$1,780.00', 'Fictional Missing$960.00UnknownUnknown'
    ]);
    await insuranceTable.getByRole('button', { name: 'View Fictional Quote quote details', exact: true }).press('Enter');
    assert.equal(await page.locator(':focus').textContent(), 'Fictional Quote');
    const insuranceOption = savings.getByRole('listitem').filter({ hasText: 'Fictional Quote' });
    await insuranceOption.getByText('Current cover missing from quote · Flood', { exact: true }).waitFor();
    await insuranceOption.getByText(/Potential 2-day coverage gap/).waitFor();
    const quoteLink = insuranceOption.getByRole('link', { name: 'Open insurance quote evidence', exact: true });
    assert.equal(new URL(await quoteLink.getAttribute('href')).searchParams.get('p.record'), 'fictional-excess-quote');
    await savings.getByLabel('Savings review date', { exact: true }).fill(localDay(3));
    assert.equal(await insuranceTable.count(), 0);
    await insuranceOption.getByText(/Expired/).waitFor();
    await savings.getByLabel('Savings review date', { exact: true }).fill(localDay(0));
    await insuranceTable.waitFor();
    await savings.getByLabel('Knowledge record for savings comparisons').fill('fictional-store-specific-savings');
    await savings.getByRole('button', { name: 'Find savings attachments' }).click();
    await savings.getByRole('button', { name: 'Load savings options' }).click();
    await savings.getByText('Selected store · Fictional North shop · Fictional North · pickup', { exact: true }).waitFor();
    await savings.getByText('$4.50 estimated saving', { exact: true }).waitFor();
    const nearbyOffer = savings.getByRole('listitem').filter({ hasText: 'Fictional nearby store' });
    await nearbyOffer.getByText('Price scope does not match the selected store and fulfilment', { exact: true }).waitFor();
    assert.equal(await nearbyOffer.getByText(/estimated saving/).count(), 0);
    assert.equal(await nearbyOffer.getByRole('link', { name: 'Open offer evidence', exact: true }).count(), 1);
    await savings.getByLabel('Knowledge record for savings comparisons').fill('fictional-savings-record');
    assert.equal(await savings.getByRole('button', { name: 'Watch this attachment' }).count(), 0);
    await savings.getByRole('button', { name: 'Find savings attachments' }).click();
    await savings.getByRole('button', { name: 'Load savings options' }).click();
    await savings.getByRole('button', { name: 'Watch this attachment' }).click();
    await savings.getByText('Fixture lost the Savings Review settings receipt.').waitFor();
    await savings.getByRole('button', { name: 'Retry saving review settings' }).click();
    await savings.getByRole('link', { name: `Fictional Soda · Fictional Grocer · ${localDay(2)}` }).waitFor();
    assert.equal(await savings.getByRole('button', { name: /Open comparison for .*unscoped listing/ }).count(), 0);
    assert.deepEqual(watchSaves[0], watchSaves[1]);
    const collection = savings.locator('details').filter({ has: page.getByText('Daily retailer collection', { exact: true }) });
    await collection.locator('summary').press('Enter');
    await savings.getByRole('button', { name: 'Review fictional-savings.json', exact: true }).click();
    const listingChoice = collection.getByLabel('Watched retailer listing', { exact: true });
    await listingChoice.waitFor();
    assert.equal(await listingChoice.locator('option').count(), 2);
    await listingChoice.selectOption({ label: 'Fictional Soda · 4 × 250 ml · Fictional North shop · Fictional North · pickup' });
    const desktopChoice = collection.getByLabel('Computer Use node for Edge', { exact: true });
    await desktopChoice.selectOption({ label: 'Fictional Edge desktop' });
    assert.deepEqual(await desktopChoice.locator('option').allTextContents(), ['Choose a node', 'Fictional Edge desktop']);
    await collection.getByLabel('Daily collection time', { exact: true }).fill('08:15');
    const schedulerBeforeCollection = structuredClone([...scheduler.jobs]);
    await collection.getByRole('button', { name: 'Save daily collection settings', exact: true }).press('Enter');
    const collectionSaved = collection.getByText(/Collection settings saved.*Daily at 08:15 UTC.*Awaiting activation/);
    await collectionSaved.waitFor();
    assert.deepEqual([...scheduler.jobs], schedulerBeforeCollection);
    const settingsRequest = watchSaves.find(saved => saved.input.action === 'collect-daily');
    assert.equal(settingsRequest.input.collection.nodeId, 'fictional-edge-node');
    const reviewDailySchedule = collection.getByRole('button', { name: 'Review daily schedule', exact: true });
    await reviewDailySchedule.press('Enter');
    await collection.getByText('Daily at 08:15 (UTC) on Fictional Edge desktop.', { exact: true }).waitFor();
    assert.equal(await collection.getByRole('link', { name: 'Open retailer listing' }).getAttribute('href'),
      settingsRequest.input.collection.listingUrl);
    const scheduleRequest = { schemaVersion: 1, topicId: settingsRequest.topicId,
      expectedTopicRevision: settingsRequest.expectedTopicRevision, expectedRevision: settingsRequest.expectedRevision + 1 };
    const schedulePreview = params => host.authenticatedGatewayRequest('command-center.v1.finance-plan.retailer-schedule-preview', params);
    assert.equal((await schedulePreview(scheduleRequest)).result.cron, '15 8 * * *');
    await assert.rejects(schedulePreview({ ...scheduleRequest, expectedRevision: scheduleRequest.expectedRevision - 1 }), { code: 'conflict' });
    await assert.rejects(host.authenticatedGatewayRequest('command-center.v1.finance-plan.retailer-schedule-preview',
      scheduleRequest, { profileId: 'fictional-other-operator' }), { code: 'conflict' });
    await assert.rejects(schedulePreview({ ...scheduleRequest, nodeId: 'fixture-forged-node' }), { code: 'invalid-request' });
    assert.deepEqual([...scheduler.jobs], schedulerBeforeCollection);
    const forgedSettings = { ...settingsRequest, logicalOperationId: randomUUID(), expectedRevision: settingsRequest.expectedRevision + 1,
      input: { ...settingsRequest.input, collection: { ...settingsRequest.input.collection, store: 'Fictional unrelated branch' } } };
    await assert.rejects(host.authenticatedGatewayRequest('command-center.v1.finance-plan.savings-watch-save', forgedSettings),
      { code: 'not-applied' });
    const forgedNode = { ...forgedSettings, logicalOperationId: randomUUID(),
      input: { ...settingsRequest.input, collection: { ...settingsRequest.input.collection, nodeId: 'fictional-snapshot-node' } } };
    await assert.rejects(host.authenticatedGatewayRequest('command-center.v1.finance-plan.savings-watch-save', forgedNode),
      { code: 'not-applied', message: /approved Computer Use commands/ });
    await page.reload();
    if (!await savings.evaluate(node => node.open)) await summary.click();
    await collection.locator('summary').click();
    await collectionSaved.waitFor();
    await savings.getByRole('button', { name: 'Review fictional-savings.json', exact: true }).click();
    assert.equal(await collection.getByLabel('Daily collection time', { exact: true }).inputValue(), '08:15');
    assert.equal(await listingChoice.evaluate(node => node.selectedIndex), 1);
    await desktopChoice.locator('option[value="fictional-edge-node"]').waitFor({ state: 'attached' });
    assert.equal(await desktopChoice.inputValue(), 'fictional-edge-node');
    edgeConnected = false;
    await collection.getByRole('button', { name: 'Refresh Computer Use nodes', exact: true }).click();
    await collection.getByText(/The saved node is unavailable/).waitFor();
    assert.equal(await collection.getByRole('button', { name: 'Save daily collection settings', exact: true }).isDisabled(), true);
    await reviewDailySchedule.press('Enter');
    await collection.getByText('Choose a connected node with approved Computer Use commands.', { exact: true }).waitFor();
    assert.equal(await collection.getByRole('link', { name: 'Open retailer listing' }).count(), 0);
    edgeConnected = true;
    await collection.getByRole('button', { name: 'Refresh Computer Use nodes', exact: true }).click();
    await desktopChoice.locator('option[value="fictional-edge-node"]').waitFor({ state: 'attached' });
    assert.equal(await desktopChoice.inputValue(), 'fictional-edge-node');
    await reviewDailySchedule.press('Enter');
    await collection.getByText('Daily at 08:15 (UTC) on Fictional Edge desktop.', { exact: true }).waitFor();
    const reviewDay = new Date().toISOString().slice(0, 10);
    const nextReviewDay = new Date(Date.parse(`${reviewDay}T00:00:00Z`) + 14 * 86_400_000).toISOString().slice(0, 10);
    await savings.getByLabel('First review').fill(reviewDay);
    await savings.getByLabel('Days between reviews').fill('14');
    await savings.getByRole('button', { name: 'Save review cadence' }).click();
    await savings.getByText(`Review due ${reviewDay} · Every 14 days`, { exact: true }).waitFor();
    const nativeReminder = savings.locator('details').filter({ hasText: 'Native Savings Review Reminder' });
    await nativeReminder.locator('summary').press('Enter');
    await nativeReminder.getByText(/No native Reminder scheduled/).waitFor();
    assert.equal([...scheduler.jobs.values()].filter(job => job.name === 'Savings Review').length, 0);
    await nativeReminder.getByRole('button', { name: 'Schedule from saved cadence' }).click();
    await nativeReminder.getByText(/Scheduled every 14 day/).waitFor();
    const active = [...scheduler.jobs.values()].find(job => job.name === 'Savings Review');
    assert.equal(active?.enabled, true);
    assert.deepEqual(active.schedule, { kind: 'every', everyMs: 14 * 86_400_000, anchorMs: Date.parse(`${reviewDay}T09:00:00.000Z`) });
    assert.equal(active.payload.kind, 'systemEvent');
    const privateSchedule = await host.authenticatedGatewayRequest('command-center.v1.finance-plan.savings-reminder',
      { schemaVersion: 1, topicId }, { profileId: 'fictional-other-operator' });
    assert.equal(privateSchedule.result.reminder, null);
    const savingsDashboard = { schemaVersion: 1, activityOffset: 0, activityLimit: 20 };
    const readSavingsDashboard = options => host.authenticatedGatewayRequest('command-center.v1.dashboard.get', savingsDashboard, options);
    assert.deepEqual((await readSavingsDashboard()).result.savingsReviews, [{ topicId, dueOn: reviewDay, due: true }]);
    assert.deepEqual((await readSavingsDashboard({ profileId: 'fictional-other-operator' })).result.savingsReviews, []);
    await assert.rejects(readSavingsDashboard({ profileId: null }), error => error.code === 'unauthenticated');
    await page.reload();
    await summary.getByText(/Review due · 1 coming up/).waitFor();
    const portal = `http://127.0.0.1:${server.address().port}`;
    await page.goto(`${portal}/?planner&topicId=${financeTopicId}`);
    await page.getByRole('heading', { name: 'Planner for Fictional Home', exact: true }).waitFor();
    const savingsAgenda = page.locator('[data-savings-reviews]');
    assert.equal(await savingsAgenda.count(), 0);
    await page.goto(`${portal}/?planner&topicId=${topicId}`);
    await savingsAgenda.getByText(`Review due ${reviewDay}`, { exact: true }).waitFor();
    await page.goto(`${portal}/?dashboard`);
    await savingsAgenda.getByText(`Review due ${reviewDay}`, { exact: true }).waitFor()
      .catch(async error => {
        throw new Error([error.message, ...pageErrors, await page.locator('main').innerText()].join('\n'), { cause: error });
      });
    await savingsAgenda.getByRole('button', { name: 'Review savings for Fictional supplier panel', exact: true }).press('Enter');
    await savings.getByRole('button', { name: 'Mark review complete today' }).waitFor();
    assert.equal(await summary.evaluate(node => node === document.activeElement), true);
    const reviewDate = savings.getByLabel('Savings review date', { exact: true });
    await reviewDate.fill(localDay(-8));
    const compareUpcoming = savings.getByRole('button', { name: 'Open comparison for Fictional Soda · Fictional Grocer', exact: true });
    await compareUpcoming.press('Enter');
    await savings.getByText('$4.50 estimated saving', { exact: true }).waitFor();
    assert.equal(await reviewDate.inputValue(), reviewDay);
    const focusedOffer = savings.locator('[data-savings-offer]').filter({ hasText: '$4.50 estimated saving' });
    assert.equal(await focusedOffer.evaluate(node => node === document.activeElement), true);
    const exactWatchedLink = savings.getByRole('link', { name: `Fictional Soda · Fictional Grocer · ${localDay(2)}`, exact: true });
    assert.equal(new URL(await exactWatchedLink.getAttribute('href')).searchParams.get('p.record'), 'fictional-savings-record');
    await savings.getByRole('button', { name: 'Mark review complete today' }).click();
    await savings.getByText(`Next review ${nextReviewDay} · Every 14 days`, { exact: true }).waitFor();
    await page.goto(`${portal}/?planner&topicId=${topicId}`);
    await savingsAgenda.getByText(`Next review ${nextReviewDay}`, { exact: true }).waitFor();
    await savingsAgenda.getByRole('button').press('Enter');
    await savings.getByRole('button', { name: 'Pause periodic review' }).click();
    await savings.getByText('No periodic review scheduled.', { exact: true }).waitFor();
    await nativeReminder.locator('summary').press('Enter');
    await nativeReminder.getByText(/Scheduled every 14 day/).waitFor();
    await nativeReminder.getByRole('button', { name: 'Pause native Reminder' }).click();
    await nativeReminder.getByText('Native Reminder paused.', { exact: true }).waitFor();
    assert.equal(scheduler.jobs.get(active.id)?.enabled, false);
    await summary.getByText(/1 coming up/).waitFor();
    statements.set('fictional-savings-record', savingsSource(400, { selectedStore: watchedStore }));
    await page.reload();
    await savings.getByText('fictional-savings-record · Saved version unavailable').waitFor();
    assert.equal(await savings.getByRole('link', { name: /Fictional Grocer/ }).count(), 0);
    assert.equal(await compareUpcoming.count(), 0);
    await savings.getByRole('button', { name: 'Review available version of fictional-savings.json' }).press('Enter');
    await savings.getByText('$12.00 estimated saving', { exact: true }).waitFor();
    assert.equal(await savings.getByRole('link', { name: /Fictional Grocer/ }).count(), 0);
    await savings.getByRole('button', { name: 'Watch this reviewed version instead' }).click();
    await savings.getByText('Fixture lost the Savings Review settings receipt.').waitFor();
    await savings.getByRole('button', { name: 'Retry saving review settings' }).click();
    await savings.getByRole('link', { name: `Fictional Soda · Fictional Grocer · ${localDay(2)}` }).waitFor();
    const replacementAttempts = watchSaves.filter(saved => saved.input.action === 'replace');
    assert.equal(replacementAttempts.length, 2);
    assert.deepEqual(replacementAttempts[0], replacementAttempts[1]);
    await page.reload();
    await summary.getByText(/1 coming up/).waitFor();
    assert.equal(await savings.getByRole('button', { name: /Review available version/ }).count(), 0);
    const savedDigest = statements.get('fictional-savings-record').sha256;
    const watchQuery = { schemaVersion: 1, topicId };
    const beforeWrongStore = (await host.authenticatedGatewayRequest('command-center.v1.finance-plan.savings-watch', watchQuery)).result;
    const mismatched = savingsSource(300, {
      filename: `Fictional mismatched store.${savedDigest}.savings-refresh.json`,
      selectedStore: 'Fictional different branch', refresh: { replacesSha256: savedDigest, observedOn: reviewDay }
    });
    appendedSavingsSources.push(mismatched);
    const previousSource = beforeWrongStore.retailerCollection.source;
    await assert.rejects(host.authenticatedGatewayRequest('command-center.v1.finance-plan.savings-watch-save', {
      ...watchQuery, logicalOperationId: randomUUID(), expectedRevision: beforeWrongStore.revision,
      expectedTopicRevision: replacementAttempts[0].expectedTopicRevision,
      input: { action: 'replace', previousSource, source: { ...previousSource, sha256: mismatched.sha256 } }
    }), { code: 'not-applied', message: /Remove collection settings/ });
    assert.deepEqual((await host.authenticatedGatewayRequest('command-center.v1.finance-plan.savings-watch', watchQuery)).result, beforeWrongStore);
    appendedSavingsSources.pop();
    const appendRefresh = (name, cents, predecessor, observedOn) => appendedSavingsSources.push(savingsSource(cents, {
      filename: `${name}.${savedDigest}.savings-refresh.json`, selectedStore: watchedStore, refresh: { replacesSha256: predecessor, observedOn }
    }));
    appendRefresh('Fictional latest comparison', 300, savedDigest, reviewDay);
    appendRefresh('Fictional alternate comparison', 350, savedDigest, new Date(Date.parse(reviewDay) - 86_400_000).toISOString().slice(0, 10));
    appendRefresh('Fictional future comparison', 100, savedDigest, new Date(Date.parse(reviewDay) + 86_400_000).toISOString().slice(0, 10));
    appendRefresh('Fictional unrelated comparison', 50, 'a'.repeat(64), reviewDay);
    await savings.getByRole('button', { name: 'Refresh watched sources' }).click();
    await summary.getByText(/2 source updates to review/).waitFor();
    assert.equal(await savings.getByRole('button', { name: /Fictional future comparison|Fictional unrelated comparison/ }).count(), 0);
    const attachment = savings.getByLabel('Verified savings attachment', { exact: true });
    async function openUpdateFromKnowledge(name) {
      await savings.getByLabel('Knowledge record for savings comparisons', { exact: true }).fill('fictional-savings-record');
      await savings.getByRole('button', { name: 'Find savings attachments', exact: true }).click();
      await attachment.selectOption({ label: `${name}.${savedDigest}.savings-refresh.json` });
      await savings.getByRole('button', { name: 'Load savings options', exact: true }).click();
    }
    const refusedUpdate = savings.getByText('This update is unavailable for the current watch. Refresh watched sources to check for matching updates.', { exact: true });
    const savesBeforeReview = watchSaves.length;
    for (const name of ['Fictional future comparison', 'Fictional unrelated comparison']) {
      await openUpdateFromKnowledge(name);
      await refusedUpdate.waitFor();
      assert.equal(await savings.getByRole('button', { name: 'Watch this attachment', exact: true }).count(), 0);
      assert.equal(await savings.getByRole('button', { name: 'Watch this reviewed version instead', exact: true }).count(), 0);
    }
    assert.equal(watchSaves.length, savesBeforeReview);
    await savings.getByRole('button', { name: 'Review fictional-savings.json', exact: true }).click();
    await savings.getByText('$12.00 estimated saving', { exact: true }).waitFor();
    await savings.getByRole('button', { name: /Review update from .*Fictional latest comparison/ }).press('Enter');
    await savings.getByText('$15.00 estimated saving', { exact: true }).waitFor();
    await savings.getByRole('button', { name: 'Watch this reviewed version instead' }).click();
    await savings.getByRole('button', { name: 'Review Fictional latest comparison', exact: true }).waitFor();
    await page.reload();
    await savings.getByRole('button', { name: 'Review Fictional latest comparison', exact: true }).waitFor();
    await collection.locator('summary').click();
    await collectionSaved.waitFor();
    assert.equal(await savings.getByRole('button', { name: /Review update from/ }).count(), 0);
    await openUpdateFromKnowledge('Fictional alternate comparison');
    await refusedUpdate.waitFor();
    assert.equal(await savings.getByRole('button', { name: 'Watch this attachment', exact: true }).count(), 0);
    await savings.getByRole('button', { name: 'Stop watching Fictional latest comparison' }).click();
    await savings.getByText('Savings Review settings saved.', { exact: true }).waitFor();
    assert.equal(await collection.getByRole('button', { name: 'Remove collection settings' }).count(), 0);
    assert.equal(await savings.getByText('fictional-savings-record · Saved version unavailable').count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= 390), true);
    await savings.getByLabel('Knowledge record for savings comparisons').fill('fictional-savings-preview');
    await savings.getByRole('button', { name: 'Find savings attachments', exact: true }).click();
    await savings.getByRole('button', { name: 'Load savings options', exact: true }).click();
    await savings.getByRole('button', { name: 'Watch this attachment', exact: true }).click();
    const quoteDeadline = savings.getByRole('button', { name: 'Open comparison for Fictional home policy · Fictional Quote quote expires', exact: true });
    await quoteDeadline.waitFor();
    assert.equal(await savings.getByRole('button', { name: /Fictional Missing quote expires|Fictional Expired quote expires/ }).count(), 0);
    await reviewDate.fill(localDay(-8));
    await quoteDeadline.press('Enter');
    assert.equal(await reviewDate.inputValue(), reviewDay);
    assert.equal(await page.locator(':focus').textContent(), 'Fictional Quote');
    assert.equal(new URL(await quoteLink.getAttribute('href')).searchParams.get('p.record'), 'fictional-excess-quote');
    const checkQuoteRecord = savings.getByRole('button', { name: 'Check linked evidence for Fictional Quote', exact: true });
    await checkQuoteRecord.press('Enter');
    await insuranceOption.getByRole('status').getByText('Linked Knowledge record is available.', { exact: true }).waitFor();
    assert.equal(await checkQuoteRecord.evaluate(button => button === document.activeElement), true);
    const preRenewal = savings.locator('details').filter({ has: page.getByText('Pre-renewal evidence check', { exact: true }) });
    await preRenewal.locator('summary').press('Enter');
    const checkDate = preRenewal.getByLabel('Pre-renewal check date');
    const reviewCheck = preRenewal.getByRole('button', { name: 'Review insurance check', exact: true });
    const jobsBeforeReview = structuredClone([...scheduler.jobs]);
    await checkDate.fill(localDay(8));
    await reviewCheck.press('Enter');
    await preRenewal.getByText('Choose a future check at 9 am before the policy renews.', { exact: true }).waitFor()
      .catch(async error => { throw new Error(await preRenewal.innerText(), { cause: error }); });
    await checkDate.fill(localDay(3));
    await reviewCheck.press('Enter');
    await preRenewal.getByText('Schedule preview ready.', { exact: true }).waitFor();
    await preRenewal.getByText(`Proposed check ${localDay(3)} at 9 am (UTC).`, { exact: true }).waitFor();
    const reviewedQuote = preRenewal.getByRole('link', { name: 'Quote · Fictional Quote', exact: true });
    assert.equal(new URL(await reviewedQuote.getAttribute('href')).searchParams.get('p.record'), 'fictional-excess-quote');
    assert.match(await preRenewal.getByRole('listitem').filter({ hasText: 'Fictional Quote' }).textContent(), /Version 3/);
    const watchedInsurance = (await host.authenticatedGatewayRequest('command-center.v1.finance-plan.savings-watch', watchQuery)).result;
    const insuranceReview = { ...watchQuery, expectedTopicRevision: replacementAttempts[0].expectedTopicRevision,
      expectedRevision: watchedInsurance.revision, recordId: 'fictional-savings-preview', sha256: watchedInsurance.sources[0].sha256,
      policyIndex: 0, checkOn: localDay(3) };
    const reviewRoute = 'command-center.v1.finance-plan.insurance-schedule-preview';
    await assert.rejects(host.authenticatedGatewayRequest(reviewRoute, { ...insuranceReview, checkOn: '2026-02-30' }), { code: 'invalid-request' });
    await assert.rejects(host.authenticatedGatewayRequest(reviewRoute, { ...insuranceReview, expectedRevision: watchedInsurance.revision - 1 }), { code: 'conflict' });
    await assert.rejects(host.authenticatedGatewayRequest(reviewRoute, { ...insuranceReview, recordId: 'fictional-wrong-comparison' }), { code: 'not-applied' });
    assert.equal(await preRenewal.getByRole('button', { name: 'Stage disabled insurance check', exact: true }).isVisible(), false);
    const previewReceipt = (await host.authenticatedGatewayRequest(reviewRoute, insuranceReview)).result;
    assert.equal(previewReceipt.canStage, false);
    const stageRoute = 'command-center.v1.finance-plan.insurance-schedule-stage';
    await assert.rejects(host.authenticatedGatewayRequest(stageRoute, { ...insuranceReview,
      reviewDigest: previewReceipt.reviewDigest, logicalOperationId: randomUUID()
    }), { code: 'feature-unavailable' });
    assert.deepEqual([...scheduler.jobs], jobsBeforeReview);
    insuranceRecordAvailable = false;
    await checkQuoteRecord.press('Enter');
    await insuranceOption.getByRole('status').getByText('Linked Knowledge record could not be verified.', { exact: true }).waitFor();
    assert.equal(await savings.getByRole('button', { name: 'Check linked evidence for Fictional Missing', exact: true }).count(), 0);
    await page.goto(`http://127.0.0.1:${server.address().port}/?cooking&topicId=${kitchenTopicId}`);
    await page.getByLabel('Knowledge record ID or link', { exact: true }).fill('fictional-kitchen-record');
    await page.getByRole('button', { name: 'Find kitchen attachments' }).press('Enter');
    await page.getByRole('button', { name: 'Load selected attachment' }).click();
    await page.getByText('Loaded fictional-kitchen.json.', { exact: true }).waitFor();
    const inventory = page.locator('details').filter({ has: page.getByText('Pantry stock', { exact: true }) });
    await inventory.locator('summary').press('Enter');
    const pantrySearch = inventory.getByLabel('Search pantry stock', { exact: true });
    const pantryRow = text => inventory.locator(':scope > ul > li').filter({ has: page.getByText(text, { exact: true }) });
    await pantrySearch.fill('Salt');
    await pantryRow('Salt').getByText('Quantity unknown', { exact: false }).waitFor();
    assert.equal(await pantryRow('Herbs').isVisible(), false);
    await pantrySearch.fill('no stock match');
    await inventory.getByText('No pantry items match this search.', { exact: true }).waitFor();
    await pantrySearch.fill('');
    await pantryRow('Herbs').getByText('On hand: 40 g', { exact: false }).waitFor();
    await page.getByLabel('Knowledge record ID or link', { exact: true }).fill('fictional-kitchen-other');
    await page.getByRole('button', { name: 'Find kitchen attachments' }).press('Enter');
    await page.getByRole('button', { name: 'Load selected attachment' }).click();
    const beans = pantryRow('Beans');
    await beans.getByText('Selected sources disagree about this stock.', { exact: true }).waitFor();
    const evidenceIds = async links => (await links.evaluateAll(anchors => anchors.map(anchor => new URL(anchor.href).searchParams.get('p.record')))).sort();
    assert.deepEqual(await evidenceIds(beans.getByRole('link')), ['fictional-kitchen-other', 'fictional-kitchen-record']);
    await page.getByLabel('Shopping date', { exact: true }).fill(localDay(0));
    const recipeAvailability = page.getByLabel('Recipe availability', { exact: true });
    const recipeSearch = page.getByRole('searchbox', { name: 'Search recipes by name or ingredient', exact: true });
    await recipeSearch.fill('  LeNTils  ');
    await page.getByRole('button', { name: 'Add to meal plan (Fictional pantry dinner)', exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Add to meal plan (Fictional rice dinner)', exact: true }).isVisible(), false);
    await recipeAvailability.selectOption('ready');
    await page.getByText('No recipes match this search and availability.', { exact: true }).waitFor();
    await recipeSearch.fill('herb toast');
    const herbToast = page.getByRole('button', { name: 'Add to meal plan (Fictional herb toast)', exact: true });
    await herbToast.press('Enter');
    await page.getByText('No recipes match this search and availability.', { exact: true }).waitFor();
    await pantryRow('Herbs').getByText('Left after planned meals: 10 g', { exact: true }).waitFor();
    await pantryRow('Herbs').getByText('On hand: 40 g', { exact: false }).waitFor();
    const firstMeal = page.getByLabel('Meal 1', { exact: true });
    assert.equal(await firstMeal.evaluate(input => input === document.activeElement), true);
    assert.equal(await firstMeal.locator('option:checked').textContent(), 'Fictional herb toast');
    await recipeSearch.fill('');
    await page.getByText('No recipes match this availability.', { exact: true }).waitFor();
    await recipeAvailability.selectOption('groceries');
    const herbRow = page.locator('.cc-cooking-recipes > li').filter({ has: herbToast });
    await herbRow.getByText('Needs groceries', { exact: false }).waitFor();
    await herbToast.press('Enter');
    await page.getByText('Need 20 g', { exact: false }).waitFor();
    await page.getByRole('button', { name: 'Remove meal 2', exact: true }).press('Enter');
    await page.getByRole('button', { name: 'Remove meal 1', exact: true }).press('Enter');
    await recipeAvailability.selectOption('ready');
    await herbToast.waitFor();
    await recipeAvailability.selectOption('');
    await page.getByRole('button', { name: 'Add meal' }).press('Enter');
    await page.getByText('Estimated shop total $5.70', { exact: true }).waitFor({ timeout: 5000 }).catch(async error => {
      throw new Error(`Expected priced meal. Status: ${(await page.getByRole('status').allTextContents()).join(' · ')}`, { cause: error });
    });
    const groceryOffers = page.locator('details.cc-cooking-offer-comparison');
    await groceryOffers.locator('summary').press('Enter');
    await groceryOffers.getByLabel('Knowledge record for grocery offers', { exact: true }).fill('fictional-grocery-offers');
    await groceryOffers.getByRole('button', { name: 'Find savings attachments', exact: true }).click();
    await groceryOffers.getByRole('button', { name: 'Load savings options', exact: true }).click();
    await groceryOffers.getByLabel('Missing ingredient', { exact: true }).selectOption({ label: 'Rice' });
    await groceryOffers.getByLabel('Savings Review product', { exact: true }).selectOption({ label: 'Fictional bagged rice · 2 × 125 g' });
    await groceryOffers.getByText('$5.00 for 2 packs', { exact: true }).waitFor();
    await groceryOffers.getByText('$2.50 below the usual price', { exact: true }).waitFor();
    await groceryOffers.getByText('Multi-buy applies to 2 of 2 packs.', { exact: true }).waitFor();
    assert.equal(await groceryOffers.getByText('Fictional out-of-area offer', { exact: true }).count(), 0);
    assert.equal(await groceryOffers.getByText('Fictional other store offer', { exact: true }).count(), 0);
    const grocerySource = groceryOffers.getByRole('link', { name: 'Open offer evidence', exact: true });
    assert.equal(new URL(await grocerySource.getAttribute('href')).searchParams.get('p.record'), 'fictional-rice-original');
    await groceryOffers.getByLabel('Savings Review product', { exact: true }).selectOption({ label: 'Fictional delivery rice · 2 × 125 g' });
    await groceryOffers.getByText('$6.40 item total for 2 packs', { exact: true }).waitFor();
    await groceryOffers.getByText('Delivery fee $7.00 per order', { exact: true }).waitFor();
    await groceryOffers.getByLabel('Savings Review product', { exact: true }).selectOption({ label: 'Fictional bagged rice · 2 × 125 g' });
    await page.getByText('Estimated shop total $5.70', { exact: true }).waitFor();
    const shoppingDate = page.getByLabel('Shopping date', { exact: true });
    await shoppingDate.fill(localDay(2));
    await groceryOffers.getByText('No verified offer for these packs at the selected store on the shopping date.', { exact: true }).waitFor();
    assert.equal(await grocerySource.count(), 0);
    await shoppingDate.fill(localDay(0));
    await groceryOffers.getByText('$5.00 for 2 packs', { exact: true }).waitFor();
    const meal = page.getByLabel('Meal 1', { exact: true });
    await meal.press('ArrowDown');
    const conflict = page.getByRole('listitem').filter({ hasText: 'Conflicting quantities or units' });
    await conflict.waitFor();
    assert.deepEqual(await evidenceIds(conflict.getByRole('link')), ['fictional-kitchen-other', 'fictional-kitchen-record']);
    await page.getByText('Unavailable at checked sources', { exact: false }).waitFor();
    await page.getByText('Price check is out of date for this shop', { exact: false }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Confirm shopping plan' }).isDisabled(), true);
    await page.getByLabel('Allowance for unpriced groceries (AUD)').fill('3.50');
    await page.getByRole('button', { name: 'Confirm shopping plan' }).press('Enter');
    await page.getByText('Fixture lost the shopping plan receipt.').waitFor();
    await page.getByRole('button', { name: 'Retry shopping plan save' }).press('Enter');
    await page.getByText(`Groceries · Estimated $9.20 on ${localDay(0)}`, { exact: true }).waitFor();
    assert.deepEqual(shoppingSaves[0], shoppingSaves[1]);
    await page.getByLabel('Finances Topic').selectOption(financeTopicId);
    await page.getByRole('button', { name: 'Link shopping plan to Finances' }).press('Enter');
    await page.getByText('Linked to Finances · Fictional Home', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Open linked Finances' }).press('Enter');
    await page.getByLabel('Projection start', { exact: true }).fill(localDay(-3));
    await page.getByLabel('Available cash (AUD)', { exact: true }).fill('100');
    await page.getByLabel('Monthly cash after regular income and costs (AUD)', { exact: true }).fill('0');
    await expectedPlan.getByText(`Lowest first-year cash $90.80 on ${localDay(0)}`, { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Save Cash Plan', exact: true }).press('Enter');
    await page.getByText('Cash Plan saved.', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Open Groceries in Cooking and Pantry' }).press('Enter');
    await page.getByLabel('Date paid').fill(localDay(-2));
    await page.getByLabel('Actual spend (AUD)').fill('8.15');
    await page.getByLabel('Reason or receipt reference').fill('Fictional till receipt');
    await page.getByRole('button', { name: 'Save actual spend' }).press('Enter');
    await page.getByText(`Actual spend $8.15 on ${localDay(-2)} · Fictional till receipt`, { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Open linked Finances' }).press('Enter');
    await expectedPlan.getByText(`Lowest first-year cash $91.85 on ${localDay(-2)}`, { exact: true }).waitFor();
    await page.getByLabel('Projection start', { exact: true }).fill(localDay(0));
    await expectedPlan.getByText(`Lowest first-year cash $100.00 on ${localDay(0)}`, { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= 390), true);
    assert.equal(sent.length, 2);
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.getByLabel('Request type').selectOption('appointment-call');
    await page.getByLabel('Provider', { exact: true }).fill('fictional-provider');
    await page.getByLabel('Provider account', { exact: true }).fill('fictional-account');
    await page.getByLabel('Recipient', { exact: true }).fill('fictional-booking-desk');
    await page.getByLabel('Subject', { exact: true }).fill('Example maintenance appointment');
    await page.getByLabel('Message body', { exact: true }).fill('Ask for a fictional maintenance appointment within the selected window.');
    await page.getByLabel('Booking request ID').fill('fictional-appointment-request');
    await page.getByLabel('Appointment type').fill('Fictional maintenance visit');
    await page.getByLabel('Earliest appointment').fill(slotLabel(0));
    await page.getByLabel('Latest appointment end').fill(slotLabel(3));
    await page.getByLabel('Maximum appointment fee (AUD)').fill('25');
    await page.getByLabel('Permitted disclosures, one per line').fill('Fictional customer name');
    await page.getByRole('button', { name: 'Review exact request' }).click();
    await page.getByText('Book one appointment within the reviewed limits', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Approve and call' }).click();
    await page.getByText('Outcome uncertain. Check the provider result before sending again.', { exact: true }).waitFor();
    const dashboardRequest = { schemaVersion: 1, activityOffset: 0, activityLimit: 10 };
    let dashboard = (await host.authenticatedGatewayRequest('command-center.v1.dashboard.get', dashboardRequest)).result;
    const isCalledVisit = entry => entry.kind === 'appointment' && entry.item.title === 'Example maintenance appointment';
    assert.equal(dashboard.openLoops.workspace.agenda.filter(isCalledVisit).length, 0);
    await page.reload();
    await page.getByRole('button', { name: 'Reconcile provider result' }).click();
    await page.getByText(/Appointment confirmed.*fictional-visit-43/).waitFor();
    dashboard = (await host.authenticatedGatewayRequest('command-center.v1.dashboard.get', dashboardRequest)).result;
    const visits = dashboard.openLoops.workspace.agenda.filter(isCalledVisit);
    assert.equal(visits.length, 1);
    assert.equal(visits[0].at, new Date(slotLabel(1)).toISOString());
    const bookingDetail = await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.get', { schemaVersion: 1, loopId: visits[0].item.loopId });
    assert.equal(bookingDetail.evidence[0].appointmentConfirmationId, 'fictional-visit-43');
    assert.equal(sent.length, 3);
    if (process.env.COMMAND_CENTER_APPOINTMENT_SCREENSHOT) await page.screenshot({ path: process.env.COMMAND_CENTER_APPOINTMENT_SCREENSHOT });
    await page.getByRole('button', { name: 'View in Planner' }).press('Enter');
    const bookingHeading = page.getByRole('heading', { name: 'Example maintenance appointment', exact: true, level: 2 });
    await bookingHeading.waitFor();
    assert.equal(await bookingHeading.evaluate(heading => heading === document.activeElement), true);
    const exactBookingUrl = new URL(page.url());
    assert.equal(exactBookingUrl.searchParams.get('appointment'), visits[0].item.loopId);
    await page.getByText('fictional-visit-43', { exact: true }).waitFor();
    await page.reload();
    await page.getByText('fictional-visit-43', { exact: true }).waitFor();
    assert.equal(sent.length, 3);
    const wrongTopicUrl = new URL(exactBookingUrl);
    wrongTopicUrl.searchParams.set('topicId', financeTopicId);
    await page.goto(wrongTopicUrl.href);
    await page.getByRole('status').getByText('This confirmed appointment is unavailable in the selected Topic.').waitFor();
    assert.equal(await bookingHeading.count(), 0);
    const nonAppointmentUrl = new URL(exactBookingUrl);
    nonAppointmentUrl.searchParams.set('appointment', mailboxLoop.loopId);
    await page.goto(nonAppointmentUrl.href);
    await page.getByRole('status').getByText('This confirmed appointment is unavailable in the selected Topic.').waitFor();
    assert.equal(await page.getByText(outlookMessage.subject, { exact: true }).count(), 0);
    await page.goto(exactBookingUrl.href);
    await page.getByRole('button', { name: 'Back to Planner', exact: true }).press('Enter');
    await page.getByRole('button', { name: 'Agenda', exact: true }).click();
    await page.getByText(/appointment · Example maintenance appointment/).waitFor();
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.getByText('Incoming email', { exact: true }).press('Enter');
    await page.getByLabel('Mailbox', { exact: true }).selectOption(outlookGrant.id);
    await page.getByLabel('Folder', { exact: true }).selectOption('ExampleFolder');
    await page.getByLabel('From date (UTC)', { exact: true }).fill('2026-10-01');
    await page.getByLabel('Through date (UTC)', { exact: true }).fill('2026-10-10');
    await page.getByRole('button', { name: 'Find messages', exact: true }).press('Enter');
    await page.getByLabel('Message', { exact: true }).selectOption({ label: 'Email confirmation fictional-visit-43 · shop@example.test · 2026-10-05' });
    await page.getByRole('button', { name: 'Review selected message', exact: true }).press('Enter');
    await page.getByLabel('Outcome for this email').selectOption('appointment-confirmed');
    const linkBooking = page.getByLabel('Planner appointment', { exact: true });
    await linkBooking.selectOption({ value: '0' });
    assert.match(await linkBooking.locator('option:checked').textContent(), /Link fictional-booking-desk.*Example maintenance appointment.*fictional-visit-43/);
    await page.getByText(/Call to fictional-booking-desk · fictional-provider/).waitFor();
    assert.equal(await page.getByLabel('Booking confirmation reference', { exact: true }).inputValue(), 'fictional-visit-43');
    await page.getByLabel('Confirmed start (local time)', { exact: true }).fill(slotLabel(1));
    await page.getByLabel('Confirmed end (local time, optional)', { exact: true }).fill(slotLabel(2));
    const verifyProvider = page.getByLabel('I verified that this email is from the provider that booked the call', { exact: true });
    await verifyProvider.check();
    await page.getByRole('button', { name: 'Record reviewed outcome', exact: true }).press('Enter');
    await page.getByText(/Confirmed appointment in Planner/).waitFor();
    const linkedVisit = await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.get', { schemaVersion: 1, loopId: visits[0].item.loopId });
    assert.equal(linkedVisit.evidence.length, bookingDetail.evidence.length + 1);
    assert.ok(linkedVisit.evidence.some(item => item.originalEmailUrl === outlookCallConfirmation.webLink));
    dashboard = (await host.authenticatedGatewayRequest('command-center.v1.dashboard.get', dashboardRequest)).result;
    assert.equal(dashboard.openLoops.workspace.agenda.filter(entry => entry.kind === 'appointment' && entry.at === visits[0].at).length, 1);
    await page.getByRole('button', { name: 'Open appointment in Planner', exact: true }).press('Enter');
    await bookingHeading.waitFor();
    assert.equal(new URL(page.url()).searchParams.get('appointment'), visits[0].item.loopId);
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.getByText('Incoming email', { exact: true }).press('Enter');
    await page.getByLabel('Mailbox', { exact: true }).selectOption(outlookGrant.id);
    await page.getByLabel('Folder', { exact: true }).selectOption('ExampleFolder');
    await page.getByLabel('From date (UTC)', { exact: true }).fill('2026-10-01');
    await page.getByLabel('Through date (UTC)', { exact: true }).fill('2026-10-10');
    await page.getByRole('button', { name: 'Find messages', exact: true }).press('Enter');
    await page.getByLabel('Message', { exact: true }).selectOption({ label: 'Fictional confirmation EX-15 · shop@example.test · 2026-10-05' });
    await page.getByRole('button', { name: 'Review selected message', exact: true }).press('Enter');
    await page.getByLabel('Outcome for this email').selectOption('quote-confirmed');
    await page.getByLabel('Confirmed amount (AUD)').fill('360');
    await page.getByLabel('Planned payment date for this quote', { exact: true }).fill(paymentOn);
    await page.getByLabel('Finances Topic for this payment', { exact: true }).selectOption({ label: 'Fictional Home' });
    await page.getByRole('button', { name: 'Record reviewed outcome', exact: true }).press('Enter');
    await page.getByText('Fixture lost the quote confirmation receipt.', { exact: true }).waitFor();
    const [originalConfirmation] = quoteConfirmationAttempts;
    const recordConfirmation = params => host.authenticatedGatewayRequest('command-center.v1.mailbox.record', params);
    await assert.rejects(recordConfirmation({ ...originalConfirmation, logicalOperationId: randomUUID(),
      input: { ...originalConfirmation.input, reviewDigest: 'a'.repeat(64) } }), { code: 'conflict' });
    await page.getByRole('button', { name: 'Retry recording outcome', exact: true }).press('Enter');
    await page.getByText(/Supplier confirmation recorded · \$360\.00 planned/).waitFor();
    assert.deepEqual(quoteConfirmationAttempts, [originalConfirmation, originalConfirmation]);
    quoteReplyAvailable = true;
    await page.getByRole('button', { name: 'Open planned payment in Finances' }).press('Enter');
    await page.getByRole('heading', { name: 'Finances · Fictional Home', exact: true }).waitFor();
    const exactPaymentUrl = new URL(page.url());
    const { purchases } = (await host.authenticatedGatewayRequest('command-center.v1.supplier-outbound.purchases',
      { schemaVersion: 1, topicId: financeTopicId })).result;
    assert.equal(exactPaymentUrl.searchParams.get('purchaseReceipt'), purchases.find(item => item.quoteId === 'EX-15').receiptId);
    const selectedPayment = page.locator('li[aria-current="true"]').filter({ hasText: `Acceptance of quote EX-15 · Planned payment $360.00 on ${paymentOn}` });
    await selectedPayment.waitFor();
    assert.equal(await selectedPayment.evaluate(row => row === document.activeElement), true);
    await page.reload();
    await selectedPayment.waitFor();
    assert.equal(await selectedPayment.evaluate(row => row === document.activeElement), true);
    const wrongPaymentTopic = new URL(exactPaymentUrl);
    wrongPaymentTopic.searchParams.set('topicId', topicId);
    await page.goto(wrongPaymentTopic.href);
    await page.getByRole('status').getByText('This planned payment is unavailable in the selected Topic.').waitFor();
    assert.equal(await selectedPayment.count(), 0);
    await page.goto(exactPaymentUrl.href);
    await selectedPayment.waitFor();
    await page.getByText('Review supplier confirmation', { exact: true }).press('Enter');
    const supplierConfirmation = page.getByRole('link', { name: 'Open supplier confirmation in Outlook', exact: true });
    await supplierConfirmation.waitFor();
    assert.equal(await supplierConfirmation.getAttribute('href'), outlookQuoteReply.webLink);
    await page.getByText('Review supplier confirmation', { exact: true }).press('Enter');
    outlookGrant.topicIds.length = 0;
    await page.getByText('Review supplier confirmation', { exact: true }).press('Enter');
    await page.getByText('The original Outlook reply is unavailable.', { exact: true }).waitFor();
    assert.equal(await supplierConfirmation.count(), 0);
    outlookGrant.topicIds.push(topicId);
    async function loadEquipment() {
      await page.getByLabel('Knowledge record ID or link').fill('fictional-equipment-research');
      await page.getByRole('button', { name: 'Find research attachments' }).click();
      await page.getByRole('button', { name: 'Load research options' }).click();
      await page.getByRole('heading', { name: 'Equipment history' }).waitFor();
    }
    await page.goto(`http://127.0.0.1:${server.address().port}/?research`);
    await page.getByLabel('Knowledge record ID or link').fill('fictional-quote-comparison');
    await page.getByRole('button', { name: 'Find research attachments' }).click();
    await page.getByRole('button', { name: 'Load research options' }).click();
    const quoteReviewDate = page.getByLabel('Review date', { exact: true });
    await quoteReviewDate.fill('2026-10-31');
    await page.getByRole('checkbox', { name: 'Fictional Expired', exact: true }).check();
    await page.getByRole('checkbox', { name: 'Fictional Wrong Fit', exact: true }).check();
    const quoteTable = page.getByRole('table', { name: 'Current compatible quotes', exact: true });
    await quoteTable.waitFor();
    assert.deepEqual(await quoteTable.getByRole('row').allTextContents(), [
      'OptionQuoteAbove lowestQuoted delivery', 'Fictional Value$600.00$0.00Unverified', 'Fictional Express$725.00$125.002026-11-04'
    ]);
    await quoteTable.getByRole('button', { name: 'View Fictional Express details', exact: true }).press('Enter');
    assert.equal(await page.locator(':focus').textContent(), 'Fictional Express');
    await quoteReviewDate.fill('2026-11-01');
    assert.equal(await quoteTable.count(), 0);
    await page.getByRole('region', { name: 'Fictional Express', exact: true }).getByText(/Expired quote/).waitFor();
    await quoteReviewDate.fill('2026-10-31');
    await page.getByRole('checkbox', { name: 'Fictional Value', exact: true }).uncheck();
    assert.equal(await quoteTable.count(), 0);
    await page.getByRole('checkbox', { name: 'Fictional Value', exact: true }).check();
    await quoteTable.waitFor();
    await page.reload();
    await loadEquipment();
    await page.getByText(/Quote confirmed 2026-10-05 · \$360\.00 planned/).waitFor();
    await page.getByText('The linked quote confirmation is unavailable.', { exact: true }).waitFor();
    const equipmentForm = page.locator('details').filter({ has: page.getByLabel('Confirmed quote for Equipment to link', { exact: true }) });
    await equipmentForm.getByText('Link a confirmed quote', { exact: true }).press('Enter');
    await equipmentForm.getByLabel('Confirmed quote for Equipment to link', { exact: true }).selectOption(acceptanceId);
    await equipmentForm.getByRole('button', { name: 'Save quote link', exact: true }).press('Enter');
    await equipmentForm.getByText('Fixture lost the equipment link receipt.', { exact: true }).waitFor().catch(async error => {
      throw new Error(`Equipment save did not reach the recovery path. ${(await equipmentForm.getByRole('status').allTextContents()).join(' · ')}`, { cause: error });
    });
    await equipmentForm.getByRole('button', { name: 'Retry quote link save', exact: true }).press('Enter');
    await equipmentForm.getByText('Quote linked to equipment.', { exact: true }).waitFor();
    assert.deepEqual(equipmentSaves[0], equipmentSaves[1]);
    assert.equal(await page.getByText(/^Installed /).count(), 0);
    assert.equal(await page.getByText(/^Purchased /).count(), 0);
    await page.getByText('Delivered 2026-10-08', { exact: true }).press('Enter');
    const deliveryLink = page.getByRole('link', { name: 'Open Knowledge evidence', exact: true });
    await deliveryLink.waitFor();
    assert.equal(new URL(await deliveryLink.getAttribute('href')).searchParams.get('p.record'), deliveryEvidence.id);
    await page.getByText('Warranty', { exact: true }).press('Enter');
    const warrantyLink = page.locator('details').filter({ hasText: 'Warranty' }).getByRole('link', { name: 'Open Knowledge evidence', exact: true });
    await warrantyLink.waitFor();
    assert.equal(new URL(await warrantyLink.getAttribute('href')).searchParams.get('p.record'), warrantyEvidence.id);
    equipmentEvidence(warrantyEvidence.id, warrantyEvidence.path, 'Different warranty attachment revision.');
    await page.reload();
    await loadEquipment();
    await page.getByText(/Quote confirmed 2026-10-05 · \$360\.00 planned/).nth(1).waitFor();
    await equipmentForm.getByText('Change linked quote', { exact: true }).press('Enter');
    await equipmentForm.getByLabel('Confirmed quote for Equipment to link', { exact: true }).selectOption('');
    await equipmentForm.getByRole('button', { name: 'Save quote link', exact: true }).press('Enter');
    await equipmentForm.getByText('Quote link removed.', { exact: true }).waitFor();
    await page.getByText('Warranty', { exact: true }).press('Enter');
    await page.getByText('The recorded evidence version is unavailable.', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Open planned payment in Finances', exact: true }).press('Enter');
    await page.getByRole('heading', { name: 'Finances · Fictional Home', exact: true }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get('purchaseReceipt'), exactPaymentUrl.searchParams.get('purchaseReceipt'));
    await selectedPayment.waitFor();
    assert.equal(await selectedPayment.evaluate(row => row === document.activeElement), true);
    assert.equal((await host.authenticatedGatewayRequest('command-center.v1.supplier-outbound.purchases',
      { schemaVersion: 1, topicId, view: 'source' }, { profileId: 'fictional-other-operator' })).result.purchases.length, 0);
    await service.stop();
    let afterEquipmentRead;
    const productionHost = fakePublishedApi(stateDir, { knowledgeAction(params) {
      const response = readKnowledgeFixture(params);
      if (params.actionId === 'attachment' && params.payload.id === 'fictional-equipment-research') afterEquipmentRead?.();
      return response;
    } });
    plugin.register(productionHost.api);
    const productionService = productionHost.services[0];
    await productionService.start();
    try {
      const inspection = await productionHost.authenticatedGatewayRequest('command-center.v1.supplier-outbound.inspect', { schemaVersion: 1, topicId });
      assert.deepEqual(inspection.result, { providerAvailable: false, approval: null });
      const research = statements.get('fictional-equipment-research');
      const linkScope = { schemaVersion: 1, topicId, attachment: { agent: 'fictional-agent', vault: 'fictional-vault',
        id: 'fictional-equipment-research', path: research.filename, sha256: research.sha256 } };
      const topicReadback = (await productionHost.authenticatedGatewayRequest('command-center.v1.topics.get', { schemaVersion: 1, topicId })).result;
      const link = { assetIndex: 2, purchaseId: acceptanceId, quoteRevision: 'QuoteVersion1' };
      const request = { ...linkScope, ...link, expectedRevision: 2, expectedTopicRevision: topicReadback.topic.revision, logicalOperationId: randomUUID() };
      const saveLink = (params = request, options) => productionHost.authenticatedGatewayRequest(
        'command-center.v1.research.equipment-link-save', params, options);
      let current = true;
      afterEquipmentRead = () => { current = false; };
      await assert.rejects(saveLink(request, { hasCurrentClientAuthority: () => current }), { code: 'unauthenticated' });
      afterEquipmentRead = () => { equipmentEvidence(linkScope.attachment.id, research.filename, '{"schemaVersion":1}'); };
      await assert.rejects(saveLink(), { code: 'not-applied' });
      afterEquipmentRead = undefined;
      statements.set(linkScope.attachment.id, research);
      await assert.rejects(saveLink({ ...request, assetIndex: 3, expectedRevision: 0 }), { code: 'not-applied' });
      const saved = (await saveLink()).result;
      assert.deepEqual(saved, { ...link, revision: 3 });
      statements.delete(linkScope.attachment.id);
      assert.deepEqual((await saveLink()).result, saved);
      statements.set(linkScope.attachment.id, research);
      assert.deepEqual((await productionHost.authenticatedGatewayRequest('command-center.v1.research.equipment-links', linkScope)).result.links, [saved]);
      await assert.rejects(productionHost.authenticatedGatewayRequest('command-center.v1.supplier-outbound.act', {
        schemaVersion: 1, action: 'send', logicalOperationId: sent[0].operationId, input: sent[0].draft, previewDigest: sent[0].intentDigest
      }), error => error?.code === 'capability-unavailable');
    } finally { await productionService.stop(); }
  } finally {
    await browser?.close();
    if (server.listening) await new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
    await service.stop();
    await rm(stateDir, { recursive: true, force: true });
  }
});

function fakePublishedApi(stateDir, { bindingAvailable = false, pluginConfig = {}, gateway, fileAccess, knowledgeAction, nodeList } = {}) {
  const declarations = [];
  const descriptors = [];
  const routes = [];
  const methods = new Map();
  const services = [];
  const lifecycles = [];
  const sessionCatalogs = [];
  const candidates = [];
  const tools = new Map();
  let currentBindingAvailable = bindingAvailable;
  let revoked = false;
  let bindingCaptures = 0;
  const binding = {
    async emit(candidate) { if (revoked) return { status: 'failed', attempted: 0, delivered: 0, failed: 1, ambiguous: 0 }; candidates.push(structuredClone(candidate)); return { status: 'sent', attempted: 1, delivered: 1, failed: 0, ambiguous: 0 }; },
    async clear() { return { status: 'cleared', attempted: 1, cleared: 1, failed: 0, ambiguous: 0 }; }
  };
  const api = {
    config: { agents: { defaults: { userTimezone: 'UTC' } } },
    pluginConfig,
    logger: { warn() {} },
    runtime: { state: { resolveStateDir: () => stateDir }, ...(gateway ? { gateway } : {}), ...(fileAccess ? { fileAccess } : {}) },
    session: { controls: { registerControlUiDescriptor(value) { descriptors.push(structuredClone(value)); } } },
    lifecycle: { registerRuntimeLifecycle(value) { lifecycles.push(value); } },
    notifications: {
      registerEmitter(declaration) {
        declarations.push(structuredClone(declaration));
        return { bindCurrentOperator() { bindingCaptures += 1; return currentBindingAvailable ? binding : undefined; } };
      }
    },
    registerHttpRoute(value) { routes.push(value); },
    registerSessionCatalog(value) { sessionCatalogs.push(value); },
    registerGatewayMethod(name, handler) { methods.set(name, handler); },
    registerTool(factory, declaration) { tools.set(declaration.name, factory); },
    registerService(service) { services.push(service); }
  };
  return {
    api: fixtureGatewayApi(api), declarations, descriptors, routes, methods, services, lifecycles, sessionCatalogs, candidates, tools,
    async authenticatedGatewayRequest(name, params, { profileId = 'fictional-operator', hasCurrentClientAuthority, sessionMutationAuthorization } = {}) {
      const handler = methods.get(name);
      if (!handler) throw new Error(`Missing fake Gateway method ${name}`);
      currentBindingAvailable = true;
      let response;
      // Open-loop tests inject their Scheduler adapter directly because this
      // focused host does not emulate OpenClaw's AsyncLocalStorage-backed
      // Gateway dispatch scope. Keep the authenticated operator's read/write grant.
      const client = { connId: 'fictional-current-connection', authenticatedUserProfile: { profileId },
        connect: { role: 'operator', scopes: ['operator.read', 'operator.write'] } };
      const context = { authenticated: true, getClientConnIds: predicate => new Set(predicate(client) ? [client.connId] : []),
        ...(gateway || knowledgeAction || nodeList ? { getGatewayMethodRegistry: () => ({ getHandler: method =>
          method === 'plugins.sessionAction' && knowledgeAction ? ({ params, respond }) => respond(true, knowledgeAction(params))
            : method === 'node.list' && nodeList ? ({ respond }) => respond(true, nodeList())
            : gateway && (method.startsWith('cron.') || method.startsWith('workboard.')) ? async ({ params, respond, sessionMutationCommitGuard }) => {
          try { respond(true, await gateway.request(method, params, sessionMutationCommitGuard)); }
          catch (error) { respond(false, null, { code: error.code, message: error.message, details: { actualConfigRevision: error.actualConfigRevision } }); }
        } : undefined }) } : {}) };
      try {
        await handler({ req: { id: 'fictional-request' }, params, client, context, hasCurrentClientAuthority, sessionMutationAuthorization,
          respond(ok, result, error) { response = { ok, result, error }; } });
      } finally { currentBindingAvailable = false; }
      if (!response?.ok) throw response?.error ?? new Error('Fake authenticated Gateway request failed');
      return response.result;
    },
    revokeBinding() { revoked = true; },
    restoreBinding() { revoked = false; },
    get bindingCaptures() { return bindingCaptures; }
  };
}

function fictionalSchedulerGateway() {
  const jobs = new Map(); let revision = 0;
  return { jobs, async request(method, params, commitGuard) {
    if ((method === 'cron.add' || method === 'cron.update') && typeof commitGuard === 'function') commitGuard();
    if (method === 'cron.list') return { jobs: [...jobs.values()].map(job => structuredClone(job)) };
    if (method === 'cron.get') return structuredClone(jobs.get(params.id));
    if (method === 'cron.add') { const id = params.id ?? `fictional-open-loop-${jobs.size + 1}`; const job = { ...structuredClone(params), id, configRevision: `revision-${++revision}` }; jobs.set(id, job); return { created: true, job: structuredClone(job) }; }
    if (method === 'cron.update') { const current = jobs.get(params.id); if (current.configRevision !== params.expectedConfigRevision) throw Object.assign(new Error('changed'), { code: 'CRON_JOB_CHANGED', actualConfigRevision: current.configRevision }); const job = { ...current, ...structuredClone(params.patch), configRevision: `revision-${++revision}` }; jobs.set(job.id, job); return structuredClone(job); }
    throw new Error(`Unexpected fictional Scheduler method ${method}`);
  } };
}

test('the registered plugin entry schedules Savings Review through its authenticated native Scheduler', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-native-savings-reminder-'));
  const gateway = fictionalSchedulerGateway();
  const host = fakePublishedApi(stateDir, { gateway });
  const topicId = 'fictional-entry-savings-topic';
  const seed = openCommandCenterMetadataService({ stateDir });
  const topic = seed.createTopic({ topicId, paraCategory: 'area', lifecycle: 'active' });
  seed.close();
  plugin.register(host.api);
  const [service] = host.services;
  const request = async (method, params = {}) => (await host.authenticatedGatewayRequest(`command-center.v1.finance-plan.${method}`,
    { schemaVersion: 1, topicId, ...params })).result;
  try {
    await service.start();
    const saved = await request('savings-watch-save', { expectedTopicRevision: topic.revision, expectedRevision: 0,
      logicalOperationId: randomUUID(), input: { action: 'cadence', anchorOn: '2028-05-20', everyDays: 14 } });
    const unloaded = await request('savings-reminder');
    assert.equal(unloaded.reminder, null);
    const scope = { expectedRevision: saved.revision, expectedTopicRevision: topic.revision };
    const command = { ...scope, logicalOperationId: randomUUID(), input: { action: 'set', timeZone: unloaded.timeZone, expectedConfigRevision: null } };
    const active = await request('savings-reminder-save', command);
    assert.equal(active.reminder.enabled, true);
    assert.deepEqual(await request('savings-reminder-save', command), active);
    assert.deepEqual(await request('savings-reminder'), active);
    const paused = await request('savings-reminder-save', { ...scope, logicalOperationId: randomUUID(),
      input: { action: 'pause', timeZone: unloaded.timeZone, expectedConfigRevision: active.reminder.configRevision } });
    assert.equal(paused.reminder.enabled, false);
    assert.equal(gateway.jobs.size, 1);
    const dispatch = gateway.request.bind(gateway);
    gateway.request = async (method, params, guard) => {
      if (method === 'cron.update') {
        assert.equal(typeof guard, 'function');
        await request('savings-watch-save', { ...scope, logicalOperationId: randomUUID(),
          input: { action: 'cadence', anchorOn: '2028-05-20', everyDays: 7 } });
      }
      return dispatch(method, params, guard);
    };
    await assert.rejects(request('savings-reminder-save', { ...scope, logicalOperationId: randomUUID(),
      input: { action: 'set', timeZone: unloaded.timeZone, expectedConfigRevision: paused.reminder.configRevision } }), { code: 'conflict' });
    assert.equal([...gateway.jobs.values()][0].enabled, false);
  } finally {
    await service.stop();
    await rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('recovered inbound tool registration resolves the exact active service owners', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-inbound-owner-'));
  const fileAccess = createHostFileAccessFixture();
  const host = fakePublishedApi(stateDir, { fileAccess });
  const active = createMetadataService(host.api);
  const recovered = createMetadataService(host.api);
  try {
    await active.start();
    const owners = recovered.getTopicMaintenanceOwners();
    assert.equal(owners.sourceService, active.sourceService);
    assert.equal(owners.metadata, active.sourceService.metadata);
    assert.equal(recovered.dailyWorkspace, active.dailyWorkspace);
  } finally {
    await active.stop();
    assert.deepEqual(recovered.getTopicMaintenanceOwners(), {});
    assert.equal(recovered.dailyWorkspace, undefined);
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('native registration exposes authenticated Topic methods without an iframe descriptor API', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-plugin-descriptor-'));
  let service;
  try {
    const host = fakePublishedApi(stateDir);
    delete host.api.session;
    plugin.register(host.api);
    assert.equal(host.descriptors.length, 0);
    for (const method of [
      'command-center.v1.sources.status', 'command-center.v1.attention.act',
      'command-center.v1.topics.list', 'command-center.v1.topics.get',
      'command-center.v1.sessions.browse', 'command-center.v1.sessions.history',
      'command-center.v1.sessions.navigate', 'command-center.v1.sessions.resolve-native',
      'command-center.v1.notes.browse', 'command-center.v1.notes.read',
      'command-center.v1.search.query'
    ]) assert.equal(host.methods.has(method), true, `${method} remains registered without the iframe API`);
    assert.equal(host.methods.has('chat.send'), false, 'native Chat owns message sending');
    assert.equal(host.methods.has('sessions.create'), false, 'host Session creation must not be shadowed');
    service = host.services[0];
    await service.start();
    service.sourceService.sessionsNavigate = async (input) => {
      assert.equal(input.nativeChat, true);
      return { schemaVersion: 1, sessionId: 'fictional-session', sessionKey: 'agent:main:fictional' };
    };
    const resolved = await host.authenticatedGatewayRequest('command-center.v1.sessions.resolve-native', { schemaVersion: 1, topicId: 'fictional-topic', referenceId: 'fictional-reference', expectedSessionId: 'fictional-session' });
    assert.deepEqual(resolved, { sessionKey: 'agent:main:fictional' });
    const topic = service.getTopicMaintenanceOwners().metadata.createTopic({
      topicId: 'fictional-finance', name: 'Fictional Finances', paraCategory: 'area', lifecycle: 'active'
    });
    const scope = { schemaVersion: 1, topicId: topic.topicId };
    const read = () => host.authenticatedGatewayRequest('command-center.v1.finance-plan.statement-selections', scope);
    assert.deepEqual((await read()).result, { revision: 0, sources: [] });
    const input = { ...scope, expectedRevision: 0, expectedTopicRevision: topic.revision, logicalOperationId: randomUUID(), input: { sources: [] } };
    const save = () => host.authenticatedGatewayRequest('command-center.v1.finance-plan.statement-selections-save', input);
    const receipt = (await save()).result;
    assert.equal(receipt.revision, 1);
    assert.deepEqual((await save()).result, receipt);
    assert.deepEqual((await read()).result, { revision: 1, sources: [] });
  } finally { await service?.stop(); await rm(stateDir, { recursive: true, force: true }); }
});

test('registered open-loop bridge applies authenticated lifecycle changes and replays them safely', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-open-loop-bridge-'));
  let service;
  try {
    const seed = openCommandCenterMetadataService({ stateDir });
    const created = seed.ingestIncomingMessage({ schemaVersion: 1, logicalOperationId: 'seed-fictional-bill', message: {
      schemaVersion: 1,
      channel: 'email',
      source: { system: 'fictional-mail', externalId: 'bill-source-private', version: 'v1' },
      occurredAt: '2026-09-20T00:55:00.000Z',
      observedAt: '2026-09-20T01:00:00.000Z',
      historicalBaseline: false,
      disposition: 'confirmed-obligation',
      requestKind: 'payment',
      explicitRequest: true,
      summary: 'A fictional renovation invoice is ready.',
      payee: 'Example Renovations',
      purpose: 'fictional kitchen progress invoice',
      amount: 245000,
      currency: 'AUD',
      dueAt: '2026-09-28T13:59:59.000Z',
      invoiceId: 'INVOICE-FICTIONAL-48',
      attachmentIds: ['private-attachment-id'],
      evidenceSelectors: ['attachment:1:invoice-number']
    } });
    seed.close();
    const host = fakePublishedApi(stateDir);
    plugin.register(host.api);
    service = host.services[0];
    await service.start();
    const operationId = randomUUID();
    const intent = { schemaVersion: 1, logicalOperationId: operationId, loopId: created.loop.loopId, expectedRevision: 1, paymentState: 'payment-pending', rationale: 'A fictional transfer was initiated; settlement is not yet verified.', authenticatedOperatorId: 'fictional-operator' };
    const applied = service.openLoopsPaymentStatus(intent);
    await new Promise(resolve => setTimeout(resolve, 5));
    const replayed = service.openLoopsPaymentStatus(intent);
    assert.equal(applied.disposition, 'applied');
    assert.equal(replayed.disposition, 'duplicate');
    assert.equal(replayed.loop.revision, applied.loop.revision);
    const page = await qualifyOpenLoop(service, 'command-center.v1.open-loops.list', { schemaVersion: 1, offset: 0, limit: 20 });
    assert.equal(page.loops[0].paymentState, 'payment-pending');
    const settled = await qualifyOpenLoop(service, 'command-center.v1.open-loops.payment-status', { schemaVersion: 1, logicalOperationId: randomUUID(), loopId: created.loop.loopId, expectedRevision: 2, paymentState: 'paid', rationale: 'A fictional settlement was verified.' });
    assert.equal(settled.loop.paymentState, 'paid');
    assert.equal(settled.loop.state, 'resolved');
  } finally { await service?.stop(); await rm(stateDir, { recursive: true, force: true }); }
});

test('a Note-backed decision waits for the Note owner before its durable user-decision commit', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-note-decision-fence-'));
  const fileAccess = createHostFileAccessFixture();
  let service; let metadata; let release; let held;
  try {
    metadata = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true } });
    metadata.createTopic({ topicId: 'fictional-home', paraCategory: 'area', lifecycle: 'active' });
    metadata.createSourceReference({ version: 1, referenceId: 'note:fictional-bill', topicId: 'fictional-home',
      sourceSystem: 'obsidian', sourceKind: 'note', externalSourceId: '/fictional/bill.md',
      observedRevision: 'sha256:fictional-note-revision' });
    const captured = await createCommitmentCaptureService({ metadata }).capture({ schemaVersion: 1,
      logicalOperationId: '10000000-0000-4000-8000-000000000091', sourceKind: 'email',
      sourceExternalId: 'fictional-email', sourceVersion: 'upstream-v1',
      sourceReferenceId: 'note:fictional-bill', sourcePath: 'bill.md',
      sourceReferenceVersion: 'sha256:fictional-note-revision', topicId: 'fictional-home',
      title: 'Pay fictional bill', obligationId: 'fictional-payment', obligationKind: 'payment',
      provenance: 'explicit', occurredAt: '2026-09-24T01:00:00.000Z',
      observedAt: '2026-09-24T01:01:00.000Z', historicalBaseline: false });
    const host = fakePublishedApi(stateDir, { fileAccess });
    plugin.register(host.api); service = host.services[0]; await service.start();
    let acquired;
    const acquiredPromise = new Promise(resolve => { acquired = resolve; });
    const releasePromise = new Promise(resolve => { release = resolve; });
    held = withNoteFilesystemOwner(metadata, async () => { acquired(); await releasePromise; },
      { acquire: fileAccess.tryAcquireExclusiveSqliteCoordinator });
    await acquiredPromise;
    let settled = false;
    const decision = service.openLoopsPaymentStatus({ schemaVersion: 1,
      logicalOperationId: '20000000-0000-4000-8000-000000000092',
      loopId: captured.loop.loopId, expectedRevision: captured.loop.revision,
      paymentState: 'paid', rationale: 'Fictional paid assertion only.',
      authenticatedOperatorId: 'fictional-operator' }).then(result => { settled = true; return result; });
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(settled, false);
    assert.equal(metadata.getOpenLoop(captured.loop.loopId).revision, captured.loop.revision);
    release(); await held;
    assert.equal((await decision).loop.paymentState, 'paid');
    assert.equal(metadata.getOpenLoop(captured.loop.loopId).revision, captured.loop.revision + 1);
  } finally {
    release?.(); await held?.catch(() => {});
    await service?.stop(); metadata?.close(); await rm(stateDir, { recursive: true, force: true });
  }
});

test('authenticated follow-up command resumes a saved decision after restart without replaying an older decision', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-decision-restart-'));
  const gateway = fictionalSchedulerGateway();
  const deferOperationId = '10000000-0000-4000-8000-000000000011';
  const paidOperationId = '10000000-0000-4000-8000-000000000012';
  let service;
  try {
    const metadata = openCommandCenterMetadataService({ stateDir });
    metadata.createTopic({ topicId: 'fictional-renovation', paraCategory: 'project', lifecycle: 'active' });
    const created = metadata.ingestIncomingMessage({ schemaVersion: 1, logicalOperationId: 'fictional-invoice-intake', message: {
      schemaVersion: 1, channel: 'email', source: { system: 'fictional-mail', externalId: 'fictional-invoice-restart', version: 'v1' },
      occurredAt: '2026-09-20T00:00:00.000Z', observedAt: '2026-09-20T00:01:00.000Z', historicalBaseline: false,
      topicId: 'fictional-renovation', disposition: 'confirmed-obligation', requestKind: 'payment', explicitRequest: true,
      summary: 'Pay fictional renovation invoice', payee: 'Fictional Builder', purpose: 'fictional work', amount: 10000,
      currency: 'AUD', dueAt: '2026-10-01T00:00:00.000Z', invoiceId: 'FICTIONAL-RESTART',
      attachmentIds: ['fictional-attachment'], evidenceSelectors: ['attachment:1:invoice-number']
    } });
    metadata.recordOpenLoopDecision({ schemaVersion: 1, logicalOperationId: deferOperationId, loopId: created.loop.loopId,
      expectedRevision: 1, decision: 'defer', reviewAt: '2026-10-02T00:00:00.000Z', actorId: 'fictional-operator',
      rationale: 'Wait for the fictional correction.', updatedAt: '2026-09-20T01:00:00.000Z' });
    metadata.close();

    const host = fakePublishedApi(stateDir, { gateway });
    plugin.register(host.api);
    service = host.services[0];
    await service.start();
    assert.equal(gateway.jobs.size, 0, 'startup has no authenticated Scheduler request context');
    const pending = await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.get', { schemaVersion: 1, loopId: created.loop.loopId });
    assert.equal(pending.followUp.status, 'pending');
    assert.equal(pending.followUp.logicalOperationId, deferOperationId);
    await assert.rejects(() => invokeBridgeMethod(service, 'command-center.v1.open-loops.resume-follow-up',
      { schemaVersion: 1, logicalOperationId: deferOperationId }, 'fictional-no-scheduler-grant', 'fictional-operator'),
    error => error.code === 'capability-unavailable');
    await assert.rejects(() => invokeBridgeMethod(service, 'command-center.v1.open-loops.resume-follow-up',
      { schemaVersion: 1, logicalOperationId: deferOperationId }, 'fictional-wrong-operator', 'another-operator', { gateway }),
    error => error.code === 'unauthorized');
    assert.equal(gateway.jobs.size, 0);
    const resumed = await invokeBridgeMethod(service, 'command-center.v1.open-loops.resume-follow-up',
      { schemaVersion: 1, logicalOperationId: deferOperationId }, 'fictional-resume-request', 'fictional-operator', { gateway });
    assert.equal(resumed.reminder.status, 'applied');
    assert.equal(gateway.jobs.size, 1);
    const completed = await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.get', { schemaVersion: 1, loopId: created.loop.loopId });
    assert.equal(completed.followUp.status, 'completed');
    assert.equal([...gateway.jobs.values()][0].schedule.at, '2026-10-02T00:00:00.000Z');
    await service.stop();
    service = undefined;
    const restarted = fakePublishedApi(stateDir, { gateway });
    plugin.register(restarted.api);
    service = restarted.services[0];
    await service.start();
    const replay = await invokeBridgeMethod(service, 'command-center.v1.open-loops.resume-follow-up',
      { schemaVersion: 1, logicalOperationId: deferOperationId }, 'fictional-resume-replay', 'fictional-operator', { gateway });
    assert.equal(replay.reminder.status, 'applied');
    assert.equal(gateway.jobs.size, 1, 'completed follow-up must not create another Reminder on replay');
    await service.stop();
    service = undefined;
    const later = openCommandCenterMetadataService({ stateDir });
    later.recordOpenLoopPaymentStatus({ schemaVersion: 1, logicalOperationId: paidOperationId, loopId: created.loop.loopId,
      expectedRevision: 2, paymentState: 'paid', actorId: 'fictional-operator', rationale: 'Fictional settlement confirmed.',
      updatedAt: '2026-09-20T02:00:00.000Z' });
    later.close();
    const afterPayment = fakePublishedApi(stateDir, { gateway });
    plugin.register(afterPayment.api);
    service = afterPayment.services[0];
    await service.start();
    const obsolete = await invokeBridgeMethod(service, 'command-center.v1.open-loops.resume-follow-up',
      { schemaVersion: 1, logicalOperationId: deferOperationId }, 'fictional-stale-resume', 'fictional-operator', { gateway });
    assert.equal(obsolete.disposition, 'superseded');
    assert.equal([...gateway.jobs.values()][0].enabled, true, 'the stale action does not mutate the native Reminder');
    const settled = await invokeBridgeMethod(service, 'command-center.v1.open-loops.resume-follow-up',
      { schemaVersion: 1, logicalOperationId: paidOperationId }, 'fictional-paid-resume', 'fictional-operator', { gateway });
    assert.equal(settled.reminder.status, 'applied');
    assert.equal(gateway.jobs.size, 1, 'an obsolete defer must not create another Reminder');
    assert.equal([...gateway.jobs.values()][0].enabled, false, 'the latest paid assertion cancels the existing Reminder');
  } finally {
    await service?.stop();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('registered clarification saves one item-specific observation without running Scheduler or changing a sibling', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-registered-clarification-'));
  let service;
  try {
    const metadata = openCommandCenterMetadataService({ stateDir });
    const makeMessage = (externalId, invoiceId) => ({ schemaVersion: 1, channel: 'email',
      source: { system: 'fictional-mail', externalId, version: 'v1' },
      occurredAt: '2026-09-24T00:00:00.000Z', observedAt: '2026-09-24T00:01:00.000Z',
      historicalBaseline: false, disposition: 'confirmed-obligation', requestKind: 'payment',
      explicitRequest: true, summary: `Fictional invoice ${invoiceId}`, payee: 'Example Supplier',
      purpose: 'fictional work', amount: 10000, currency: 'AUD', dueAt: '2026-10-01T00:00:00.000Z',
      invoiceId, authorityId: 'EXAMPLE-SUPPLIER', accountId: 'EXAMPLE-ACCOUNT',
      attachmentIds: [], evidenceSelectors: ['subject'] });
    const first = metadata.ingestIncomingMessage({ schemaVersion: 1, logicalOperationId: 'registered-clarification-first', message: makeMessage('message-one', 'ONE') });
    const second = metadata.ingestIncomingMessage({ schemaVersion: 1, logicalOperationId: 'registered-clarification-second', message: makeMessage('message-two', 'TWO') });
    const prior = metadata.recordOpenLoopDecision({ schemaVersion: 1, logicalOperationId: 'registered-prior-defer',
      loopId: first.loop.loopId, expectedRevision: first.loop.revision, decision: 'defer',
      reviewAt: '2026-10-02T00:00:00.000Z', actorId: 'fictional-operator',
      rationale: 'Fictional review choice.', updatedAt: '2026-09-24T00:02:00.000Z' });
    assert.equal(metadata.getCurrentOpenLoopUserActionReceipt(first.loop.loopId)?.logicalOperationId, 'registered-prior-defer');
    metadata.close();
    const host = fakePublishedApi(stateDir); plugin.register(host.api); service = host.services[0]; await service.start();
    const params = { schemaVersion: 1, logicalOperationId: randomUUID(), loopId: first.loop.loopId,
      expectedRevision: prior.loop.revision, rationale: 'Please verify the fictional attachment date for this invoice.' };
    const saved = await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.clarify', params);
    assert.equal(saved.disposition, 'applied');
    assert.equal(saved.loop.state, 'decision-needed');
    assert.equal(saved.loop.paymentState, 'unpaid');
    const detail = await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.get', { schemaVersion: 1, loopId: first.loop.loopId });
    assert.ok(detail.evidence.some(item => item.rationale === params.rationale && item.status === 'submitted'));
    assert.equal(detail.followUp.priorDecision, true, 'the earlier Reminder status stays visible');
    assert.equal(detail.followUp.logicalOperationId, 'registered-prior-defer');
    const sibling = await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.get', { schemaVersion: 1, loopId: second.loop.loopId });
    assert.equal(sibling.loop.revision, second.loop.revision);
    assert.equal((await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.clarify', params)).disposition, 'duplicate');
    await assert.rejects(() => qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.clarify', {
      ...params, logicalOperationId: randomUUID(), rationale: 'Stale fictional correction.' }),
    error => error?.code === 'unavailable' && error?.details?.status === 'unavailable');
    const competitors = await Promise.allSettled([
      qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.clarify', {
        ...params, logicalOperationId: randomUUID(), loopId: second.loop.loopId,
        expectedRevision: second.loop.revision, rationale: 'First competing clarification.' }),
      qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.clarify', {
        ...params, logicalOperationId: randomUUID(), loopId: second.loop.loopId,
        expectedRevision: second.loop.revision, rationale: 'Second competing clarification.' })
    ]);
    assert.deepEqual(competitors.map(result => result.status).sort(), ['fulfilled', 'rejected']);
    assert.equal((await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.get', {
      schemaVersion: 1, loopId: second.loop.loopId })).loop.revision, second.loop.revision + 1);
    await service.stop(); service = undefined;
    const restarted = fakePublishedApi(stateDir); plugin.register(restarted.api); service = restarted.services[0]; await service.start();
    assert.equal((await qualifyRegisteredOpenLoop(restarted, 'command-center.v1.open-loops.clarify', params)).disposition, 'duplicate');
    assert.equal((await qualifyRegisteredOpenLoop(restarted, 'command-center.v1.open-loops.get', { schemaVersion: 1, loopId: first.loop.loopId })).loop.revision, saved.loop.revision);
  } finally { await service?.stop(); await rm(stateDir, { recursive: true, force: true }); }
});

test('bounded document intake reads authoritative content and revision through the existing source owner', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-selected-document-'));
  let service;
  try {
    const seed = openCommandCenterMetadataService({ stateDir });
    seed.createTopic({ topicId: 'topic-selected-document', paraCategory: 'project', lifecycle: 'active' });
    seed.createSourceReference({ version: 1, referenceId: 'document:selected-invoice', topicId: 'topic-selected-document', sourceSystem: 'fictional-documents', sourceKind: 'document', externalSourceId: 'selected-invoice.txt', observedRevision: 'authoritative-v7' });
    seed.close();
    const host = fakePublishedApi(stateDir); plugin.register(host.api); service = host.services[0]; await service.start();
    let readInput;
    service.sourceService.notesRead = async input => {
      readInput = input;
      return { schemaVersion: 1, path: input.path, bytes: Buffer.from('Invoice: INV-FICTIONAL-SELECTED\nPayee: Fictional Electrician\nPurpose: final switchboard work\nAmount due: AUD 480.00\nPlease pay after review.'), revision: 'authoritative-v7', sourceReference: { referenceId: input.referenceId } };
    };
    const bridgeRequest = { schemaVersion: 1, logicalOperationId: randomUUID(), authorization: { sourceSystem: 'fictional-documents', sourceKind: 'document', resourceId: 'document:selected-invoice' }, baselineThrough: '2026-09-01T00:00:00.000Z', selections: [{ topicId: 'topic-selected-document', path: 'selected-invoice.txt', occurredAt: '2026-09-20T00:00:00.000Z', observedAt: '2026-09-20T00:01:00.000Z' }] };
    const request = { ...bridgeRequest, authenticatedOperatorId: 'fictional-operator' };
    const result = await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.intake-selected', bridgeRequest);
    assert.deepEqual(readInput, { schemaVersion: 1, topicId: 'topic-selected-document', referenceId: 'document:selected-invoice', path: 'selected-invoice.txt', observedRevision: 'authoritative-v7', sourceKind: 'document', returnBytes: true });
    assert.equal(result.results[0].sourceVersion, 'authoritative-v7');
    assert.equal(result.results[0].loop.title, 'Pay final switchboard work from Fictional Electrician');
    service.sourceService.notesRead = async () => ({ schemaVersion: 1, path: 'selected-invoice.txt', bytes: Buffer.from('Invoice: INV-FICTIONAL-SELECTED\nPayee: Changed Source\nPurpose: changed after response loss\nAmount due: AUD 999.00'), revision: 'authoritative-v8', sourceReference: { referenceId: 'document:selected-invoice' } });
    const replay = await service.openLoopsIngestSelected(request);
    assert.equal(replay.results[0].sourceVersion, 'authoritative-v7', 'an unchanged retry replays before rereading a newer document revision');
    assert.equal(service.openLoopsGet({ loopId: result.results[0].loop.loopId }).loop.amount, 48000);
    await assert.rejects(() => service.openLoopsIngestSelected({ schemaVersion: 1, logicalOperationId: randomUUID(), authenticatedOperatorId: 'fictional-operator', authorization: { sourceSystem: 'fictional-documents', sourceKind: 'document', resourceId: 'document:selected-invoice' }, baselineThrough: '2026-09-01T00:00:00.000Z', selections: [{ topicId: 'topic-selected-document', path: 'selected-invoice.txt', occurredAt: '2026-09-20T00:00:00.000Z', observedAt: '2026-09-20T00:01:00.000Z', content: 'caller supplied' }] }), /selected document/i);
    service.sourceService.notesRead = async () => { throw Object.assign(new Error('fictional source missing'), { code: 'not-found' }); };
    const unavailable = await service.openLoopsIngestSelected({ schemaVersion: 1, logicalOperationId: randomUUID(), authenticatedOperatorId: 'fictional-operator', authorization: { sourceSystem: 'fictional-documents', sourceKind: 'document', resourceId: 'document:selected-invoice' }, baselineThrough: '2026-09-01T00:00:00.000Z', selections: [{ topicId: 'topic-selected-document', path: 'selected-invoice.txt', occurredAt: '2026-09-21T00:00:00.000Z', observedAt: '2026-09-21T00:01:00.000Z' }] });
    assert.equal(unavailable.freshness.status, 'unavailable');
    assert.equal(unavailable.results[0].loop.state, 'confirmed');
    assert.match(unavailable.results[0].sourceVersion, /^unavailable:authoritative-v7:not-found$/u);
    const afterOutage = service.openLoopsGet({ loopId: result.results[0].loop.loopId });
    assert.equal(afterOutage.loop.state, 'confirmed', 'a source outage must not resolve the existing obligation');
    assert.equal(afterOutage.evidence.some(item => item.sourceAvailable === false), true, 'later Attention reads must expose the durable unavailable source evidence');
    await service.stop(); service = undefined;
    removePersistedSourceReference(stateDir, 'document:selected-invoice');
    const restartedHost = fakePublishedApi(stateDir); plugin.register(restartedHost.api); service = restartedHost.services[0]; await service.start();
    const replayWithoutReference = await service.openLoopsIngestSelected(request);
    assert.equal(replayWithoutReference.results[0].sourceVersion, 'authoritative-v7', 'a completed receipt replays after its Source Reference is removed');
  } finally { await service?.stop(); await rm(stateDir, { recursive: true, force: true }); }
});

test('scoped supplier intake reaches registered Attention detail with the exact retained Note revision', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-mailbox-projection-'));
  let service;
  try {
    const metadata = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true } });
    const topicId = 'fictional-supplier-topic';
    const note = { referenceId: 'fictional-quote-note', path: 'Inbox/fictional-quote.md', revision: `sha256:${'a'.repeat(64)}` };
    const identity = { externalId: 'fictional-quote-message', version: 'fictional-source-v1' };
    const scope = { accountBinding: 'fictional-mailbox', folders: ['inbox'], sinceUtc: '2026-10-01T00:00:00Z',
      beforeUtc: '2026-11-01T00:00:00Z', batchKind: 'canary', maxMessages: 1 };
    let loopId;
    try {
      metadata.createTopic({ topicId, paraCategory: 'project', lifecycle: 'active' });
      metadata.createSourceReference({ version: 1, referenceId: note.referenceId, topicId, sourceSystem: 'obsidian', sourceKind: 'note',
        externalSourceId: 'fictional-quote-note-identity', observedRevision: note.revision });
      const intake = createScopedMailboxIntake({ metadata, mailbox: {
        readExact: async () => ({ ...identity, system: 'fictional-mail', accountBinding: scope.accountBinding, folder: 'inbox',
          occurredAt: '2026-10-18T00:00:00Z', observedAt: '2026-10-18T00:01:00Z', summary: 'Review the fictional supplier quote.',
          accepted: { kind: 'quote', topicId, caseId: 'fictional-case', requiresDecision: true, amount: 80000, currency: 'AUD', supportingNote: note } }),
        isCurrent: () => true
      } });
      loopId = (await intake.intake({ scope, topicId, message: identity })).loop.loopId;
    } finally { metadata.close(); }
    const host = fakePublishedApi(stateDir);
    plugin.register(host.api);
    service = host.services[0];
    await service.start();
    const detail = await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.get', { schemaVersion: 1, loopId });
    assert.equal(detail.loop.state, 'decision-needed');
    assert.equal(detail.loop.amount, 80000);
    assert.equal(detail.evidence[0].type, 'quote');
    assert.equal(detail.evidence[0].sourceReferenceId, note.referenceId);
    assert.equal(detail.evidence[0].sourceReferenceVersion, note.revision);
    assert.equal(detail.evidence[0].sourcePath, note.path);
    assert.equal(detail.evidence[0].sourceVersion, identity.version);
    assert.equal(detail.evidence[0].mailboxBinding, undefined);
  } finally { await service?.stop(); await rm(stateDir, { recursive: true, force: true }); }
});

test('authenticated quick capture uses the durable shared owner and survives restart', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-quick-capture-'));
  let service;
  try {
    const seed = openCommandCenterMetadataService({ stateDir });
    seed.createTopic({ topicId: 'topic-quick-capture', name: 'Fictional home', paraCategory: 'area', lifecycle: 'active' });
    seed.close();
    let host = fakePublishedApi(stateDir); plugin.register(host.api); service = host.services[0]; await service.start();
    const params = { schemaVersion: 1, logicalOperationId: randomUUID(), captureId: randomUUID(), capturedAt: '2026-09-20T01:00:00.000Z', topicId: 'topic-quick-capture', captureKind: 'task', title: 'Book the fictional electrician' };
    const selected = { ...params, logicalOperationId: randomUUID(), sharedDigest: 'a'.repeat(64), channel: 'sms', sourceUrl: 'https://example.org/message/1', plannedAt: '2026-09-23T01:00:00.000Z' };
    const submit = data => qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.capture', data);
    for (const sourceUrl of ['https:///example.org', 'https://@example.org', 'https://example.org/%ZZ']) {
      await assert.rejects(submit({ ...selected, sourceUrl, logicalOperationId: randomUUID(), captureId: randomUUID() }));
    }
    assert.equal(service.openLoopsList({ limit: 20 }).total, 0);
    const captured = await submit(selected);
    assert.equal(captured.loop.attention.plannedAt, selected.plannedAt);
    assert.equal(captured.loop.dueAt, undefined);
    await service.stop();
    host = fakePublishedApi(stateDir); plugin.register(host.api); service = host.services[0]; await service.start();
    const repeated = await submit({ ...selected, title: 'Different title', logicalOperationId: randomUUID(), capturedAt: '2026-09-21T01:00:00.000Z' });
    assert.equal(repeated.disposition, 'duplicate');
    assert.equal(repeated.loop.revision, captured.loop.revision);
    const second = await submit({ ...selected, logicalOperationId: randomUUID(), channel: 'messenger' });
    assert.equal(second.loop.loopId, captured.loop.loopId);
    assert.equal(second.loop.evidenceObservationIds.length, 2);
    await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.organize', {
      schemaVersion: 1, loopId: second.loop.loopId, expectedRevision: second.loop.revision, action: 'complete', logicalOperationId: randomUUID()
    });
    const handled = await submit({ ...selected, logicalOperationId: randomUUID(), channel: 'rcs' });
    assert.equal(handled.loop.state, 'resolved');
    assert.equal(handled.loop.title, selected.title);
    // Two different invoices can have exactly the same selected boilerplate.
    const invoice = { ...selected, title: 'Review fictional invoice', sharedDigest: createHash('sha256').update('Please review your invoice').digest('hex') };
    const captureInvoice = id => submit({ ...invoice, sourceUrl: 'https://example.org/invoices/' + id,
      logicalOperationId: randomUUID(), captureId: randomUUID() });
    const invoiceA = await captureInvoice('one');
    const invoiceB = await captureInvoice('two');
    assert.notEqual(invoiceA.loop.loopId, invoiceB.loop.loopId);
    await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.organize', {
      schemaVersion: 1, loopId: invoiceA.loop.loopId, expectedRevision: invoiceA.loop.revision, action: 'complete', logicalOperationId: randomUUID()
    });
    const { plannedAt, ...unscheduled } = selected;
    const response = await submit({ ...unscheduled, sharedDigest: 'b'.repeat(64), logicalOperationId: randomUUID() });
    const highlighted = async () => (await qualifyRegisteredOpenLoop(host, 'command-center.v1.dashboard.get',
      { schemaVersion: 1, activityOffset: 0, activityLimit: 10 })).openLoops.highlighted.map(row => row.loopId);
    assert.deepEqual(await highlighted(), [response.loop.loopId]);
    assert.equal(response.loop.dueAt, undefined);
    const matched = await submit({ ...selected, channel: 'messenger', sharedDigest: 'b'.repeat(64), logicalOperationId: randomUUID() });
    assert.deepEqual(matched.loop.attention, response.loop.attention);
    assert.deepEqual(await highlighted(), [response.loop.loopId]);
    assert.match(service.openLoopsGet({ loopId: captured.loop.loopId }).evidence[0].summary, /example.org/);
    const first = await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.capture', params);
    const replay = await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.capture', params);
    assert.equal(first.loop.loopId, replay.loop.loopId);
    assert.equal(first.loop.state, 'confirmed');
    assert.equal(service.openLoopsList({ limit: 20 }).total, 5);
    await service.stop(); service = undefined;

    host = fakePublishedApi(stateDir); plugin.register(host.api); service = host.services[0]; await service.start();
    const invoiceReplay = await captureInvoice('one');
    assert.equal(invoiceReplay.disposition, 'duplicate');
    assert.equal(invoiceReplay.loop.loopId, invoiceA.loop.loopId);
    assert.equal(invoiceReplay.loop.state, 'resolved');
    assert.deepEqual(service.openLoopsGet({ loopId: invoiceB.loop.loopId }).loop, invoiceB.loop);
    const persisted = service.openLoopsGet({ loopId: first.loop.loopId });
    assert.deepEqual(await highlighted(), [response.loop.loopId]);
    assert.equal(persisted.loop.title, 'Book the fictional electrician');
    assert.equal(persisted.evidence[0].sourceVersion, `quick-capture:${params.captureId}`);
    assert.doesNotMatch(persisted.evidence[0].sourceVersion, /^commitment:/u);
    assert.equal(service.openLoopsList({ limit: 20 }).total, 5);
  } finally { await service?.stop(); await rm(stateDir, { recursive: true, force: true }); }
});

test('authenticated quick capture and Planner preserve one selected Outlook task and its exact native binding', async () => {
  const { recordIntakeSourcePlan, recordIntakeOutcome } = await import('../src/open-loops/intake-accounting.mjs');
  const { recordExactEmailReceipt, selectedCheckpoint } = await import('../src/open-loops/intake-receipt.mjs');
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'outlook-planner-'));
  const topicId = 'fictional-library';
  const observedAt = '2026-08-15T03:00:00Z';
  const cardWrites = [];
  const gateway = fictionalSchedulerGateway();
  const scheduler = gateway.request;
  gateway.request = async (method, params, guard) => {
    if (method === 'workboard.cards.list') return { cards: cardWrites };
    if (method !== 'workboard.cards.create') return scheduler(method, params, guard);
    guard();
    const card = { id: 'fictional-native-order-' + cardWrites.length, title: params.title, status: 'todo', updatedAt: 101,
      metadata: { automation: { tenant: params.tenant, boardId: params.boardId, idempotencyKey: params.idempotencyKey } } };
    cardWrites.push(card);
    return { card };
  };
  const host = fakePublishedApi(stateDir, { gateway });
  plugin.register(host.api);
  const service = host.services[0];
  try {
    await service.start();
    const { metadata } = service.getTopicMaintenanceOwners();
    metadata.createTopic({ topicId, name: 'Fictional library', paraCategory: 'area', lifecycle: 'active' });
    metadata.createSourceReference({ version: 1, referenceId: 'fictional-note', topicId, sourceSystem: 'obsidian',
      sourceKind: 'note', externalSourceId: 'Fictional/Order.md', observedRevision: 'v1' });
    const accept = async index => {
      const messageId = 'FictionalLibrary' + index;
      const webLink = 'https://outlook.office.com/mail/inbox/id/' + messageId;
      const identity = { sourceExternalId: 'fictional-mail:' + messageId, sourceVersion: 'v1' };
      const source = { schemaVersion: 1, sourceKind: 'email', ...identity };
      const obligation = { obligationId: createHash('sha256').update(messageId).digest('hex'),
        title: 'Approve the fictional book order ' + index, provenance: 'explicit' };
      const { loop } = await createCommitmentCaptureService({ metadata }).capture({ ...source, ...obligation, logicalOperationId: randomUUID(),
        topicId, sourceReferenceId: 'fictional-note', sourceReferenceVersion: 'v1', sourcePath: 'Order.md', occurredAt: observedAt, observedAt });
      const outcome = { outcomeId: obligation.obligationId, kind: 'obligation' };
      const { plan } = recordIntakeSourcePlan(metadata, { ...source, observedAt, processorVersion: 'outlook-selected-approval-v2',
        checkpoint: 'selected:' + createHash('sha256').update(webLink).digest('hex') + ':2031-04-09',
        acceptedExtraction: { schemaVersion: 1, proposedTopic: 'Fictional library', notePath: 'Order.md', knowledgeMarkdown: '',
          obligations: [{ ...obligation, classification: 'obligation' }] }, outcomes: [outcome] });
      recordIntakeOutcome(metadata, { ...source, ...outcome, status: 'applied', summary: obligation.title, loopId: loop.loopId, recordedAt: observedAt });
      recordExactEmailReceipt(metadata, { schemaVersion: 1, sourceKind: 'email', runId: 'outlook-exact-' + obligation.obligationId,
        observedAt, lastSuccessfulAt: observedAt, processedCount: 1, actionableCount: 1, noteCount: 0,
        scope: { accountBinding: 'fictional-library', folders: ['inbox'], sinceUtc: observedAt, beforeUtc: '2026-08-15T03:01:00Z', maxMessages: 1, batchKind: 'canary' },
        status: 'healthy-processed', checkpoint: selectedCheckpoint(plan), planDigest: 'sha256:' + 'a'.repeat(64) });
      metadata.recordEmailReaderLocator({ ...identity, observedAt, webLink, messageId, status: 'available' });
      return { loop, webLink };
    };
    const { loop, webLink } = await accept(0);
    const call = async (method, params) => (await host.authenticatedGatewayRequest('command-center.v1.' + method,
      { schemaVersion: 1, ...params }, { sessionMutationAuthorization: { assertCurrent() {} } })).result;
    const admission = { loopId: loop.loopId, tenantId: 'default', boardId: 'default', logicalOperationId: randomUUID() };
    const admitted = await call('bill-actions.admit', admission);
    const planTime = { loopId: loop.loopId, expectedRevision: loop.revision, action: 'plan', plannedAt: '2031-04-05T06:00:00Z', logicalOperationId: randomUUID() };
    await call('open-loops.organize', planTime);
    await call('open-loops.organize', planTime);
    await call('bill-actions.admit', admission);
    const dashboard = await call('dashboard.get', { activityOffset: 0, activityLimit: 10 });
    assert.equal(dashboard.openLoops.workspace.board.ready.length, 1);
    const [card] = dashboard.openLoops.workspace.board.ready;
    assert.equal(card.planning.plannedAt, planTime.plannedAt);
    assert.equal(dashboard.billActions.rows.length, 1);
    const [action] = dashboard.billActions.rows;
    assert.equal(action.loopId, card.loopId);
    assert.equal(action.source.url, webLink);
    assert.deepEqual(action.deadline, { known: true, date: '2031-04-09', provenance: 'accepted-source' });
    assert.equal(card.dueDate, action.deadline.date);
    assert.equal(card.dueAt, undefined);
    assert.deepEqual(dashboard.openLoops.workspace.agenda.map(entry => [entry.kind, entry.item.loopId]),
      [['planned', loop.loopId], ['deadline', loop.loopId]]);
    assert.equal(metadata.getOpenLoop(loop.loopId).dueDate, undefined);
    assert.equal(action.binding.cardId, admitted.binding.cardId);
    assert.equal(cardWrites.length, 1);
    assert.equal(gateway.jobs.size, 0);
    const savedCard = cardWrites.pop();
    const disconnected = await call('dashboard.get', { activityOffset: 0, activityLimit: 10 });
    assert.equal(disconnected.billActions.rows.length, 0);
    assert.equal(disconnected.openLoops.workspace.board.ready[0].workboardStatus, 'unavailable');
    const target = { loopId: card.loopId, expectedRevision: card.revision };
    for (const action of ['complete', 'start', 'wait', 'drop', 'someday', 'keep']) {
      await assert.rejects(call('open-loops.organize', { ...target, action, logicalOperationId: randomUUID() }));
    }
    await assert.rejects(call('open-loops.decide', { ...target, decision: 'resolve', logicalOperationId: randomUUID(), rationale: 'Already handled' }));
    assert.equal(metadata.getOpenLoop(card.loopId).revision, card.revision);
    cardWrites.push(savedCard);
    assert.equal((await call('bill-actions.read', { loopId: card.loopId })).native.status, 'todo');
    // The fifty-first binding stays out of the bill list. Only its existing
    // Planner card may carry the native status, with no URL or source payload.
    for (let index = 1; index <= 50; index++) {
      const { loop: extra } = await accept(index);
      await call('bill-actions.admit', { ...admission, loopId: extra.loopId, logicalOperationId: randomUUID() });
    }
    for (const native of cardWrites) native.status = 'done';
    const paged = await call('dashboard.get', { activityOffset: 0, activityLimit: 10 });
    assert.equal(paged.billActions.total, 51);
    assert.equal(paged.billActions.rows.length, 50);
    const marked = paged.openLoops.workspace.board.ready.filter(row => row.workboardStatus);
    assert.equal(marked.length, 1);
    assert.equal(marked[0].workboardStatus, 'done');
    assert.equal(paged.billActions.rows.some(row => row.loopId === marked[0].loopId), false);
    const exact = await call('bill-actions.read', { loopId: marked[0].loopId });
    assert.equal(exact.native.status, 'done');
    assert.equal(JSON.stringify(paged).includes(exact.source.url + '"'), false);
  } finally { await service.stop(); await rm(stateDir, { recursive: true, force: true }); }
});

test('authenticated quick capture keeps shared message evidence and deadlines on one Planner card through retries and restart', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'message-planner-'));
  const topicId = 'topic-fictional-shared';
  let service;
  try {
    const seed = openCommandCenterMetadataService({ stateDir });
    seed.createTopic({ topicId, name: 'Fictional library', paraCategory: 'area', lifecycle: 'active' });
    seed.close();
    let host;
    const start = async () => {
      host = fakePublishedApi(stateDir); plugin.register(host.api); service = host.services[0]; await service.start();
    };
    await start();
    const capture = params => qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.capture', params);
    const planner = async () => (await qualifyRegisteredOpenLoop(host, 'command-center.v1.dashboard.get',
      { schemaVersion: 1, activityOffset: 0, activityLimit: 10 })).openLoops;
    const message = { schemaVersion: 1, logicalOperationId: randomUUID(), captureId: randomUUID(), topicId,
      captureKind: 'task', title: 'Confirm the library appointment', capturedAt: '2026-08-15T03:00:00Z',
      channel: 'sms', sharedDigest: 'a'.repeat(64), sourceUrl: 'https://example.org/thread/5',
      dueDate: '2031-04-09', dueTimeZone: 'Australia/Brisbane' };
    for (const invalid of [{ dueDate: '2031-02-30' }, { dueTimeZone: undefined }, { dueTimeZone: 'Invalid/Zone' },
      { dueAt: '2031-04-09T00:30:00Z' }, { sharedDigest: undefined }]) {
      await assert.rejects(capture({ ...message, ...invalid, logicalOperationId: randomUUID() }));
    }
    assert.equal((await planner()).total, 0);
    const first = await capture(message);
    const loopId = first.loop.loopId;
    assert.equal(first.loop.dueDate, message.dueDate);
    assert.equal(first.loop.dueAt, undefined);
    assert.equal((await planner()).highlighted[0].loopId, loopId);
    const plan = { schemaVersion: 1, logicalOperationId: randomUUID(), loopId, expectedRevision: first.loop.revision,
      action: 'plan', plannedAt: '2031-04-05T08:30:00Z' };
    const organize = params => qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.organize', params);
    await organize(plan);
    await service.stop(); await start();
    assert.equal((await organize(plan)).disposition, 'duplicate');
    await assert.rejects(organize({ ...plan, plannedAt: '2031-04-05T09:30:00Z' }));
    await assert.rejects(organize({ ...plan, logicalOperationId: randomUUID() }));
    await assert.rejects(capture({ ...message, dueDate: '2031-05-09' }));
    assert.equal((await capture({ ...message, logicalOperationId: randomUUID() })).disposition, 'duplicate');
    const matched = await capture({ ...message, channel: 'messenger', logicalOperationId: randomUUID(), dueDate: '2031-05-09' });
    assert.equal(matched.loop.loopId, loopId);
    const { workspace } = await planner();
    assert.equal(workspace.board.ready.length, 1);
    const [card] = workspace.board.ready;
    assert.equal(card.dueDate, message.dueDate);
    assert.equal(card.dueTimeZone, message.dueTimeZone);
    assert.equal(card.planning.plannedAt, plan.plannedAt);
    assert.equal(card.sharedMessage.sourceUrl, message.sourceUrl);
    assert.equal(workspace.agenda.filter(entry => entry.kind === 'deadline').length, 1);
    const { dueDate, dueTimeZone, sourceUrl, ...other } = message;
    const instant = { ...other, logicalOperationId: randomUUID(), channel: 'messenger',
      sharedDigest: 'b'.repeat(64), dueAt: '2031-04-01T23:30:00Z' };
    await capture(instant);
    const second = (await planner()).workspace.board.ready.find(row => row.loopId !== loopId);
    assert.equal(second.dueAt, instant.dueAt);
    assert.deepEqual(second.sharedMessage, { channel: 'Messenger' });
    for (const original of [card, second]) {
      let current = original;
      for (const action of ['start', 'wait', 'someday', 'keep', 'set-priority']) {
        const result = await organize({ schemaVersion: 1, loopId: original.loopId, expectedRevision: current.revision,
          action, ...(action === 'set-priority' ? { importance: 'high' } : {}), logicalOperationId: randomUUID() });
        assert.equal(result.reminder, undefined);
        assert.equal(result.loop.revision, current.revision + 1);
        current = result.loop;
      }
    }
  } finally { await service?.stop(); await rm(stateDir, { recursive: true, force: true }); }
});

test('registered selected PDF intake stays suggested until an operator confirms corrected bill facts', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-selected-pdf-'));
  const gateway = fictionalSchedulerGateway();
  let service;
  try {
    const seed = openCommandCenterMetadataService({ stateDir });
    seed.createTopic({ topicId: 'topic-selected-pdf', paraCategory: 'project', lifecycle: 'active' });
    seed.createSourceReference({ version: 1, referenceId: 'document:selected-pdf', topicId: 'topic-selected-pdf', sourceSystem: 'fictional-documents', sourceKind: 'document', externalSourceId: 'fictional-bill.pdf', observedRevision: 'pdf-v1' });
    seed.createSourceReference({ version: 1, referenceId: 'document:selected-pdf-reject', topicId: 'topic-selected-pdf', sourceSystem: 'fictional-documents', sourceKind: 'document', externalSourceId: 'fictional-marketing.pdf', observedRevision: 'pdf-reject-v1' });
    seed.close();
    const host = fakePublishedApi(stateDir, { gateway }); plugin.register(host.api); service = host.services[0]; await service.start();
    service.sourceService.notesRead = async input => ({ schemaVersion: 1, path: input.path, bytes: fictionalTextPdf(['Invoice: INV-PDF-REGISTERED', 'Payee: Fictional Plumber', 'Amount due: AUD 98.00', 'Due: 2026-10-10T00:00:00.000Z', 'Please pay after review.']), revision: 'pdf-v1', sourceReference: { referenceId: input.referenceId } });
    const intake = await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.intake-selected', { schemaVersion: 1, logicalOperationId: randomUUID(), authorization: { sourceSystem: 'fictional-documents', sourceKind: 'document', resourceId: 'document:selected-pdf' }, baselineThrough: '2026-09-01T00:00:00.000Z', selections: [{ topicId: 'topic-selected-pdf', path: 'fictional-bill.pdf', occurredAt: '2026-09-20T00:00:00.000Z', observedAt: '2026-09-20T00:01:00.000Z' }] });
    assert.equal(intake.results[0].loop.state, 'suggested');
    assert.equal(intake.results[0].loop.paymentState, 'potential');
    const detail = await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.get', { schemaVersion: 1, loopId: intake.results[0].loop.loopId });
    assert.equal(detail.evidence[0].extractionStatus, 'pdf-text-extracted');
    assert.deepEqual(detail.evidence[0].pageEvidence, [1]);
    const confirmed = await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.decide', { schemaVersion: 1, logicalOperationId: randomUUID(), loopId: intake.results[0].loop.loopId, expectedRevision: 1, decision: 'confirm', amount: 10200, currency: 'AUD', dueDate: '2026-10-12', dueTimeZone: 'Australia/Brisbane', rationale: 'Verified the fictional original and corrected the extracted total and calendar due date.' });
    assert.equal(confirmed.loop.state, 'confirmed');
    assert.equal(confirmed.loop.paymentState, 'unpaid');
    assert.equal(confirmed.loop.amount, 10200);
    assert.equal(confirmed.loop.dueDate, '2026-10-12');
    assert.equal(gateway.jobs.size, 1);
    service.sourceService.notesRead = async input => ({ schemaVersion: 1, path: input.path, bytes: fictionalTextPdf(['Invoice: INV-PDF-NOT-OURS', 'Payee: Fictional Marketing', 'Amount due: AUD 45.00', 'Please pay.']), revision: 'pdf-reject-v1', sourceReference: { referenceId: input.referenceId } });
    const rejectionCandidate = await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.intake-selected', { schemaVersion: 1, logicalOperationId: randomUUID(), authorization: { sourceSystem: 'fictional-documents', sourceKind: 'document', resourceId: 'document:selected-pdf-reject' }, baselineThrough: '2026-09-01T00:00:00.000Z', selections: [{ topicId: 'topic-selected-pdf', path: 'fictional-marketing.pdf', occurredAt: '2026-09-20T00:02:00.000Z', observedAt: '2026-09-20T00:03:00.000Z' }] });
    const dismissed = await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.decide', { schemaVersion: 1, logicalOperationId: randomUUID(), loopId: rejectionCandidate.results[0].loop.loopId, expectedRevision: 1, decision: 'dismiss', rationale: 'Verified the fictional original and rejected this suggestion as irrelevant.' });
    assert.equal(dismissed.loop.state, 'cancelled');
    assert.equal(dismissed.loop.paymentState, 'cancelled');
    assert.equal(gateway.jobs.size, 1, 'dismissing a PDF suggestion must not create a Reminder');
  } finally { await service?.stop(); await rm(stateDir, { recursive: true, force: true }); }
});

test('malformed selected-document fields complete and replay without rereading or scheduling', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-selected-document-malformed-due-'));
  const gateway = fictionalSchedulerGateway();
  let service;
  try {
    const seed = openCommandCenterMetadataService({ stateDir });
    seed.createTopic({ topicId: 'topic-selected-malformed-due', paraCategory: 'project', lifecycle: 'active' });
    seed.createSourceReference({ version: 1, referenceId: 'document:selected-malformed-due', topicId: 'topic-selected-malformed-due', sourceSystem: 'fictional-documents', sourceKind: 'document', externalSourceId: 'selected-malformed-due.txt', observedRevision: 'authoritative-malformed-v1' });
    seed.close();
    const host = fakePublishedApi(stateDir, { gateway }); plugin.register(host.api); service = host.services[0]; await service.start();
    let reads = 0;
    service.sourceService.notesRead = async input => {
      reads += 1;
      return { schemaVersion: 1, path: input.path, bytes: Buffer.from('Invoice: INV-FICTIONAL-MALFORMED-DUE\nAmount due: AUD 20.00\nDue: 2026-02-30T00:00:00Z'), revision: 'authoritative-malformed-v1', sourceReference: { referenceId: input.referenceId } };
    };
    const request = { schemaVersion: 1, logicalOperationId: randomUUID(), authenticatedOperatorId: 'fictional-operator', authorization: { sourceSystem: 'fictional-documents', sourceKind: 'document', resourceId: 'document:selected-malformed-due' }, baselineThrough: '2026-09-01T00:00:00.000Z', selections: [{ topicId: 'topic-selected-malformed-due', path: 'selected-malformed-due.txt', occurredAt: '2026-09-20T00:00:00.000Z', observedAt: '2026-09-20T00:01:00.000Z' }] };
    const applied = await service.openLoopsIngestSelected(request);
    assert.equal(applied.results[0].loop.amount, 2000);
    assert.equal(applied.results[0].loop.dueAt, undefined);
    assert.equal(gateway.jobs.size, 0);
    assert.equal(reads, 1);
    service.sourceService.notesRead = async () => { reads += 1; throw new Error('completed malformed-date intake must not reread'); };
    const replayed = await service.openLoopsIngestSelected(request);
    assert.equal(replayed.results[0].loop.loopId, applied.results[0].loop.loopId);
    assert.equal(reads, 1);
    const overlongRequest = { ...request, logicalOperationId: randomUUID(), selections: [{ ...request.selections[0], observedAt: '2026-09-20T00:02:00.000Z' }] };
    service.sourceService.notesRead = async input => {
      reads += 1;
      return { schemaVersion: 1, path: input.path, bytes: Buffer.from(`Invoice: INV-FICTIONAL-OVERLONG-DUE\nAmount due: AUD 70.00\nDue: ${'x'.repeat(65)}`), revision: 'authoritative-malformed-v2', sourceReference: { referenceId: input.referenceId } };
    };
    const overlong = await service.openLoopsIngestSelected(overlongRequest);
    assert.equal(overlong.results[0].loop.amount, 7000);
    assert.equal(overlong.results[0].loop.dueAt, undefined);
    assert.equal(gateway.jobs.size, 0);
    service.sourceService.notesRead = async () => { reads += 1; throw new Error('completed overlong-date intake must not reread'); };
    const overlongReplay = await service.openLoopsIngestSelected(overlongRequest);
    assert.equal(overlongReplay.results[0].loop.loopId, overlong.results[0].loop.loopId);
    assert.equal(reads, 2);
    const amountRequest = { ...request, logicalOperationId: randomUUID(), selections: [{ ...request.selections[0], observedAt: '2026-09-20T00:03:00.000Z' }] };
    service.sourceService.notesRead = async input => {
      reads += 1;
      return { schemaVersion: 1, path: input.path, bytes: Buffer.from(`Invoice: INV-FICTIONAL-OVERLONG-AMOUNT\nAmount due: ${'x'.repeat(81)}\nPlease pay this invoice after review.`), revision: 'authoritative-malformed-v3', sourceReference: { referenceId: input.referenceId } };
    };
    const amountless = await service.openLoopsIngestSelected(amountRequest);
    assert.equal(amountless.results[0].loop.amount, undefined);
    assert.equal(amountless.results[0].loop.currency, undefined);
    assert.equal(gateway.jobs.size, 0);
    service.sourceService.notesRead = async () => { reads += 1; throw new Error('completed overlong-amount intake must not reread'); };
    const amountReplay = await service.openLoopsIngestSelected(amountRequest);
    assert.equal(amountReplay.results[0].loop.loopId, amountless.results[0].loop.loopId);
    assert.equal(reads, 3);
  } finally { await service?.stop(); await rm(stateDir, { recursive: true, force: true }); }
});

test('selected-source root reconciles a committed child after process interruption without rereading content', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-selected-document-recovery-'));
  let service;
  try {
    const seed = openCommandCenterMetadataService({ stateDir });
    seed.createTopic({ topicId: 'topic-selected-recovery', paraCategory: 'project', lifecycle: 'active' });
    seed.createSourceReference({ version: 1, referenceId: 'document:selected-recovery', topicId: 'topic-selected-recovery', sourceSystem: 'fictional-documents', sourceKind: 'document', externalSourceId: 'selected-recovery.txt', observedRevision: 'authoritative-recovery-v1' });
    seed.close();
    const host = fakePublishedApi(stateDir); plugin.register(host.api); service = host.services[0]; await service.start();
    const input = { schemaVersion: 1, logicalOperationId: randomUUID(), authenticatedOperatorId: 'fictional-operator', authorization: { sourceSystem: 'fictional-documents', sourceKind: 'document', resourceId: 'document:selected-recovery' }, baselineThrough: '2026-09-01T00:00:00.000Z', selections: [{ topicId: 'topic-selected-recovery', path: 'selected-recovery.txt', occurredAt: '2026-09-20T00:00:00.000Z', observedAt: '2026-09-20T00:01:00.000Z' }] };
    let metadata = service.getTopicMaintenanceOwners().metadata;
    const prepared = metadata.prepareSelectedSourceBatch({ schemaVersion: 1, logicalOperationId: input.logicalOperationId, authorization: { ...input.authorization, scopeId: 'fictional-operator' }, baselineThrough: input.baselineThrough, window: { cursor: `selected:${input.logicalOperationId}`, nextCursor: `complete:${input.logicalOperationId}`, hasMore: false }, selections: [{ version: 'authoritative-recovery-v1', occurredAt: input.selections[0].occurredAt, observedAt: input.selections[0].observedAt, availability: 'available', content: 'Invoice: INV-RECOVERY-1\nPayee: Fictional Recovery Supplier\nPurpose: recovery proof\nAmount due: AUD 77.00', topicId: 'topic-selected-recovery' }] });
    const rootIntent = { schemaVersion: 1, operatorId: 'fictional-operator', authorization: input.authorization, baselineThrough: input.baselineThrough, selections: input.selections };
    const pending = metadata.recordOperation({ logicalOperationId: input.logicalOperationId, transportRequestId: input.logicalOperationId, intentDigest: operationDigest(rootIntent), operationKind: 'selected-source-intake-root', state: 'pending', resultStatus: 'pending', resultIdentity: JSON.stringify({ schemaVersion: 1, status: 'prepared', prepared }), observedRevision: 'authoritative-recovery-v1', createdAt: input.selections[0].observedAt, updatedAt: input.selections[0].observedAt });
    assert.equal(pending.resultIdentity.includes('Amount due'), false, 'recoverable intent must not persist raw source content');
    metadata.applyPreparedSelectedSourceBatch(prepared);
    await service.stop(); service = undefined;
    removePersistedSourceReference(stateDir, 'document:selected-recovery');
    const restartedHost = fakePublishedApi(stateDir); plugin.register(restartedHost.api); service = restartedHost.services[0]; await service.start(); metadata = service.getTopicMaintenanceOwners().metadata;
    let reads = 0; service.sourceService.notesRead = async () => { reads += 1; throw new Error('prepared recovery must not reread'); };
    const recovered = await service.openLoopsIngestSelected(input);
    assert.equal(reads, 0);
    assert.equal(recovered.results[0].loop.amount, 7700);
    assert.equal(metadata.getOperation(input.logicalOperationId).state, 'applied');
  } finally { await service?.stop(); await rm(stateDir, { recursive: true, force: true }); }
});

test('selected-source plugin route composes the descriptor-backed document owner through restart', { skip: process.platform === 'win32' ? 'Linux descriptor-backed source owner required' : false }, async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-selected-document-owner-'));
  const vault = await mkdtemp(path.join(os.tmpdir(), 'command-center-selected-document-vault-'));
  const gateway = fictionalSchedulerGateway(); const fileAccess = createHostFileAccessFixture();
  let service; let seed;
  try {
    seed = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true, scheduler: true } });
    seed.createTopic({ topicId: 'topic-real-selected-document', paraCategory: 'project', lifecycle: 'active' });
    seed.createSourceReference({ version: 1, referenceId: 'folder:real-selected-document', topicId: 'topic-real-selected-document', sourceSystem: 'obsidian', sourceKind: 'note_folder', externalSourceId: vault, observedRevision: null });
    const releaseEnrollmentAccess = installHostFileAccessFixture();
    try { await enrollFixtureFolder(seed, 'folder:real-selected-document', vault); }
    finally { releaseEnrollmentAccess(); }
    seed.close(); seed = undefined;
    const firstHost = fakePublishedApi(stateDir, { gateway, fileAccess }); plugin.register(firstHost.api); service = firstHost.services[0]; await service.start();
    const documentText = 'Invoice: INV-REAL-OWNER-1\nPayee: Fictional Tiler\nPurpose: laundry floor preparation\nAmount due: AUD 910.00\nDue: 2026-10-08T03:00:00.000Z';
    const created = await service.sourceService.notesCreate({ schemaVersion: 1, topicId: 'topic-real-selected-document', path: 'fictional-invoice.txt', content: Buffer.from(documentText, 'utf8'), sourceKind: 'document', logicalOperationId: randomUUID() });
    const reference = created.value.note.sourceReference;
    const attachment = { topicId: 'topic-real-selected-document', referenceId: reference.referenceId, revision: reference.observedRevision };
    const expectedBytes = Buffer.from(documentText, 'utf8');
    assert.deepEqual(await service.sourceService.readOutboundAttachment({ ...attachment, maxBytes: expectedBytes.length }), expectedBytes);
    await assert.rejects(service.sourceService.readOutboundAttachment({ ...attachment, maxBytes: expectedBytes.length - 1 }));
    await assert.rejects(service.sourceService.readOutboundAttachment({ ...attachment, revision: `sha256:${'0'.repeat(64)}`, maxBytes: 1024 }));
    const input = { schemaVersion: 1, logicalOperationId: randomUUID(), authenticatedOperatorId: 'fictional-operator', authorization: { sourceSystem: reference.sourceSystem, sourceKind: 'document', resourceId: reference.referenceId }, baselineThrough: '2026-09-01T00:00:00.000Z', selections: [{ topicId: 'topic-real-selected-document', path: 'fictional-invoice.txt', occurredAt: '2026-09-20T00:00:00.000Z', observedAt: '2026-09-20T00:01:00.000Z' }] };
    const ingested = await service.openLoopsIngestSelected(input);
    assert.equal(ingested.results[0].loop.amount, 91000); assert.equal(gateway.jobs.size, 1);
    const loopId = ingested.results[0].loop.loopId; await service.stop(); service = undefined;
    const restartedHost = fakePublishedApi(stateDir, { gateway, fileAccess }); plugin.register(restartedHost.api); service = restartedHost.services[0]; await service.start();
    assert.equal(service.openLoopsGet({ loopId }).loop.amount, 91000);
    await rm(path.join(vault, 'fictional-invoice.txt'));
    await assert.rejects(service.sourceService.readOutboundAttachment({ ...attachment, maxBytes: 1024 }));
    const unavailable = await service.openLoopsIngestSelected({ ...input, logicalOperationId: randomUUID(), selections: [{ ...input.selections[0], observedAt: '2026-09-21T00:01:00.000Z' }] });
    assert.equal(unavailable.freshness.status, 'unavailable'); assert.equal(service.openLoopsGet({ loopId }).loop.state, 'confirmed'); assert.equal(gateway.jobs.size, 1);
  } finally {
    seed?.close(); await service?.stop();
    await rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await rm(vault, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('historical selected invoices remain quiet and never create an overdue native Reminder', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-historical-selected-document-'));
  const gateway = fictionalSchedulerGateway();
  let service;
  try {
    const seed = openCommandCenterMetadataService({ stateDir });
    seed.createTopic({ topicId: 'topic-historical-document', paraCategory: 'project', lifecycle: 'active' });
    seed.createSourceReference({ version: 1, referenceId: 'document:historical-invoice', topicId: 'topic-historical-document', sourceSystem: 'fictional-documents', sourceKind: 'document', externalSourceId: 'historical-invoice.txt', observedRevision: 'historical-v1' });
    seed.close();
    const host = fakePublishedApi(stateDir, { gateway }); plugin.register(host.api); service = host.services[0]; await service.start();
    service.sourceService.notesRead = async input => ({ schemaVersion: 1, path: input.path, bytes: Buffer.from('Invoice: INV-HISTORICAL-1\nPayee: Fictional Historical Supplier\nPurpose: completed old work\nAmount due: AUD 125.00\nDue: 2026-08-15T00:00:00.000Z'), revision: 'historical-v1', sourceReference: { referenceId: input.referenceId } });
    const result = await service.openLoopsIngestSelected({ schemaVersion: 1, logicalOperationId: randomUUID(), authenticatedOperatorId: 'fictional-operator', authorization: { sourceSystem: 'fictional-documents', sourceKind: 'document', resourceId: 'document:historical-invoice' }, baselineThrough: '2026-09-01T00:00:00.000Z', selections: [{ topicId: 'topic-historical-document', path: 'historical-invoice.txt', occurredAt: '2026-08-01T00:00:00.000Z', observedAt: '2026-09-20T00:01:00.000Z' }] });
    assert.equal(result.results[0].historicalBaseline, true);
    assert.equal(gateway.jobs.size, 0);
  } finally { await service?.stop(); await rm(stateDir, { recursive: true, force: true }); }
});

test('registered bill actions create, defer, and cancel one native Reminder through the plugin service', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-bill-reminder-'));
  let service;
  try {
    const seed = openCommandCenterMetadataService({ stateDir });
    seed.createTopic({ topicId: 'topic-fictional-bill', paraCategory: 'project', lifecycle: 'active' });
    const created = seed.ingestIncomingMessage({ schemaVersion: 1, logicalOperationId: 'seed-topic-bill', message: { schemaVersion: 1, channel: 'email', source: { system: 'fictional-mail', externalId: 'bill-reminder-source', version: 'v1' }, occurredAt: '2026-09-20T01:00:00.000Z', observedAt: '2026-09-20T01:00:00.000Z', historicalBaseline: false, topicId: 'topic-fictional-bill', disposition: 'confirmed-obligation', requestKind: 'payment', explicitRequest: true, summary: 'Pay the fictional electrical invoice.', payee: 'Fictional Electrical', purpose: 'renovation work', amount: 48000, currency: 'AUD', dueAt: '2026-10-04T00:00:00.000Z', invoiceId: 'FICTIONAL-ELEC-1', evidenceSelectors: ['subject'] } });
    seed.close();
    const gateway = fictionalSchedulerGateway(); const host = fakePublishedApi(stateDir, { gateway }); plugin.register(host.api); service = host.services[0]; await service.start();
    const corrected = await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.decide', { schemaVersion: 1, logicalOperationId: randomUUID(), loopId: created.loop.loopId, expectedRevision: 1, decision: 'correct-date', dueDate: '2026-10-05', dueTimeZone: 'Australia/Brisbane', rationale: 'The fictional invoice states a local calendar date without a time.' });
    assert.equal(corrected.loop.dueDate, '2026-10-05'); assert.equal(corrected.loop.dueAt, undefined);
    assert.equal(corrected.reminder.action, 'create'); assert.equal(gateway.jobs.size, 1); assert.equal([...gateway.jobs.values()][0].schedule.at, '2026-10-04T23:00:00.000Z');
    const deferred = await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.decide', { schemaVersion: 1, logicalOperationId: randomUUID(), loopId: created.loop.loopId, expectedRevision: 2, decision: 'defer', reviewAt: '2026-10-02T09:00:00.000Z', rationale: 'Review after the fictional pay cycle.' });
    assert.equal(deferred.reminder.action, 'reschedule'); assert.equal([...gateway.jobs.values()][0].schedule.at, '2026-10-02T09:00:00.000Z');
    const paid = await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.payment-status', { schemaVersion: 1, logicalOperationId: randomUUID(), loopId: created.loop.loopId, expectedRevision: 3, paymentState: 'paid', rationale: 'The fictional settlement was verified.' });
    assert.equal(paid.reminder.action, 'cancel'); assert.equal([...gateway.jobs.values()][0].enabled, false);
  } finally { await service?.stop(); await rm(stateDir, { recursive: true, force: true }); }
});

test('registered renovation bridge preserves exact purchase relationships and separate replacement obligations', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-renovation-bridge-'));
  const gateway = fictionalSchedulerGateway();
  let service;
  const at = '2026-09-20T02:00:00.000Z';
  const source = (externalId) => ({ system: 'fictional-renovation-source', kind: 'operator-evidence', externalId, version: 'v1' });
  const ref = (kind, id) => ({ kind, namespace: 'fictional-home-project', id });
  try {
    const seed = openCommandCenterMetadataService({ stateDir }); seed.createTopic({ topicId: 'topic-renovation-follow-through', paraCategory: 'project', lifecycle: 'active' }); seed.close();
    const host = fakePublishedApi(stateDir, { gateway });
    plugin.register(host.api);
    service = host.services[0];
    await service.start();
    const requirement = await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.renovation-requirement', { schemaVersion: 1, logicalOperationId: randomUUID(), expectedRevision: 0, requirement: { schemaVersion: 1, source: source('required-mixer'), requirement: ref('purchase', 'buy-mixer'), occurredAt: at, observedAt: at, historicalBaseline: false, title: 'Buy fictional sink mixer' } });
    assert.equal(requirement.loop.state, 'waiting');
    const purchased = await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.renovation-purchase', { schemaVersion: 1, logicalOperationId: randomUUID(), expectedRevision: 1, reconciliation: { schemaVersion: 1, source: source('receipt-mixer'), requirement: ref('purchase', 'buy-mixer'), purchase: ref('purchase', 'purchased-mixer-001'), occurredAt: at, observedAt: at, historicalBaseline: false } });
    assert.equal(purchased.loop.state, 'resolved');
    const correctedPurchase = await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.renovation-purchase-correction', { schemaVersion: 1, logicalOperationId: randomUUID(), expectedRevision: 2, correction: { schemaVersion: 1, source: source('receipt-mixer-correction'), requirement: ref('purchase', 'buy-mixer'), purchase: ref('purchase', 'purchased-mixer-001'), occurredAt: at, observedAt: at, rationale: 'The fictional receipt line was linked to the wrong requirement.' } });
    assert.equal(correctedPurchase.loop.state, 'waiting');
    const replacement = await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.renovation-replacement', { schemaVersion: 1, logicalOperationId: randomUUID(), expectedRevision: 0, replacement: { schemaVersion: 1, source: source('replacement-mixer'), replacementPurchase: ref('purchase', 'replacement-mixer-002'), replacedItem: ref('renovation-item', 'faulty-mixer-001'), obligation: ref('return', 'return-faulty-mixer-001'), occurredAt: at, observedAt: at, historicalBaseline: false, title: 'Return fictional faulty mixer', dueAt: '2026-09-27T00:00:00.000Z' } });
    assert.equal(replacement.loop.state, 'confirmed');
    assert.equal(replacement.loop.expectedEvent, 'return completion');
    assert.notEqual(replacement.loop.loopId, purchased.loop.loopId);
    const refund = await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.renovation-replacement', { schemaVersion: 1, logicalOperationId: randomUUID(), expectedRevision: 0, replacement: { schemaVersion: 1, source: source('replacement-mixer-refund'), replacementPurchase: ref('purchase', 'replacement-mixer-002'), replacedItem: ref('renovation-item', 'faulty-mixer-001'), obligation: ref('refund', 'refund-faulty-mixer-001'), occurredAt: at, observedAt: at, historicalBaseline: false, title: 'Await fictional mixer refund', dueAt: '2026-10-04T00:00:00.000Z' } });
    const returned = await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.decide', { schemaVersion: 1, logicalOperationId: randomUUID(), loopId: replacement.loop.loopId, expectedRevision: 1, decision: 'resolve', rationale: 'The fictional carrier receipt confirms the old mixer was returned.' });
    assert.equal(returned.loop.state, 'resolved'); assert.equal(service.openLoopsGet({ loopId: refund.loop.loopId }).loop.state, 'confirmed');
    const order = await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.renovation-requirement', { schemaVersion: 1, logicalOperationId: randomUUID(), expectedRevision: 0, requirement: { schemaVersion: 1, source: source('tap-order-required'), requirement: ref('purchase', 'tap-order-17'), topicId: 'topic-renovation-follow-through', occurredAt: at, observedAt: at, historicalBaseline: false, title: 'Await fictional tap order' } });
    const partial = await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.renovation-fulfilment', { schemaVersion: 1, logicalOperationId: randomUUID(), expectedRevision: 1, fulfilment: { schemaVersion: 1, source: source('tap-order-partial'), requirement: ref('purchase', 'tap-order-17'), fulfilmentKind: 'delivered', installationRequired: false, fulfilledItemIds: ['tap-body', 'tap-hose'], outstandingItemIds: ['tap-handle'], expectedAt: '2026-09-25T00:00:00.000Z', note: 'Two of three fictional items arrived.', topicId: 'topic-renovation-follow-through', occurredAt: at, observedAt: at, historicalBaseline: false } });
    assert.equal(partial.loop.state, 'monitoring'); assert.equal(partial.loop.expectedEvent, 'delivery of tap-handle'); assert.equal(partial.loop.loopId, order.loop.loopId);
    const review = await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.decide', { schemaVersion: 1, logicalOperationId: randomUUID(), loopId: partial.loop.loopId, expectedRevision: 2, decision: 'defer', reviewAt: '2026-09-25T09:00:00.000Z', rationale: 'Review Friday if the fictional handle remains outstanding.' });
    assert.equal(review.loop.reviewAt, '2026-09-25T09:00:00.000Z'); assert.equal(review.reminder.action, 'reschedule');
    const detail = await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.get', { schemaVersion: 1, loopId: partial.loop.loopId });
    assert.deepEqual(detail.evidence.find(item => item.eventKind === 'delivered').outstandingItemIds, ['tap-handle']);
  } finally { await service?.stop(); await rm(stateDir, { recursive: true, force: true }); }
});

test('registered renovation decision revision keeps the prior record and resolves the exact challenged loop', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-renovation-decision-'));
  let service;
  const at = '2026-09-20T02:00:00.000Z';
  try {
    const seed = openCommandCenterMetadataService({ stateDir });
    seed.recordDecisionMemory({ schemaVersion: 1, logicalOperationId: 'seed-finish-choice', expectedRevision: 0, decision: { schemaVersion: 1, decisionId: 'cabinet-finish-choice', status: 'confirmed', decidedAt: at, actorId: 'fictional-operator', subject: { kind: 'product-choice', id: 'cabinet-finish', label: 'Fictional cabinet finish' }, chosenOption: 'warm white', alternatives: ['cool white'], rationale: 'Matches the fictional room.', assumptions: [], sourceObservationIds: [] } });
    const challenged = seed.recordRenovationDecisionConflict({ schemaVersion: 1, logicalOperationId: 'seed-finish-conflict', expectedRevision: 1, actorId: 'fictional-operator', conflict: { schemaVersion: 1, decisionId: 'cabinet-finish-choice', source: { system: 'fictional-renovation-source', kind: 'quote', externalId: 'quote-1', version: 'v2' }, conflictKind: 'revised-quote', occurredAt: at, observedAt: at, historicalBaseline: false, summary: 'The revised fictional quote names cool white.', recordedChoice: 'warm white', observedChoice: 'cool white', evidenceSelectors: ['quote:finish'] } });
    seed.close();
    const host = fakePublishedApi(stateDir); plugin.register(host.api); service = host.services[0]; await service.start();
    const revisionOperationId = randomUUID();
    const revisionParams = { schemaVersion: 1, logicalOperationId: revisionOperationId, loopId: challenged.decision.loop.loopId, expectedRevision: 2, chosenOption: 'cool white', rationale: 'The fictional revised quote was accepted after review.', decidedAt: '2026-09-20T02:05:00.000Z' };
    const revised = await qualifyOpenLoop(service, 'command-center.v1.open-loops.renovation-decision-revise', revisionParams);
    assert.equal(revised.loop.state, 'resolved');
    assert.equal(revised.loop.revision, 3);
    const replayed = await qualifyOpenLoop(service, 'command-center.v1.open-loops.renovation-decision-revise', revisionParams);
    assert.equal(replayed.disposition, 'duplicate');
    assert.equal(replayed.loop.revision, revised.loop.revision);
    await assert.rejects(() => qualifyOpenLoop(service, 'command-center.v1.open-loops.renovation-decision-revise', { ...revisionParams, chosenOption: 'warm white' }), /intent/i);
    const later = await qualifyOpenLoop(service, 'command-center.v1.open-loops.renovation-decision-revise', { ...revisionParams, logicalOperationId: randomUUID(), expectedRevision: 3, chosenOption: 'soft grey', rationale: 'A later fictional sample was accepted.', decidedAt: '2026-09-20T03:05:00.000Z' });
    assert.equal(later.loop.revision, 4);
    const oldReplayAfterLaterRevision = await qualifyOpenLoop(service, 'command-center.v1.open-loops.renovation-decision-revise', revisionParams);
    assert.equal(oldReplayAfterLaterRevision.disposition, 'duplicate');
    assert.equal(oldReplayAfterLaterRevision.loop.revision, 3, 'the completed receipt must not acquire the later decision revision');
    const detail = await qualifyOpenLoop(service, 'command-center.v1.open-loops.get', { schemaVersion: 1, loopId: challenged.decision.loop.loopId });
    assert.ok(detail.evidence.some(item => item.chosenOption === 'warm white'));
    assert.ok(detail.evidence.some(item => item.chosenOption === 'cool white'));
  } finally { await service?.stop(); await rm(stateDir, { recursive: true, force: true }); }
});

test('Session cleanup does not stop the plugin-wide service; disable and restart do', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-cleanup-'));
  try {
    const host = fakePublishedApi(stateDir);
    plugin.register(host.api);
    let stops = 0;
    host.services[0].stop = async () => { stops += 1; };
    for (const reason of ['delete', 'reset']) await host.lifecycles[0].cleanup({ reason, sessionKey: 'agent:main:fictional-deleted' });
    assert.equal(stops, 0, 'Session-scoped cleanup must not close Topic services or metadata');
    for (const reason of ['disable', 'restart']) await host.lifecycles[0].cleanup({ reason });
    assert.equal(stops, 2, 'plugin-wide lifecycle must still stop its service');
  } finally { await rm(stateDir, { recursive: true, force: true }); }
});

test('CLI metadata discovery does not acquire runtime services or notification authority', () => {
  plugin.register({
    registrationMode: 'cli-metadata',
    get notifications() { throw new Error('Notification registration is unavailable during CLI metadata discovery.'); },
    get runtime() { throw new Error('Runtime is unavailable during CLI metadata discovery.'); },
    registerService() { assert.fail('CLI metadata discovery must not register background services.'); }
  });
});

test('started plugin keeps authenticated Topic reads alive across Session delete and reset cleanup', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-live-cleanup-'));
  let service;
  try {
    const host = fakePublishedApi(stateDir);
    plugin.register(host.api);
    service = host.services[0];
    await service.start();
    const original = service.topicService;
    const before = await host.authenticatedGatewayRequest('command-center.v1.topics.list', { schemaVersion: 1 });
    for (const reason of ['delete', 'reset']) {
      await host.lifecycles[0].cleanup({ reason, sessionKey: 'agent:main:fictional-session' });
      assert.equal(service.topicService, original);
      const response = await host.authenticatedGatewayRequest('command-center.v1.topics.list', { schemaVersion: 1 });
      assert.deepEqual(response.result, before.result);
    }
    await host.lifecycles[0].cleanup({ reason: 'disable' });
    assert.equal(service.topicService, undefined);
  } finally { await service?.stop(); await rm(stateDir, { recursive: true, force: true }); }
});

test('native manifest uses the supported asset declaration while routes stay registered through the authenticated plugin API', async () => {
  const manifest = JSON.parse(await readFile(new URL('../openclaw.plugin.json', import.meta.url), 'utf8'));
  assert.deepEqual(Object.keys(manifest.controlUi), ['entry']);
  assert.equal(manifest.controlUi.entry, 'dist/native-ui/entry.mjs');
  const retainedRoutes = [
    '/plugins/command-center/api/topics/actions',
    '/plugins/command-center/api/topic/actions'
  ];
  assert.deepEqual(manifest.contracts.gatewayMethodDispatch, ['authenticated-request']);
  const host = fakePublishedApi(path.join(os.tmpdir(), 'fictional-native-registration'));
  delete host.api.session;
  plugin.register(host.api);
  assert.ok(host.routes.length > 0, 'the plugin must register its authenticated API routes');
  for (const route of host.routes) {
    assert.equal(route.auth, ['/plugins/command-center/styles.css', '/plugins/command-center/markdown.js', '/plugins/command-center/app.js'].includes(route.path) ? 'plugin' : 'gateway');
    assert.equal(route.match, 'exact');
  }
  assert.ok(host.routes.some((route) => route.path === '/plugins/command-center/api/topic/actions'));
  for (const path of retainedRoutes) {
    const registered = host.routes.filter(route => route.path === path);
    assert.equal(registered.length, 1, `the declared native HTTP capability must have exactly one registered owner: ${path}`);
    assert.equal(registered[0].auth, 'gateway');
    assert.equal(registered[0].match, 'exact');
  }
});

test('new Topic Conversations retain the configured model and runtime', () => {
  const configured = fakePublishedApi(path.join(os.tmpdir(), 'fictional-session-model-configured'), { pluginConfig: { conversationModel: 'fixture/fixture-model' } });
  plugin.register(configured.api);
  assert.equal(configured.sessionCatalogs.length, 1);
  assert.deepEqual(configured.sessionCatalogs[0].resolveCreateSession(), { model: 'fixture/fixture-model', agentRuntime: 'openclaw' });
});

test('new Topic Conversations leave model resolution to OpenClaw when unset', () => {
  const defaults = fakePublishedApi(path.join(os.tmpdir(), 'fictional-session-model-default'));
  plugin.register(defaults.api);
  assert.equal(defaults.sessionCatalogs.length, 1);
  assert.deepEqual(defaults.sessionCatalogs[0].resolveCreateSession(), { agentRuntime: 'openclaw' });
});

for (const limit of [15, undefined]) {
  test(`registered Notes recall finds both originals on first dispatch with limit ${limit ?? 'omitted'}`, async t => {
    const stateDir = await mkdtemp(path.join(os.tmpdir(), 'cc-registered-recall-'));
    const host = fakePublishedApi(stateDir, { fileAccess: createHostFileAccessFixture() });
    const general = { agentId: 'main', sessionKey: 'agent:main:main', sessionId: randomUUID(), senderIsOwner: true,
      messageChannel: 'webchat', memoryAudience: { kind: 'owner-private', agentId: 'main' },
      assertInvocationCurrent() {}, assertMemoryAudienceCurrent() {} };
    const topic = { sessionKey: 'agent:main:fictional-workshop', sessionId: randomUUID() };
    const sessions = [general, topic];
    host.api.runtime.agent = { session: {
      listSessionEntries: () => sessions.map(({ sessionKey, sessionId }) => ({ sessionKey, entry: { sessionId } })),
      getSessionEntry: ({ sessionKey }) => sessions.find(session => session.sessionKey === sessionKey)
    } };
    plugin.register(host.api);
    const service = host.services[0];
    t.after(async () => { await service.stop(); await rm(stateDir, { recursive: true, force: true }); });
    await service.start();
    const { metadata } = service.getTopicMaintenanceOwners();
    for (const topicId of ['workshop', 'garden']) {
      const folder = path.join(stateDir, topicId);
      await mkdir(folder);
      metadata.createTopic({ topicId, paraCategory: 'project', lifecycle: 'active' });
      metadata.createSourceReference({ version: 1, referenceId: topicId, topicId, sourceSystem: 'obsidian', sourceKind: 'note_folder', externalSourceId: folder });
      await enrollFixtureFolder(metadata, topicId, folder);
    }
    metadata.createSourceReference({ version: 1, referenceId: 'primary', topicId: 'workshop', sourceSystem: 'openclaw', sourceKind: 'session', externalSourceId: topic.sessionKey });
    metadata.setSessionState({ referenceId: 'primary', sessionId: topic.sessionId, status: 'open', isPrimary: true });
    const write = (name, text) => writeFile(path.join(stateDir, 'workshop', name), text);
    const draft = '# Mosaic guides\nPrint [Pattern](pattern.pdf) and [Layout](layout.pdf) for class.\n## Superseded\n[Old handout](retired.pdf)';
    await write('class.md', draft);
    for (const name of ['pattern', 'layout', 'retired']) await write(name + '.pdf', '%PDF-1.7\n' + name);
    for (let index = 0; index < 9; index++) await write(`background-${index}.md`, '# Mosaic guides\nBackground reading.');
    await writeFile(path.join(stateDir, 'garden', 'extra.md'), '# Mosaic guides for class\nPrint the garden checklist.');
    const dispatcher = host.tools.get('command_center_recall_topic_notes');
    assert.equal(dispatcher.contextVersion, 2);
    const ask = async session => {
      const tool = dispatcher.create(session);
      assert.ok(tool.parameters.properties.limit.maximum >= 15);
      assert.deepEqual(tool.parameters.required, ['query']);
      const query = 'Which mosaic guides should I print for class?';
      const response = await tool.execute(randomUUID(), limit === undefined ? { query } : { query, limit });
      const text = response.content[0].text;
      assert.doesNotMatch(text, /retired\.pdf/);
      const { status, groups, truncation, selectionBasis } = JSON.parse(text);
      assert.equal(status, 'available');
      assert.equal(groups.notes.length, 8);
      assert.equal(truncation.notes, true);
      assert.equal(selectionBasis, session === general ? 'general-notes' : 'current-topic-notes');
      assert.equal(text.includes('garden checklist'), session === general);
      if (session === topic) assert.ok(groups.notes.every(row => row.navigation.topicId === 'workshop'));
      return groups.notes.find(row => row.navigation.path === 'class.md');
    };
    for (const session of [general, topic]) {
      const row = await ask(session);
      assert.equal(row.citation.revision, revisionForBytes(Buffer.from(draft)));
      assert.equal(draft.slice(row.citation.start, row.citation.end), row.excerpt);
      assert.deepEqual(row.originals.map(file => file.path), ['pattern.pdf', 'layout.pdf']);
      for (const original of row.originals) {
        const url = new URL(original.url, 'https://fixture.invalid');
        assert.equal(url.searchParams.get('p.sourcePath'), original.path);
        assert.equal(url.searchParams.get('p.sourceReferenceId'), original.referenceId);
        assert.equal(url.searchParams.get('p.evidenceSourceVersion'), revisionForBytes(await readFile(path.join(stateDir, 'workshop', original.path))));
      }
    }
    const edited = draft.replace(' and [Layout](layout.pdf)', ' on blue paper');
    await write('class.md', edited);
    for (const session of [general, topic]) {
      const row = await ask(session);
      assert.equal(row.citation.revision, revisionForBytes(Buffer.from(edited)));
      assert.deepEqual(row.originals.map(file => file.path), ['pattern.pdf']);
      assert.match(row.excerpt, /blue paper/);
    }
  });
}

test('production Topic services query current Notes and run scoped manual analysis without scheduling', { skip: process.platform === 'win32' ? 'Linux descriptor-backed source owner required' : false }, async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-plugin-analysis-'));
  const topicId = 'fictional-production-analysis-topic';
  const sourceId = 'fictional-production-analysis-source';
  const logicalOperationId = '7a111111-1111-4111-8111-111111111111';
  const folder = path.join(stateDir, 'Fictional');
  const gateway = { async request(method) {
    if (method === 'sessions.list') return { sessions: [] };
    throw new Error('Unexpected background request ' + method);
  } };
  const host = fakePublishedApi(stateDir, { gateway, fileAccess: createHostFileAccessFixture() });
  const scope = { schemaVersion: 1, topicId };
  const request = (name, params, options) => host.authenticatedGatewayRequest('command-center.v1.' + name, params, options);
  try {
    await mkdir(folder);
    const file = path.join(folder, 'Brief.md');
    await writeFile(file, '# Pack list\nCheck the compass.');
    const seed = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true, sessions: true, activity: true } });
    const restore = installHostFileAccessFixture();
    try {
      seed.createTopic({ topicId, name: 'Project: Fictional production analysis', paraCategory: 'area', lifecycle: 'active' });
      seed.createSourceReference({ version: 1, referenceId: sourceId, topicId, sourceSystem: 'obsidian', sourceKind: 'note_folder', externalSourceId: folder, observedRevision: null });
      await enrollFixtureFolder(seed, sourceId, folder);
    } finally { restore(); seed.close(); }
    plugin.register(host.api);
    const service = host.services[0];
    await service.start();
    const status = (await request('sources.status', { schemaVersion: 1 })).result;
    assert.deepEqual(status.unavailableCapabilities, []);
    assert.equal(status.mode, 'ready');
    const query = word => request('search.query', { ...scope, query: word });
    const original = (await query('compass')).result;
    assert.equal(original.notes.results[0].navigation.path, 'Brief.md');
    const { referenceId, observedRevision } = original.notes.results[0].navigation;
    assert.equal(original.notes.results[0].sourceReference.referenceId, referenceId);
    assert.notEqual(referenceId, sourceId);
    const note = (await request('notes.read', { ...scope, referenceId, path: 'Brief.md', observedRevision, offset: 0 })).result;
    assert.equal(note.revision, observedRevision);
    assert.equal(note.contentEncoding, 'identity');
    assert.match(Buffer.from(note.contentBase64, 'base64').toString('utf8'), /compass/u);
    assert.deepEqual(original.conversations.results, []);
    await writeFile(file, '# Pack list\nCheck the telescope.');
    assert.deepEqual((await query('compass')).result.notes.results, []);
    assert.equal((await query('telescope')).result.notes.results.length, 1);
    const params = { ...scope, input: {}, logicalOperationId };
    await assert.rejects(request('analysis.run', params, { hasCurrentClientAuthority: () => false }), e => e.code === 'unauthenticated');
    await assert.rejects(request('search.query', { ...scope, query: 'telescope' }, { hasCurrentClientAuthority: () => false }), e => e.code === 'unauthenticated');
    assert.equal((await request('analysis.read', scope)).result.evaluatedCount, 0);
    const run = (await request('analysis.run', params)).result;
    assert.equal(run.status, 'applied');
    const latest = (await request('analysis.read', scope)).result;
    assert.equal(latest.analysisId, run.value.analysisId);
    assert.equal(latest.evaluatedCount, 1);
    assert.equal(latest.proposalCount, 1);
    assert.equal(latest.proposals[0].operation, 'recategorize');
    assert.equal(latest.proposals[0].paraCategory, 'project');
    assert.equal((await request('analysis.run', params)).result.status, 'applied');
    assert.equal((await request('analysis.read', scope)).result.analysisId, latest.analysisId);
    assert.equal((await request('topics.get', scope)).result.topic.paraCategory, 'area');
    assert.equal(service.topicAnalysisSchedule, undefined);
    assert.equal(service.searchRebuildService, undefined);
    await assert.rejects(request('search.prepare-rebuild', { ...scope, logicalOperationId }), e => e.code === 'feature-unavailable');
  } finally {
    await host.services[0]?.stop?.();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('plugin readiness precedes deferred Search rebuild and shutdown settles the producer', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-plugin-deferred-search-'));
  let releaseRebuild;
  const rebuild = new Promise((resolve) => { releaseRebuild = resolve; });
  const events = [];
  const api = { runtime: { state: { resolveStateDir: () => stateDir } }, logger: { warn: (message) => events.push(['warning', message]) }, pluginConfig: {} };
  const service = createMetadataService(api, {
    searchRebuildServiceFactory: () => ({
      async rebuild() { events.push(['rebuild', 'started']); await rebuild; events.push(['rebuild', 'settled']); }
    })
  });
  try {
    const startup = service.start().then(() => events.push(['service', 'ready']));
    await startup;
    assert.deepEqual(events, [['service', 'ready']], 'plugin readiness must precede disposable projection work');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(events, [['service', 'ready']]);
    await service.stop();
    assert.deepEqual(events, [['service', 'ready']]);
  } finally {
    releaseRebuild?.();
    await service.stop();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('plugin Search commit passes through verified freshness publication', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-plugin-search-freshness-'));
  let commits = 0;
  const service = createMetadataService({ runtime: { state: { resolveStateDir: () => stateDir } }, logger: {}, pluginConfig: {} }, {
    searchRebuildServiceFactory: () => ({
      async prepareAuthorized(input) { return { schemaVersion: 1, status: 'prepared', topicIds: [input.topicId] }; },
      async rebuildPrepared() { commits += 1; return { topicIds: [] }; }
    })
  });
  try {
    await service.start();
    await assert.rejects(service.searchPrepareRebuild({ topicId: 'fictional-topic', logicalOperationId: randomUUID() }), (error) => error?.code === 'capability-unavailable');
    await assert.rejects(service.searchRebuild({ topicId: 'fictional-topic', logicalOperationId: randomUUID() }), (error) => error?.code === 'capability-unavailable');
    assert.equal(commits, 0, 'first-live refusal must precede the deferred publisher');
  } finally {
    await service.stop();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('plugin startup does not dispatch Gateway work before the host request context is active', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-plugin-gateway-bind-'));
  let requests = 0;
  let availabilityChecks = 0;
  let rebuilds = 0;
  const scheduled = [];
  const dueAt = new Date(Date.now() - 60_000).toISOString();
  const seed = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true, sessions: true, scheduler: true, activity: true, search: true, analysis: true, attention: true } });
  try {
    seed.setTopicAnalysisSettings({ schemaVersion: 1, enabled: true, weekday: 1, localTime: '07:00', timeZone: 'UTC', nextDueAt: dueAt, initialized: true, updatedAt: dueAt });
  } finally { seed.close(); }
  const api = {
    runtime: {
      state: { resolveStateDir: () => stateDir },
      gateway: {
        isAvailable: async () => { availabilityChecks += 1; return false; },
        request: async () => { requests += 1; throw new Error('pre-bind Gateway dispatch'); }
      }
    },
    logger: {},
    pluginConfig: {}
  };
  const service = createMetadataService(api, {
    searchRebuildServiceFactory: () => ({ async rebuild() { rebuilds += 1; } })
  });
  try {
    await service.start({ getCron: () => ({
      list: async () => scheduled,
      add: async (input) => {
        const job = { ...input, id: 'fictional-weekly-analysis', configRevision: 'revision-1' };
        scheduled.push(job);
        return job;
      }
    }) });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(availabilityChecks, 0, 'activation must not enter the lazily loaded Gateway runtime before binding');
    assert.equal(requests, 0);
    assert.equal(rebuilds, 0);
    assert.equal(scheduled.length, 0, 'first-live startup must leave native Cron unchanged');
    assert.equal(service.topicAnalysisSchedule, undefined);
  } finally {
    await service.stop();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('plugin shutdown aborts a deferred Search rebuild before closing owned state', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-plugin-cancel-search-'));
  const events = [];
  const api = { runtime: { state: { resolveStateDir: () => stateDir } }, logger: {}, pluginConfig: {} };
  const service = createMetadataService(api, {
    searchRebuildServiceFactory: () => ({
      async rebuild({ signal }) {
        events.push('rebuild-started');
        await new Promise((resolve, reject) => signal.addEventListener('abort', () => { events.push('rebuild-aborted'); reject(signal.reason); }, { once: true }));
      }
    })
  });
  try {
    await service.start();
    await new Promise((resolve) => setImmediate(resolve));
    await service.stop();
    assert.deepEqual(events, [], 'deferred Search owner must not be acquired');
  } finally {
    await service.stop();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('real first-live plugin activates Attention without acquiring the deferred notification owner', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-plugin-notifications-'));
  const host = fakePublishedApi(stateDir);
  try {
    plugin.register(host.api);
    assert.deepEqual(host.declarations, []);
    assert.equal(host.descriptors.length, 0);
    assert.equal(host.services.length, 1);
    assert.equal(host.routes.some((route) => route.path === '/plugins/command-center' && route.auth === 'gateway'), true);
    assert.equal(host.routes.some((route) => route.path === '/plugins/command-center/app.js' && route.auth === 'plugin'), true);
    assert.equal(host.routes.some((route) => route.path === '/plugins/command-center/styles.css' && route.auth === 'plugin'), true);
    assert.equal(host.routes.some((route) => route.path === '/plugins/command-center/markdown.js' && route.auth === 'plugin'), true);
    assert.equal(host.routes.some((route) => route.path === '/plugins/command-center/api/search/rebuild' && route.auth === 'gateway' && route.match === 'exact'), true);
    const service = host.services[0];
    await service.start();
    assert.equal(service.notificationService, undefined);
    assert.ok(service.attentionService);
    assert.ok(service.dashboardService);
    assert.equal(host.candidates.length, 0);
    await service.stop();
  } finally {
    await host.services[0]?.stop?.();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('plugin activation does not require the deferred notification emitter API', () => {
  const host = fakePublishedApi(path.join(os.tmpdir(), 'fictional-command-center-state'));
  delete host.api.notifications;
  assert.doesNotThrow(() => plugin.register(host.api));
  const refused = fakePublishedApi(path.join(os.tmpdir(), 'fictional-command-center-state-refused'));
  refused.api.notifications.registerEmitter = () => undefined;
  assert.doesNotThrow(() => plugin.register(refused.api));
  assert.deepEqual(refused.declarations, []);
});

test('explicit Control UI mutation disablement retains reads and rejects every public mutation route', async () => {
  const host = fakePublishedApi(path.join(os.tmpdir(), 'fictional-command-center-grant-state'), { pluginConfig: { controlUiGrant: false } });
  plugin.register(host.api);
  assert.equal(host.descriptors.length, 0);
  assert.equal(host.methods.has('command-center.v1.sources.status'), true);
  const mutationPaths = [
    '/plugins/command-center/api/attention/actions',
    '/plugins/command-center/api/dashboard/actions',
    '/plugins/command-center/api/topics/actions',
    '/plugins/command-center/api/topic/actions',
    '/plugins/command-center/api/search/rebuild',
    '/plugins/command-center/api/topic-analysis/actions'
  ];
  for (const routePath of mutationPaths) {
    const route = host.routes.find((candidate) => candidate.path === routePath);
    assert.ok(route, `missing mutation route ${routePath}`);
    let body = '';
    const response = { setHeader() {}, end(value) { body = value; } };
    assert.equal(await route.handler({ method: 'POST' }, response), true);
    assert.equal(response.statusCode, 422);
    assert.equal(JSON.parse(body).code, 'capability-unavailable');
  }
  await assert.rejects(() => host.authenticatedGatewayRequest('command-center.v1.topics.create', {
    schemaVersion: 1,
    name: 'Blocked bridge mutation',
    paraCategory: 'resource',
    logicalOperationId: randomUUID()
  }), (error) => error?.code === 'capability-unavailable');
});

test('manual Topic services honor disabled capabilities without invoking deferred owners', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-topic-services-disabled-'));
  const host = fakePublishedApi(stateDir, {
    gateway: fictionalSchedulerGateway(), pluginConfig: { sourceCapabilities: { search: false, analysis: false } }
  });
  try {
    plugin.register(host.api);
    await host.services[0].start();
    const status = (await host.authenticatedGatewayRequest('command-center.v1.sources.status', { schemaVersion: 1 })).result;
    assert.equal(status.mode, 'degraded');
    assert.deepEqual([...status.unavailableCapabilities].sort(), ['analysis', 'search']);
    assert.equal(host.services[0].sourceService.searchProvider, undefined);
    assert.equal(host.services[0].sourceService.analysisProvider, undefined);
    await assert.rejects(host.authenticatedGatewayRequest('command-center.v1.analysis.run',
      { schemaVersion: 1, topicId: 'fictional', logicalOperationId: randomUUID(), input: {} }),
      error => error.code === 'capability-unavailable');
  } finally {
    await host.services[0]?.stop?.();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('isolated source availability produces observable Degraded reads and rejects dependent writes', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-plugin-degraded-source-'));
  const host = fakePublishedApi(stateDir, { pluginConfig: { sourceCapabilities: { sessions: false } } });
  try {
    const seed = openCommandCenterMetadataService({ stateDir });
    try { seed.createTopic({ topicId: 'fictional-degraded-source-topic', paraCategory: 'resource', lifecycle: 'active' }); }
    finally { seed.close(); }
    plugin.register(host.api);
    const service = host.services[0];
    await service.start();
    const statusResponse = await host.authenticatedGatewayRequest('command-center.v1.sources.status', { schemaVersion: 1 });
    const status = statusResponse?.result ?? statusResponse;
    assert.equal(status.mode, 'degraded');
    assert.ok(status.unavailableCapabilities.includes('sessions'));
    assert.ok(status.unavailableCapabilities.includes('search'));
    assert.ok(status.unavailableCapabilities.includes('scheduler'));
    const topics = await host.authenticatedGatewayRequest('command-center.v1.topics.list', { schemaVersion: 1 });
    assert.ok(JSON.stringify(topics).includes('fictional-degraded-source-topic'));
    const blockedOperationId = randomUUID();
    await assert.rejects(() => host.authenticatedGatewayRequest('command-center.v1.sessions.create', {
      schemaVersion: 1,
      topicId: 'fictional-degraded-source-topic',
      logicalOperationId: blockedOperationId,
      expectedRevision: 1,
      label: 'Blocked source mutation'
    }), (error) => error?.code === 'capability-unavailable' && error?.details?.status === 'unavailable');
  } finally {
    await host.services[0]?.stop?.();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('background notification reconciliation excludes a future Reminder and routine source kinds', async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-plugin-notification-exclusions-'));
  const metadata = openCommandCenterMetadataService({ stateDir });
  const candidates = [];
  const episodes = [
    { episodeId: 'episode-future-reminder', sourceCapabilityId: 'reminders', sourceKind: 'reminder', state: 'Snoozed', severity: 'Routine', snoozedUntil: '2026-08-28T09:00:00.000Z', attentionSince: '2026-08-27T12:00:00.000Z', evidenceFacts: { dueAt: '2026-08-28T09:00:00.000Z' } },
    ...['chat', 'activity', 'topic-review'].map((sourceKind) => ({ episodeId: `episode-routine-${sourceKind}`, sourceCapabilityId: `routine-${sourceKind}`, sourceKind, state: 'Active', severity: 'Routine', attentionSince: '2026-08-27T12:00:00.000Z', evidenceFacts: {} }))
  ];
  const notification = createNotificationService({
    metadata,
    attentionService: { allEpisodes: () => episodes },
    now: () => Date.parse('2026-08-27T12:00:00.000Z'),
    emitter: { bindCurrentOperator: () => ({ async emit(candidate) { candidates.push(candidate); return { status: 'sent' }; }, async clear() { return { status: 'cleared' }; } }) }
  });
  try {
    assert.equal(notification.captureCurrentOperatorBinding(), true);
    await notification.reconcile();
    assert.deepEqual(candidates, []);
  } finally {
    notification.close();
    metadata.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('built package processes a mixed email through registered Note-save, capture and accounting tools', { skip: process.platform !== 'linux' && 'descriptor-backed installed-package Note journey requires the supported Linux host', timeout: 120_000 }, async () => {
  await build();
  const { default: builtPlugin } = await import(`${pathToFileURL(path.join(distRoot, 'plugin.mjs')).href}?accounted=${Date.now()}`);
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'command-center-built-accounted-email-'));
  const vault = await mkdtemp(path.join(os.tmpdir(), 'command-center-built-accounted-email-vault-'));
  const host = fakePublishedApi(stateDir, { fileAccess: createHostFileAccessFixture() });
  let seed;
  try {
    seed = openCommandCenterMetadataService({ stateDir, capabilities: { notes: true } });
    seed.createTopic({ topicId: 'topic-built-home', name: 'Fictional built home', paraCategory: 'project', lifecycle: 'active', createdAt: '2026-09-22T00:00:00.000Z', updatedAt: '2026-09-22T00:00:00.000Z' });
    seed.createSourceReference({ version: 1, referenceId: 'folder:built-home', topicId: 'topic-built-home', sourceSystem: 'obsidian', sourceKind: 'note_folder', externalSourceId: vault });
    const releaseEnrollmentAccess = installHostFileAccessFixture();
    try { await enrollFixtureFolder(seed, 'folder:built-home', vault); } finally { releaseEnrollmentAccess(); }
    seed.close(); seed = undefined;
    builtPlugin.register(host.api); const service = host.services[0]; await service.start();
    const source = { sourceKind: 'email', sourceExternalId: 'fictional-built-message', sourceVersion: 'change-key-built-19' };
    const extraction = { schemaVersion: 1, proposedTopic: 'Fictional built home', notePath: 'Inbox/built-message.md', knowledgeMarkdown: '# Fictional built reference\n', knowledgeOutcomeId: 'reference-built', obligations: [{ obligationId: 'pay-built', title: 'Pay fictional built invoice', provenance: 'explicit', classification: 'obligation' }, { obligationId: 'reply-built', title: 'Reply with fictional built reference', provenance: 'explicit', classification: 'obligation' }, { obligationId: 'choose-built', title: 'Choose fictional built window', provenance: 'inferred', classification: 'decision' }] };
    const invokeTool = async (name, params) => {
      const registration = host.tools.get(name);
      assert.ok(registration, `Missing registered tool ${name}`);
      let tool;
      if (name === 'command_center_plan_intake_source') {
        assert.deepEqual(Object.keys(registration).sort(), ['contextVersion', 'create']);
        assert.equal(registration.contextVersion, 2);
        assert.equal(typeof registration.create, 'function');
        // Email accounting does not acquire Native Chat invocation authority.
        tool = registration.create({});
      } else {
        assert.equal(typeof registration, 'function');
        tool = registration();
      }
      assert.equal(tool.name, name);
      return tool.execute(randomUUID(), params);
    };
    const resolved = await invokeTool('command_center_resolve_source_topic', { topicName: extraction.proposedTopic });
    await invokeTool('command_center_plan_intake_source', { ...source, checkpoint: 'page-1:fictional-built-message', observedAt: '2026-09-22T01:00:00.000Z', processorVersion: 'fictional-built-processor-v1', acceptedExtraction: extraction, outcomes: [{ outcomeId: 'pay-built', kind: 'obligation' }, { outcomeId: 'reply-built', kind: 'obligation' }, { outcomeId: 'choose-built', kind: 'decision' }, { outcomeId: 'reference-built', kind: 'information' }], enumeration: { scope: 'complete', scannedCount: 1, remainingCount: 0, failedReadCount: 0, scanCapReached: false } });
    const saved = await invokeTool('command_center_save_source_note', { topicId: resolved.details.topicId, noteFolderReferenceId: resolved.details.noteFolderReferenceId, ...source, path: extraction.notePath, markdown: extraction.knowledgeMarkdown });
    const noteRevision = saved.details.note.revision;
    assert.notEqual(noteRevision, source.sourceVersion);
    const evidence = { topicId: resolved.details.topicId, ...source, sourceReferenceId: saved.details.sourceReference.referenceId, sourcePath: saved.details.note.path, sourceReferenceVersion: noteRevision };
    const capture = async (obligationId, title, provenance = 'explicit', obligationKind) => (await invokeTool('command_center_capture_source_commitment', { ...evidence, obligationId, title, provenance, ...(obligationKind ? { obligationKind } : {}) })).details.loop;
    const payment = await capture('pay-built', 'Pay fictional built invoice', 'explicit', 'payment');
    const reply = await capture('reply-built', 'Reply with fictional built reference');
    const decision = await capture('choose-built', 'Choose fictional built window', 'inferred');
    const base = { ...source, recordedAt: '2026-09-22T01:01:00.000Z' };
    await invokeTool('command_center_record_intake_outcome', { ...base, outcomeId: 'pay-built', kind: 'obligation', status: 'applied', summary: 'Pay fictional built invoice', loopId: payment.loopId });
    await invokeTool('command_center_record_intake_outcome', { ...base, outcomeId: 'reply-built', kind: 'obligation', status: 'applied', summary: 'Reply with fictional built reference', loopId: reply.loopId });
    await invokeTool('command_center_record_intake_outcome', { ...base, outcomeId: 'choose-built', kind: 'decision', status: 'pending-decision', summary: 'Choose fictional built window', loopId: decision.loopId });
    await invokeTool('command_center_record_intake_outcome', { ...base, outcomeId: 'reference-built', kind: 'information', status: 'quiet', summary: 'Retain fictional built reference', topicId: evidence.topicId, sourceReferenceId: evidence.sourceReferenceId, sourcePath: evidence.sourcePath, sourceReferenceVersion: noteRevision });
    const account = await invokeTool('command_center_get_intake_source_account', source);
    assert.equal(account.details.plan.processorVersion, 'fictional-built-processor-v1');
    assert.deepEqual(account.details.plan.acceptedExtraction, extraction);
    assert.deepEqual(account.details.account.outcomes.map(item => item.status), ['applied', 'applied', 'pending-decision', 'quiet']);
    await invokeTool('command_center_record_intake_receipt', { sourceKind: 'email', runId: 'built-email-run', checkpoint: 'complete', status: 'healthy-processed', observedAt: '2026-09-22T01:02:00.000Z', lastSuccessfulAt: '2026-09-22T01:02:00.000Z', nextExpectedAt: '2026-09-23T01:02:00.000Z', processedCount: 1, actionableCount: 3, noteCount: 1 });
    const dashboardResponse = await host.authenticatedGatewayRequest('command-center.v1.dashboard.get', { schemaVersion: 1, activityOffset: 0, activityLimit: 20 });
    const email = (dashboardResponse.result ?? dashboardResponse).intakeCoverage.find(item => item.sourceKind === 'email');
    assert.deepEqual(email.sourceCounts, { observed: 1, accounted: 1, resolved: 0 });
    assert.deepEqual(email.outcomeCounts, { expected: 4, accounted: 4, pendingDecisions: 1, failed: 0, unresolvedTopics: 0 });
    assert.equal(email.status, 'needs-review');
    assert.deepEqual(email.recentSources[0].outcomes.map(item => item.kind), ['obligation', 'obligation', 'decision', 'information']);
    const preview = service.getTopicMaintenanceOwners().metadata.previewOpenLoopSupportingNoteTarget(payment.loopId);
    assert.equal(preview.status, 'ready', JSON.stringify(preview));
    const paidDecisionId = randomUUID();
    const paidInput = { schemaVersion: 1, logicalOperationId: paidDecisionId, loopId: payment.loopId,
      expectedRevision: payment.revision, paymentState: 'paid', rationale: 'Fictional user assertion; no payment occurred.'
    };
    const paid = await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.payment-status', paidInput);
    assert.ok(paid.supportingNote, JSON.stringify(paid));
    assert.equal(paid.supportingNote.status, 'completed', JSON.stringify(paid.supportingNote));
    const storedNoteIntent = service.getTopicMaintenanceOwners().metadata.getOpenLoopSupportingNoteIntent(paidDecisionId);
    assert.equal(storedNoteIntent.outcome.status, 'completed');
    assert.equal(storedNoteIntent.intent.text, undefined, 'the full Note copy is removed after verified completion');
    assert.match(storedNoteIntent.intent.textDigest, /^sha256:[a-f0-9]{64}$/u);
    const noteAfter = await service.sourceService.notesRead({ schemaVersion: 1, topicId: evidence.topicId,
      referenceId: evidence.sourceReferenceId, path: evidence.sourcePath, sourceKind: 'note' });
    assert.match(noteAfter.text, /Payment status: paid \(your assertion; Command Center made no payment\)/u);
    assert.match(noteAfter.text, /# Fictional built reference/u);
    const replay = await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.payment-status', paidInput);
    assert.equal(replay.disposition, 'duplicate');
    assert.equal(replay.supportingNote.status, 'completed');
    const afterReplay = await service.sourceService.notesRead({ schemaVersion: 1, topicId: evidence.topicId,
      referenceId: evidence.sourceReferenceId, path: evidence.sourcePath, sourceKind: 'note' });
    assert.equal(afterReplay.text, noteAfter.text, 'replay does not duplicate the managed block');
    const detail = await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.get', {
      schemaVersion: 1, loopId: payment.loopId });
    assert.equal(detail.supportingNote.status, 'completed');
    assert.equal(JSON.stringify(detail).includes(noteAfter.text), false, 'the public item must not return stored full Note text');
    const userEditedText = noteAfter.text.replace('Payment status: paid', 'Payment status: manually checked');
    assert.notEqual(userEditedText, noteAfter.text);
    await service.sourceService.notesEdit({ schemaVersion: 1, logicalOperationId: randomUUID(),
      topicId: evidence.topicId, referenceId: evidence.sourceReferenceId, path: evidence.sourcePath,
      expectedRevision: noteAfter.revision, text: userEditedText });
    const uncertain = await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.payment-status', {
      schemaVersion: 1, logicalOperationId: randomUUID(), loopId: payment.loopId,
      expectedRevision: paid.loop.revision, paymentState: 'uncertain',
      rationale: 'Fictional correction after the supporting Note was manually edited.'
    });
    assert.equal(uncertain.loop.paymentState, 'uncertain', 'the user decision stays saved');
    assert.equal(uncertain.supportingNote.status, 'conflict', 'the managed Note edit is not overwritten');
    const afterConflict = await service.sourceService.notesRead({ schemaVersion: 1, topicId: evidence.topicId,
      referenceId: evidence.sourceReferenceId, path: evidence.sourcePath, sourceKind: 'note' });
    assert.equal(afterConflict.text, userEditedText);
    const clarification = await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.clarify', {
      schemaVersion: 1, logicalOperationId: randomUUID(), loopId: payment.loopId,
      expectedRevision: uncertain.loop.revision, rationale: 'Review this exact fictional payment status again.' });
    assert.equal(clarification.loop.paymentState, 'uncertain');
    const clarifiedDetail = await qualifyRegisteredOpenLoop(host, 'command-center.v1.open-loops.get', {
      schemaVersion: 1, loopId: payment.loopId });
    assert.equal(clarifiedDetail.supportingNote.status, 'conflict', 'the previous Note conflict remains visible');
    assert.equal(clarifiedDetail.supportingNote.priorDecision, true);
    assert.equal(clarifiedDetail.followUp.priorDecision, true);
  } finally {
    seed?.close(); await host.services[0]?.stop?.();
    await rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await rm(vault, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
