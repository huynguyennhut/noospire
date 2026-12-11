"""Database upkeep for the local host. Stop the app container first.
  db.py              apply the migrations that are missing
  db.py export.sql   replace the database with a D1 export (the old one stays next to it as *.before-<time>), then migrate"""
import glob, os, sqlite3, sys, time
os.umask(0o077)
found = [f for f in glob.glob(os.path.expanduser('~/.local/share/noospire/app/d1/**/*.sqlite'), recursive=True) if os.path.basename(f) != 'metadata.sqlite']
assert len(found) == 1, f'expected one database, found {found}: start the host once first'
f = found[0]
if len(sys.argv) > 1:
    new = f + '.new'
    if os.path.exists(new): os.remove(new)
    c = sqlite3.connect(new)
    c.executescript(open(sys.argv[1], encoding='utf8').read())
    assert c.execute('pragma integrity_check').fetchone() == ('ok',)
    assert not c.execute('pragma foreign_key_check').fetchall()
    c.execute('pragma journal_mode=wal'); c.close()
    for x in ('-wal', '-shm'):
        if os.path.exists(f + x): os.rename(f + x, f'{f}{x}.before-{int(time.time())}')
    os.rename(f, f'{f}.before-{int(time.time())}')
    os.rename(new, f)
    print('loaded', os.path.getsize(f), 'bytes')

c = sqlite3.connect(f)
c.execute('pragma foreign_keys=off')
done = {r[0] for r in c.execute('select name from d1_migrations')}
for m in sorted(glob.glob(os.path.join(os.path.dirname(__file__), '../migrations/*.sql'))):
    n = os.path.basename(m)
    if n in done: continue
    c.executescript('begin;' + open(m, encoding='utf8').read() + f"\ninsert into d1_migrations (name) values ('{n}');commit;")
    print('migrated', n)
assert not c.execute('pragma foreign_key_check').fetchall()
c.close()
