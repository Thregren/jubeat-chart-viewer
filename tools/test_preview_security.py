"""Static preview must not expose filesystem neighbors or hidden files."""
import functools
import gzip
import hashlib
import http.client
import tempfile
import threading
import unittest
from pathlib import Path
from serve import RangeHandler, BoundedHTTPServer

class PreviewSecurity(unittest.TestCase):
    def test_paths_index_symlinks_and_ranges(self):
        with tempfile.TemporaryDirectory() as directory:
            parent=Path(directory);root=parent/'site';root.mkdir()
            (parent/'secret').write_text('private')
            (root/'index.html').write_text('home');(root/'audio.ogg').write_bytes(b'0123456789')
            raw = b'{"songs": []}' + b' ' * 2048
            digest = hashlib.sha256(raw).hexdigest()[:20]
            route = f'/data/versions/v.{digest}.json'
            index = root / route.lstrip('/')
            index.parent.mkdir(parents=True)
            index.write_bytes(raw)
            palette = '/markers/test/TM_MA_br.' + 'a' * 20 + '.bin'
            atlas = root / palette.lstrip('/')
            atlas.parent.mkdir(parents=True)
            atlas.write_bytes(b'gzip marker')
            atlas.with_suffix('.bin.br').write_bytes(b'brotli marker')
            (root/'.env').write_text('private');(root/'listing').mkdir()
            (root/'link').symlink_to(parent/'secret')
            (root/'nested').mkdir();(root/'nested/index.html').symlink_to(parent/'secret')
            httpd=BoundedHTTPServer(('127.0.0.1',0),functools.partial(RangeHandler,directory=str(root)))
            thread=threading.Thread(target=httpd.serve_forever,daemon=True);thread.start()
            client=http.client.HTTPConnection(*httpd.server_address,timeout=3)
            try:
                for path in ['/link','/nested/','/.env','/%2eenv','/listing/']:
                    client.request('GET',path);response=client.getresponse()
                    self.assertEqual(response.status,404,path);self.assertNotIn(b'private',response.read())
                client.request('GET','/');response=client.getresponse();self.assertEqual((response.status,response.read()),(200,b'home'))
                client.request('GET','/audio.ogg',headers={'Range':'bytes=2-5'});response=client.getresponse()
                self.assertEqual((response.status,response.read()),(206,b'2345'))
                client.request('GET', route, headers={'Accept-Encoding': 'gzip'})
                response = client.getresponse()
                self.assertEqual(response.getheader('Content-Encoding'), 'gzip')
                self.assertEqual(response.getheader('Vary'), 'Accept-Encoding')
                tag = response.getheader('ETag')
                encoded = response.read()
                self.assertEqual(gzip.decompress(encoded), raw)
                self.assertEqual(encoded, gzip.compress(raw, compresslevel=5, mtime=0))
                client.request('HEAD', route, headers={'Accept-Encoding': 'gzip'})
                response = client.getresponse()
                self.assertEqual(int(response.getheader('Content-Length')), len(encoded))
                self.assertEqual(response.read(), b'')
                client.request('GET', route, headers={'Accept-Encoding': '*;q=1, gzip;q=0'})
                response = client.getresponse()
                self.assertIsNone(response.getheader('Content-Encoding'))
                self.assertEqual(response.read(), raw)
                client.request('GET', route, headers={'Accept-Encoding': 'gzip', 'Range': 'bytes=2-5'})
                response = client.getresponse()
                self.assertIsNone(response.getheader('Content-Encoding'))
                self.assertEqual((response.status, response.read()), (206, raw[2:6]))
                client.request('GET', route, headers={'If-None-Match': tag})
                response = client.getresponse()
                self.assertEqual((response.status, response.read()), (304, b''))
                client.request('GET', palette, headers={'Accept-Encoding':'gzip, br'})
                response = client.getresponse()
                self.assertEqual(response.getheader('Content-Encoding'), 'br')
                self.assertEqual(response.getheader('Vary'), 'Accept-Encoding')
                brotli_tag = response.getheader('ETag')
                self.assertEqual(response.read(), b'brotli marker')
                client.request('HEAD', palette, headers={'Accept-Encoding':'br', 'If-None-Match':brotli_tag})
                response = client.getresponse()
                self.assertEqual((response.status, response.read()), (304, b''))
                client.request('GET', palette, headers={'Accept-Encoding':'*;q=1, br;q=0', 'If-None-Match':brotli_tag})
                response = client.getresponse()
                self.assertIsNone(response.getheader('Content-Encoding'))
                self.assertEqual(response.getheader('Vary'), 'Accept-Encoding')
                self.assertEqual((response.status, response.read()), (200, b'gzip marker'))
                client.request('GET', palette, headers={'Accept-Encoding':'br', 'Range':'bytes=0-3'})
                response = client.getresponse()
                self.assertIsNone(response.getheader('Content-Encoding'))
                self.assertEqual((response.status, response.read()), (206, b'gzip'))
                js = root / 'static' / ('app.js.' + 'a' * 20 + '.js')
                js.parent.mkdir()
                js.write_bytes(b'const text = "original script";')
                sidecar = js.with_suffix('.js.br')
                opaque = b'precompressed response' * 100
                sidecar.write_bytes(opaque)
                client.request('GET', '/static/' + js.name, headers={'Accept-Encoding':'gzip, br'})
                response = client.getresponse()
                self.assertEqual(response.getheader('Content-Encoding'), 'br')
                self.assertEqual(response.getheader('Accept-Ranges'), 'none')
                self.assertIn('javascript', response.getheader('Content-Type'))
                self.assertEqual(response.read(), opaque)
                client.request('GET', '/static/' + js.name,
                               headers={'Accept-Encoding':'gzip, br', 'Range':'bytes=0-4'})
                response = client.getresponse()
                self.assertEqual((response.status, response.read()), (206, b'const'))
                index.write_bytes(b'x' * len(raw))
                client.request('GET', route, headers={'If-None-Match': tag})
                response = client.getresponse()
                self.assertEqual((response.status, response.read()), (200, index.read_bytes()))
            finally:
                client.close();httpd.shutdown();httpd.server_close();thread.join(3)

if __name__=='__main__':unittest.main()
