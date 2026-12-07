const fs = require('node:fs');
const path = require('node:path');
const KEYS = new Set([
  'renderQuality',
  'markerNormalSpeed','marker','metroSound','metroVolume','chordSound','showCombo','firstMarker','showNumbers', 'numPerfectOnly',
  'numScale','numAlpha','numGlowAlpha','numCorner','longHoldCountdown','numColorMode','numColor','showChordGlow',
  'chordGlowStyle','phraseMult','phraseFloor','phraseMax','chordGlowPair','settingsVersion',
  'collapsed','sort','holdFilter','levelFilter', 'difficultyFilter', 'sortDirection','autoPreview','timelineFlatten',
].map(key => 'jubeat.' + key));
const MAX_VALUE = 4096;
function allowed(key, value = null) {
  return typeof key === 'string' && KEYS.has(key) && (value === null ||
    typeof value === 'string' && Buffer.byteLength(value, 'utf8') <= MAX_VALUE);
}
class Preferences {
  constructor(file) {
    this.file = file; this.values = Object.create(null); this.writes = Promise.resolve(); this.lastError = null;
    try {
      if (fs.statSync(file).size > 128 * 1024) return;
      const values = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const [key, value] of Object.entries(values || {})) if (value !== null && allowed(key, value)) this.values[key] = value;
    } catch { /* Missing or invalid settings fall back to viewer defaults. */ }
  }
  getItem(key) { if (!allowed(key)) throw Error('Unknown preference'); return this.values[key] ?? null; }
  /** 一次把全部偏好交出去：渲染进程启动时要读二十多个键，逐个 sendSync 等于二十多次主线程往返。 */
  getAll() { return { ...this.values }; }
  setItem(key, value) {
    if (!allowed(key, value)) throw Error('Invalid preference');
    const next = { ...this.values }; if (value === null) delete next[key]; else next[key] = value;
    const encoded = JSON.stringify(next);
    if (Buffer.byteLength(encoded, 'utf8') > 128 * 1024) throw Error('Preference storage limit');
    this.values = next;
    const write = this.writes.then(async () => {
      await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
      const temp = this.file + '.tmp';
      try {
        await fs.promises.writeFile(temp, encoded, { mode: 0o600 });
        await fs.promises.rename(temp, this.file); this.lastError = null;
      } finally { await fs.promises.unlink(temp).catch(() => {}); }
    });
    this.writes = write.then(() => undefined, error => { this.lastError = error; });
    return write;
  }
  async flush() { await this.writes; if (this.lastError) throw this.lastError; }

  removeItem(key) { return this.setItem(key, null); }
}
function trustedSender(event, win, url) {
  try { return !!win && !win.isDestroyed() && event.sender === win.webContents &&
    event.senderFrame === win.webContents.mainFrame && new URL(event.senderFrame.url).origin === new URL(url).origin; }
  catch { return false; }
}
function registerPreferences(ipcMain, preferences, getWindow, getUrl) {
  // One synchronous, memory-only bootstrap preserves the viewer's storage API.
  ipcMain.on('viewer-preferences-snapshot', event => {
    event.returnValue = trustedSender(event, getWindow(), getUrl())
      ? { ok: true, value: { ...preferences.values } } : { ok: false };
  });
  ipcMain.handle('viewer-preference-write', async (event, request) => {
    if (!trustedSender(event, getWindow(), getUrl()) || !request || typeof request !== 'object') return { ok: false };
    try {
      if (request.op === 'set') await preferences.setItem(request.key, request.value);
      else if (request.op === 'remove') await preferences.removeItem(request.key);
      else if (request.op === 'flush') await preferences.flush();
      else throw Error('Invalid operation');
      return { ok: true };
    } catch { return { ok: false }; }
  });
}

module.exports = { Preferences, KEYS, MAX_VALUE, allowed, trustedSender, registerPreferences };
