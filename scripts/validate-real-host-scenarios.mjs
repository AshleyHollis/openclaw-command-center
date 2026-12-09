import { resolveRealHostAcceptancePlan } from '../src/test-selection.mjs';
const selectors = process.argv.slice(2);
if (selectors.length === 0) throw new Error('Specify every planned real-host acceptance selector.');
const plans = selectors.map(selector => {
  const plan = resolveRealHostAcceptancePlan(selector);
  if (plan.kind !== 'focused' || !plan.scenarioIds?.length) throw new Error(`Expected a focused scenario: ${selector}`);
  return { selector, scenarioIds: plan.scenarioIds };
});
process.stdout.write(`real-host-scenario-preflight=${JSON.stringify(plans)}\n`);
