import fs from 'node:fs';import vm from 'node:vm';import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const runtime=createRequire(import.meta.url)('../jubeat_viewer/player/static/runtime.js');
const Core=createRequire(import.meta.url)('../jubeat_viewer/player/static/core.js');
let src=fs.readFileSync(new URL('../jubeat_viewer/player/static/app-marker.js',import.meta.url),'utf8');
// drawPanelFrames (the old empty stub) was removed. Slice from the reusable
// drawMarkers containers instead so they stay in scope; indexOf -1 would truncate.
const a=src.indexOf('  function drawOrderNumber('),b=src.indexOf('  const counts = new Uint32Array(16);',a);
src=src.slice(0,a)+'  function drawOrderNumber(n,r,opacity,cache,allowChord,allowNumber){window.numbers.push({n,opacity,allowChord,allowNumber});}\n'+src.slice(b);
src=src.replace('frameForChannel(design, channel, frame, total);','window.testFrame(channel,frame);');
let sampled=null,reads=0;const frames=Array.from({length:16},(_,i)=>({complete:true,naturalWidth:1,naturalHeight:1,alpha:i===15?6:255}));
const A={QUERY:new URLSearchParams(''),Core,services:{register(){}},els:{markerCanvas:{getContext:()=>({clearRect(){},save(){},restore(){},beginPath(){},moveTo(){},lineTo(){},quadraticCurveTo(){},closePath(){},clip(){},arcTo(){},drawImage(){}})},rate:{value:'1'},markerNormalSpeed:{checked:true},numPerfectOnly:{checked:true},showCombo:{checked:false},showNumbers:{checked:true}},state:{notes:[{t:1,index:0,groupSize:2}],padRects:[{x:0,y:0,w:100,h:100}]},numCfg:{},markerCfg:{design:{ma:24,h:{4:16}},unitMs:1,unitsPerFrame:10,window:{early:-155,late:160}}};
const w={JubeatApp:A,JubeatRuntime:{CanvasCache:runtime.CanvasCache,Semaphore:class{},markerTiming:runtime.markerTiming,markerApproachFrame:runtime.markerApproachFrame,markerRate:(r,normal)=>normal?r:1},numbers:[],testFrame:(_channel,i)=>frames[i]};
vm.runInNewContext(src,{window:w,console,performance,document:{createElement:()=>({getContext:()=>({drawImage:i=>sampled=i,getImageData:()=>{reads++;return{data:[0,0,0,sampled.alpha]}}})})}});
function draw(t){w.numbers=[];A.drawMarkers(t);return w.numbers;}
assert.equal(draw(1.1)[0].opacity,1);assert.equal(draw(1.155)[0].opacity,6/255);const previous=reads;draw(1.155);assert.equal(reads,previous);
assert.equal(draw(1.160001).length,0);A.markerCfg.design.h[4]=8;assert.equal(draw(1.08).length,0);
A.markerCfg.design.h[4]=16;A.els.rate.value='2';assert.equal(draw(0.79).length,0);assert.equal(draw(0.81).length,1);assert.equal(draw(1.31)[0].opacity,6/255);assert.equal(draw(1.32).length,0);
A.els.rate.value='1';A.state.notes=[{t:1,index:0,groupSize:2,kind:'hold',endT:2}];A.state._parsed={maxHold:1};assert.equal(draw(1.5)[0].opacity,0);assert.equal(draw(2.155)[0].opacity,6/255);assert.equal(draw(2.160001).length,0);
console.log('Chord fade/lifetime: last frame alpha, half-open end, shorter H, rate, hold release, alpha cache passed');

// Numbers appear with the approach by default, and leave one frame before chord glow.
A.state.notes=[{t:1,index:0,groupSize:2}];A.state._parsed={};A.els.numPerfectOnly.checked=false;
assert.equal(draw(.86)[0].allowNumber,true);
const tail=draw(1.14)[0];assert.equal(tail.allowNumber,false);assert.equal(tail.allowChord,true);
A.els.numPerfectOnly.checked=true;assert.equal(draw(.86).length,0);assert.equal(draw(.91)[0].allowNumber,true);


// A long hold must not force finished taps through the marker draw loop.
let padReads = 0;
A.state.notes = [{t: 0, index: 0, kind: 'hold', endT: 100},
  ...Array.from({length: 10000}, (_, i) => ({t: i / 100, kind: 'tap', get index(){padReads++;return 0;}}))];
A.state._parsed = {maxHold: 100};
draw(90);assert.ok(padReads < 100, `visited ${padReads} ordinary pads`);
assert.equal(w.numbers[0].n.kind, 'hold');
console.log('Long-hold chart: finished taps are omitted without losing held numbers');

// The 94/100-frame design uses its own visual hit point and complete judgement range.
A.state.notes=[{t:1,index:0,groupSize:2}];A.state._parsed={};
A.markerCfg.design={id:"tm1001",ma:94,h:{4:100},timing:{approach_ms:516.6615,ma_hit_frame:30,burst_ms:533.328}};
let selected=null;w.testFrame=(channel,frame)=>{selected={channel,frame};return frames[0];};
function frameAt(t){selected=null;draw(t);return selected;}
assert.deepEqual(frameAt(1-.5166615*.75),{channel:'MA',frame:19});
assert.deepEqual(frameAt(.999999),{channel:'MA',frame:30});
assert.deepEqual(frameAt(1),{channel:'H4',frame:0});
assert.deepEqual(frameAt(1.533327),{channel:'H4',frame:99});
assert.equal(frameAt(1.533329),null);
A.els.rate.value='2';assert.deepEqual(frameAt(1-2*.5166615*.75),{channel:'MA',frame:19});assert.deepEqual(frameAt(2.066655),{channel:'H4',frame:99});
A.state.notes=[{t:1,index:0,groupSize:2,kind:'hold',endT:2}];A.state._parsed={maxHold:1};A.els.rate.value='1';
assert.deepEqual(frameAt(2.533327),{channel:'H4',frame:99});
assert.equal(frameAt(2.533329),null);
console.log('Dessert timing: visual approach point, all 100 judgement frames, boundary, rate and hold-release passed');

let tierEnumerations=0;
A.state.notes=[{t:1,index:0,groupSize:2}];A.state._parsed={};
A.markerCfg.design={ma:24,h:new Proxy({1:16,3:16},{ownKeys(target){tierEnumerations++;return Reflect.ownKeys(target)}})};
assert.deepEqual(frameAt(1),{channel:'H3',frame:0});
assert.deepEqual(frameAt(1.01),{channel:'H3',frame:1});
assert.equal(tierEnumerations,1);

// The same chord frame is resolved once per paint, and every pad still draws.
// A subsequent paint must see the newly available image and updated opacity.
A.markerCfg.design = { ma: 24, h: { 4: 16 } };
A.state.padRects = [0, 100, 200, 300].map(x => ({ x, y: 0, w: 90, h: 90 }));
A.state.notes = [0, 1, 2, 3].map(index => ({ t: 1, index, groupSize: 4 }));
const requested = [];
const painted = [];
A.ctx.drawImage = (image, x) => painted.push({ image, x });
let availableFrame = frames[15];
w.testFrame = (channel, index) => {
  requested.push([channel, index]);
  return availableFrame;
};
assert.deepEqual(draw(1.02).map(item => item.opacity), Array(4).fill(6 / 255));
assert.deepEqual(requested, [['H4', 2]]);
assert.deepEqual(painted, [0, 100, 200, 300].map(x => ({ image: frames[15], x })));
requested.length = painted.length = 0;
availableFrame = frames[2];
assert.deepEqual(draw(1.02).map(item => item.opacity), Array(4).fill(1));
assert.deepEqual(requested, [['H4', 2]]);
assert.deepEqual(painted, [0, 100, 200, 300].map(x => ({ image: frames[2], x })));
