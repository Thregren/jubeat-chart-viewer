import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../jubeat_viewer/player/static/app-library.js', import.meta.url), 'utf8');
function library() {
  const els = Object.fromEntries(['search', 'versionFilter', 'holdFilter', 'levelFilter', 'sortSelect', 'difficultyFilter', 'sortDirection'].map(key => [key, {value: ''}]));
  const songs = Array.from({length: 10}, (_, i) => ({id: String(i + 1), title: `Song ${i + 1}`, version: 'v1', charts: [{level: String(i + 1)}]}));
  songs.push({id: 'decimal', title: 'Decimal', version: 'v2', hold: true, charts: [{level: '3'}, {level: '10.7', holds: 1}]}, {id: 'unknown', title: 'Unknown', charts: [{level: '?'}]}, {id: 'empty', title: 'Empty', charts: []});
  const context = {els, state: {songs}, normalizeSearch: s => s.toLowerCase(), hasHold: s => !!s.hold, songMeta: s => ({searchFields: [s.title.toLowerCase()], searchNorm: [s.title.toLowerCase()]}), sortSongs: list => list};
  vm.createContext(context);
  const start = source.indexOf('  let filterCache =');
  const functionStart = source.indexOf('  function visibleSongs()');
  const end = source.indexOf('\n  }', functionStart) + 4;
  vm.runInContext(source.slice(start, end), context);
  return {els, ids: () => Array.from(context.visibleSongs(), s => s.id)};
}
test('levels 1–10 include every difficulty and decimal sublevels; changing level invalidates cache', () => {
  const {els, ids} = library();
  assert.equal(ids().length, 13);
  for (let level = 1; level <= 10; level++) {
    els.levelFilter.value = String(level);
    assert.deepEqual(ids(), [String(level), ...([3, 10].includes(level) ? ['decimal'] : [])]);
  }
  els.levelFilter.value = '';
  assert.equal(ids().length, 13);
});
test('level combines with version, hold and search filters', () => {
  const {els, ids} = library();
  els.levelFilter.value = '10';
  els.versionFilter.value = 'v2';
  els.holdFilter.value = 'hold';
  els.search.value = 'DECIMAL';
  assert.deepEqual(ids(), ['decimal']);
  els.holdFilter.value = 'nohold';
  assert.deepEqual(ids(), []);
  els.holdFilter.value = '';
  els.versionFilter.value = 'v1';
  assert.deepEqual(ids(), []);
});

test('difficulty and hold must match the same chart as the selected level', () => {
  const {els, ids} = library();
  els.levelFilter.value = '3'; els.holdFilter.value = 'hold';
  assert.deepEqual(ids(), []);
});
function sorter() {
  const els = {difficultyFilter:{value:''},levelFilter:{value:''},holdFilter:{value:''},sortDirection:{value:'asc'}};
  const context = {els, versionRank: v => ({old:0,new:1})[v]};
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('  function matchesChart('), source.indexOf('  function visibleSongs('))
    + source.slice(source.indexOf('  const titleCollator'), source.indexOf('  // Only the bounded')),context);
  return {els, sort: (songs, key) => Array.from(context.sortSongs(songs.slice(),key), s=>s.id)};
}
test('both sort directions keep missing values last and equal values in title order', () => {
  const {els,sort} = sorter();
  const songs = [{id:'missing',title:'A',charts:[]},{id:'low',title:'B',charts:[{code:'EXT',level:'9',notes:100}]},
    {id:'high-b',title:'D',charts:[{code:'EXT',level:'10.7',notes:200}]},{id:'high-a',title:'C',charts:[{code:'EXT',level:'10.7',notes:200}]}];
  assert.deepEqual(sort(songs,'level'),['low','high-a','high-b','missing']);
  els.sortDirection.value='desc';
  assert.deepEqual(sort(songs,'level'),['high-a','high-b','low','missing']);
  assert.deepEqual(sort(songs,'notes'),['high-a','high-b','low','missing']);
  assert.deepEqual(sort(songs,'title'),['high-b','high-a','low','missing']);
});

test('10 includes all decimal sublevels; 10.1–10.9 match only the selected decimal', () => {
  const {els, ids} = library();
  for (let tenth = 1; tenth <= 9; tenth++) {
    els.levelFilter.value = `10.${tenth}`;
    assert.deepEqual(ids(), tenth === 7 ? ['decimal'] : []);
  }
  els.levelFilter.value = '10';
  assert.deepEqual(ids(), ['10', 'decimal']);
});
