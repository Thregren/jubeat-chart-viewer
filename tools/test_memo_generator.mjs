import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { create, playbackNumbers, rhythmPositions, formatMeasure } = require('../jubeat_viewer/player/static/memo-generator.js');
const chartAt = (note, time = [{ beat: 0, bpm: 120 }]) => ({ time, note });

test('Elemental Creation EXT bars 13–14 without exact events', () => {
  const hits = [
    [0,12], [23,6], [23,14], [48,1], [72,9], [96,7], [120,13], [131,15],
    [144,2], [156,5], [168,11], [180,0],
    [192,3], [216,14], [240,10], [264,6], [287,1], [312,12],
    [336,15], [348,8], [360,7], [372,0],
  ];
  const chart = chartAt(hits.map(([tick, index]) => ({ beat: [48, tick, 48], index })),
    [{ beat: 0, bpm: 212 }]);
  chart.meta = { source_format: 'eve' };
  const bars = create(chart).measures.slice(12);
  assert.deepEqual(bars.map(bar => formatMeasure(bar).split('\n')), [
    ['⑪③⑧口  |①－②－|', '口⑨②⑤  |③－④－|', '口④口⑩  |⑤－⑥⑦|', '①⑥②⑦  |⑧⑨⑩⑪|'],
    ['⑩⑤口①  |①－②－|', '口口④⑨  |③－④－|', '⑧口③口  |⑤－⑥－|', '⑥口②⑦  |⑦⑧⑨⑩|'],
  ]);
});

test('MC boundary correction preserves playback times and close attacks', () => {
  const chart = chartAt([191, 239, 241].map(tick => ({ beat: [0, tick, 48], index: 1 })));
  chart.meta = { creator: 'jubeat' };
  const groups = create(chart).measures[1].groups;
  assert.deepEqual(groups.map(g => g.beat), [4, 239 / 48, 241 / 48]);
  assert.equal(groups[0].chartSeconds, 191 / 96);
});

test('chooses grids per beat and splits the 4×4 diagram when a pad repeats', () => {
  const chart = chartAt([
    { beat: [0, 1, 4], index: 1 },
    { beat: [0, 1, 4], index: 2 },
    { beat: [1, 1, 6], index: 1 },
    { beat: [2, 1, 8], index: 3 },
    { beat: [3, 1, 4], index: 4 },
  ]);
  const [measure] = create(chart).measures;
  assert.deepEqual(measure.rhythm.map(row => row.division), [4, 6, 8, 4]);
  assert.deepEqual(measure.groups.map(g => g.actions.map(a => a.index)), [[1, 2], [1], [3], [4]]);
  assert.equal(measure.frames.length, 2);
  assert.deepEqual(measure.frames[0].slice(0, 4), [null, '①', '①', null]);
  assert.equal(measure.frames[1][1], '②');
  assert.match(formatMeasure(measure), /\|－①－－\|/);
});

test('retains a truncated last beat and restarts the next section at its own barline', () => {
  const chart = chartAt([{ beat: 3, index: 0 }, { beat: 3.25, index: 1 }, { beat: 3.5, index: 2 }]);
  const result = create(chart, { measureBeats: [0, 3.5, 7] });
  const [first, second] = result.measures;
  assert.equal(first.length, 3.5);
  assert.deepEqual(first.rhythm.at(-1).slots, ['①', '②']);
  assert.equal(first.rhythm.at(-1).division, 4);
  assert.match(formatMeasure(first), /\|①②\|  \(0\.5 拍\)/);
  assert.equal(second.start, 3.5);
  assert.equal(second.rhythm[0].slots[0], '①');
});

test('keeps holds linked across measures and groups a release with a simultaneous tap', () => {
  const chart = chartAt([
    { beat: 1, index: 5, endbeat: 5, endindex: 1 },
    { beat: 5, index: 3 },
  ], [{ beat: 0, bpm: 120 }, { beat: 2, bpm: 240 }]);
  const [first, second] = create(chart).measures;
  assert.equal(second.startSeconds, 1.5);
  const [start] = first.groups[0].actions;
  const release = second.groups[0].actions.find(a => a.kind === 'hold-end');
  assert.equal(start.tailTip, 1);
  assert.equal(release.index, 5);
  assert.equal(release.holdId, start.holdId);
  assert.equal(release.chartSeconds, 1.75);
  assert.equal(second.groups[0].actions.length, 2);
  assert.match(formatMeasure(second), /长押结束/);
});

test('playback numbers continue past nine and restart only at the barline', () => {
  const chart = chartAt([
    ...Array.from({ length: 12 }, (_, i) => ({ beat: i / 4, index: i % 3 })),
    { beat: 3, index: 5, endbeat: 4.25 },
    { beat: 4, index: 0 },
    { beat: 4.25, index: 7 },
  ]);
  const { parseNotes } = require('../jubeat_viewer/player/static/core.js');
  const { notes } = parseNotes(chart, { max: 9 });
  const numbers = playbackNumbers(create(chart), notes);
  assert.deepEqual(notes.slice(8).map(note => numbers.get(note).start), [9, 10, 11, 12, 13, 1, 2]);
  assert.deepEqual(numbers.get(notes[12]), { start: 13, end: 2 });
  assert.equal(notes[9].seq, 1);
});

test('matches rounded arcade times by pad and action and rejects unrelated events', () => {
  const chart = chartAt([{ beat: 0, index: 0 }, { beat: 3.25, index: 2 }]);
  const events = {
    tick_hz: 300,
    events: [
      { tick: 0, command: 'TEMPO', value: 500000 },
      { tick: 0, command: 'PLAY', value: 0 },
      { tick: 487, command: 'PLAY', value: 2 },
    ],
  };
  const { parseNotes } = require('../jubeat_viewer/player/static/core.js');
  const { notes } = parseNotes(chart);
  const memo = create(chart, { events });
  assert.equal(playbackNumbers(memo, notes, 2 / events.tick_hz).get(notes[1]).start, 2);
  assert.equal(playbackNumbers(memo, notes.slice(0, 1)), null);
  assert.equal(playbackNumbers(memo, [notes[0], { ...notes[1], index: 3 }], 2 / events.tick_hz), null);
});

test('arcade tempo matching prefers the first nearby segment and falls back beyond the metadata', () => {
  const chart = chartAt([], [{ beat: 0, bpm: 120 }, { beat: 1 / 16, bpm: 60 }, { beat: 1, bpm: 90 }]);
  const events = { tick_hz: 64, events: [
    { tick: 64, command: 'PLAY', value: 1 },
    { tick: 3, command: 'TEMPO', value: 250000 },
    { tick: 2, command: 'TEMPO', value: 250000 },
    { tick: 192, command: 'TEMPO', value: 250000 },
    { tick: 208, command: 'PLAY', value: 2 },
  ] };
  const groups = create(chart, { events }).measures.flatMap(measure => measure.groups);
  assert.deepEqual(groups.map(group => group.beat), [1.015625, 4.015625]);
});

test('preserves exact times when an estimated grid cannot fit distinct strikes', () => {
  const chart = chartAt([{ beat: 0.26, index: 2 }, { beat: 0.2601, index: 2 }]);
  chart.meta = { rhythm_grid: { version: 1, origin_chart_seconds: 0, status: 'estimated' } };
  const [measure] = create(chart).measures;
  assert.equal(measure.rhythm[0].division, null);
  assert.equal(measure.frames.length, 2);
  assert.equal(measure.groups[0].chartSeconds, 0.13);
  assert.equal(measure.rhythm[0].offsets.length, 2);
  assert.match(formatMeasure(measure), /\|－①②－－\|/);
});

test('uses original arcade barlines, exact strike ticks and the encoded hold tip', () => {
  const chart = chartAt([]);
  const events = { tick_hz: 300, events: [
    { tick: 0, command: 'TEMPO', value: 500000 },
    { tick: 0, command: 'MEASURE' },
    { tick: 450, command: 'MEASURE' },
    { tick: 449, command: 'PLAY', value: 4 },
    { tick: 450, command: 'LONG', value: 5 + 64 + 75 * 256 },
    { tick: 1050, command: 'MEASURE' },
  ] };
  const result = create(chart, { events });
  const [intro, measure] = result.measures;
  assert.equal(result.barlineSource, 'arcade');
  assert.equal(intro.length, 3);
  assert.equal(measure.startSeconds, 449 / 300);
  assert.equal(measure.groups[0].chartSeconds, 449 / 300);
  assert.equal(measure.groups[1].actions[0].tailTip, 1);
  assert.equal(measure.groups[2].actions[0].kind, 'hold-end');
  assert.equal(measure.rhythm[0].division, null);
});

test('rebuilds an off-grid section from arcade events even with missing or incorrect BPM', () => {
  const measures = [0, 533, 1066, 1600, 2133, 2666];
  const strikes = [0, 33, 67, 100, 133, 167, 200, 233, 267, 300, 333, 367, 400, 433, 467, 500,
    ...[0, 1.5, 1.75, 2, 3.5, 3.75, 4, 5.5, 6, 7.75, 8, 9.5,
    10, 11.75, 12, 13.5, 14.5, 15].map(beat => 533 + beat * 96), 2133];
  const events = { tick_hz: 300, source_format: 'eve', events: [
    ...Array.from({ length: 21 }, (_, i) => ({ tick: Math.floor(i * 400 / 3), command: 'HAKU' })),
    ...measures.map(tick => ({ tick, command: 'MEASURE' })),
    ...strikes.map((tick, i) => ({ tick, command: 'PLAY', value: i % 16 })),
  ] };
  const memo = create(chartAt([]), { events });
  assert.deepEqual(memo, create(chartAt([], [{ beat: 0, bpm: 0 }]), {
    events: { ...events, events: [...events.events, { tick: 0, command: 'TEMPO', value: 100000 }] },
  }));
  assert.deepEqual(memo.measures.map(measure => measure.length), [4, 4, 4, 4, 4, 1, 4]);
  assert.equal(memo.measures[5].groups.length, 0);
  const notes = strikes.map((tick, i) => ({ index: i % 16, t: tick / 300 }));
  assert.ok(playbackNumbers(memo, notes));
});

test('uses the smallest exact grid for sparse quarter, eighth and triplet rows', () => {
  const [measure] = create(chartAt([
    { beat: 0, index: 0 },
    { beat: 1.5, index: 1 },
    { beat: [2, 2, 3], index: 2 },
  ])).measures;
  assert.deepEqual(measure.rhythm.map(row => row.slots), [
    ['①'], [null, '②'], [null, null, '③'], [null],
  ]);
  assert.deepEqual(measure.rhythm.map(row => rhythmPositions(row).flat().join('')), [
    '①－－－', '－－②－', '－－③', '－－－－',
  ]);
});

test('shows consecutive triplets without an artificial rest between beats', () => {
  const [measure] = create(chartAt([
    ...Array.from({ length: 6 }, (_, index) => ({ beat: [Math.floor(index / 3), index % 3, 3], index })),
    ...Array.from({ length: 6 }, (_, index) => ({ beat: [2, index, 6], index: index + 6 })),
    { beat: 3, index: 12 },
    { beat: [3, 2, 3], index: 13 },
  ])).measures;
  assert.deepEqual(measure.rhythm.map(row => rhythmPositions(row).flat().join('')), [
    '①②③', '④⑤⑥', '⑦⑧⑨⑩⑪⑫', '⑬－⑭',
  ]);
  assert.match(formatMeasure(measure), /\|①②③\|[^\n]*\n[^\n]*\|④⑤⑥\|/);
});

test('shows one dash per empty display position and keeps all dense hits in order', () => {
  const [measure] = create(chartAt([
    { beat: 0, index: 0 },
    { beat: 1 / 32, index: 1 },
    { beat: 1 / 2, index: 2 },
    { beat: 31 / 32, index: 3 },
  ])).measures;
  assert.equal(measure.rhythm[0].division, 32);
  assert.deepEqual(rhythmPositions(measure.rhythm[0]), [['①', '②'], ['－'], ['③'], ['④']]);
  assert.match(formatMeasure(measure), /\|①②－③④\|/);
  assert.doesNotMatch(formatMeasure(measure), /×/);
});

test('keeps multi-character labels intact in a shared rhythm position', () => {
  const note = Array.from({ length: 24 }, (_, index) => ({ beat: index / 32, index: index % 16 }));
  const [measure] = create(chartAt(note)).measures;
  assert.deepEqual(rhythmPositions(measure.rhythm[0])[2], [
    '⑰', '⑱', '⑲', '⑳', '[21]', '[22]', '[23]', '[24]',
  ]);
  assert.match(formatMeasure(measure), /⑰⑱⑲⑳\[21\]\[22\]\[23\]\[24\]－\|/);
});

const estimatedVideo = note => ({
  ...chartAt(note),
  meta: {
    source_format: 'video_transcription',
    rhythm_grid: { version: 1, origin_chart_seconds: 0, status: 'estimated' },
  },
});

test('fits an estimated video rhythm to the common grid without modifying its order or times', () => {
  const beats = [0.025, 0.235, 0.522, 0.727];
  const chart = estimatedVideo(beats.map((beat, index) => ({ beat, index })));
  chart.note.push({ beat: beats[1], index: 7 });
  const [measure] = create(chart).measures;
  assert.deepEqual(measure.rhythm[0].slots, ['①', '②', '③', '④']);
  assert.deepEqual(measure.groups.map(g => g.chartSeconds), beats.map(beat => beat / 2));
  assert.deepEqual(measure.groups.map(g => g.actions.map(a => a.index)), [[0], [1, 7], [2], [3]]);
  assert.notEqual(create(chartAt(chart.note)).measures[0].rhythm[0].division, 4);
});

test('retains true dense subdivisions and distinct unquantized hits in estimated video', () => {
  const [measure] = create(estimatedVideo([
    { beat: 0, index: 1 },
    { beat: 1 / 32, index: 1 },
    { beat: 1.26, index: 2 },
    { beat: 1.261, index: 2 },
  ])).measures;
  assert.equal(measure.rhythm[0].division, 32);
  assert.deepEqual(measure.rhythm[0].slots.slice(0, 2), ['①', '②']);
  assert.equal(measure.rhythm[1].division, null);
  assert.deepEqual(measure.rhythm[1].offsets.map(o => o.label), ['③', '④']);
});
