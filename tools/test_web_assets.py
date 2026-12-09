"""Immutable parts, portable version ZIP compatibility and exact atlas pixels."""
import io,json,shutil,subprocess,sys,tempfile,unittest,wave
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'jubeat_viewer/player'))
from PIL import Image,ImageChops
import web_assets as W
from directory_library import load_directory
from package_site import portable_files
from markers import _normalize

class WebAssets(unittest.TestCase):
    @unittest.skipUnless(shutil.which('node'), 'Brotli needs the build-time Node runtime')
    def test_negotiated_text_sidecars_are_lossless_and_follow_original_assets(self):
        from site_gc import candidates

        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            static = root / 'static'
            versions = root / 'data/versions'
            static.mkdir()
            versions.mkdir(parents=True)
            part = versions / 'v.json'
            part.write_bytes(W.encode(dict(songs=[], padding='曲库索引' * 500)))
            (root/'data/library.json').write_bytes(W.encode(dict(songs=[], versionIndexes=['data/versions/v.json'])))
            aliases = W.publish_catalog(root)
            (static/'app.js').write_bytes(b'/* viewer startup */' * 200)
            (root/'index.html').write_text('<head>\n</head>\n<template><script src="static/app.js?v=1"></script></template>')
            W.hash_frontend(root)
            script = next(static.glob('app.js.*.js'))
            current = [root/aliases[0], script]
            decode = "process.stdout.write(require('node:zlib').brotliDecompressSync(require('node:fs').readFileSync(0)))"
            for source in current:
                encoded = source.with_name(source.name + '.br')
                self.assertEqual(subprocess.check_output(['node', '-e', decode], input=encoded.read_bytes()), source.read_bytes())
            (root/'data/markers.json').write_text('{"designs":[]}')
            W.record_web_assets(root)
            future = max(source.stat().st_mtime for source in current) + 8 * 86400
            removed = candidates(root, now=future)
            portable, _ = portable_files(root)
            for source in current:
                encoded = source.with_name(source.name + '.br')
                self.assertNotIn(encoded, removed)
                self.assertNotIn(encoded.relative_to(root).as_posix(), portable)

    def test_content_cache_survives_hardlinks_but_detects_restored_timestamp_edits(self):
        import os
        from site_transaction import _link_tree
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp)/'site';root.mkdir();audio=root/'audio.wav'
            with wave.open(str(audio),'wb') as stream:
                stream.setnchannels(1);stream.setsampwidth(2);stream.setframerate(8000);stream.writeframes(b'\0'*16000)
            W.audio_info(root,'audio.wav')
            stage=Path(temp)/'stage';_link_tree(root,stage)
            with patch.object(W.wave,'open',side_effect=AssertionError('unchanged media must not be probed')):
                self.assertEqual(W.audio_info(stage,'audio.wav')['duration'],1)
            old=audio.stat()
            with audio.open('r+b') as stream:stream.seek(24);stream.write((16000).to_bytes(4,'little'))
            os.utime(audio,ns=(old.st_atime_ns,old.st_mtime_ns))
            self.assertEqual(W.audio_info(stage,'audio.wav')['sampleRate'],16000)

    def test_independent_marker_timing_survives_backend_normalization(self):
        timing={'approach_ms':516.6615,'ma_hit_frame':30,'burst_ms':533.328}
        design=dict(id='tm1001',num=1001,dir='tex_l44_tm1001',prefix='TM1001',ma=94,h={'4':100},timing=timing)
        self.assertEqual(_normalize(dict(designs=[design]))['designs'][0]['timing'],timing)
        for invalid in [dict(timing,ma_hit_frame=94),dict(timing,burst_ms=float('nan')),dict(timing,approach_ms=True)]:
            self.assertEqual(_normalize(dict(designs=[dict(design,timing=invalid)]))['designs'],[])

    def test_without_pillow_legacy_frames_still_build(self):
        with tempfile.TemporaryDirectory() as temp,patch.dict(sys.modules,{'PIL':None}):
            root=Path(temp);manifest={'designs':[]}
            self.assertEqual(W.optimize_markers(root,manifest),[])
            self.assertEqual(json.loads((root/'data/markers.json').read_bytes()),manifest)

    def test_index_aliases_keep_old_generation_and_portable_references(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp);(root/'data/versions').mkdir(parents=True);(root/'songs/v').mkdir(parents=True)
            media=root/'songs/v/bgm.wav'
            with wave.open(str(media),'wb') as file:file.setnchannels(2);file.setsampwidth(2);file.setframerate(48000);file.writeframes(b'\0'*48000*4)
            song=dict(id='v/id',title='Song',version='v',charts=[],resourceOnly=True,assets={'audio':'songs/v/bgm.wav'})
            part=root/'data/versions/v.json';part.write_bytes(W.encode(dict(format='jubeat-directory-v1',songs=[song])))
            manifest=root/'data/library.json';manifest.write_bytes(W.encode(dict(format='jubeat-directory-v1',songs=[],versionIndexes=['data/versions/v.json','data/versions/missing.json'])))
            first=W.publish_catalog(root)[0];self.assertNotEqual(first,'data/versions/v.json');self.assertTrue((root/first).is_file())
            data,_=load_directory(root);self.assertEqual(data['songs'][0]['audioInfo']['duration'],1)
            files,replacements=portable_files(root);portable=json.loads(replacements['data/library.json'])
            self.assertEqual(portable['versionIndexes'],['data/versions/v.json','data/versions/missing.json']);self.assertNotIn(first,files)
            value=json.loads((root/first).read_bytes());value['songs'][0]['title']='Updated';(root/first).write_bytes(W.encode(value))
            second=W.publish_catalog(root)[0];self.assertNotEqual(first,second);self.assertTrue((root/first).is_file())

    def test_atlas_preserves_rgba_alpha_and_edge_clamping(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp);directory=root/'markers/tex_l44_tm0001';directory.mkdir(parents=True)
            design=dict(id='tm0001',dir=directory.name,prefix='TM0001',ma=2,h={'4':1})
            images={}
            for name,alpha in [('MA00',0),('MA01',101),('H400',255)]:
                image=Image.new('RGBA',(8,8),(20,90,170,alpha));image.putpixel((0,0),(230,10,40,alpha))
                image.save(directory/f'TM0001_{name}.png');images[name]=image
            paths=W.optimize_markers(root,dict(designs=[design]));self.assertGreaterEqual(len(paths),2)
            data=json.loads((root/'data/markers.json').read_bytes())
            for channel,atlas in data['designs'][0]['atlases'].items():
                with Image.open(root/'markers'/atlas['file']) as image:
                    for i,(x,y,w,h,alpha) in enumerate(atlas['rects']):
                        source=images[channel+f'{i:02d}'];self.assertEqual(image.crop((x,y,x+w,y+h)).tobytes(),source.tobytes())
                        self.assertEqual(image.getpixel((x-1,y)),source.getpixel((0,0)));self.assertEqual(alpha,source.getchannel('A').getextrema()[1]/255)
            retained,_=portable_files(root) if (root/'data/library.json').exists() else (None,None)
            self.assertEqual(W.optimize_markers(root,dict(designs=[design])),paths)

    def test_playback_sheet_keeps_every_used_pixel_and_includes_full_png_in_package(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            folder = root / 'markers/test'
            folder.mkdir(parents=True)
            design = dict(id='test', dir='test', prefix='T', ma=24, h={'4': 1})
            for i, key in enumerate([f'MA{j:02}' for j in range(24)] + ['H400']):
                image = Image.new('RGBA', (12, 12), (33, i, 98, 0))
                image.putpixel((1, 1), (i, 90, 50, 255))
                image.save(folder / f'T_{key}.png')
            manifest = dict(designs=[design])
            paths = W.optimize_markers(root, manifest)
            def atlas():
                return json.loads((root/'data/markers.json').read_bytes())['designs'][0]['atlases']['MA']
            full = atlas()
            short = full['playbackSheet']
            self.assertLess(short['height'], full['height'])
            with Image.open(root/'markers'/full['file']) as original, Image.open(root/'markers'/short['file']) as compact:
                self.assertEqual(compact.convert('RGBA').tobytes(), original.crop((0,0,full['width'],short['height'])).tobytes())
            (root/'data/library.json').write_bytes(W.encode(dict(format='jubeat-directory-v1',songs=[])))
            retained, _ = portable_files(root)
            self.assertTrue({'markers/'+f for f in paths} <= retained)
            (root/'markers'/short['file']).unlink()
            self.assertEqual(W.optimize_markers(root, manifest), paths)
            self.assertTrue((root/'markers'/short['file']).is_file())
            manifest['hit_window_units'] = {'early': -75}
            W.optimize_markers(root, manifest)
            self.assertLess(atlas()['playbackSheet']['height'], short['height'])

    def test_only_large_installed_indexes_are_preloaded_on_the_web(self):
        import hashlib
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            folder = root/'data/versions'
            folder.mkdir(parents=True)
            parts = []
            for i in range(14):
                data = W.encode(dict(songs=[], padding='x' * (150 if i == 0 else 33000+i)))
                canonical = folder/f'v{i}.json'
                canonical.write_bytes(data)
                alias = folder/f'v{i}.{hashlib.sha256(data).hexdigest()[:20]}.json'
                alias.write_bytes(data)
                parts.append(alias.relative_to(root).as_posix())
            manifest = dict(songs=[], versionIndexes=parts)
            (root/'data/library.json').write_bytes(W.encode(manifest))
            (root/'index.html').write_text('<head>\n</head>')
            W.hash_frontend(root)
            W.hash_frontend(root)
            html = (root/'index.html').read_text()
            self.assertEqual(html.count('data-version-preload'), 12)
            for path in parts[2:]:
                self.assertIn(path, html)
            self.assertNotIn(parts[0], html)
            self.assertNotIn(parts[1], html)
            _, portable = portable_files(root)
            self.assertNotIn(b'data-version-preload', portable['index.html'])

    def test_early_marker_uses_trusted_source_and_survives_a_repeat_build(self):
        helper = Path(__file__).resolve().parents[1]/'jubeat_viewer/player/static/marker-preload.js'
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root/'static').mkdir()
            (root/'data').mkdir()
            dest = root/'static/marker-preload.js'
            dest.write_bytes(helper.read_bytes())
            atlases = {k: {'file': k+'.webp', 'blocks': k+'.bin'} for k in ('MA', 'H4')}
            (root/'data/markers.json').write_bytes(W.encode({'designs': [{'id':'tm0004', 'h':{'4':16}, 'atlases':atlases}]}))
            index = 'data/versions/first.' + 'a' * 20 + '.json'
            (root/index).parent.mkdir()
            (root/index).write_bytes(W.encode(dict(songs=[], padding='x'*33000)))
            (root/'data/library.json').write_bytes(W.encode(dict(songs=[], versionIndexes=[index])))
            (root/'index.html').write_text('<head>\n</head>')
            W.hash_frontend(root)
            first = (root/'index.html').read_text()
            self.assertIn('<script data-marker-start>'+helper.read_text().strip()+'</script>', first)
            self.assertLess(first.index('data-marker-start'), first.index('data-version-preload'))
            W.hash_frontend(root)
            self.assertEqual((root/'index.html').read_text(), first)
            dest.write_text('window.customMarker = true;')
            W.hash_frontend(root)
            self.assertNotIn('data-marker-start', (root/'index.html').read_text())

    def test_bundle_keeps_script_order_and_leaves_custom_markup_alone(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root/'static').mkdir()
            for name in ('first', 'second'):
                (root/f'static/{name}.js').write_text(f'(() => {name}())()')
            start = '<!-- player-controls -->'
            end = '<!-- /player-controls -->'
            tag = '<script src="static/{name}.js?v=1"></script>'
            tags = tag.format(name='first') + '\n' + tag.format(name='second')
            html = start + tags + end
            self.assertEqual(W.bundle_frontend(root, html, '1'),
                             '<script src="static/player-controls.js?v=1"></script>')
            self.assertEqual((root/'static/player-controls.js').read_text(), '(() => first())();\n(() => second())()')
            optional = '<template id="optional"><script src="static/optional.js?v=1"></script></template>'
            self.assertEqual(W.bundle_frontend(root, start + optional + tags + end, '1'),
                             optional + '\n  <script src="static/player-controls.js?v=1"></script>')
            bootstrap = '<!-- player-bootstrap -->' + optional + tags + '<!-- /player-bootstrap -->'
            self.assertEqual(W.bundle_frontend(root, bootstrap + start + tags + end, '1'),
                             optional + '\n  <script src="static/player-bootstrap.js?v=1"></script>'
                             '<script src="static/player-controls.js?v=1"></script>')
            for name, css in (('first', '.x {opacity: 0}'), ('second', '.x {opacity: 1}')):
                (root/f'static/{name}.css').write_text(css)
            styles = ('<!-- player-styles -->'
                      '<link rel="stylesheet" href="static/first.css?v=1">'
                      '<link rel="stylesheet" href="static/second.css?v=1" />'
                      '<!-- /player-styles -->')
            self.assertEqual(W.bundle_frontend(root, styles, '1'),
                             '<link rel="stylesheet" href="static/player-styles.css?v=1">')
            self.assertEqual((root/'static/player-styles.css').read_text(), '.x {opacity: 0}\n.x {opacity: 1}')
            (root/'static/second.css').write_text('@import "more.css";')
            self.assertEqual(W.bundle_frontend(root, styles, '1'), styles)
            for custom in (tags.replace('<script ', '<script defer ', 1), tags + '<template></template>'):
                html = start + custom + end
                self.assertEqual(W.bundle_frontend(root, html, '1'), html)

    def test_story_availability_matches_the_generation_and_survives_portable_export(self):
        from split_background_stories import INDEX, INDEX_PREFIX, COMPLETE
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root/'static').mkdir()
            (root/'data').mkdir()
            (root/'data/library.json').write_bytes(W.encode(dict(songs=[])))
            index = root/'static'/INDEX
            keys = {'arcade_123': '0'*20, '音乐魔方/C001': '1'*20}
            entry = '<head>\n</head><template id="story-index"><script src="static/'+INDEX+'?v=1"></script></template>'
            for complete in (True, False):
                (root/'index.html').write_text(entry)
                index.write_text(INDEX_PREFIX + json.dumps(keys) + ';\n' + (COMPLETE if complete else ''))
                W.hash_frontend(root)
                html = (root/'index.html').read_text()
                W.hash_frontend(root)
                self.assertEqual((root/'index.html').read_text(), html)
                self.assertEqual(html.count('data-story-keys'), 1)
                self.assertEqual('data-complete' in html, complete)
                self.assertEqual(json.loads((root/'static/background-story-keys.json').read_bytes()), list(keys))
                files, replacements = portable_files(root)
                self.assertIn('static/background-story-keys.json', files)
                self.assertIn(f'href="static/background-story-keys.json?v={W.app_version()}"'.encode(), replacements['index.html'])

    def test_marker_block_round_trip(self):
        import shutil
        import subprocess
        import struct
        from marker_blocks import pack_sheet
        runtime = Path(__file__).resolve().parents[1]/'jubeat_viewer/player/static/runtime.js'
        program = """
            const fs = require('node:fs');
            const runtime = require(process.argv[1]);
            const bytes = Uint8Array.from(fs.readFileSync(0));
            process.stdout.write(Buffer.from(runtime.unpackMarkerBlocks(bytes.buffer, +process.argv[2], +process.argv[3])));
        """
        images = []
        for width, height in [(1, 1), (8, 5), (15, 13)]:
            image = Image.new('RGBA', (width, height))
            image.putdata([((i*13)%256, i%4, (i*37)%256, (i%7)*42) for i in range(width*height)])
            images.append(image)

        # Three aligned blocks cover both alpha ramps and escaped literal 4/8 palettes.
        image = Image.new('RGBA', (14, 6))
        ramp_rgb = [(10, 30, 81), (31, 9, 81), (17, 23, 81), (24, 16, 81)]
        groups = [(ramp_rgb, [203, 5, 174, 146, 118, 89, 61, 33]),
                  (ramp_rgb, [10, 35, 15, 20, 25, 30, 0, 255]),
                  ([(0, 9, 4), (5, 3, 1), (10, 10, 19), (15, 23, 20)],
                   [15, 17, 33, 61, 99, 148, 180, 200])]
        for block, (colors, alpha) in enumerate(groups):
            for i in range(16):
                image.putpixel((2 + 4*block + i%4, 2 + i//4), (*colors[i%4], alpha[i%8]))
        images.append(image)
        for image in images:
            width, height = image.size
            packed = pack_sheet(image)
            if image is images[-1]:
                # First data row is padding. Skip its four blocks and the left padding block.
                self.assertEqual(packed[33:36], bytes([0x37, 0x37, 0x48]))
            result = subprocess.run(['node', '-e', program, str(runtime), str(width), str(height)],
                                    input=packed, capture_output=True, check=True)
            self.assertEqual(result.stdout, image.tobytes())

        if node := shutil.which('node'):
            compressed = W.brotli_bytes(node, packed)
            unpack = "process.stdout.write(require('node:zlib').brotliDecompressSync(require('node:fs').readFileSync(0)))"
            self.assertEqual(subprocess.check_output([node, '-e', unpack], input=compressed), packed)

        # In cached JBP1 sheets, palettes of size 4/8 still hold literal entries.
        header = struct.pack('<4s6I', b'JBP1', 2, 2, 4, 8, 4, 6)
        palettes = bytes(range(12)) + bytes(range(90, 98))
        packed = header + bytes([0x37]) + palettes + bytes([0xff]) * 10
        result = subprocess.run(['node', '-e', program, str(runtime), '2', '2'],
                                input=packed, capture_output=True, check=True)
        self.assertEqual(result.stdout, bytes([3, 7, 11, 97]) * 4)

if __name__=='__main__':unittest.main()
