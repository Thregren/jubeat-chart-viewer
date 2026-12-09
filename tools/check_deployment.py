"""Read-only post-publication checks; never send visitor events or fetch private bodies."""
import argparse,json,re,sys
import urllib.request,urllib.error,urllib.parse

def inspect(base):
    parsed=urllib.parse.urlsplit(base)
    if parsed.scheme!='https' or not parsed.hostname or parsed.username or parsed.password:
        raise ValueError('HTTPS origin required')
    base=urllib.parse.urlunsplit((parsed.scheme,parsed.netloc,'/','',''))
    def request(relative,method='GET'):
        req=urllib.request.Request(urllib.parse.urljoin(base,relative),method=method,headers={'User-Agent':'JubeatDeploymentCheck'})
        try:response=urllib.request.urlopen(req,timeout=10)
        except urllib.error.HTTPError as error:response=error
        with response:
            data=response.read(1024*1024) if method=='GET' else b''
            return response.status,{k.lower():v for k,v in response.headers.items()},data
    failures=[]
    def check(name,ok):
        if not ok:failures.append(name)
    status,headers,html=request('')
    check('homepage',status==200)
    policy=headers.get('content-security-policy','')
    check('strict CSP',"script-src 'self'" in policy and "object-src 'none'" in policy and 'unsafe-inline' not in policy and 'unsafe-eval' not in policy)
    check('HSTS',bool(headers.get('strict-transport-security')))
    check('nosniff',headers.get('x-content-type-options')=='nosniff')
    check('HTML revalidation',any(x in headers.get('cache-control','') for x in ['no-cache','no-store','must-revalidate']))
    assets=set(re.findall(rb'(?:src|href)="(static/[^"?]+\.(?:[a-f0-9]{20}|[a-f0-9]{64})\.(?:js|css))(?:\?[^"]*)?"',html))
    check('hashed frontend',bool(assets))
    for relative in sorted(assets):
        path=relative.decode()
        status,asset,_=request(path,'HEAD')
        check('immutable frontend '+path,status==200 and 'immutable' in asset.get('cache-control',''))
    picker = re.search(rb'<ul id="versionList"[^>]*>', html)
    if picker:
        logo_extension = 'q80.webp' if b'data-logo-extension="q80.webp"' in picker[0] else 'png'
        status, image, _ = request('static/version-logo-jubeat-unit.' + logo_extension, 'HEAD')
        check('U’nit version logo', status == 200 and image.get('content-type') == 'image/' + logo_extension.split('.')[-1])
    status,_,body=request('static/release.json')
    check('small release metadata',status==200 and len(body)<4096 and isinstance(json.loads(body).get('version'),str))
    # .asset-history.json / .build-sources.json leak every published file hash and the
    # transcode profile; they land in the site root and `rsync -av` copies them along.
    for relative in ['.git/config','.env','.asset-history.json','.build-sources.json','.visitor-private/','.visitor-private/secret','.visitor-private/visitors.sqlite','%2evisitor-private/secret']:
        check('protected '+relative,request(relative,'HEAD')[0]==404)
    status,stats,body=request('api/visitors')
    statistics=json.loads(body)
    # Chart-load counters are public aggregates used by the current viewer.
    required={'visitors','today_visitors','views','popular_songs'}
    optional={'chart_loads','today_chart_loads'}
    check('aggregate statistics only',status==200 and required <= set(statistics) <= required | optional
          and all(type(statistics[k]) is int and statistics[k]>=0 for k in set(statistics)-{'popular_songs'}))
    check('bounded popular ranking',isinstance(statistics.get('popular_songs'),list) and len(statistics['popular_songs'])<=30)
    check('statistics not cached','no-store' in stats.get('cache-control',''))
    return dict(ok=not failures,failures=failures)

if __name__=='__main__':
    parser=argparse.ArgumentParser();parser.add_argument('--url',required=True);args=parser.parse_args()
    try:result=inspect(args.url)
    except Exception as error:result=dict(ok=False,error=type(error).__name__)
    print(json.dumps(result));sys.exit(0 if result['ok'] else 1)
