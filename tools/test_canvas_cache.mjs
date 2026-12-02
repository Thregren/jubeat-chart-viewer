import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const {CanvasCache} = createRequire(import.meta.url)('../jubeat_viewer/player/static/runtime.js');
const canvas = (width = 10, height = 10) => ({width, height});

test('canvas cache bounds decoded pixels and releases the least recently used backing store', () => {
  const cache = new CanvasCache(3, 800), a = canvas(), b = canvas(), c = canvas();
  cache.set('a', a); cache.set('b', b);
  assert.equal(cache.get('a'), a);
  cache.set('c', c);
  assert.equal(cache.get('b'), undefined);
  assert.equal(b.width * b.height, 0);
  assert.equal(a.width * a.height, 100, 'LRU access must not release the canvas');
  assert.equal(cache.bytes, 800);
  cache.clear();
  assert.equal(cache.bytes, 0); assert.equal(cache.size, 0);
  assert.equal(a.width * a.height + c.width * c.height, 0);
});

test('adding glyph layers recounts bytes without destroying the set being extended', () => {
  const cache = new CanvasCache(4, 1200, layers => Object.values(layers));
  const a = {solid:canvas()}, b = {solid:canvas()};
  cache.set('a', a); cache.set('b', b);
  a.glow = canvas(); cache.set('a', a);
  assert.equal(cache.bytes, 1200);
  a.outer = canvas(); cache.set('a', a);
  assert.equal(cache.get('b'), undefined); assert.equal(b.solid.width, 0);
  assert.equal(a.solid.width, 10); assert.equal(cache.bytes, 1200);
  a.extra = canvas();
  assert.equal(cache.set('a', a), false, 'oversize sets use direct rendering instead');
  assert.equal(cache.bytes, 0); assert.equal(cache.size, 0);
  for (const layer of Object.values(a)) assert.equal(layer.width * layer.height, 0);
});

test('count limit and replacement also release canvases', () => {
  const cache = new CanvasCache(1, 100000), a = canvas(), b = canvas(), c = canvas();
  cache.set('a', a); cache.set('b', b);
  assert.equal(a.width, 0);
  cache.set('b', c); assert.equal(b.width, 0);
  cache.delete('b'); cache.delete('missing'); cache.clear();
  assert.equal(c.width, 0); assert.equal(cache.bytes, 0);
});
