'use strict';
const tar = require('tar-modern');
const { Writable } = require('node:stream');

// electron-builder uses file-based create/extract; node-gyp also pipes a Node
// readable into extract(options). tar 8 requires an explicit input instead.
function extract(options = {}, files) {
  if (options.file || options.input) return tar.extract(options, files);
  const input = new TransformStream();
  const writer = input.writable.getWriter();
  let extraction;
  const sink = new Writable({
    write(chunk, encoding, callback) {
      writer.write(chunk).then(() => callback(), callback);
    },
    final(callback) {
      writer.close().then(() => extraction).then(() => callback(), callback);
    },
    destroy(error, callback) {
      writer.abort(error).then(() => callback(error), () => callback(error));
    },
  });
  extraction = tar.extract({ ...options, input: input.readable }, files);
  extraction.catch(error => sink.destroy(error));
  return sink;
}
module.exports = { ...tar, extract, x: extract };
