const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const identity = stat => [stat.dev, stat.ino, stat.size, stat.mtimeNs.toString(), stat.ctimeNs.toString()].map(String);
async function fileIdentity(file) { return identity(await fs.stat(file, {bigint: true})); }
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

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
  const identities = [];
  for (const [name, file] of files) identities.push([name, await fileIdentity(file)]);
  const signature = crypto.createHash('sha256').update(JSON.stringify([source, identities])).digest('hex');
  await fs.mkdir(cacheRoot, {recursive: true});
  for (const name of await fs.readdir(cacheRoot)) {
    if (!name.startsWith(signature + '-')) continue;
    const candidate = path.join(cacheRoot, name);
    try {
      const manifest = JSON.parse(await fs.readFile(path.join(candidate, '.complete'), 'utf8'));
      if (!manifest || manifest.signature !== signature || !Array.isArray(manifest.files) || manifest.files.length !== files.length) continue;
      let valid = true;
      for (let i = 0; i < files.length; i++) {
        if (!Array.isArray(manifest.files[i]) || manifest.files[i].length !== 2) { valid = false; break; }
        const [relative, expected] = manifest.files[i];
        if (relative !== files[i][0] || !same(await fileIdentity(path.join(candidate, relative)), expected)) { valid = false; break; }
      }
      if (valid) return candidate;
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code) && !(error instanceof SyntaxError)) throw error;
    }
  }
  const stage = await fs.mkdtemp(path.join(cacheRoot, signature + '-'));
  try {
    const cached = [];
    for (let i = 0; i < files.length; i++) {
      const [name, file] = files[i], dest = path.join(stage, name);
      await fs.mkdir(path.dirname(dest), {recursive: true});
      await fs.copyFile(file, dest, require('node:fs').constants.COPYFILE_EXCL);
      if (!same(await fileIdentity(file), identities[i][1])) throw Error('Frontend source changed while staging');
      cached.push([name, await fileIdentity(dest)]);
    }
    for (let i = 0; i < files.length; i++) {
      if (!same(await fileIdentity(files[i][1]), identities[i][1])) throw Error('Frontend source changed while staging');
    }
    await fs.writeFile(path.join(stage, '.complete'), JSON.stringify({signature, files: cached}), {flag: 'wx'});
    return stage;
  } catch (error) {
    await fs.rm(stage, {recursive: true, force: true});
    throw error;
  }
}
module.exports = {stageFrontend};
