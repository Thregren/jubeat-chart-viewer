import assert from 'node:assert/strict';
import {fixtureUrl, launchBrowser} from './fixture.mjs';

const browser = await launchBrowser();
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    localStorage.setItem('jubeat.firstMarker', '1');
    Object.defineProperty(window, 'JubeatApp', {
      configurable: true,
      set(app) {
        window.recordingAtStartup = [window.__recActive, localStorage.getItem('jubeat.firstMarker')];
        Object.defineProperty(window, 'JubeatApp', {value: app, configurable: true, writable: true});
      },
    });
  });
  const url = new URL(fixtureUrl());
  url.searchParams.set('rec', '1');
  url.searchParams.set('firstMarker', '0');
  await page.goto(url.href);
  assert.deepEqual(await page.evaluate(() => window.recordingAtStartup), [true, '0']);
  assert.equal(await page.evaluate(() => typeof window.__rec?.ready), 'function');
  assert.deepEqual(errors, []);
  console.log('Recording presets are installed before the viewer reads settings.');
} finally {
  await browser.close();
}
