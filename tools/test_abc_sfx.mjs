import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const core = require('../jubeat_viewer/player/static/core.js');
function classify(beats) {
  const notes = beats.map(beat => ({beat, t: beat / 2}));
  core.numberNotes(notes, () => 120);
  return notes.map(note => note.hitSoundVoice).join('');
}

test('ABC uses consecutive chart beats and counts each chord once', () => {
  assert.equal(classify([0, .5, 1, 1.5]), 'AAAA');
  assert.equal(classify([.25, .5, .75, 1]), 'BCBC');
  assert.equal(classify([0, .5, .75, 1, 1.5]), 'ABCBA');
  assert.equal(classify([0, 0, .25, .5, .5, .75]), 'BBCBBC');
  assert.equal(classify([0, .125, .25, 1, 1.25]), 'BCBBC');
  assert.equal(classify([3.75, 4, 4.25]), 'BCB');
  assert.equal(classify([0, 1/3, 2/3]), 'AAA');
});

test('BPM changes, hold heads and cached renumbering preserve ABC parity', () => {
  const chart = {time: [{beat:[0,0,1], bpm:120}, {beat:[1,0,1], bpm:180}],
    note:[{beat:[0,3,4], index:0, endbeat:[3,0,1], endindex:1},
          {beat:[1,0,1], index:1}, {beat:[1,1,4], index:2}]};
  const parse = core.cachedChartParser();
  parse(chart);
  const parsed = parse(chart, {max: 2});
  assert.equal(parsed.notes.map(note => note.hitSoundVoice).join(''), 'BCB');
});
