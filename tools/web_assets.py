"""Build immutable catalog parts and marker metadata without changing chart timing."""
from __future__ import annotations
import copy
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import wave
from urllib.parse import quote
from asset_hash import (
    canonical_frontend, canonical_version_index, frontend_paths, marker_atlas_files, sha256_file,
)
from media import safe_join, text_brotli_asset, write_atomic
from split_background_stories import INDEX as STORY_INDEX, parse_index
from publish_site import app_version


def write_changed(path, content):
    # 内容一致就不动文件：构建尾部会把几乎所有页面和索引再过一遍，
    # 每次重写都会改 mtime、打乱增量与缓存。
    write_atomic(path, content, skip_identical=True)


def link_alias(canonical, alias):
    """把已写好的 canonical 以硬链接暴露成哈希别名。

    内容相同、inode 相同：省一次写盘，GC 的「同 inode」判断也照样成立。
    硬链接不可用（跨设备、FAT/exFAT、部分容器卷）时退化成复制。
    """
    try:
        if alias.exists() and os.path.samefile(canonical, alias):
            return
        alias.unlink(missing_ok=True)
        os.link(canonical, alias)
    except OSError:
        shutil.copyfile(canonical, alias)


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode('utf-8')


def audio_info(root, relative):
    path = safe_join(root, relative)
    stat = path.stat()
    # Content survives transaction hardlinks; ctime changes without any media edit.
    identity = [stat.st_size, sha256_file(path)]
    cache = root / '.build-state/audio-info' / (hashlib.sha256(relative.encode()).hexdigest() + '.json')
    try:
        saved = json.loads(cache.read_bytes())
        if saved['identity'] == identity:
            return saved['info']
    except (OSError, ValueError, KeyError):
        pass
    info = None
    try:
        if path.suffix.lower() == '.wav':
            with wave.open(str(path)) as stream:
                info = dict(duration=stream.getnframes()/stream.getframerate(),
                            sampleRate=stream.getframerate(), channels=stream.getnchannels())
        elif shutil.which('ffprobe'):
            process = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'a:0',
                '-show_entries', 'stream=sample_rate,channels:format=duration', '-of', 'json', str(path)],
                capture_output=True, timeout=15, check=True)
            value = json.loads(process.stdout)
            stream = value['streams'][0]
            info = dict(duration=float(value['format']['duration']), sampleRate=int(stream['sample_rate']), channels=int(stream['channels']))
    except (OSError, ValueError, KeyError, IndexError, subprocess.SubprocessError, EOFError, wave.Error):
        pass  # Legacy or synthetic media can use the browser's metadata probe.
    write_changed(cache, encode(dict(identity=identity, info=info)))
    return info


def enrich_songs(root, songs):
    for song in songs:
        relative = song.get('assets', {}).get('audio')
        if relative:
            info = audio_info(root, relative)
            if info:
                song['audioInfo'] = info


def publish_catalog(root):
    """Keep canonical parts for version ZIPs; publish aliases before the manifest."""
    path = root / 'data/library.json'
    manifest = json.loads(path.read_bytes())
    aliases = []
    enrich_songs(root, manifest['songs'])
    for relative in manifest.get('versionIndexes', []):
        source = safe_join(root, relative)
        canonical = canonical_version_index(relative)
        if not source.is_file():
            aliases.append(canonical)
            continue
        part = json.loads(source.read_bytes())
        enrich_songs(root, part['songs'])
        content = encode(part)
        write_changed(root / canonical, content)
        digest = hashlib.sha256(content).hexdigest()[:20]
        alias = canonical[:-5] + '.' + digest + '.json'
        # 别名和正式名是同一份字节：硬链接过去，别再写一遍（一份索引几百 KB
        # 到几 MB，写两遍就是双倍的 write + fsync + 一次全量 read_bytes 比对）。
        link_alias(root / canonical, root / alias)
        aliases.append(alias)
    if 'versionIndexes' in manifest:
        manifest['versionIndexes'] = aliases
    manifest.pop('catalogRevision', None)
    manifest['catalogRevision'] = hashlib.sha256(encode(manifest)).hexdigest()[:20]
    write_changed(path, encode(manifest))
    return aliases


def brotli_bytes(node, raw):
    # Use the build-time Node runtime. The downloaded representation is decoded
    # by HTTP, so the viewer needs no additional JavaScript or WASM decoder.
    return subprocess.run([node, '-e', """
        const zlib = require('node:zlib'), fs = require('node:fs');
        const input = fs.readFileSync(0);
        const encoded = zlib.brotliCompressSync(input, {
            params: {[zlib.constants.BROTLI_PARAM_QUALITY]: 11}
        });
        if (!zlib.brotliDecompressSync(encoded).equals(input)) throw Error('Invalid Brotli output');
        process.stdout.write(encoded);
    """], input=raw, stdout=subprocess.PIPE, check=True).stdout


def write_brotli_sidecars(root, paths):
    node = shutil.which('node')
    if not node:
        return
    for relative in sorted(set(paths)):
        if not text_brotli_asset(relative):
            continue
        source = safe_join(root, relative)
        sidecar = source.with_name(source.name + '.br')
        if not source.is_file() or source.stat().st_size < 1024:
            continue
        if sidecar.is_file() and sidecar.stat().st_size:
            continue
        raw = source.read_bytes()
        compressed = brotli_bytes(node, raw)
        if len(compressed) < len(gzip.compress(raw, compresslevel=5, mtime=0)):
            write_changed(sidecar, compressed)


def optimize_markers(root, manifest):
    """Lossless per-channel atlases; raw frames remain available for older clients."""
    try:
        from PIL import Image, features
    except ImportError:
        write_changed(root/'data/markers.json', encode(manifest))
        print('未安装 Pillow，保留独立 marker PNG；安装 pillow 后可生成图集。', file=__import__('sys').stderr)
        return []
    result = copy.deepcopy(manifest)
    outputs = []
    early = (manifest.get('hit_window_units') or {}).get('early', -155)
    default_hit = int(-early // (manifest.get('units_per_frame') or 10))
    node = shutil.which('node')
    for design in result.get('designs', []):
        channels = {'MA': design['ma'], **{'H'+str(k): v for k,v in design['h'].items()}}
        hit_channels = [int(k) for k, n in design['h'].items() if n and str(k) in ('1', '2', '3', '4')]
        burst = 'H' + str(max(hit_channels)) if hit_channels else None
        atlases = {}
        for channel, count in channels.items():
            if not count:
                continue
            relatives = [f"{design['dir']}/{design['prefix']}_{channel}{i:02d}.png" for i in range(count)]
            paths = [safe_join(root / 'markers', name) for name in relatives]
            if not all(path.is_file() for path in paths):
                continue
            identity = [[p.stat().st_size, sha256_file(p)] for p in paths]
            cache = root / '.build-state/marker-atlases' / (hashlib.sha256(str(design['id']).encode()).hexdigest()+'-'+channel+'.json')
            hit = (design.get('timing') or {}).get('ma_hit_frame', default_hit)
            needed = min(count, max(1, hit + 1)) if channel == 'MA' else count
            webp = channel in ('MA', burst) and features.check('webp')
            schema = (8 if node else 7) if design['id'] == 'tm0004' else 4
            try:
                saved = json.loads(cache.read_bytes())
                if (saved.get('schema') == schema and saved.get('webp') == webp and saved['identity'] == identity and saved.get('needed') == needed
                        and all(safe_join(root/'markers', f).is_file() for f in marker_atlas_files(saved['atlas']))):
                    atlases[channel] = saved['atlas']; outputs.extend(marker_atlas_files(saved['atlas'])); continue
            except (OSError, ValueError, KeyError):
                pass
            images = []
            for source in paths:
                with Image.open(source) as image:
                    if image.width > 512 or image.height > 512:
                        raise ValueError('Marker frame dimensions exceed budget')
                    images.append(image.convert('RGBA'))
            width = max(i.width for i in images); height = max(i.height for i in images)
            columns = min(8, count); rows = (count + columns - 1) // columns
            atlas = Image.new('RGBA', (columns*(width+4), rows*(height+4)))
            if atlas.width * atlas.height > 4*1024*1024:
                raise ValueError('Marker atlas exceeds pixel budget')
            rects = []
            for i,image in enumerate(images):
                x = (i % columns)*(width+4)+2; y = (i // columns)*(height+4)+2
                atlas.paste(image, (x,y))
                # Extrude edge pixels so scaled crops match the original image clamp.
                atlas.paste(image.crop((0,0,1,image.height)).resize((2,image.height), Image.Resampling.NEAREST), (x-2,y))
                atlas.paste(image.crop((image.width-1,0,image.width,image.height)).resize((2,image.height), Image.Resampling.NEAREST), (x+image.width,y))
                atlas.paste(atlas.crop((x-2,y,x+image.width+2,y+1)).resize((image.width+4,2), Image.Resampling.NEAREST), (x-2,y-2))
                atlas.paste(atlas.crop((x-2,y+image.height-1,x+image.width+2,y+image.height)).resize((image.width+4,2), Image.Resampling.NEAREST), (x-2,y+image.height))
                rects.append([x,y,image.width,image.height,image.getchannel('A').getextrema()[1]/255])
                image.close()
            def save_sheet(content, extension, variant=''):
                digest = hashlib.sha256(content).hexdigest()[:20]
                relative = f"{design['dir']}/{design['prefix']}_{channel}{variant}.{digest}.{extension}"
                write_changed(root/'markers'/relative, content)
                return relative

            png = io.BytesIO()
            atlas.save(png, 'PNG', optimize=True)
            full_png = png.getvalue()
            metadata = dict(file=save_sheet(full_png, 'png'), width=atlas.width, height=atlas.height, rects=rects)
            playback_height = ((needed + columns - 1) // columns) * (height + 4)
            if webp or playback_height < atlas.height:
                # Retain full PNGs for older viewers and later frames. Keep every
                # pixel and the original border of every rectangle used at startup.
                with atlas.crop((0, 0, atlas.width, playback_height)) as sheet:
                    best = full_png
                    ext = 'png'
                    if playback_height < atlas.height:
                        prefix = io.BytesIO()
                        sheet.save(prefix, 'PNG', optimize=True)
                        best = prefix.getvalue()
                    if webp:
                        alternate = io.BytesIO()
                        sheet.save(alternate, 'WEBP', lossless=True, exact=True, method=4)
                        data = alternate.getvalue()
                        if len(data) < len(best) and data[12:16] == b'VP8L':
                            # Older Pillow/libwebp builds may discard transparent RGB.
                            with Image.open(io.BytesIO(data)) as check:
                                if check.convert('RGBA').tobytes() == sheet.tobytes():
                                    best, ext = data, 'webp'
                    if len(best) < len(full_png):
                        playback = dict(file=save_sheet(best, ext), height=playback_height)
                        if design['id'] == 'tm0004' and sheet.width*sheet.height <= 1024*1024:
                            from marker_blocks import pack_sheet
                            packed = pack_sheet(sheet)
                            gzip_blocks = gzip.compress(packed, compresslevel=9, mtime=0)
                            compressed = brotli_bytes(node, packed) if node else b''
                            if compressed and len(compressed) < min(len(gzip_blocks), len(best)):
                                # Keep negotiated URLs separate from legacy .bin references.
                                blocks = save_sheet(gzip_blocks, 'bin', '_br')
                                write_changed(root/'markers'/(blocks + '.br'), compressed)
                                playback.update(blocks=blocks, brotli=hashlib.sha256(compressed).hexdigest())
                            elif len(gzip_blocks) < len(best):
                                playback['blocks'] = save_sheet(gzip_blocks, 'bin')
                        metadata['playbackSheet'] = playback
            atlas.close()
            atlases[channel] = metadata; outputs.extend(marker_atlas_files(metadata))
            write_changed(cache, encode(dict(schema=schema, webp=webp, needed=needed, identity=identity, atlas=metadata)))
        design['atlases'] = atlases
    write_changed(root/'data/markers.json', encode(result))
    return outputs


def compact_web_scripts(root, html):
    # Only eagerly loaded, unversioned build inputs. Keep template-only and extension scripts intact.
    eager = re.sub(r'<!--.*?-->|<template\b[^>]*>.*?</template>', '', html, flags=re.S | re.I)
    scripts = []
    for tag in re.findall(r'<script\b[^>]*>', eager, flags=re.I):
        match = re.search(r'\ssrc="(static/[\w-]+\.js)\?', tag)
        if match and not re.search(r'\bintegrity\s*=', tag, re.I) and 'data-site-extension' not in tag:
            path = safe_join(root, match[1])
            if path.name not in (STORY_INDEX, 'background-stories-data.js', 'marker-preload.js') and path not in scripts:
                scripts.append(path)
    tools = Path(__file__).resolve().parent/'browser'
    node = shutil.which('node')
    if scripts and node and (tools/'node_modules/terser/package.json').is_file():
        inputs = [path.read_text(encoding='utf-8') for path in scripts]
        result = subprocess.run([node, str(tools/'minify-web.mjs'), '--stdin'],
                                input=encode(inputs), stdout=subprocess.PIPE, check=True)
        for path, code in zip(scripts, json.loads(result.stdout), strict=True):
            write_changed(path, code.encode('utf-8'))


def bundle_frontend(root, html, version):
    """Bundle each declared group, keeping assets in templates lazy."""
    preserved = re.compile(r'<!--.*?-->|<template id="[\w-]+">.*?</template>', re.S)
    formats = {
        'js': (r'<script src="(static/[\w-]+\.js)\?[^"<>]*"></script>',
               b';\n', '<script src="{url}"></script>'),
        'css': (r'<link rel="stylesheet" href="(static/[\w-]+\.css)\?[^"<>]*"\s*/?>',
                b'\n', '<link rel="stylesheet" href="{url}">'),
    }
    # The bootstrap ends with optional-assets.js. In recording mode its parser-inserted
    # script installs presets before the browser reaches the separate controls bundle.
    for name, extension in (('player-bootstrap', 'js'), ('player-controls', 'js'), ('player-styles', 'css')):
        pattern, separator, tag = formats[extension]
        block = re.search(fr'<!-- {name} -->(.*?)<!-- /{name} -->', html, re.S)
        if not block:
            continue
        eager = preserved.sub('', block[1])
        paths = re.findall(pattern, eager)
        if len(paths) < 2 or re.sub(pattern, '', eager).strip():
            continue
        code = separator.join(safe_join(root, path).read_bytes() for path in paths)
        if extension == 'css' and re.search(rb'@(?:import|charset|namespace)\b', code, re.I):
            continue
        relative = f'static/{name}.{extension}'
        write_changed(root/relative, code)
        retained = preserved.findall(block[1])
        retained.append(tag.format(url=f'{relative}?v={version}'))
        html = html[:block.start()] + '\n  '.join(retained) + html[block.end():]
    return html


def hash_frontend(root):
    html = (root/'index.html').read_text(encoding='utf-8')
    version = app_version()
    story_tag = '<template id="story-index">'
    html = re.sub(r'<link data-story-keys[^>]*>', '', html)
    story_index = root/'static'/STORY_INDEX
    if story_tag in html and story_index.is_file():
        try:
            keys, complete = parse_index(story_index.read_text(encoding='utf-8'))
        except ValueError:
            pass  # Custom index scripts use the original loader.
        else:
            write_changed(root/'static/background-story-keys.json', encode(list(keys)))
            flag = ' data-complete' if complete else ''
            hint = f'<link data-story-keys{flag} href="static/background-story-keys.json?v={version}">'
            html = html.replace(story_tag, story_tag + hint, 1)
    samples = [f'{name}.{ext}' for name in ('don', 'ka') for ext in ('ogg', 'mp3', 'wav', 'm4a')
               if (root/'media/se'/f'{name}.{ext}').is_file()]
    sample_meta = f'  <meta name="jubeat-taiko-samples" content="{" ".join(samples)}">\n'
    html = re.sub(r'^  <meta name="jubeat-taiko-samples" content="[^"\n]*">\n', '', html, flags=re.M)
    html = html.replace('<head>\n', '<head>\n' + sample_meta, 1)
    # Only the default skin is known before reading the user's settings. The helper
    # skips these hints when a different design or a native preference bridge is active.
    html = re.sub(r'^  <script (?:async )?data-marker-preload .*?</script>\n', '', html, flags=re.M)
    html = re.sub(r'^  <script data-marker-start>.*?</script>\n', '', html, flags=re.M | re.S)
    marker_hint = ''
    manifest_path = root / 'data/markers.json'
    if manifest_path.is_file() and (root / 'static/marker-preload.js').is_file():
        designs = json.loads(manifest_path.read_bytes()).get('designs', [])
        default = next((d for d in designs if d['id'] == 'tm0004'), {})
        atlases = default.get('atlases', {})
        tiers = [int(t) for t, n in default.get('h', {}).items() if n and t in ('1', '2', '3', '4')]
        hit = atlases.get('H' + str(max(tiers))) if tiers else None
        if 'MA' in atlases and hit:
            approach = atlases['MA'].get('playbackSheet', atlases['MA'])
            sheets = (approach, hit.get('playbackSheet', hit))
            urls = ' '.join(quote(s['file']) for s in sheets)
            blocks = ' '.join(quote(s.get('blocks', s['file'])) for s in sheets)
            marker_hint = f'  <script data-marker-preload defer fetchpriority="low" data-design="tm0004" data-sheets="{urls}" data-blocks="{blocks}" src="static/marker-preload.js?v={version}"></script>\n'
            # Only embed the project's trusted helper. Custom and older hosts can use the external copy.
            helper = (root/'static/marker-preload.js').read_text(encoding='utf-8').strip()
            trusted = Path(__file__).resolve().parents[1]/'jubeat_viewer/player/static/marker-preload.js'
            if helper == trusted.read_text(encoding='utf-8').strip() and '</script' not in helper.lower():
                marker_hint += f'  <script data-marker-start>{helper}</script>\n'
    # Start the largest immutable shards before the reader's request queue fills.
    html = re.sub(r'^  <link data-version-preload [^>]*>\n', '', html, flags=re.M)
    catalog = root/'data/library.json'
    indexes = json.loads(catalog.read_bytes()).get('versionIndexes', []) if catalog.is_file() else []
    shards = []
    if indexes:
        sizes = []
        for path in indexes:
            if path.startswith('data/versions/') and text_brotli_asset(path):
                part = safe_join(root, path)
                if part.is_file():
                    size = part.stat().st_size
                    if size >= 32 * 1024:
                        sizes.append((size, path))
        shards = [f'  <link data-version-preload rel="preload" as="fetch" href="{quote(path)}" crossorigin="anonymous" fetchpriority="high">\n'
                  for _, path in sorted(sizes, reverse=True)[:12]]
    # Let the first-beat atlases enter the connection queue before the catalog preloads.
    html = html.replace('<head>\n', '<head>\n' + marker_hint + ''.join(shards), 1)
    compact_web_scripts(root, html)
    html = bundle_frontend(root, html, version)
    for relative in frontend_paths(html):
        if canonical_frontend(relative) != relative:
            continue
        source = safe_join(root, relative)
        data = source.read_bytes(); digest = hashlib.sha256(data).hexdigest()[:20]
        alias = relative + '.' + digest + source.suffix
        write_changed(root/alias, data)
        html = html.replace(relative+'?', alias+'?')
    write_brotli_sidecars(root, frontend_paths(html).union(indexes))
    write_changed(root/'index.html', html.encode('utf-8'))


def record_web_assets(root):
    from site_gc import record_snapshot
    catalog=json.loads((root/'data/library.json').read_bytes())
    paths=set(catalog.get('versionIndexes',[]))
    parts=[catalog]
    for relative in catalog.get('versionIndexes',[]):
        path=safe_join(root,relative)
        if path.is_file():parts.append(json.loads(path.read_bytes()))
    for part in parts:
        for song in part['songs']:paths.update(song.get('assets',{}).values())
    for design in json.loads((root/'data/markers.json').read_bytes()).get('designs',[]):
        paths.update('markers/'+f for a in design.get('atlases',{}).values() for f in marker_atlas_files(a))
    record_snapshot(root,paths)
