import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

// Exercise the actual iterator used by both hold arrows and marker rendering.
const source = fs.readFileSync(new URL('../jubeat_viewer/player/static/app-marker.js', import.meta.url), 'utf8');
const coreSource = fs.readFileSync(new URL('../jubeat_viewer/player/static/core.js', import.meta.url), 'utf8');
const start = source.indexOf('  function* notesInWindow(');
const end = source.indexOf('  // ================= 长押', start);
const state = {notes: []};
const context = vm.createContext({state});
// notesInWindow 的二分来自 core.js（JubeatCore.firstAtOrAfter）：把它按同样的方式挂进沙箱，
// 这样测的仍然是「页面里真正跑的那份实现」，而不是测试里再抄一遍的替身。
vm.runInContext(coreSource, context);
vm.runInContext('globalThis.Core = globalThis.JubeatCore;', context);
vm.runInContext(source.slice(start, end) + '\nglobalThis.windowNotes = notesInWindow; globalThis.markerWindow = markerNotesInWindow; globalThis.holdWindow = holdsInWindow;', context);
const windowNotes = (lo, hi) => Array.from(context.windowNotes(lo, hi));

test('marker window includes both endpoints and every simultaneous note', () => {
  state.notes = [{t: 0}, {t: 1}, {t: 1}, {t: 2}, {t: 3}];
  assert.deepEqual(windowNotes(1, 2), state.notes.slice(1, 4));
  assert.deepEqual(windowNotes(4, 5), []);
  assert.deepEqual(windowNotes(2, 1), []);
  state.notes = [];
  assert.deepEqual(windowNotes(0, 10), []);
});

test('long hold search windows never truncate upcoming markers at 401 notes', () => {
  state.notes = Array.from({length: 1200}, (_, i) => ({t: i / 100}));
  assert.deepEqual(windowNotes(0, 11.99), state.notes);
  assert.deepEqual(windowNotes(9, 11.99), state.notes.slice(900));
});


test('marker window retains historical holds, releases and equal-time ordering', () => {
  state.notes = [
    {t: 0, kind: 'hold', endT: 10}, {t: 1, kind: 'tap'},
    {t: 2, kind: 'hold', endT: 10}, {t: 9, kind: 'hold', endT: 10},
    {t: 9, kind: 'tap'}, {t: 10, kind: 'tap'},
  ];
  assert.deepEqual(Array.from(context.markerWindow(9, 10, 10)),
    [state.notes[0], state.notes[2], ...state.notes.slice(3)]);
  // Selecting another chart must invalidate the hold index.
  state.notes = [{t: 0, kind: 'hold', endT: 10}, {t: 10, kind: 'tap'}];
  assert.deepEqual(Array.from(context.markerWindow(9, 10, 10)), state.notes);
});

test('hold windows skip blocks of expired holds and preserve inclusive boundaries', () => {
  let reads = 0;
  state.notes = Array.from({length: 1000}, (_, t) => ({
    t, kind: 'hold', get endT() { reads++; return t === 3 ? 999 : t + 1; },
  }));
  const expected = [state.notes[3], state.notes[998], state.notes[999]];
  assert.deepEqual(Array.from(context.holdWindow(0, 999, 999)), expected);
  reads = 0;
  assert.deepEqual(Array.from(context.holdWindow(0, 999, 999)), expected);
  assert.ok(reads <= 64, `read ${reads} hold endpoints after indexing`);
  assert.deepEqual(Array.from(context.holdWindow(4, 998, 999)), [state.notes[998]]);
});
