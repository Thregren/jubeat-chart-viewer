// Run after generating the hashed web site:
// node tools/browser/minify-web.mjs SITE NEW_OVERLAY
// Publish overlay/static first, then overlay/index.html. Keep the original
// assets for cached pages and any other entry points that reference them.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { minify } from 'terser';
import { readFileSync } from 'node:fs';

async function compact(source) {
  const {code} = await minify(source, {
    compress: false, mangle: true, keep_fnames: true, keep_classnames: true,
    format: {comments: 'some'},
  });
  return code;
}

if (process.argv[2] === '--stdin') {
  const scripts = JSON.parse(readFileSync(0, 'utf8'));
  const output = [];
  for (const source of scripts) output.push(await compact(source));
  process.stdout.write(JSON.stringify(output));
} else {
  await prepareOverlay();
}

async function prepareOverlay() {
  const [site, output] = process.argv.slice(2);
  if (!site || !output) throw new Error('Expected SITE and NEW_OVERLAY directories');
  const hash = bytes => createHash('sha256').update(bytes).digest('hex').slice(0, 20);
  let html = await readFile(join(site, 'index.html'), 'utf8');
  const eager = html.replace(/<!--[^]*?-->|<template\b[^>]*>[^]*?<\/template>/gi, '');
  const assets = new Map();
  for (const [tag, filename, stem, digest] of eager.matchAll(
    /<script\b[^>]*?\ssrc="\/?static\/(([\w-]+\.js)\.([a-f0-9]{20})\.js)(?:\?[^"]*)?"[^>]*>/gi
  )) {
    if (/\bintegrity\s*=/i.test(tag)) throw new Error('Cannot rewrite integrity-protected ' + filename);
    const bytes = await readFile(join(site, 'static', filename));
    if (hash(bytes) !== digest) throw new Error('Content hash mismatch: ' + filename);
    const code = await compact(bytes.toString('utf8'));
    const target = stem + '.' + hash(code) + '.js';
    assets.set(target, code);
    html = html.replaceAll(tag, tag.replace(filename, target));
  }
  if (!assets.size) throw new Error('No hashed scripts found');
  await mkdir(output);
  await mkdir(join(output, 'static'));
  for (const [name, code] of assets) await writeFile(join(output, 'static', name), code);
  await writeFile(join(output, 'index.html'), html);
  console.log('Prepared', assets.size, 'scripts');
}
