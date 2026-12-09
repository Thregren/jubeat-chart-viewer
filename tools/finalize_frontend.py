"""Keep generated entry pages aligned with the final deployed viewer shell."""
from html.parser import HTMLParser
from pathlib import Path
import argparse
import re
import sys
from urllib.parse import unquote, urlsplit

VIDEO_RENDERER = 'static/video-render.html'
VIDEO_RENDERER_META = '<meta name="jubeat-video-renderer" content="1">'

# 原子写只有 jubeat_viewer/player/media.py 一份。
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / 'jubeat_viewer/player'))


def write(path, text):
    """入口页写入：内容没变就不动；权限沿用目标文件原来的（mode=None）。"""
    from media import write_atomic
    write_atomic(path, text.encode('utf-8'), mode=None, skip_identical=True)


class Tags(HTMLParser):
    def __init__(self, text):
        super().__init__()
        self.metadata = []
        self.entries = []
        self.catalog_preloads = []
        self.feed(text)

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == 'script' and 'data-site-extension' in attrs:
            if not attrs.get('src'):
                raise ValueError('Deployment extensions require an external script')
            self.entries.append((attrs['src'], self.get_starttag_text() + '</script>'))
        if tag == 'link' and attrs.get('rel') == 'preload' and attrs.get('as') == 'fetch':
            path = urlsplit(attrs.get('href') or '').path
            if 'data-version-preload' in attrs or path.endswith('/library.json'):
                self.catalog_preloads.append(self.get_starttag_text())
        if tag == 'meta' and (
            attrs.get('name', '').startswith(('jubeat-share-', 'twitter:'))
            or attrs.get('name') == 'description'
            or attrs.get('property', '').startswith('og:')
            or attrs.get('itemprop') in {'name', 'description', 'image'}
        ) or tag == 'link' and attrs.get('rel') == 'canonical':
            self.metadata.append(self.get_starttag_text())


def video_renderer(home):
    """Build the recording frame from the same layout, with no catalog startup traffic."""
    home = home.replace(VIDEO_RENDERER_META + '\n', '')
    tags = Tags(home)
    for tag in [*tags.catalog_preloads, *(tag for _, tag in tags.entries)]:
        home = home.replace(tag, '', 1)
    # The recording document lives under static/. Share the same URL base for chart assets.
    home = re.sub(r"""((?:src|href)=["'])(static/|data/)""", lambda m: m[1] + '../' + m[2], home)
    metadata = '<meta name="jubeat-share-root" content="../"><meta name="robots" content="noindex">'
    return home.replace('</head>', metadata + '\n</head>', 1)


def finalize(site, previous=None):
    site = Path(site).resolve()
    entry = site / 'index.html'
    if not entry.is_file():
        return {'extensions': 0, 'share_pages': 0}
    home = entry.read_text(encoding='utf-8')
    home_tags = Tags(home)
    present = {src for src, _ in home_tags.entries}
    entries = home_tags.entries.copy()
    if previous and (Path(previous) / 'index.html').is_file():
        entries += Tags((Path(previous) / 'index.html').read_text(encoding='utf-8')).entries
    unique = {}
    extension_ids = set()
    for src, tag in entries:
        marker = re.search(r'data-site-extension=["\']([^"\']+)["\']', tag)
        if marker and marker[1] in extension_ids:
            continue
        if marker:
            extension_ids.add(marker[1])
        url = urlsplit(src)
        path = unquote(url.path).lstrip('/')
        target = site / path
        if url.scheme or url.netloc or not path.startswith('static/') or not target.resolve().is_relative_to(site) or not target.is_file():
            raise ValueError('Deployment extension asset missing or unsafe: ' + src)
        unique.setdefault(src, tag)
    for src, tag in unique.items():
        if src not in present:
            if '</body>' not in home:
                raise ValueError('Viewer entry has no closing body')
            home = home.replace('</body>', tag + '\n</body>', 1)
    home = home.replace(VIDEO_RENDERER_META + '\n', '')
    recording = None
    if 'id="video-export-code"' in home:
        recording = video_renderer(home)
        home = home.replace('</head>', VIDEO_RENDERER_META + '\n</head>', 1)
    shell = home
    for tag in home_tags.metadata:
        shell = shell.replace(tag, '')
    pages = {}
    for page in sorted((site / 'share').glob('*.html')):
        old = page.read_text(encoding='utf-8')
        metadata = Tags(old).metadata
        if not any('jubeat-share-song' in tag for tag in metadata):
            raise ValueError('Share page lacks song identity: ' + page.name)
        text = shell
        title = re.search(r'<title>.*?</title>', old, re.S)
        if title:
            text = re.sub(r'<title>.*?</title>', lambda _: title[0], text, count=1, flags=re.S)
        text = text.replace('</head>', '\n'.join(metadata) + '\n</head>', 1)
        # Keep server-rendered song information while copying all controls from home.
        for pattern in [r'<img\b[^>]*\bid="cover"[^>]*>', r'<h2\b[^>]*\bid="npTitle"[^>]*>.*?</h2>', r'<div\b[^>]*\bid="npArtist"[^>]*>.*?</div>']:
            original = re.search(pattern, old, re.S)
            if original:
                text = re.sub(pattern, lambda _: original[0], text, count=1, flags=re.S)
        text = re.sub(r'((?:src|href)=["\'])(static/|data/versions/|data/library\.json)', lambda m: m[1] + '../' + m[2], text)
        pages[page] = text
    # Validate every page before writing anything. Call inside SiteTransaction.
    if recording is not None:
        write(site / VIDEO_RENDERER, recording)
    write(entry, home)
    for page, text in pages.items():
        write(page, text)
    return {'extensions': len(unique), 'share_pages': len(pages)}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--site', required=True, type=Path)
    parser.add_argument('--previous', type=Path)
    args = parser.parse_args()
    print(finalize(args.site, args.previous))
