import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';
const Core = createRequire(import.meta.url)('../jubeat_viewer/player/static/core.js');
const Runtime = createRequire(import.meta.url)('../jubeat_viewer/player/static/runtime.js');

const source = fs.readFileSync(
  new URL('../jubeat_viewer/player/static/app-marker.js', import.meta.url),
  'utf8',
);

function setup({ captureArrows = false, markerFrame = null, recording = false } = {}) {
  const text = [];
  const sprites = [];
  const strokes = [];
  let clips = 0;
  const gradient = () => ({ addColorStop() {} });
  const document = {
    createElement() {
      const strokes = [];
      const spriteCtx = new Proxy({
        createLinearGradient: gradient,
        createRadialGradient: gradient,
        stroke() { strokes.push(this.strokeStyle); },
      }, { get: (target, key) => target[key] ?? (() => {}) });
      return { strokes, getContext: () => spriteCtx };
    },
  };
  const ctx = new Proxy({
    clearRect() {},
    createLinearGradient: gradient,
    drawImage(sprite, _x, _y, width, height) {
      sprites.push({ width, height, strokes: sprite.strokes });
    },
    save() {},
    restore() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    arcTo() {},
    closePath() {},
    clip() { clips++; },
    stroke() { strokes.push(this.strokeStyle); },
    measureText() { return { width: 20 }; },
    fillText(value, x, y) { text.push({ value: String(value), x, y, align: this.textAlign, baseline: this.textBaseline, fill: this.fillStyle, font: this.font }); },
    strokeText() {},
  }, {
    get(target, key) {
      return key in target ? target[key] : () => {};
    },
  });
  const A = {
    QUERY: new URLSearchParams(recording ? 'rec=1' : ''),
    Core,
    services: { register() {} },
    els: {
      markerCanvas: { getContext: () => ctx },
      longHoldCountdown: { checked: true },
      showNumbers: { checked: false },
    },
    state: {
      notes: [{ t: 1, endT: 3.42, index: 5, kind: 'hold' }],
      padRects: Array.from({ length: 16 }, (_, i) => ({
        x: (i % 4) * 110, y: Math.floor(i / 4) * 110, w: 100, h: 100,
      })),
      _parsed: { maxHold: 2.42 },
    },
    numCfg: { corner: true, scale: 1 },
    markerCfg: { design: markerFrame && { ma: 24, h: { 4: 16 } } },
    normalizeHexColor: (value) => value || '#ffffff',
    GLOW_PAIRS: [{ main: '#abcdef', alt: '#123456' }],
    hexRgb: color => color.slice(1).match(/../g).map(channel => parseInt(channel, 16)).join(','),
  };
  const window = {
    JubeatApp: A,
    JubeatRuntime: { ...Runtime, Semaphore: class {} },
    markerFrame,
  };
  const markerSource = markerFrame
    ? source.replace('frameForChannel(design, channel, frame, total);', 'window.markerFrame;')
    : source;
  vm.runInNewContext(markerSource, {
    window,
    console,
    location: { search: '' },
    ...(captureArrows ? { document } : {}),
    URLSearchParams,
    performance: { now: () => 0 },
  });
  const draw = (chartT) => {
    text.length = 0;
    clips = 0;
    A.drawMarkers(chartT);
    return [...text];
  };
  const drawNumber = (note = A.state.notes[0]) => {
    text.length = 0;
    A.markerPrimitives.drawOrderNumber(note, A.state.padRects[note.index]);
    return [...text];
  };
  return { A, draw, drawNumber, sprites, strokes, clips: () => clips };
}

test('chord frame falls back to a direct stroke when an offscreen canvas is unavailable', () => {
  const { A, drawNumber, strokes } = setup();
  A.els.chordGlowStyle = { value: 'frame' };
  Object.assign(A.numCfg, { alpha: 1, glowAlpha: 0.7 });
  A.state.notes[0].groupSize = 2;

  assert.deepEqual(drawNumber(), []);
  assert.deepEqual(strokes, ['rgb(171,205,239)']);
});

test('same-pad countdown and numbers share one clip in playback', () => {
  const markerFrame = { complete: true, naturalWidth: 96, naturalHeight: 96, _alpha: 1 };
  for (const recording of [false, true]) {
    const { A, draw, clips } = setup({ markerFrame, recording });
    A.els.showNumbers.checked = true;
    A.state.notes[0].seq = 1;
    A.state.notes.push({ t: 1.01, index: 6, seq: 2 }, { t: 1.02, index: 5, seq: 3 });
    const fills = draw(1.05).map(item => item.value);
    assert.deepEqual(fills, recording ? ['2.4', '1', '2', '3'] : ['2.4', '1', '3', '2']);
    assert.equal(clips(), recording ? 5 : 3);
  }
});

test('the marker draws the MEMO number for the current hold phase', () => {
  const markerFrame = { complete: true, naturalWidth: 96, naturalHeight: 96, _alpha: 1 };
  const { A, draw } = setup({ markerFrame });
  const [note] = A.state.notes;
  note.seq = 3;
  A.els.showNumbers.checked = true;
  A.els.longHoldCountdown.checked = false;
  A.memo = { numberFor: (value, time) => value === note ? (time >= note.endT ? 2 : 10) : undefined };

  assert.deepEqual(draw(note.t).map(item => item.value), ['10']);
  assert.deepEqual(draw(note.endT).map(item => item.value), ['2']);
  A.memo.numberFor = () => undefined;
  assert.deepEqual(draw(note.t).map(item => item.value), ['3']);
});

test('the moving hold arrow keeps full-strength strokes before, at, and after the hit', () => {
  const { A, draw, sprites } = setup({ captureArrows: true });
  A.state.notes[0].tailTip = 4;
  for (const [time, size] of [[0.51, 50], [0.999, 50], [1, 50], [1.06, 75], [1.3, 100]]) {
    sprites.length = 0;
    draw(time);
    assert.equal(sprites.length, 2);
    const arrow = sprites.at(-1);
    assert.ok(Math.abs(arrow.width - size) < 1e-9);
    assert.ok(Math.abs(arrow.height - size) < 1e-9);
    assert.deepEqual(arrow.strokes.slice(-2), ['rgba(232,240,252,0.7)', 'rgba(228,238,252,0.42)']);
  }
});

test('long-hold countdown avoids the order-number corner and uses one decimal place', () => {
  const { A, draw } = setup();

  A.numCfg.corner = true;
  const centered = draw(1.5);
  assert.equal(centered.length, 1);
  assert.equal(centered[0].value, '1.9');
  assert.equal(centered[0].align, 'center');
  assert.equal(centered[0].baseline, 'middle');
  assert.equal(centered[0].x, 160);
  assert.equal(centered[0].y, 160);
  assert.match(centered[0].font, /Segoe UI/);
  assert.match(centered[0].font, /sans-serif$/);
  assert.doesNotMatch(centered[0].font, /monospace|SF Mono|Menlo/);

  A.numCfg.corner = false;
  const corner = draw(1.5);
  assert.equal(corner.length, 1);
  assert.equal(corner[0].value, '1.9');
  assert.equal(corner[0].align, 'right');
  assert.equal(corner[0].baseline, 'bottom');
  assert.ok(corner[0].x > 160 && corner[0].y > 160);
});

test('order numbers use the same cross-platform sans-serif canvas font', () => {
  const { A, drawNumber } = setup();
  A.els.showNumbers.checked = true;
  A.els.longHoldCountdown.checked = false;
  A.state.notes[0].seq = 7;

  const fills = drawNumber();
  assert.equal(fills.length, 1);
  assert.equal(fills[0].value, '7');
  assert.match(fills[0].font, /Segoe UI/);
  assert.match(fills[0].font, /sans-serif$/);
  assert.doesNotMatch(fills[0].font, /monospace|SF Mono|Menlo/);
});

test('long-hold countdown exists only while held, ends at 0.0 and respects the switch', () => {
  const { A, draw } = setup();

  assert.equal(draw(0.999).length, 0);
  assert.equal(draw(1)[0].value, '2.4');
  assert.equal(draw(3.399)[0].value, '0.0');
  assert.equal(draw(3.42).length, 0);

  A.els.longHoldCountdown.checked = false;
  assert.equal(draw(1.5).length, 0);
});

test('countdown remains available when no marker design is selected', () => {
  const { A, draw } = setup();
  A.markerCfg.design = null;
  assert.equal(draw(1.5)[0].value, '1.9');
});

test('same-size canvas refresh preserves the bitmap and only resizes when necessary', () => {
  const writes = [];
  const canvas = {
    _width: 0,
    _height: 0,
    style: {},
    get width() { return this._width; },
    set width(value) { this._width = value; writes.push(['width', value]); },
    get height() { return this._height; },
    set height(value) { this._height = value; writes.push(['height', value]); },
    getContext: () => ({
      setTransform() {},
      measureText() { return { width: 20 }; },
    }),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 400 }),
  };
  const panel = {
    parentElement: {
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 400 }),
    },
    closest: () => null,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 400 }),
    style: {},
  };
  const A = {
    QUERY: new URLSearchParams(''),
    Core,
    services: { register() {} },
    els: {
      markerCanvas: canvas,
      panel,
      longHoldCountdown: { checked: false },
      showNumbers: { checked: false },
    },
    state: { notes: [], padRects: [], padEls: [], _parsed: {} },
    numCfg: { corner: true, scale: 1 },
    markerCfg: { design: null },
    renderRatio: () => 2,
    requestPaint() {},
  };
  const window = {
    JubeatApp: A,
    JubeatRuntime: { ...Runtime, Semaphore: class {} },
  };
  const animationFrames = [];
  vm.runInNewContext(source, {
    window,
    console,
    location: { search: '' },
    URLSearchParams,
    performance: { now: () => 0 },
    requestAnimationFrame: (callback) => { animationFrames.push(callback); return animationFrames.length; },
    cancelAnimationFrame() {},
  });

  A.layoutCanvas();
  assert.deepEqual(writes, [['width', 800], ['height', 800]]);
  A.layoutCanvas();
  assert.equal(writes.length, 2);
  assert.equal(typeof A.refreshCanvas, 'function');
});
