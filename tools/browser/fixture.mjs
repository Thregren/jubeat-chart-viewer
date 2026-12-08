import { chromium } from 'playwright';

export function fixtureUrl(value = process.argv[2]) {
  const url = value && new URL(value);
  if (!url || !['127.0.0.1', 'localhost'].includes(url.hostname)) {
    throw new Error('A local browser fixture is required');
  }
  return url.href;
}

export function launchBrowser({autoplay = false, executablePath = process.env.BROWSER_EXECUTABLE || undefined,
  args = [], ...options} = {}) {
  if (autoplay) args = ['--autoplay-policy=no-user-gesture-required', ...args];
  return chromium.launch({headless: true, executablePath, args, ...options});
}

export const pixel8 = {
  viewport: {width: 412, height: 915},
  deviceScaleFactor: 2.625,
  isMobile: true,
  hasTouch: true,
  userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 '
    + '(KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36',
};
