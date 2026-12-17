import { For, createMemo, createSignal } from 'solid-js';
import { render } from 'solid-js/web';
import { available, forecast, horizons, surplus, type Horizon } from './forecast';
import { layout } from './release';
import './style.css';

const currency = new Intl.NumberFormat('en-AU', { style: 'currency', currency: 'AUD' });
const whole = new Intl.NumberFormat('en-AU', {
  style: 'currency', currency: 'AUD', maximumFractionDigits: 0, minimumFractionDigits: 0,
});
const dollars = (cents: number) => whole.format(cents / 100);

function CashPlan() {
  const [horizon, setHorizon] = createSignal<Horizon>(6);
  const plan = createMemo(() => forecast(horizon()));

  return (
    <main data-view={layout}>
      <header>
        <span class="mark" aria-hidden="true"><i /><i /><i /></span>
        <h1>Cash Plan</h1>
        <span class="badge">Fictional data</span>
      </header>

      <section class="summary" aria-label="Cash plan in Australian dollars">
        <div class="projection" aria-live="polite" aria-atomic="true">
          <p>Projected balance · {plan().endMonth} 2027</p>
          <strong data-balance="">{currency.format(plan().end / 100)}</strong>
          <span>+{dollars(plan().growth)} over {horizon()} months</span>
        </div>
        <dl>
          <div><dt>Cash available</dt><dd>{dollars(available)}</dd></div>
          <div><dt>Monthly surplus</dt><dd>{dollars(surplus)}</dd></div>
        </dl>
      </section>

      <figure aria-labelledby="title">
        <figcaption>
          <div>
            <h2 id="title">Monthly forecast</h2>
            <p>End-of-month balances in AUD · 2027</p>
          </div>
          <div class="period" role="group" aria-label="Forecast period">
            <For each={horizons}>{months => (
              <button type="button" aria-pressed={horizon() === months} onClick={() => setHorizon(months)}>
                {months} months
              </button>
            )}</For>
          </div>
        </figcaption>
        <ol class="chart" role="list" data-months={horizon()} style={{ '--months': String(horizon()) }}>
          <For each={plan().series}>{row => (
            <li>
              <span class="month"><span aria-hidden="true">{row.month.slice(0, 3)}</span>
                <span class="sr-only">{row.month}</span>
              </span>
              <span class="track" aria-hidden="true">
                <span data-bar="" data-cents={row.cents} style={{ '--share': (100 * row.cents / plan().end) + '%' }} />
              </span>
              <span class="amount">{dollars(row.cents)}</span>
            </li>
          )}</For>
        </ol>
        <p class="note">Starting on 1 January 2027, the forecast adds the same surplus each month and excludes interest.</p>
      </figure>
    </main>
  );
}

render(() => <CashPlan />, document.getElementById('root')!);
