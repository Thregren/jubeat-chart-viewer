import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
const require=createRequire(new URL('../electron/package.json',import.meta.url));
const builderRequire=createRequire(require.resolve('app-builder-lib'));
const gypRequire=createRequire(require.resolve('node-gyp'));
const tar=builderRequire('tar');

test('build consumers resolve the patched tar implementation',()=>{
 assert.equal(gypRequire('tar'),tar);
 assert.equal(require('tar-modern/package.json').version,'8.0.5');
 assert.doesNotThrow(()=>require('electron-builder'));
});
test('builder archive creation and node-gyp file/stream extraction preserve strip and filter',async()=>{
 const root=await mkdtemp(join(tmpdir(),'jubeat-tar-'));
 try {
  const src=join(root,'source');await mkdir(join(src,'headers'),{recursive:true});
  await writeFile(join(src,'headers','node.h'),'header contents');await writeFile(join(src,'headers','skip.txt'),'ignored');
  const file=join(root,'headers.tgz');await tar.create({file,gzip:true,portable:true,cwd:src,prefix:'node-v-test'},['headers']);
  for(const mode of ['file','stream']){
   const cwd=join(root,mode);await mkdir(cwd);const seen=[];
   const options={cwd,strip:1,strict:true,filter:(path,entry)=>{seen.push(path);return entry.type==='Directory'||path.endsWith('.h');}};
   if(mode==='file')await tar.extract({...options,file});
   else await pipeline(createReadStream(file,{highWaterMark:7}),tar.extract(options));
   assert.equal(await readFile(join(cwd,'headers','node.h'),'utf8'),'header contents');
   await assert.rejects(readFile(join(cwd,'headers','skip.txt')),{code:'ENOENT'});
   assert(seen.some(path=>path.endsWith('node.h')));
  }
 } finally {await rm(root,{recursive:true,force:true});}
});
test('stream extraction reports malformed input and propagates upstream errors', {timeout:5000},async()=>{
 const cwd=await mkdtemp(join(tmpdir(),'jubeat-tar-errors-'));
 try {
  await assert.rejects(pipeline(Readable.from([Buffer.from('not a tar archive')]),tar.extract({cwd,strict:true})));
  const failure=new Error('download interrupted');
  const source=Readable.from((async function*(){yield Buffer.alloc(10);throw failure;})());
  await assert.rejects(pipeline(source,tar.extract({cwd,strict:true})),/download interrupted/);
 } finally {await rm(cwd,{recursive:true,force:true});}
});
