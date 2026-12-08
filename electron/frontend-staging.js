const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const {COPYFILE_EXCL} = require('node:fs').constants;

const identity = stat => [stat.dev, stat.ino, stat.size, stat.mtimeNs.toString(), stat.ctimeNs.toString()].map(String);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

async function fileIdentities(files, snapshot, copy = false) {
  const result = [];
  for (let start = 0; start < files.length; start += 32) {
    const batch = files.slice(start, start + 32);
    const rows = await Promise.allSettled(batch.map(async ([name, source]) => {
      const file = snapshot ? path.join(snapshot, name) : source;
      if (copy) await fs.copyFile(source, file, COPYFILE_EXCL);
      return [name, identity(await fs.stat(file, {bigint: true}))];
    }));
    for (const row of rows) {
      if (row.status === 'rejected') throw row.reason;
      result.push(row.value);
    }
  }
  return result;
}

// Metadata checks are asynchronous; unchanged snapshots never reread asset bodies.
// ctime also catches same-size edits whose mtime was restored deliberately.
async function stageFrontend(source, cacheRoot) {
  source = path.resolve(source);
  let sourceStatic = path.join(source, 'static');
  try { if (!(await fs.stat(sourceStatic)).isDirectory()) sourceStatic = source; }
  catch (error) { if (error.code !== 'ENOENT') throw error; sourceStatic = source; }
  const files = [['index.html', path.join(source, 'index.html')]];
  for (const entry of (await fs.readdir(sourceStatic, {withFileTypes: true})).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name !== 'index.html' && !entry.name.startsWith('.') && entry.isFile()) {
      files.push([path.join('static', entry.name), path.join(sourceStatic, entry.name)]);
    }
  }
  const identities = await fileIdentities(files);
  const signature = crypto.createHash('sha256').update(JSON.stringify([source, identities])).digest('hex');
  await fs.mkdir(cacheRoot, {recursive: true});
  for (const name of await fs.readdir(cacheRoot)) {
    if (!name.startsWith(signature + '-')) continue;
    const candidate = path.join(cacheRoot, name);
    try {
      const manifest = JSON.parse(await fs.readFile(path.join(candidate, '.complete'), 'utf8'));
      if (!manifest || manifest.signature !== signature || !Array.isArray(manifest.files) || manifest.files.length !== files.length) continue;
      if (same(manifest.files, await fileIdentities(files, candidate))) return candidate;
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code) && !(error instanceof SyntaxError)) throw error;
    }
  }
  const stage = await fs.mkdtemp(path.join(cacheRoot, signature + '-'));
  try {
    await fs.mkdir(path.join(stage, 'static'));
    const cached = await fileIdentities(files, stage, true);
    if (!same(await fileIdentities(files), identities)) throw Error('Frontend source changed while staging');
    await fs.writeFile(path.join(stage, '.complete'), JSON.stringify({signature, files: cached}), {flag: 'wx'});
    return stage;
  } catch (error) {
    await fs.rm(stage, {recursive: true, force: true});
    throw error;
  }
}
module.exports = {stageFrontend};
