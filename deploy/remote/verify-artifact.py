#!/usr/bin/env python3
"""Extract an approved immutable artifact after validating its paths and manifest."""
import hashlib
import json
import re
import stat
import sys
import zipfile
from pathlib import Path, PurePosixPath

kind, release, archive, target = sys.argv[1:]
if kind not in ('ui', 'backend') or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]{0,100}', release):
    raise SystemExit('Invalid kind or release ID')
with zipfile.ZipFile(archive) as z:
    files = {}
    total = 0
    for entry in z.infolist():
        parts = PurePosixPath(entry.filename).parts
        if (entry.is_dir() or len(parts) < 2 or parts[0] != release or
            '..' in parts or '\\' in entry.filename or entry.filename.startswith('/') or
            stat.S_ISLNK(entry.external_attr >> 16)):
            raise SystemExit('Unsafe archive path: ' + entry.filename)
        relative = '/'.join(parts[1:])
        name = parts[-1].lower()
        if relative in files or name.endswith(('.pem','.key','.dump','.sqlite','.sqlite3','.db','.p12','.pfx')) or (name.startswith('.env') and name != '.env.example'):
            raise SystemExit('Forbidden or duplicate file: ' + relative)
        if kind == 'ui' and name != 'release.manifest.json' and Path(name).suffix not in ('.html','.css','.js','.mjs','.svg','.png','.jpg','.jpeg','.webp','.ico','.woff','.woff2','.ttf'):
            raise SystemExit('Non-UI file: ' + relative)
        if kind == 'backend' and name.endswith('.sql') and relative != 'deploy/runtime-grants.sql':
            raise SystemExit('Unapproved SQL: ' + relative)
        total += entry.file_size
        if total > 100_000_000:
            raise SystemExit('Archive exceeds extraction limit')
        files[relative] = z.read(entry)
    manifest = json.loads(files.pop('release.manifest.json'))
    if manifest['kind'] != kind or manifest['release_id'] != release:
        raise SystemExit('Manifest mismatch')
    if manifest['files'] != {name: hashlib.sha256(data).hexdigest() for name, data in files.items()}:
        raise SystemExit('Manifest file/hash mismatch')
    required = ('index.html','external-sign.html') if kind == 'ui' else ('app/main.py','requirements.txt','deploy/runtime-grants.sql')
    if not all(name in files for name in required):
        raise SystemExit('Package incomplete')
    destination = Path(target) / release
    destination.mkdir(parents=True, exist_ok=False)
    for name, data in files.items():
        path = destination / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    (destination / 'release.manifest.json').write_text(json.dumps(manifest, indent=2), encoding='utf-8')
