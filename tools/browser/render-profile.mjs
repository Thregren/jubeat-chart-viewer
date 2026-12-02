// Manual comparative probe: URL [script-directory] [output.json].
// Canvas bytes estimate RGBA backing stores, not process/GPU memory.
// Synchronous paint timings measure JS/Canvas submission, not frame presentation.
import {chromium} from 'playwright';
import fs from 'node:fs';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
const [base,source,output]=process.argv.slice(2);
assert(base,'Pass a viewer URL with song, chart and paused=1 parameters');
const browser=await chromium.launch({headless:true,executablePath:process.env.BROWSER_EXECUTABLE || undefined,args:['--autoplay-policy=no-user-gesture-required']});
try {
 const page=await browser.newPage({viewport:{width:1440,height:1000},deviceScaleFactor:2});
 const errors=[],replaced=[];page.on('pageerror',e=>errors.push(e.message));
 await page.addInitScript(()=>{
  window.__canvasRefs=[];const create=document.createElement.bind(document);
  document.createElement=function(tag,...rest){const el=create(tag,...rest);if(tag==='canvas')window.__canvasRefs.push(new WeakRef(el));return el;};
  const now=performance.now.bind(performance);window.__realNow=now;
  performance.now=()=>window.__fixedNow??now();
  window.__canvasBytes=()=>{const all=new Set([...document.querySelectorAll('canvas'),...window.__canvasRefs.map(ref=>ref.deref()).filter(Boolean)]);return [...all].reduce((r,c)=>({count:r.count+1,bytes:r.bytes+c.width*c.height*4}),{count:0,bytes:0});};
 });
 if(source)await page.route('**/static/*.js*',route=>{
  if(!new URL(route.request().url()).pathname.endsWith('.js'))return route.continue();
  const name=new URL(route.request().url()).pathname.split('/').pop().replace(/\.[a-f0-9]{20}\.js$/,'');const file=source+'/'+name;
  if(fs.existsSync(file)){replaced.push(name);return route.fulfill({path:file,contentType:'application/javascript'});}return route.continue();
 });
 await page.goto(base);
 await page.waitForFunction(()=>window.JubeatApp?.state.notes.length>0&&JubeatApp.markerCfg.design);
 await page.locator('#loadRow').waitFor({state:'hidden',timeout:60000});
 if(source)assert(replaced.includes('app-marker.js')&&replaced.includes('runtime.js'));
 await page.evaluate(async()=>{const A=JubeatApp;A.pause();await A.markerPrimitives.preloadUrls(Array.from({length:16},(_,i)=>A.markerPrimitives.frameUrl(A.markerCfg.design,'H4',i)));A.state.playing=false;});
 const cdp=await page.context().newCDPSession(page);await cdp.send('Performance.enable');
 const result={base,source,replaced,scenarios:[]};
 for(const config of [{name:'default',style:'frame',scale:1,corner:true},{name:'glow',style:'both',scale:1,corner:true},{name:'large',style:'both',scale:2,corner:false}]){
  const sample=await page.evaluate(config=>{
   const A=JubeatApp;cancelAnimationFrame(A.state.raf);A.state.raf=0;A.state.playing=true;
   A.els.chordGlowStyle.value=config.style;A.numCfg.scale=config.scale;A.numCfg.corner=config.corner;A.numCfg.colorMode=config.name==='large'?'rhythm':'custom';
   A.els.showNumbers.checked=A.els.showChordGlow.checked=true;
   const cost=[];for(let i=0;i<2400;i++){const t=20+i/60;window.__fixedNow=t*1000;const start=window.__realNow();A.paintFrame(t);cost.push(window.__realNow()-start);}
   const candidates=A.state.notes.filter(n=>n.t>=20&&n.t<60&&(n.groupSize>1||n.kind==='hold'));
   const times=[42,...candidates.filter((_,i)=>i%Math.max(1,Math.ceil(candidates.length/8))===0).slice(0,8).map(n=>n.t+.04)];
   const images=times.map(t=>{window.__fixedNow=t*1000;A.paintFrame(t);return {time:t,data:A.els.markerCanvas.toDataURL()};});
   A.state.playing=false;window.__fixedNow=undefined;
   cost.sort((a,b)=>a-b);
   return {name:config.name,mean:cost.reduce((s,t)=>s+t)/cost.length,p95:cost[Math.floor(cost.length*.95)],images,beforeGC:window.__canvasBytes()};
  },config);
  sample.hashes=sample.images.map(({time,data})=>({time,sha256:crypto.createHash('sha256').update(data).digest('hex')}));delete sample.images;
  await cdp.send('HeapProfiler.collectGarbage');sample.afterGC=await page.evaluate(()=>window.__canvasBytes());result.scenarios.push(sample);
 }
 result.timeline=await page.evaluate(()=>{const A=JubeatApp,button=document.getElementById('btnTimeline');button.checked=true;button.dispatchEvent(new Event('change'));A.drawTimeline(42);const c=document.getElementById('timelineCanvas');const open=[c.width,c.height];button.checked=false;button.dispatchEvent(new Event('change'));return{open,closed:[c.width,c.height]};});
 await page.waitForTimeout(500);
 const paints=await page.evaluate(()=>JubeatApp.paintCount);await page.waitForTimeout(1000);
 result.idlePaints=await page.evaluate(old=>JubeatApp.paintCount-old,paints);
 result.pcmBytes=await page.evaluate(()=>JubeatApp.metrics.audioPCMBytes);
 result.errors=errors;
 const json=JSON.stringify(result,null,2);if(output)fs.writeFileSync(output,json);console.log(json);
 assert.deepEqual(errors,[]);assert.equal(result.idlePaints,0);
}finally{await browser.close();}
