"""Exercise real PHP HTTP/cookie/SQLite behavior with isolated synthetic records."""
import argparse, concurrent.futures, http.client, json, os, pathlib, shutil, socket, subprocess, tempfile, time, sqlite3, hashlib
ROOT=pathlib.Path(__file__).resolve().parent.parent

def check_catalog_cache(catalog, versions, db_path, request, cookie):
    def select(song):
        return request({'event':'song','song':song,'chart':'EXT'},cookie)[0]

    def cache_state():
        with sqlite3.connect(db_path) as db:
            return dict(db.execute("SELECT key,value FROM meta WHERE key LIKE 'catalog%'"))

    def part(song):
        return json.dumps({'songs':[{'id':song,'title':song,'charts':[{'code':'EXT'}]}]}).encode()

    def alias(content):
        return versions/f"part.{hashlib.sha256(content).hexdigest()[:20]}.json"

    def publish(*files):
        data={'songs':[],'versionIndexes':[f'data/versions/{file.name}' for file in files]}
        data['catalogRevision']=hashlib.sha256(json.dumps(data).encode()).hexdigest()[:20]
        draft=catalog.with_suffix('.new')
        draft.write_text(json.dumps(data))
        draft.replace(catalog)

    # An incomplete content-addressed release keeps checking for missing parts.
    first, second = part('release/first'), part('release/second')
    a, b = alias(first), alias(second)
    a.write_bytes(first)
    publish(a,b)
    assert select('release/first')==200 and select('release/second')==422
    assert cache_state()['catalog:manifest']==''
    b.write_bytes(second)
    assert select('release/second')==200
    stable=cache_state()
    assert stable['catalog:manifest'] and stable['catalog:sources']==''
    assert select('release/first')==200 and cache_state()==stable

    # An old database has its rows and signature but no manifest key.
    with sqlite3.connect(db_path) as db:
        db.execute("DELETE FROM meta WHERE key='catalog:manifest'")
        db.execute("UPDATE meta SET value=? WHERE key='catalog:sources'",
                   (json.dumps([str(catalog),str(a),str(b)]),))
    assert select('release/second')==200 and cache_state()==stable

    publish(b)
    assert select('release/first')==422 and select('release/second')==200
    assert cache_state()['catalog']!=stable['catalog']
    publish(a,b)
    assert select('release/first')==200

    # A revision and a hash-like name alone cannot authorize the fast path.
    fake=versions/('part.'+'0'*20+'.json')
    fake.write_bytes(first)
    publish(fake)
    assert select('release/first')==200 and cache_state()['catalog:manifest']==''
    draft=fake.with_suffix('.new')
    draft.write_bytes(second)
    draft.replace(fake)
    assert select('release/first')==422 and select('release/second')==200

def main():
    ap=argparse.ArgumentParser();ap.add_argument('--php',default='php');args=ap.parse_args()
    with tempfile.TemporaryDirectory(prefix='jv-visitors-') as tmp:
        root=pathlib.Path(tmp);private=root/'private';private.mkdir();endpoint=root/'index.php';shutil.copy2(ROOT/'deploy/visitors/endpoint.php',endpoint)
        for helper in ['visitor-storage.php','visitor-catalog.php']:shutil.copy2(ROOT/'deploy/visitors'/helper,root/helper)
        catalog=root/'library.json';catalog.write_text(json.dumps({'songs':[
            {'id':'version/song.mcz','title':'Test Song','charts':[{'code':'EXT'}]},
            {'id':'version/retry.mcz','title':'Retry Song','charts':[{'code':'EXT'}]}
        ]}))
        with socket.socket() as s:s.bind(('127.0.0.1',0));port=s.getsockname()[1]
        env=os.environ|{'VISITOR_STATS_ROOT':str(private),'VISITOR_STATS_ORIGIN':'https://viewer.test','VISITOR_STATS_CATALOG':str(catalog),
            # Aggregates are cached for 45 s in production; the assertions below
            # expect every request to observe its own effect immediately.
            'VISITOR_STATS_CACHE_TTL':'0'}
        maintenance=ROOT/'deploy/visitors/maintenance.php'
        def flush(*extra):
            return subprocess.run([args.php,str(maintenance),'--root',str(private),*extra],capture_output=True,text=True)
        with (root/'php.log').open('wb') as log:
            process=subprocess.Popen([args.php,'-S',f'127.0.0.1:{port}','-t',str(root)],env=env,stdout=log,stderr=log)
            def request(event=None,cookie=None,origin='https://viewer.test',raw=None,ua='Fixture UA\t1'):
                c=http.client.HTTPConnection('127.0.0.1',port,timeout=8);headers={'User-Agent':ua,'Origin':origin};body=None
                if event is not None or raw is not None:body=raw if raw is not None else json.dumps(event);headers['Content-Type']='application/json'
                if cookie:headers['Cookie']=cookie
                c.request('POST' if body is not None else 'GET','/index.php',body=body,headers=headers);r=c.getresponse();data=r.read();out=(r.status,dict(r.getheaders()),json.loads(data));c.close();return out
            try:
                for _ in range(100):
                    try:status,_,counts=request();break
                    except OSError:time.sleep(.05)
                # Public aggregate exposes exactly these fields; the chart-load
                # counters are part of the "about" panel contract.
                assert status==200 and counts=={'visitors':0,'today_visitors':0,'views':0,'chart_loads':0,
                    'today_chart_loads':0,'popular_songs':[]},(status,counts)
                before=request()[2]
                status,headers,counts=request({'event':'page'});assert status==200
                assert counts['visitors']==before['visitors']+1 and counts['today_visitors']==before['today_visitors']+1 and counts['views']==before['views']+1,(before,counts)
                assert counts['popular_songs']==[]
                cookie=headers['Set-Cookie'].split(';')[0];assert all(k in headers['Set-Cookie'].lower() for k in ['secure','httponly','samesite=lax'])
                dedup_before=request()[2]
                assert request({'event':'page'},cookie)[2]==dedup_before  # repeated page: delta 0
                # Song selection feeds both the public 7-day ranking and the
                # chart-load counters; one browser's repeat does neither twice.
                before=request()[2]
                status,_,loaded=request({'event':'song','song':'version/song.mcz','chart':'EXT'},cookie)
                assert status==200 and loaded['visitors']==before['visitors'],(status,loaded,before)
                assert loaded['chart_loads']==before['chart_loads']+1,(before,loaded)
                assert loaded['today_chart_loads']==before['today_chart_loads']+1,(before,loaded)
                # Repeated selections from one browser within the deduplication
                # window must not inflate visitors or the ranking projection.
                dedup_before=request()[2]
                assert request({'event':'song','song':'version/song.mcz','chart':'EXT'},cookie)[2]==dedup_before
                retry={'event':'song','song':'version/retry.mcz','chart':'EXT','id':'chart-load-retry-0001'}
                assert request(retry,cookie)[0]==200
                assert request(retry,cookie)[0]==200
                # A plain duplicate within 10 seconds does not reach the log or
                # projection, while the stable-ID retry above is not discarded.
                with sqlite3.connect(private/'visitors.sqlite') as db:db.execute('UPDATE visitors SET last_at=0')
                assert request({'event':'song','song':'version/retry.mcz','chart':'EXT'},ua='Googlebot/2.1')[0]==200
                with sqlite3.connect(private/'visitors.sqlite') as db:db.execute('UPDATE visitors SET last_at=0')
                assert request({'event':'song','song':'version/retry.mcz','chart':'EXT'})[0]==200
                before=request()[2]
                status,_,funnel=request({'event':'library_ready','bucket':'lt500'},cookie);assert status==200 and funnel==before,(status,funnel,before)
                assert request({'event':'page'},cookie,origin='https://foreign.test')[0]==403
                assert request({'event':'unknown'},cookie)[0]==400
                assert request({'event':'song','song':'../../secret','chart':'EXT'},cookie)[0]==422
                assert request({'event':'song','song':'version/song.mcz','chart':'NOPE'},cookie)[0]==422
                assert request(raw='x'*2049)[0]==413
                assert request(raw='not json')[0]==400
                before=request()[2]
                forged=request({'event':'page'},'jv_visitor=forged')
                assert forged[0]==200 and forged[2]['visitors']==before['visitors']+1,(before,forged)
                assert 'jv_visitor=' in forged[1].get('Set-Cookie','')
                # Events sit in the outbox until cron drains them: flush first,
                # then the daily JSONL must contain every accepted event once.
                assert flush('--flush').returncode==0
                logs=list(private.glob('visits-*.log'));assert len(logs)==1
                records=[json.loads(line) for line in logs[0].read_text().splitlines()];assert len(records)==7,records
                song=next(x for x in records if x['event']=='song')
                assert song['song']=='version/song.mcz' and song['title']=='Test Song' and song['chart']=='EXT'
                assert song['device']=='未知' and song['browser']=='其他/未知'
                assert all('ip' not in record and 'ua' not in record for record in records)
                ready=next(x for x in records if x['event']=='library_ready');assert ready['bucket']=='lt500'
                assert all('jv_visitor' not in json.dumps(x) for x in records)
                status,_,popular=request();assert status==200 and popular['popular_songs']==[
                    {'song':'version/retry.mcz','title':'Retry Song','selections':2},
                    {'song':'version/song.mcz','title':'Test Song','selections':1}
                ]
                # The public seven-day ranking is bounded: 35 distinct songs
                # inserted below must be truncated by the backend projection cap.
                with sqlite3.connect(private/'visitors.sqlite') as db:
                    db.executemany('INSERT INTO song_events(event_id,at,song,title,chart,bot) VALUES(?,?,?,?,?,0)',
                        [(f'hot-{index:02d}',int(time.time())-index,f'hot/song-{index:02d}',f'Hot {index:02d}','EXT') for index in range(35)])
                ranked=request()[2]['popular_songs']
                assert len(ranked)==30,len(ranked)
                # Shanghai midnight boundary and daily unique identities; do not alter cumulative counts.
                boundary_before=request()[2]
                with sqlite3.connect(private/'visitors.sqlite') as db:
                    cookie_id=hashlib.sha256(cookie.split('=',1)[1].split('.',1)[0].encode()).hexdigest()
                    other_id=db.execute('SELECT id FROM visitors WHERE id != ?', (cookie_id,)).fetchone()[0]
                    shanghai_today=((int(time.time())+8*3600)//86400)*86400-8*3600
                    db.execute('UPDATE visitors SET last_seen=? WHERE id=?',(shanghai_today-1,cookie_id))
                    db.execute('UPDATE visitors SET last_seen=? WHERE id=?',(shanghai_today,other_id))
                status,_,day_counts=request();assert status==200
                assert day_counts['visitors']==boundary_before['visitors'],(boundary_before,day_counts)
                assert day_counts['views']==boundary_before['views'],(boundary_before,day_counts)
                assert day_counts['today_visitors']==boundary_before['today_visitors']-1,(boundary_before,day_counts)
                # A new event from a known browser restores that visitor to today without increasing history.
                restore_before=request()[2]
                restored=request({'event':'page'},cookie)
                assert restored[0]==200 and restored[2]['visitors']==restore_before['visitors'],(restore_before,restored)
                assert restored[2]['today_visitors']==restore_before['today_visitors']+1,(restore_before,restored)
                with sqlite3.connect(private/'visitors.sqlite') as db:db.execute('UPDATE visitors SET last_seen=?',(int(time.time()),))
                # Concurrent distinct browsers never lose increments; service restarts preserve totals.
                conc_before=request()[2]
                with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
                    results=list(pool.map(lambda _:request({'event':'page'}),range(12)))
                assert all(x[0]==200 for x in results)
                conc_after=request()[2]
                assert conc_after['visitors']==conc_before['visitors']+12,(conc_before,conc_after)
                assert conc_after['today_visitors']==conc_before['today_visitors']+12,(conc_before,conc_after)
                process.terminate();process.wait(timeout=5)
                process=subprocess.Popen([args.php,'-S',f'127.0.0.1:{port}','-t',str(root)],env=env,stdout=log,stderr=log)
                for _ in range(100):
                    try:counts=request()[2];break
                    except OSError:time.sleep(.05)
                assert {k:counts[k] for k in ('visitors','today_visitors','views')}=={k:conc_after[k] for k in ('visitors','today_visitors','views')},(conc_after,counts)
                # The same event ID, including a lost first Set-Cookie, has one effect.
                event={'event':'page','id':'stable-retry-event-0001'}
                status,headers,retry_counts=request(event);assert status==200
                retry_cookie=headers['Set-Cookie'].split(';')[0]
                status,headers,duplicate_counts=request(event);assert status==200 and retry_counts==duplicate_counts
                assert headers['Set-Cookie'].split(';')[0]==retry_cookie
                def database_snapshot():
                    with sqlite3.connect(private/'visitors.sqlite') as db:return list(db.iterdump())
                before=database_snapshot()
                request();request()
                assert database_snapshot()==before
                # Drain whatever the request path left pending, so the snapshot
                # below is the complete log the replay has to reproduce.
                assert flush('--flush').returncode==0
                # Replay after a crash between append and outbox acknowledgement; recover partial tails.
                with sqlite3.connect(private/'visitors.sqlite') as db:db.execute('UPDATE events SET exported=0')
                records_before=logs[0].read_bytes()
                with logs[0].open('ab') as file:file.write(b'{"partial":')
                result=flush('--flush')
                assert result.returncode==0,result.stderr
                assert logs[0].read_bytes()==records_before
                # Export failure leaves a durable event for the next flush, without changing counters twice.
                backup=logs[0].with_suffix('.saved');logs[0].rename(backup);logs[0].mkdir()
                status,_,after_failure=request({'event':'page','id':'pending-export-event-0002'})
                assert status==200 and after_failure['visitors']==retry_counts['visitors']+1
                with sqlite3.connect(private/'visitors.sqlite') as db:assert db.execute('SELECT count(*) FROM events WHERE exported=0').fetchone()[0]==1
                logs[0].rmdir();backup.rename(logs[0])
                result=subprocess.run([args.php,str(maintenance),'--root',str(private),'--flush'],capture_output=True,text=True)
                assert result.returncode==0,result.stderr
                with sqlite3.connect(private/'visitors.sqlite') as db:assert db.execute('SELECT count(*) FROM events WHERE exported=0').fetchone()[0]==0
                assert sum(json.loads(line).get('event_id')=='pending-export-event-0002' for line in logs[0].read_text().splitlines())==1
                expired=private/'visits-2000-01-01.log';expired.write_text('{}\n')
                result=subprocess.run([args.php,str(maintenance),'--root',str(private)],capture_output=True,text=True)
                assert result.returncode==0 and expired.exists()
                result=subprocess.run([args.php,str(maintenance),'--root',str(private),'--apply'],capture_output=True,text=True)
                assert result.returncode==0 and not expired.exists() and request()[2]==after_failure
                versions=root/'data/versions';versions.mkdir(parents=True)
                part=versions/'版本 (plus)+.json';part.write_text(json.dumps({'songs':[{'id':'directory/song','title':'Split Song','charts':[{'code':'ADV'}]}]}))
                catalog.write_text(json.dumps({'format':'jubeat-directory-v1','songs':[],'versionIndexes':['data/versions/版本 (plus)+.json','data/versions/missing.json']}))
                status,_,counts=request({'event':'song','song':'directory/song','chart':'ADV'},cookie);assert status==200 and counts['visitors']==after_failure['visitors'],(status,counts)
                missing=versions/'missing.json';missing.write_text(json.dumps({'songs':[{'id':'directory/added','title':'New Version','charts':[{'code':'EXT'}]}]}))
                assert request({'event':'song','song':'directory/added','chart':'EXT'},cookie)[0]==200
                check_catalog_cache(catalog,versions,private/'visitors.sqlite',request,cookie)
                # Unknown chart names consume quota before filesystem catalog work.
                # Corrupt the catalog after quota exhaustion: rejection must remain 429, not 503.
                before_limit=request()[2]
                for _ in range(121):
                    status,headers,_=request({'event':'song','song':'directory/not-installed','chart':'EXT'},cookie)
                    if status==429:break
                    assert status==422,status
                assert status==429 and headers['Retry-After']=='60'
                assert {k:request()[2][k] for k in ('visitors','today_visitors','views')}=={k:before_limit[k] for k in ('visitors','today_visitors','views')}
                catalog.write_text(json.dumps({'songs':[],'versionIndexes':['../outside.json']}))
                assert request({'event':'song','song':'directory/song','chart':'ADV'},cookie)[0]==429
                with sqlite3.connect(private/'visitors.sqlite') as db:db.execute('UPDATE rate_limits SET bucket=0')
                assert request({'event':'song','song':'directory/song','chart':'ADV'},cookie)[0]==503
                # Upgrade an old counter database without resetting prior totals.
                legacy=root/'legacy';legacy.mkdir()
                with sqlite3.connect(legacy/'visitors.sqlite') as db:
                    db.execute('CREATE TABLE counters(id INTEGER PRIMARY KEY,visitors INTEGER,views INTEGER)')
                    db.execute('INSERT INTO counters VALUES(1,77,123)')
                code='require $argv[1]; $db=visitor_db($argv[2]); echo json_encode($db->query("SELECT visitors,views FROM counters WHERE id=1")->fetch(PDO::FETCH_ASSOC));'
                result=subprocess.run([args.php,'-r',code,str(ROOT/'deploy/visitors/visitor-storage.php'),str(legacy)],capture_output=True,text=True)
                assert result.returncode==0 and json.loads(result.stdout)=={'visitors':77,'views':123},result.stderr
                # A v2 database is migrated in place; existing last event timestamps seed today's count.
                v2=root/'v2';v2.mkdir()
                with sqlite3.connect(v2/'visitors.sqlite') as db:
                    db.executescript('CREATE TABLE counters(id INTEGER PRIMARY KEY,visitors INTEGER,views INTEGER); INSERT INTO counters VALUES(1,2,3); CREATE TABLE visitors(id TEXT PRIMARY KEY,last_key TEXT,last_at INTEGER); PRAGMA user_version=2;')
                    db.executemany('INSERT INTO visitors VALUES(?,NULL,?)',[('old',shanghai_today-1),('today',shanghai_today)])
                code='require $argv[1]; $db=visitor_db($argv[2]); echo json_encode([visitor_today($db,(int)$argv[3]),(int)$db->query("SELECT visitors FROM counters")->fetchColumn()]);'
                result=subprocess.run([args.php,'-r',code,str(ROOT/'deploy/visitors/visitor-storage.php'),str(v2),str(shanghai_today+100)],capture_output=True,text=True)
                assert result.returncode==0 and json.loads(result.stdout)==[1,2],result.stderr
                # Opening a v4 database must keep cumulative counters and the
                # ranking projection while seeding the chart-load totals from
                # the retained non-bot song events (never from bots).
                v4=root/'v4';v4.mkdir()
                with sqlite3.connect(v4/'visitors.sqlite') as db:
                    db.executescript('''
                        CREATE TABLE counters(id INTEGER PRIMARY KEY,visitors INTEGER,views INTEGER);
                        INSERT INTO counters VALUES(1,7,9);
                        CREATE TABLE song_events(event_id TEXT PRIMARY KEY,at INTEGER NOT NULL,song TEXT NOT NULL,
                            title TEXT NOT NULL,chart TEXT NOT NULL,bot INTEGER NOT NULL DEFAULT 0);
                        PRAGMA user_version=4;
                    ''')
                    db.executemany('INSERT INTO song_events VALUES(?,?,?,?,?,?)',[
                        ('v4-old','1','version/old.mcz','Old Song','EXT',0),
                        ('v4-today-a',shanghai_today,'version/a.mcz','Today A','EXT',0),
                        ('v4-today-b',shanghai_today+1,'version/b.mcz','Today B','EXT',0),
                        ('v4-bot',shanghai_today+2,'version/bot.mcz','Bot Song','EXT',1),
                    ])
                code='require $argv[1]; $db=visitor_db($argv[2]); echo json_encode([' \
                     '(int)$db->query("PRAGMA user_version")->fetchColumn(),' \
                     '(int)$db->query("SELECT visitors FROM counters WHERE id=1")->fetchColumn(),' \
                     '(int)$db->query("SELECT COUNT(*) FROM song_events")->fetchColumn(),' \
                     '(int)$db->query("SELECT chart_loads FROM counters WHERE id=1")->fetchColumn(),' \
                     '(int)$db->query("SELECT today_chart_loads FROM counters WHERE id=1")->fetchColumn()]);'
                result=subprocess.run([args.php,'-r',code,str(ROOT/'deploy/visitors/visitor-storage.php'),str(v4)],capture_output=True,text=True)
                assert result.returncode==0 and json.loads(result.stdout)==[5,7,4,3,2],(result.stdout,result.stderr)
                backup_dir=pathlib.Path(tempfile.mkdtemp(prefix='jv-visitor-backup-'))
                result=subprocess.run([args.php,str(maintenance),'--root',str(private),'--backup-dir',str(backup_dir),'--backup-keep','2'],capture_output=True,text=True)
                assert result.returncode==0,result.stderr
                backups=list(backup_dir.glob('jubeat-visitors-*.sqlite'));assert len(backups)==1 and (backups[0].with_suffix('.sqlite.secret')).is_file()
                with sqlite3.connect(backups[0]) as db:assert db.execute('PRAGMA user_version').fetchone()[0]==5
                shutil.rmtree(backup_dir)
                assert (private/'secret').stat().st_mode & 0o077==0 and logs[0].stat().st_mode & 0o077==0
                print('Visitor HTTP checks passed: deduplication, funnel, popular ranking, signed cookies, whitelist, origin, bounds, backup, concurrency, persistence and private permissions.')
            finally:
                if process.poll() is None:process.terminate();process.wait(timeout=5)
if __name__=='__main__':main()
