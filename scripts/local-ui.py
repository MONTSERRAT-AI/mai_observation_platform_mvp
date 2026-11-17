"""Private, disposable loopback PostgreSQL for the real local app. Never reads DB credentials from .env.
prepare prints only the state-file path; run STATE COMMAND... injects private process-only env.
stop STATE stops and removes only the cluster carrying this runner's marker.
"""
import json, os, re, secrets, shutil, socket, subprocess, sys, tempfile
from pathlib import Path
ROOT = Path(__file__).resolve().parents[1]
PG = Path('/Library/PostgreSQL/18/bin')
NODE = Path.home()/'.nvm/versions/node/v22.23.1/bin/node'
def call(args, env=None, **kw):
    return subprocess.run([str(a) for a in args], env=env, check=True, **kw)
def env_for(state):
    env = {k: os.environ[k] for k in ['PATH','HOME','TMPDIR','TEMP','TMP','LANG','LC_ALL','TERM','SHELL','USER','LOGNAME'] if k in os.environ}
    env['NEXT_TELEMETRY_DISABLED']='1'
    for f in [ROOT/'.env', *(f for f in (ROOT/'web').glob('.env*') if f.name != '.env.example')]:
        if f.exists():
            for k in re.findall(r'^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=', f.read_text(), re.M): env[k]=''
    env.update(state['env'])
    env.update(TEST_N8N_BASE_URL='http://127.0.0.1:9',TEST_N8N_API_KEY='local-disabled')
    env['PATH']=str(NODE.parent)+':'+env.get('PATH','')
    return env
def verify(state):
    root=Path(state['root'])
    assert root.parent == Path('/private/tmp') and root.name.startswith('montserrat-local-ui-')
    assert (root/'owner-marker').read_text()==state['marker']
    assert state['env']['DATABASE_URL'].startswith('postgresql://montserrat_local:')
    e=env_for(state)
    got=call([PG/'psql',state['env']['DATABASE_URL'],'-At','-c','select current_database(), current_setting(\'data_directory\'),current_setting(\'listen_addresses\')'],env=e,capture_output=True,text=True).stdout.strip().split('|')
    assert got==[state['db'],str(root/'data'),'127.0.0.1']
    return e
if sys.argv[1]=='prepare':
    root=Path(tempfile.mkdtemp(prefix='montserrat-local-ui-',dir='/private/tmp'));root.chmod(0o700)
    marker=secrets.token_hex(16);(root/'owner-marker').write_text(marker)
    pw=secrets.token_urlsafe(32);pwfile=root/'init-password';pwfile.write_text(pw);pwfile.chmod(0o600)
    sock=socket.socket();sock.bind(('127.0.0.1',0));port=sock.getsockname()[1];sock.close()
    (root/'sockets').mkdir()
    call([PG/'initdb','-D',root/'data','-U','montserrat_local','--pwfile',pwfile,'--auth-local=scram-sha-256','--auth-host=scram-sha-256','--encoding=UTF8','--locale=C'],stdout=subprocess.DEVNULL)
    call([PG/'pg_ctl','-D',root/'data','-l',root/'postgres.log','-o',f'-h 127.0.0.1 -p {port} -k {root}/sockets -c timezone=UTC','-w','start'],stdout=subprocess.DEVNULL)
    db='montserrat_ui_'+marker[:8]
    e=dict(os.environ,PGPASSWORD=pw)
    call([PG/'createdb','-h','127.0.0.1','-p',port,'-U','montserrat_local',db],env=e)
    url=f'postgresql://montserrat_local:{pw}@127.0.0.1:{port}/{db}'
    state={'root':str(root),'marker':marker,'db':db,'env':{'DATABASE_URL':url,'TEST_DATABASE_URL':url,'ENCRYPTION_KEY':secrets.token_hex(32),'BETTER_AUTH_SECRET':secrets.token_urlsafe(48),'BETTER_AUTH_URL':'http://localhost:3000','DB_USER':'montserrat_local','DB_PASSWORD':pw,'DB_NAME':db,'LOG_LEVEL':'warn','NODE_ENV':'development','POLL_INTERVAL_SECONDS':'30','RESEND_API_KEY':'','GOOGLE_CLIENT_ID':'','GOOGLE_CLIENT_SECRET':''}}
    path=root/'state.json';path.write_text(json.dumps(state));path.chmod(0o600);pwfile.unlink()
    verified=verify(state)
    tables=call([PG/'psql',url,'-At','-c',"select count(*) from information_schema.tables where table_schema='public' and table_type='BASE TABLE'"],env=verified,capture_output=True,text=True).stdout.strip()
    assert tables=='0', 'The new cluster must be empty before applying the existing schema'
    call([NODE,ROOT/'node_modules/node-pg-migrate/bin/node-pg-migrate.js','--tsx','--no-verbose','up'],env=env_for(state),cwd=ROOT,stdout=(root/'migrations.log').open('w'),stderr=subprocess.STDOUT)
    print(path)
else:
    path=Path(sys.argv[2]);state=json.loads(path.read_text());env=verify(state)
    if sys.argv[1]=='run':
        os.chdir(ROOT);os.execvpe(sys.argv[3],sys.argv[3:],env)
    elif sys.argv[1]=='stop':
        call([PG/'pg_ctl','-D',Path(state['root'])/'data','-m','fast','-w','stop'],stdout=subprocess.DEVNULL)
        shutil.rmtree(state['root']);print('Cluster local eliminado')
    else: raise ValueError('prepare | run STATE COMMAND... | stop STATE')
