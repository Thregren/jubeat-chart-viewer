"""开放目录曲库：只读 JSON 索引和显式资源路径，不打开 MCZ 或旧索引缓存。"""
from __future__ import annotations

import json
import re
from pathlib import Path

FORMAT = 'jubeat-directory-v1'
MAX_INDEX = 8 * 1024 * 1024
MAX_CATALOG = 32 * 1024 * 1024
_UNSAFE_ASSET_NAME = re.compile(r"(?:^|/)\.{0,2}(?:/|$)|[\\:\x00-\x1f]")


def asset_name(name: str) -> str:
    """Validate the relative path before resolving it at access time."""
    if not isinstance(name, str) or _UNSAFE_ASSET_NAME.search(name):
        raise ValueError('无效目录资源路径')
    return name


def asset_path(root: Path, name: str) -> Path:
    """曲库内相对路径 → 绝对路径，解一次符号链接防止越界（打开文件时用）。"""
    name = asset_name(name)
    root = root.resolve()
    path = (root / name).resolve()
    if root not in path.parents:
        raise ValueError('目录资源越界')
    return path


def read_index(path: Path, budget: int = MAX_INDEX):
    limit = min(MAX_INDEX, budget)
    with path.open("rb") as stream:
        raw = stream.read(limit + 1)
    if len(raw) > limit:
        raise ValueError('曲库累计索引过大' if budget < MAX_INDEX else '曲库索引过大')
    data = json.loads(raw.decode("utf-8"))
    if not isinstance(data, dict) or data.get('format') != FORMAT or not isinstance(data.get('songs'), list):
        raise ValueError('不是受支持的目录曲库索引')
    return data, len(raw)


def load_directory(root: Path):
    root = root.resolve()
    manifest, total_bytes = read_index(root / 'data/library.json')
    return merge_directory(root, manifest, total_bytes)


def merge_directory(root: Path, manifest: dict, total_bytes: int):
    indexes = manifest.get('versionIndexes', [])
    if not isinstance(indexes, list) or len(indexes) > 256 or any(not isinstance(x, str) for x in indexes) or len(set(indexes)) != len(indexes):
        raise ValueError('版本索引清单无效')
    catalogs = [manifest]
    total_songs = len(manifest["songs"])
    for name in indexes:
        if not isinstance(name, str) or not name.startswith('data/versions/') or not name.endswith('.json'):
            raise ValueError('版本索引路径无效')
        path = asset_path(root, name)
        if path.is_file():  # 允许只安装部分版本包。
            part, size = read_index(path, MAX_CATALOG - total_bytes)
            total_bytes += size
            total_songs += len(part['songs'])
            if total_songs > 50000:
                raise ValueError('曲库曲目数过大')
            catalogs.append(part)
    songs, seen, assets = [], set(), set()
    for catalog in catalogs:
        for song in catalog['songs']:
            if not isinstance(song, dict) or not isinstance(song.get('id'), str) or song['id'] in seen:
                raise ValueError('曲目ID无效或重复')
            asset_name(song['id'])
            if not isinstance(song.get('title'), str) or not isinstance(song.get('version'), str):
                raise ValueError('曲目标题或版本无效')
            if not isinstance(song.get('charts'), list) or len(song['charts']) > 32:
                raise ValueError('谱面清单无效')
            if not song['charts'] and song.get('resourceOnly') is not True:
                raise ValueError('无谱条目必须标注resourceOnly')
            if not isinstance(song.get('assets'), dict):
                raise ValueError('资源清单无效')
            for name in song['assets'].values():
                asset_name(name)
                assets.add(name)
            if any(not isinstance(c, dict) or not isinstance(c.get('code'), str)
                   or '/' in c['code'] or not c['code'] or 'chart:' + c['code'] not in song['assets']
                   for c in song['charts']):
                raise ValueError('谱面缺少显式资源路径')
            if not isinstance(song.get('missing', []), list) or any(not isinstance(x, str) for x in song.get('missing', [])):
                raise ValueError('缺失素材清单无效')
            seen.add(song['id']); songs.append(song)
    if len(songs) > 50000:
        raise ValueError('曲库曲目数过大')
    return dict(format=FORMAT, version=1, songs=songs, versionIndexes=indexes,
                versions=sorted({s['version'] for s in songs} | {v for c in catalogs for v in c.get('versions', [])})), assets
