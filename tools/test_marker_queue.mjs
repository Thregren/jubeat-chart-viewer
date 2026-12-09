import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {gzipSync} from 'node:zlib';
import {createRequire} from 'node:module';
const Runtime = createRequire(import.meta.url)('../jubeat_viewer/player/static/runtime.js');
const Core = createRequire(import.meta.url)('../jubeat_viewer/player/static/core.js');
const source = fs.readFileSync(new URL('../jubeat_viewer/player/static/app-marker.js', import.meta.url), 'utf8');

test('rapid Marker changes discard skipped queue entries and can reload the same design', async () => {
  const requested = [], timers = new Map(); let timerId = 0;
  const setTimer = fn => { timers.set(++timerId, fn); return timerId; };
  const designs = ['a', 'b'].map(id => ({id, dir:id, prefix:id, ma:8, h:{}}));
  const A = {QUERY:new URLSearchParams(''),Core,services:{register(){}}, els:{markerSelect:{},markerHint:{}}, state:{},
    markerCfg:{designs,design:null,images:new Map()}, PATHS:{markersBase:'markers/'},
    encPath:String, STORAGE:{marker:'marker'},store(){},requestPaint(){}};
  const window = {JubeatApp:A, JubeatRuntime:{...Runtime,
    readBytes:async()=>new ArrayBuffer(24),pngSize:()=>({width:2,height:2})},
    setTimeout:setTimer, createImageBitmap:async()=>({width:2,height:2,close(){}})};
  vm.runInNewContext(source, {window,EventTarget,Event,AbortController,Blob,
    setTimeout:setTimer,clearTimeout:id=>timers.delete(id),
    fetch:async url=>{requested.push(url);return {ok:true};}});
  A.selectMarker('a');
  A.selectMarker('b');
  assert.equal(A.firstMarkerPending(), true);
  await new Promise(setImmediate);
  assert.equal(A.firstMarkerPending(), false);
  assert.equal(A.markerCfg.design.id,'b');
  assert.equal(requested.filter(url=>url.startsWith('markers/a/')).length,0);
  assert.equal([...A.markerCfg.images.keys()].filter(url=>url.startsWith('markers/a/')).length,0,
    'cancelled images must not poison the reusable cache');
  A.selectMarker('a');
  await new Promise(setImmediate);
  assert.equal(A.markerCfg.design.id,'a');
  assert.equal(requested.filter(url=>url.startsWith('markers/a/')).length,8);
  for(let i=0;i<8;i++)assert(A.markerPrimitives.ready(A.markerPrimitives.frameImage(A.markerPrimitives.frameUrl(designs[0],'MA',i))));
});

const turn = () => new Promise(setImmediate);

test('abandoned in-flight Marker requests release download slots while the visible design stays ready', async () => {
  const pending = new Map(), requested = [], aborted = [], timers = new Map(); let timerId = 0;
  const setTimer = (fn, ms) => { timers.set(++timerId, {fn, ms}); return timerId; };
  const designs = ['visible', 'slow', 'latest'].map(id => ({id, dir:id, prefix:id, ma:8, h:{}}));
  const A = {QUERY:new URLSearchParams(),Core,services:{register(){}},els:{markerSelect:{}},state:{},
    markerCfg:{designs,design:null,images:new Map()},PATHS:{markersBase:'markers/'},
    encPath:String,STORAGE:{marker:'marker'},store(){},requestPaint(){}};
  const window = {JubeatApp:A,JubeatRuntime:{...Runtime,
    readBytes:async()=>new ArrayBuffer(24),pngSize:()=>({width:2,height:2})},setTimeout:setTimer,
    createImageBitmap:async()=>({width:2,height:2,close(){}})};
  vm.runInNewContext(source,{window,EventTarget,Event,AbortController,Blob,
    setTimeout:setTimer,clearTimeout:id=>timers.delete(id),
    fetch:(url,{signal})=>{
      requested.push(url);
      if(!url.startsWith('markers/slow/'))return Promise.resolve({ok:true});
      return new Promise((resolve,reject)=>{
        pending.set(url,resolve);
        signal.addEventListener('abort',()=>{aborted.push(url);reject(signal.reason);},{once:true});
      });
    }});
  A.selectMarker('visible');await turn();
  const visibleFrames=[...A.markerCfg.images.values()];
  A.selectMarker('slow');await turn();
  assert.equal(A.firstMarkerPending(), false, 'the current design can keep playing');
  assert.equal(pending.size,6,'all download slots are occupied by the slow selection');
  assert.equal(A.markerCfg.design.id,'visible');
  A.selectMarker('latest');await turn();
  assert.equal(aborted.length,6);
  assert.equal(A.markerCfg.design.id,'latest','new downloads must proceed without the 20s timeout');
  assert.equal(requested.filter(url=>url.startsWith('markers/slow/')).length,6,'queued abandoned frames never start');
  for(const frame of visibleFrames)assert(A.markerPrimitives.ready(frame));
  assert.equal([...A.markerCfg.images.keys()].some(url=>url.startsWith('markers/slow/')),false);
  assert.equal([...timers.values()].some(timer=>[400,1200,3000,12000,45000].includes(timer.ms)),false,
    'cancelled gates and requests must not leave retry/deadline timers');
  A.selectMarker('slow');await turn();
  for(const resolve of pending.values())resolve({ok:true});
  await turn();
  for(const resolve of pending.values())resolve({ok:true});
  await turn();
  assert.equal(A.markerCfg.design.id,'slow','cancelled selections can be retried');
});

test('raw Marker preloading stops at the hit frame and preserves the full judgement channel', async () => {
  for(const [id, ma, timing, expectedMA] of [
    ['official',24,null,16],
    ['tm1001',94,{approach_ms:516.6615,ma_hit_frame:30,burst_ms:533.328},31],
  ]) {
    const requested=[];
    const design={id,dir:id,prefix:id,ma,timing,h:{4:16}};
    const A={QUERY:new URLSearchParams(),Core,services:{register(){}},els:{markerSelect:{}},state:{},
      markerCfg:{designs:[design],design:null,images:new Map()},PATHS:{markersBase:'markers/'},
      encPath:String,STORAGE:{marker:'marker'},store(){},requestPaint(){}};
    vm.runInNewContext(source,{window:{JubeatApp:A,JubeatRuntime:{...Runtime,
      readBytes:async()=>new ArrayBuffer(24),pngSize:()=>({width:2,height:2})},setTimeout:()=>0,
      createImageBitmap:async()=>({width:2,height:2,close(){}})},EventTarget,Event,AbortController,Blob,
      setTimeout:()=>0,clearTimeout(){},fetch:async url=>{requested.push(url);return {ok:true};}});
    A.selectMarker(id);await turn();
    assert.equal(requested.filter(url=>url.includes('_MA')).length,expectedMA);
    assert.equal(requested.filter(url=>url.includes('_H4')).length,16);
    assert.equal(A.markerCfg.design,design);
  }
});

test('inactive designs stay within the decoded budget without evicting the current design', async () => {
  const mip = 1024 * 1024;
  const requested = [];
  let closed = 0;
  const designs = ['a', 'b', 'c'].map(id => ({id, dir:id, prefix:id, ma:4, h:{}}));
  const images = new Map();
  const A = {QUERY:new URLSearchParams(),Core,services:{register(){}},els:{markerSelect:{}},
    state:{},markerCfg:{designs,design:null,images},PATHS:{markersBase:'markers/'},
    encPath:String,STORAGE:{marker:'marker'},store(){},requestPaint(){}};
  const window = {JubeatApp:A,JubeatRuntime:{...Runtime,
    readBytes:async()=>new ArrayBuffer(24),pngSize:()=>({width:512,height:512})},
    setTimeout:()=>0,createImageBitmap:async()=>({width:512,height:512,close(){closed++;}})};
  vm.runInNewContext(source,{window,EventTarget,Event,AbortController,Blob,setTimeout:()=>0,clearTimeout(){},
    fetch:async url=>{requested.push(url);return {ok:true};}});
  const bytes = () => [...images.values()].reduce((sum,img)=>sum+img._ownedBytes,0);
  for (const design of designs) {
    A.selectMarker(design.id);
    await turn();
    assert.equal(A.markerCfg.design,design);
    for (let i=0;i<4;i++) {
      const url=A.markerPrimitives.frameUrl(design,'MA',i);
      assert(A.markerPrimitives.ready(images.get(url)));
    }
  }
  assert.equal(bytes(),8*mip);
  assert.equal(closed,4);
  A.selectMarker('');
  assert.equal(bytes(),4*mip);
  assert.equal(closed,8);
  A.selectMarker('a');
  await turn();
  assert.equal(requested.filter(url=>url.startsWith('markers/a/')).length,8);
  assert.equal(A.markerCfg.design,designs[0]);
});

const atlasPath = 'markers/atlas/sheet.png';
function atlasFixture({
  createImageBitmap, Image, URL, DecompressionStream, ImageData, recording = false,
  readBytes = async () => new ArrayBuffer(24), pngSize = () => ({width:6,height:2}),
} = {}) {
  const requests = [], timers = new Map(), services = new Map();
  const frames = [[0,0,2,2,1], [2,0,2,2,1], [4,0,2,2,1]];
  const design = {id:'atlas',dir:'atlas',prefix:'atlas',name:'Atlas',ma:frames.length,h:{},
    atlases:{MA:{file:'atlas/sheet.png',width:6,height:2,rects:frames}}};
  let timerId = 0, canvasCrops = 0;
  const setTimer = (fn, ms) => { timers.set(++timerId, {fn, ms}); return timerId; };
  const A = {QUERY:new URLSearchParams(recording ? 'rec=1' : ''),Core,services:{register(key,value){services.set(key,value);}},
    els:{markerSelect:{replaceChildren(){},appendChild(){}},markerHint:{}},state:{},
    markerCfg:{designs:[],design:null,images:new Map(),window:{}},PATHS:{markers:'manifest.json',markersBase:'markers/'},
    encPath:String,STORAGE:{marker:'marker'},store(){},requestPaint(){},el:()=>({}),DEFAULT_MARKER_DESIGN:'atlas'};
  const window = {JubeatApp:A,JubeatRuntime:{...Runtime,readJSON:async()=>({designs:[design]}),
    readBytes,pngSize},createImageBitmap,DecompressionStream,setTimeout:setTimer};
  const document = {createElement:()=>({getContext:()=>({drawImage(){canvasCrops++;}})})};
  vm.runInNewContext(source,{window,document,EventTarget,Event,AbortController,Blob,Image,URL,DecompressionStream,ImageData,Response,
    setTimeout:setTimer,clearTimeout:id=>timers.delete(id),
    fetch:async url=>{requests.push(url);return {ok:true,url};}});
  return {A,design,requests,timers,release:()=>services.get('markerResources').dispose(),canvasCrops:()=>canvasCrops};
}

test('releasing an atlas during a crop closes the bitmap and skips remaining crops', async () => {
  const closed = [];
  let resolveCrop, cropCalls = 0;
  const h = atlasFixture({
    recording: true,
    createImageBitmap: (_input, ...rect) => {
      if (rect.length < 4) return Promise.resolve({width:6,height:2,close(){closed.push('sheet');}});
      cropCalls++;
      return new Promise(resolve => { resolveCrop = resolve; });
    },
  });
  await h.A.loadMarkers();
  await turn();
  const pending = h.A.markerCfg.images.get(atlasPath).decode();
  assert.equal(cropCalls,1);
  h.release();
  resolveCrop({close(){closed.push('crop');}});
  await pending;
  assert.equal(cropCalls,1);
  assert.deepEqual(closed,['sheet','crop']);
  assert.equal(h.A.markerCfg.images.size,0);
  assert.equal([...h.timers.values()].some(timer=>timer.ms===400),false);
});

test('an atlas releases its sheet after cropping and keeps its frames ready for playback', async () => {
  const closed = [];
  let sequence = 0;
  const h = atlasFixture({
    recording: true,
    async createImageBitmap(_input, ...rect) {
      const cropped = rect.length >= 4;
      const name = cropped ? `frame-${sequence++}` : 'sheet';
      return { name, width: cropped ? 2 : 6, height: 2, close() { closed.push(name); } };
    },
  });
  const {A,design} = h;
  await A.loadMarkers();
  await A.markerCfg.images.get(atlasPath).decode();
  assert.deepEqual(closed, ['sheet']);
  assert.equal(A.markerCfg.images.get(atlasPath)._ownedBytes, 48);
  A.selectMarker('atlas');
  assert.equal(A.markerCfg.design, design);
  for (let i = 0; i < 3; i++) {
    const frame = A.markerPrimitives.frameImage(A.markerPrimitives.frameUrl(design, 'MA', i));
    assert(A.markerPrimitives.ready(frame));
    assert.equal(frame._source.name, `frame-${i}`);
  }
  h.release();
  assert.deepEqual(closed, ['sheet','frame-0','frame-1','frame-2']);
});

test('playback decodes a compact atlas once and uses source rectangles', async () => {
  let calls = 0, closed = 0;
  const sheet = {width:6,height:2,close(){closed++;}};
  const h = atlasFixture({async createImageBitmap(_input, ...rect) {
    assert(rect.length < 4, 'compact atlas must decode without a crop rectangle');
    calls++;
    return sheet;
  }});
  const {A,design} = h;
  await A.loadMarkers();
  await A.markerCfg.images.get(atlasPath).decode();
  assert.equal(calls, 1);
  for (const [i, rect] of design.atlases.MA.rects.entries()) {
    const frame = A.markerPrimitives.frameImage(A.markerPrimitives.frameUrl(design, 'MA', i));
    assert(A.markerPrimitives.ready(frame));
    assert.equal(frame._crop, rect);
    assert.equal(frame._source, sheet);
  }
  h.release();
  assert.equal(closed, 1);
});

test('HTTP-decoded Brotli and legacy gzip palettes expand to identical first frames', async () => {
  const packed = Buffer.alloc(38);
  packed.write('JBP2');
  [6,2,2,2,0,0].forEach((value,index) => packed.writeUInt32LE(value,4+index*4));
  packed.set([12,12,27,27,91,91,130,130],30);
  const expected = new Uint8ClampedArray(Array(12).fill([12,27,91,130]).flat());
  for (const payload of [packed, gzipSync(packed)]) {
    const h = atlasFixture({
      DecompressionStream,
      ImageData: class {
        constructor(data, width, height) {Object.assign(this,{data,width,height});}
      },
      readBytes: async response => response instanceof Response
        ? Runtime.readBytes(response,1024)
        : Uint8Array.from(payload).buffer,
      async createImageBitmap(image) {
        assert.deepEqual(image.data, expected);
        return {width:image.width,height:image.height,close(){}};
      },
    });
    const atlas = h.design.atlases.MA;
    atlas.playbackSheet = {file:'atlas/cached.webp',height:2,blocks:'atlas/marker.bin'};
    await h.A.loadMarkers(true);
    assert.deepEqual(h.requests, ['manifest.json','markers/atlas/marker.bin']);
    for (let i = 0; i < atlas.rects.length; i++) {
      const frame = h.A.markerPrimitives.frameImage(h.A.markerPrimitives.frameUrl(h.design,'MA',i));
      assert(h.A.markerPrimitives.ready(frame));
    }
    h.release();
  }
});

test('native atlas decode reuses fetched bytes, revokes object URLs and handles CSP rejection', async () => {
  for (const outcome of ['load','blob blocked','both fail','abort']) {
    const decoded = [], revoked = [];
    let native;
    class Image {
      constructor(){ native=this;this.width=6;this.height=2; }
      set src(value){ decoded.push(value); }
      removeAttribute(name){ assert.equal(name,'src'); }
    }
    const URL = {
      createObjectURL(blob){ assert.equal(blob.type,'image/png');assert.equal(blob.size,24);return 'blob:atlas'; },
      revokeObjectURL(value){ revoked.push(value); },
    };
    const h = atlasFixture({Image,URL});
    await h.A.loadMarkers();
    await turn();
    const pending = h.A.markerCfg.images.get(atlasPath).decode();
    if (outcome==='abort') h.release();
    else if (outcome==='load') native.onload();
    else {
      native.onerror();
      await turn();
      assert.deepEqual(revoked,['blob:atlas']);
      if (outcome==='blob blocked') native.onload();
      else native.onerror();
    }
    await pending;
    assert.deepEqual(h.requests,['manifest.json',atlasPath]);
    const usedFallback = outcome==='blob blocked' || outcome==='both fail';
    assert.deepEqual(decoded,usedFallback?['blob:atlas',atlasPath]:['blob:atlas']);
    assert.deepEqual(revoked,['blob:atlas']);
    assert.equal(native.onload,null);
    assert.equal(native.onerror,null);
    assert.equal(h.canvasCrops(),0);
  }
});

test('a failed playback WebP retries the full PNG before activating the first Marker', async () => {
  const h = atlasFixture({createImageBitmap: async () => ({width: 6, height: 2, close(){}})});
  const atlas = h.design.atlases.MA;
  atlas.playbackSheet = {file: 'atlas/first.webp', height: 2};
  await h.A.loadMarkers();
  await turn();
  assert(h.A.firstMarkerPending());
  assert(h.requests.includes('markers/atlas/first.webp'));
  assert(!h.requests.includes(atlasPath));
  const retry = [...h.timers.values()].find(timer => timer.ms === 400);
  assert(retry);
  retry.fn();
  await h.A.firstMarkerReady;
  assert(h.requests.includes(atlasPath));
  assert.equal(h.A.markerCfg.design, h.design);
  assert(!h.A.firstMarkerPending());
  for (let i = 0; i < h.design.ma; i++) {
    const m = h.A.markerPrimitives;
    assert(m.ready(m.frameImage(m.frameUrl(h.design, 'MA', i))));
  }
});

test('the first approach preloads frames from the compact sheet and the full atlas', async () => {
  const h = atlasFixture({
    readBytes: async response => Uint8Array.of(response.url.endsWith('/approach-first.png') ? 1 : 2).buffer,
    pngSize: bytes => ({width:6, height:new Uint8Array(bytes)[0]}),
    createImageBitmap: async (input, x, y, width, height) => ({
      width:width ?? 6, height:height ?? new Uint8Array(await input.arrayBuffer())[0], close(){},
    }),
  });
  const atlas = h.design.atlases.MA;
  atlas.rects = [[0,0,2,1,1],[2,0,2,1,1],[0,1,2,1,1]];
  atlas.playbackSheet = {file:'atlas/approach-first.png',height:1};
  await h.A.loadMarkers(true);
  assert(h.requests.includes('markers/atlas/approach-first.png'));
  assert(h.requests.includes(atlasPath));
  const marker = h.A.markerPrimitives;
  for (let i = 0; i < h.design.ma; i++) {
    assert(marker.ready(marker.frameImage(marker.frameUrl(h.design, 'MA', i))));
  }
  h.release();
});

test('early default Marker fetches follow the script base and respect saved or native choices', () => {
  const helper = fs.readFileSync(new URL('../jubeat_viewer/player/static/marker-preload.js', import.meta.url), 'utf8');
  function links(saved, extra = {}, search = '') {
    const result = [];
    const script = {src:'https://example.test/viewer/static/marker-preload.js',dataset:{design:'tm0004',sheets:'skin/ma.webp skin/h4.webp',blocks:'skin/ma.bin skin/h4.bin'}};
    const document = {currentScript:script,createElement:()=>({}),head:{appendChild:link=>result.push(link)}};
    const scope = {window:extra,document,location:{origin:'https://example.test',search},
      URL,URLSearchParams,localStorage:{getItem:()=>saved}};
    document.currentScript = {previousElementSibling:script};
    vm.runInNewContext(helper,scope);
    document.currentScript = script;
    vm.runInNewContext(helper,scope);
    return result;
  }
  const expected = ['ma','h4'].map(channel=>({rel:'preload',as:'fetch',fetchPriority:channel==='ma'?'low':'high',crossOrigin:'anonymous',
    href:'https://example.test/viewer/markers/skin/'+channel+'.webp'}));
  assert.deepEqual(links(null), expected);
  assert.deepEqual(links('tm0004'), expected);
  assert.deepEqual(links(null,{DecompressionStream,createImageBitmap(){}}).map(link=>link.href),
    ['https://example.test/viewer/markers/skin/ma.bin','https://example.test/viewer/markers/skin/h4.bin']);
  assert.deepEqual(links('other'), []);
  assert.deepEqual(links(null, {JubeatPreferences:{}}), []);
  assert.deepEqual(links(null, {JubeatApp:{markerCfg:{loaded:true}}}), []);
  assert.deepEqual(links(null, {}, '?rec=1'), []);
});
