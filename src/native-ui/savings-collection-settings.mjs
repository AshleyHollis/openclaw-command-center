import { compareWatchedProduct } from './savings-comparison.mjs';

function optionsFor(data, today) {
  const options = new Map();
  for (const product of data?.products ?? []) {
    if (!product.market?.store) continue;
    for (const offer of compareWatchedProduct(product, today)) {
      if (!offer.match || !offer.marketMatch || !offer.listingUrl) continue;
      const { productId, unit, size, count, market: { area, store, channel } } = product;
      const target = { productId, unit, size, count, listingUrl: offer.listingUrl, area, store, channel };
      const key = JSON.stringify(Object.values(target));
      const label = `${product.name} · ${count} × ${size} ${unit} · ${store} · ${area} · ${channel}`;
      options.set(key, options.has(key) ? null : { target, label });
    }
  }
  return [...options.values()].filter(Boolean);
}

export function mountSavingsCollectionSettings({ node, button, field, onChange }) {
  const root = node('details');
  root.className = 'cc-savings-collection';
  const form = node('fieldset');
  const status = node('p');
  status.setAttribute('role', 'status');
  const select = node('select');
  select.required = true;
  const time = node('input');
  time.type = 'time';
  time.required = true;
  const zone = node('p');
  const selectionHelp = node('p', 'Open a watched comparison with a selected store and retailer listing to choose its collection source.');
  let source;
  let options = [];
  let timeZone;
  let priorKey;

  const save = button('Save daily collection settings', () => {
    if (!form.disabled && select.reportValidity() && time.reportValidity()) {
      onChange({ action: 'collect-daily', source,
        collection: { ...options[select.selectedIndex - 1].target, localTime: time.value, timeZone } });
    }
  });
  const remove = button('Remove collection settings', () => onChange({ action: 'remove-collection' }));
  form.append(node('legend', 'Edge source and daily time'), field('Watched retailer listing', select), field('Daily collection time', time), zone, save);
  root.append(node('summary', 'Daily retailer collection'), status, selectionHelp, form, remove);
  return {
    root,
    sync({ watched, current, saved, today, zoneName, writable }) {
      const key = JSON.stringify([watched, current?.locator.sha256, saved]);
      if (key !== priorKey) {
        priorKey = key;
        source = watched;
        options = optionsFor(watched ? current?.data : null, today);
        const prompt = node('option', 'Choose a listing');
        prompt.value = '';
        select.replaceChildren(prompt, ...options.map(({ label }) => node('option', label)));
        const selected = saved ? options.findIndex(({ target }) => Object.keys(target).every(field => target[field] === saved[field])) : -1;
        select.selectedIndex = selected + 1;
        time.value = saved?.localTime ?? '09:00';
      }
      timeZone = zoneName;
      zone.textContent = timeZone ? `Time zone · ${timeZone}` : '';
      status.textContent = saved
        ? `Collection settings saved · ${saved.count} × ${saved.size} ${saved.unit} · ${saved.store} · ${saved.channel} · Daily at ${saved.localTime} ${saved.timeZone}. Awaiting activation.`
        : 'Choose an Edge source and time for a daily check.';
      selectionHelp.hidden = options.length > 0;
      form.hidden = options.length === 0;
      form.disabled = !writable || !timeZone;
      remove.hidden = !saved;
      remove.disabled = !writable;
    }
  };
}
