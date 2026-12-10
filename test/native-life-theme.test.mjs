import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chromium } from 'playwright';
import { attentionStyles } from '../src/native-ui/attention-styles.mjs';

test('Life portal controls follow the host color scheme even when the device uses the other scheme', async () => {
  const [finance, cooking] = await Promise.all(['finance-dashboard.css', 'cooking.css']
    .map(name => readFile(new URL(`../src/native-ui/${name}`, import.meta.url), 'utf8')));
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  try {
    const page = await browser.newPage();
    await page.setContent(`<style>${attentionStyles}\n${finance}\n${cooking}</style>
      <main>
        <section class="cc-command-center-page"><div class="cc-toolbar"><button>Dashboard action</button></div></section>
        <section class="cc-finance-topic"><button>Finances action</button></section>
        <section class="cc-cooking"><button>Cooking action</button></section>
        <section class="cc-cooking cc-research"><button>Research action</button></section>
        <section class="cc-cooking cc-outbound"><button>Supplier action</button><button disabled>Unavailable action</button></section>
      </main>`);
    const palette = {};
    for (const [host, device] of [['dark', 'light'], ['light', 'dark']]) {
      await page.emulateMedia({ colorScheme: device });
      await page.evaluate(scheme => { document.documentElement.style.colorScheme = scheme; }, host);
      palette[host] = await page.getByRole('button').evaluateAll(buttons => {
        const luma = color => {
          const [red, green, blue] = color.match(/[\d.]+/gu).slice(0, 3).map(component => {
            const value = Number(component) / 255;
            return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
        };
        return buttons.filter(button => !button.disabled).map(button => {
          const { color, backgroundColor } = getComputedStyle(button);
          const levels = [luma(color), luma(backgroundColor)];
          return { name: button.textContent, backgroundColor, contrast: (Math.max(...levels) + 0.05) / (Math.min(...levels) + 0.05) };
        });
      });
      assert.equal(palette[host].length, 5);
      assert.equal(await page.getByRole('button', { name: 'Unavailable action' }).isDisabled(), true);
      for (const control of palette[host]) assert.ok(control.contrast >= 4.5, `${control.name} in ${host} has contrast ${control.contrast}`);
    }
    assert.equal(palette.dark[0].backgroundColor, 'rgb(131, 185, 150)');
    assert.equal(palette.light[0].backgroundColor, 'rgb(49, 95, 67)');
    for (let index = 1; index < palette.dark.length; index++) {
      assert.notEqual(palette.dark[index].backgroundColor, palette.light[index].backgroundColor);
    }
  } finally { await browser.close(); }
});
