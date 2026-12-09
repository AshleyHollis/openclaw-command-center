import assert from 'node:assert/strict';
import test from 'node:test';
import { mountNativeEntityHistory } from '../src/native-ui/entity-history-page.mjs';

class Element extends EventTarget {
  constructor(ownerDocument, tag = 'main') {
    super();
    this.ownerDocument = ownerDocument;
    this.tag = tag;
    this.children = [];
    this.attributes = {};
    this.style = {};
  }
  get childElementCount() { return this.children.length; }
  get textContent() { return (this.text ?? '') + this.children.map(child => typeof child === 'string' ? child : child.textContent).join(''); }
  set textContent(text) { this.text = text; this.children = []; }
  get value() { return this.selectedValue ?? (this.tag === 'select' ? this.children[0]?.value ?? '' : ''); }
  set value(value) { this.selectedValue = value; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.text = undefined; this.children = nodes; }
  setAttribute(key, value) { this.attributes[key] = value; }
  focus() {}
  find(predicate) {
    if (predicate(this)) return this;
    for (const child of this.children) {
      const found = child.find?.(predicate);
      if (found) return found;
    }
  }
}
const tick = () => new Promise(resolve => setImmediate(resolve));
const entity = { kind: 'company', agentId: 'main', vaultId: 'fictional', recordId: 'company' };

test('Entity view clears disclosure when read-capable connection is replaced', async () => {
  const document = { createElement: tag => new Element(document, tag) };
  const container = new Element(document);
  const lifetime = new AbortController();
  let listener;
  let result;
  let catalog = [{ entity, label: 'Initial company' }];
  const host = {
    connection: { connected: true, canRead: true }, signal: lifetime.signal,
    subscribe(callback) { listener = callback; return () => { listener = undefined; }; },
    async request(method) {
      if (method.endsWith('.list')) return { result: { configured: true, entities: catalog } };
      return new Promise(resolve => { result = resolve; });
    }
  };
  const mounted = mountNativeEntityHistory(container, { host, signal: lifetime.signal, presented: true });
  try {
    await tick();
    assert.match(container.textContent, /Initial company/u);
    const oldResponse = result;
    catalog = [];
    host.connection = { connected: true, canRead: true };
    listener();
    assert.doesNotMatch(container.textContent, /Initial company/u);
    oldResponse({ result: { rows: [{ kind: 'quote', id: 'old', label: 'Old protected source' }], cursor: null } });
    await tick();
    assert.match(container.textContent, /No entities are available/u);
    assert.doesNotMatch(container.textContent, /Initial company|Old protected source/u);
  } finally { mounted.dispose(); }
});

test('Entity refresh reloads the authorized catalogue after the last source is withdrawn', async () => {
  const document = { createElement: tag => new Element(document, tag) };
  const container = new Element(document);
  const lifetime = new AbortController();
  let catalogueReads = 0;
  const host = {
    connection: { connected: true, canRead: true }, signal: lifetime.signal, subscribe() { return () => {}; },
    async request(method) {
      if (method.endsWith('.list')) return { result: { configured: true, entities: catalogueReads++ === 0 ? [{ entity, label: 'Initial company' }] : [] } };
      return { result: { rows: [{ kind: 'quote', id: 'source', label: 'Fictional source' }], cursor: null } };
    }
  };
  const mounted = mountNativeEntityHistory(container, { host, signal: lifetime.signal, presented: true });
  try {
    await tick();
    assert.match(container.textContent, /Initial company.*Fictional source/u);
    container.find(node => node.tag === 'button' && node.textContent === 'Refresh history').dispatchEvent(new Event('click'));
    await tick();
    assert.equal(catalogueReads, 2);
    assert.doesNotMatch(container.textContent, /Initial company|Fictional source/u);
  } finally { mounted.dispose(); }
});
