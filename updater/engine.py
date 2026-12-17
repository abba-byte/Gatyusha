"""Project-scoped Docker updater. Only published Gatyusha releases are accepted."""
import gzip
import http.client
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import secrets
import shutil
import socket
import struct
import tarfile
import tempfile
import threading
import time
from urllib.error import HTTPError
from urllib.parse import quote, unquote, urlencode, urlparse
from urllib.request import Request, build_opener, HTTPRedirectHandler

REPO = 'abba-byte/Gatyusha'
VERSION = re.compile(r'^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$')
TERMINAL = {'completed', 'failed', 'cancelled', 'rolled_back'}
CUTOVER = {'backing_up', 'restarting', 'restoring'}
GO_BUILD_DEFAULTS = {'GOPROXY': 'https://goproxy.cn|https://proxy.golang.org|direct', 'GOSUMDB': 'sum.golang.org'}


def go_build_arguments(workspace):
    """Read only explicit local deployment settings, never release or process env.

    Compose-style literal quotes/comments are accepted. Variable expansion and
    shell evaluation deliberately are not: the persistent file must name the
    actual build sources, independent of an updater container's startup time.
    """
    path = Path(workspace) / '.env'
    if path.is_symlink() or not path.is_file():
        raise RuntimeError('Go build settings require the deployment\'s regular .env file')
    result, seen = dict(GO_BUILD_DEFAULTS), set()
    for line in path.read_text(encoding='utf-8-sig').splitlines():
        match = re.match(r'^\s*(?:export\s+)?(GOPROXY|GOSUMDB)\s*=(.*)$', line)
        if not match:
            continue
        key, raw = match.group(1), match.group(2).strip()
        if key in seen:
            raise ValueError(f'Duplicate {key} settings in deployment .env')
        seen.add(key)
        single_quoted = raw.startswith("'")
        if raw[:1] in {"'", '"'}:
            quote_char, value, index = raw[0], '', 1
            while index < len(raw):
                if raw[index] == '\\' and index + 1 < len(raw) and raw[index + 1] in {quote_char, '\\'}:
                    value += raw[index + 1]
                    index += 2
                elif raw[index] == quote_char:
                    remainder = raw[index + 1:].strip()
                    if remainder and not remainder.startswith('#'):
                        raise ValueError(f'Invalid literal {key} setting in deployment .env')
                    break
                else:
                    value += raw[index]
                    index += 1
            else:
                raise ValueError(f'Invalid quoted {key} setting in deployment .env')
        else:
            value = '' if raw.startswith('#') else re.split(r'\s+#', raw, maxsplit=1)[0].strip()
        if not single_quoted and re.search(r'\$(?:[A-Za-z_]|\{)', value):
            raise ValueError(f'{key} in deployment .env requires a resolved literal value')
        if any(ord(char) < 32 and char != '\t' for char in value):
            raise ValueError(f'Invalid control character in deployment {key}')
        value = value.strip()
        if key == 'GOSUMDB' and value.split()[:1] and value.split()[0].lower() == 'off':
            raise ValueError('GOSUMDB must keep Go module checksum verification enabled')
        if value:
            result[key] = value
    return result


def redact_go_build_output(message, arguments):
    """Build diagnostics can echo proxy authentication; do not persist it."""
    text = str(message)
    for value in arguments.values():
        for token in re.split(r'[|,\s]+', value):
            parsed = urlparse(token)
            if parsed.scheme not in {'https', 'http'} or not parsed.netloc:
                continue
            if parsed.username is not None or parsed.query or parsed.fragment:
                safe = parsed._replace(netloc=parsed.netloc.rsplit('@', 1)[-1], query='', fragment='').geturl()
                text = text.replace(token, safe)
            secrets_to_hide = [parsed.password] if parsed.password else []
            if parsed.query:
                secrets_to_hide.extend(part.split('=', 1)[-1] for part in parsed.query.split('&'))
            for secret in secrets_to_hide:
                for form in {secret, unquote(secret)}:
                    if form:
                        text = re.sub(r'(?<![\w])' + re.escape(form) + r'(?![\w])', '[redacted]', text)
    # Also cover expanded request URLs that append Go's lookup paths to a base URL.
    text = re.sub(r'(https?://)[^/\s@]+@', r'\1[redacted]@', text, flags=re.IGNORECASE)
    return re.sub(r'(https?://[^\s?<>"\']+)\?[^\s<>"\']+', r'\1?[redacted]', text, flags=re.IGNORECASE)


def version(value):
    match = VERSION.fullmatch(str(value))
    if not match:
        raise ValueError('Only stable semantic release versions are supported')
    return tuple(map(int, match.groups()))


def atomic_json(path, value):
    path = Path(path)
    temporary = path.with_suffix('.tmp')
    with open(temporary,'w',encoding='utf-8') as output:
        output.write(json.dumps(value,ensure_ascii=False))
        output.flush()
        os.fsync(output.fileno())
    temporary.chmod(0o600)
    temporary.replace(path)
    sync_directory(path.parent)


def sync_directory(path):
    if os.name=='nt':return
    descriptor=os.open(path,os.O_RDONLY)
    try:os.fsync(descriptor)
    finally:os.close(descriptor)


class UnixConnection(http.client.HTTPConnection):
    def __init__(self, path, timeout=30):
        super().__init__('localhost', timeout=timeout)
        self.path = path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.path)


class Docker:
    def __init__(self, path='/var/run/docker.sock'):
        self.path = path

    def stream(self, method, path, body=None, headers=None, timeout=60):
        connection = UnixConnection(self.path, timeout)
        if isinstance(body, (dict, list)):
            body = json.dumps(body).encode()
            headers = {'Content-Type': 'application/json', **(headers or {})}
        connection.request(method, path, body, headers or {})
        response = connection.getresponse()
        if response.status >= 400:
            error = response.read(4096).decode('utf-8', errors='replace')
            connection.close()
            raise RuntimeError(f'Docker {method} {path.split("?")[0]}: {response.status}: {error}')
        return connection, response

    def call(self, method, path, body=None):
        connection, response = self.stream(method, path, body, timeout=90)
        try:
            data = response.read()
            return json.loads(data) if data else None
        finally:
            connection.close()

    def containers(self, project, service):
        filters = json.dumps({'label': [f'com.docker.compose.project={project}', f'com.docker.compose.service={service}']})
        rows = self.call('GET', '/containers/json?all=1&filters=' + quote(filters))
        # A stopped previous version is deliberately kept, but is not the current service.
        return [self.call('GET', '/containers/' + row['Id'] + '/json') for row in rows
                if not any('-previous-' in name or '-failed-' in name for name in row['Names'])]

    def execute(self, container, command):
        record = self.call('POST', f'/containers/{container}/exec',
                           {'Cmd': command, 'AttachStdout': True, 'AttachStderr': True, 'Tty': False})
        connection, response = self.stream('POST', f'/exec/{record["Id"]}/start', {'Detach': False, 'Tty': False}, timeout=600)
        output = bytearray()
        try:
            while True:
                header = response.read(8)
                if not header:
                    break
                if len(header) != 8:
                    raise RuntimeError('Incomplete Docker execution response')
                size = struct.unpack('>I', header[4:])[0]
                chunk = response.read(size)
                if len(chunk) != size:
                    raise RuntimeError('Incomplete Docker execution output')
                output.extend(chunk[:max(0, 32768 - len(output))])
        finally:
            connection.close()
        result = self.call('GET', f'/exec/{record["Id"]}/json')
        text = output.decode('utf-8', errors='replace')
        if result['ExitCode'] != 0:
            raise RuntimeError('Container operation failed: ' + text[-2000:])
        return text

    def archive(self, container, source, target):
        connection, response = self.stream('GET', f'/containers/{container}/archive?path=' + quote(source), timeout=600)
        try:
            with gzip.open(target, 'wb') as output:
                shutil.copyfileobj(response, output, 1024 * 1024)
        finally:
            connection.close()

    def put(self, container, destination, archive):
        with open(archive, 'rb') as body:
            connection, response = self.stream('PUT', f'/containers/{container}/archive?path=' + quote(destination), body,
                                               {'Content-Type': 'application/x-tar', 'Content-Length': str(os.path.getsize(archive))}, timeout=600)
            response.read()
            connection.close()


class GitHubRedirects(HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, msg, headers, url):
        parsed = urlparse(url)
        if parsed.scheme != 'https' or parsed.hostname not in {'api.github.com', 'github.com', 'codeload.github.com'}:
            raise ValueError('Unexpected release download redirect')
        return super().redirect_request(request, fp, code, msg, headers, url)


class GitHub:
    def __init__(self):
        self.opener = build_opener(GitHubRedirects())
        self.cached = None
        self.checked = 0
        self.lock = threading.Lock()

    def get(self, path):
        request = Request(f'https://api.github.com/repos/{REPO}{path}', headers={'User-Agent': 'Gatyusha-Updater', 'Accept': 'application/vnd.github+json'})
        with self.opener.open(request, timeout=25) as response:
            return json.load(response)

    def latest(self, force=False):
        with self.lock:
            if self.cached is not None and time.time() - self.checked < 1800 and not force:
                return self.cached
            try:
                release = self.get('/releases/latest')
            except HTTPError as error:
                if error.code != 404:
                    raise
                release = None
            if release:
                version(release['tag_name'])
                if release.get('draft') or release.get('prerelease'):
                    raise ValueError('The latest release is not a stable published release')
            self.cached, self.checked = release, time.time()
            return release

    def source(self, release, target, cancelled):
        ref = self.get('/git/ref/tags/' + quote(release['tag_name'], safe=''))['object']
        for _ in range(5):
            if ref['type'] == 'commit':
                break
            if ref['type'] != 'tag':
                raise ValueError('Release tag does not identify a commit')
            ref = self.get('/git/tags/' + ref['sha'])['object']
        commit = ref['sha']
        if ref['type'] != 'commit' or not re.fullmatch('[a-f0-9]{40}', commit):
            raise ValueError('Invalid release commit')
        request = Request(f'https://api.github.com/repos/{REPO}/tarball/{commit}', headers={'User-Agent': 'Gatyusha-Updater'})
        with self.opener.open(request, timeout=60) as response, tempfile.TemporaryFile() as downloaded:
            total = 0
            while chunk := response.read(1024 * 1024):
                if cancelled.is_set():
                    raise InterruptedError('Update cancelled')
                total += len(chunk)
                if total > 256 * 1024 * 1024:
                    raise ValueError('Release source exceeds the download limit')
                downloaded.write(chunk)
            downloaded.seek(0)
            prepare_context(downloaded, target, release['tag_name'])
        return commit


def prepare_context(source, target, tag):
    """Flatten a GitHub source archive without extracting paths onto the host."""
    total, count, package, dockerfile = 0, 0, None, False
    with tarfile.open(fileobj=source, mode='r|gz') as incoming, tarfile.open(target, 'w') as outgoing:
        prefix = None
        for entry in incoming:
            parts = PurePosixPath(entry.name).parts
            if not parts or entry.name.startswith('/') or '..' in parts or '\\' in entry.name:
                raise ValueError('Unsafe release archive path')
            prefix = prefix or parts[0]
            if parts[0] != prefix:
                raise ValueError('Release archive has multiple roots')
            if len(parts) == 1:
                continue
            name = '/'.join(parts[1:])
            if not (entry.isfile() or entry.isdir()):
                raise ValueError('Release archive contains unsupported links or special files')
            count += 1
            total += entry.size
            if count > 150000 or total > 1024 * 1024 * 1024:
                raise ValueError('Release source exceeds the unpacked limit')
            stream = incoming.extractfile(entry) if entry.isfile() else None
            if name == 'pihost/package.json':
                if entry.size > 1024 * 1024:
                    raise ValueError('Invalid package metadata')
                content = stream.read()
                package = json.loads(content).get('version')
                stream = io.BytesIO(content)
            dockerfile |= name == 'Dockerfile'
            entry.name = name
            entry.uid = entry.gid = 0
            entry.uname = entry.gname = ''
            entry.pax_headers = {}
            outgoing.addfile(entry, stream)
    if not dockerfile or package != tag.removeprefix('v'):
        raise ValueError('Release package version does not match its tag, or Dockerfile is missing')


def replacement_config(original, image, image_defaults=None, previous_defaults=None):
    config = dict(original['Config'])
    if image_defaults is not None:
        previous_defaults=previous_defaults or {}
        for key in ['Cmd','Entrypoint','User','WorkingDir','Healthcheck','StopSignal','StopTimeout','ExposedPorts','Volumes']:
            if config.get(key)==previous_defaults.get(key):
                if key in image_defaults:config[key]=image_defaults[key]
                else:config.pop(key,None)
        prior_env=dict(item.split('=',1) for item in previous_defaults.get('Env',[]) if '=' in item)
        new_env=dict(item.split('=',1) for item in image_defaults.get('Env',[]) if '=' in item)
        for item in config.get('Env',[]):
            key,value=item.split('=',1)
            if key not in prior_env or prior_env[key]!=value:new_env[key]=value
        config['Env']=[key+'='+value for key,value in new_env.items()]
    config['Image'] = image
    if config.get('Hostname') in {original['Id'],original['Id'][:12]}:
        config.pop('Hostname', None)
    labels = {**(image_defaults or {}).get('Labels',{}),**(config.get('Labels') or {})}
    for key in ['org.opencontainers.image.version','org.opencontainers.image.revision','io.gatyusha.managed-updates','io.gatyusha.variant']:
        if key in (image_defaults or {}).get('Labels',{}):labels[key]=image_defaults['Labels'][key]
    labels.pop('com.docker.compose.image', None)
    config['Labels'] = labels
    networks = {}
    for name, endpoint in original['NetworkSettings']['Networks'].items():
        networks[name] = {key: endpoint[key] for key in ['IPAMConfig', 'Links', 'DriverOpts'] if endpoint.get(key)}
        networks[name]['Aliases'] = [alias for alias in endpoint.get('Aliases') or [] if alias not in {original['Id'], original['Id'][:12]}]
    return {**config, 'HostConfig': dict(original['HostConfig']), 'NetworkingConfig': {'EndpointsConfig': networks}}


class Updater:
    def __init__(self, project, docker=None, github=None, control='/control', backups='/backups', workspace='/project', recover=True):
        if not project or not re.fullmatch('[a-z0-9][a-z0-9_-]*', project):
            raise ValueError('A valid Compose project identity is required')
        self.project, self.docker, self.github = project, docker or Docker(), github or GitHub()
        self.control, self.backups, self.workspace = Path(control), Path(backups), Path(workspace)
        for directory in [self.control, self.backups]:
            directory.mkdir(parents=True, exist_ok=True)
            directory.chmod(0o700)
        token = self.control / 'token'
        if not token.exists():
            token.write_text(secrets.token_hex(32), encoding='ascii')
            token.chmod(0o600)
        self.token = token.read_text(encoding='ascii')
        self.lock, self.cancelled = threading.Lock(), threading.Event()
        try:
            self.job = json.loads((self.control / 'job.json').read_text(encoding='utf-8'))
        except FileNotFoundError:
            self.job = {'phase': 'idle'}
        if recover and self.job['phase'] not in TERMINAL | {'idle'}:
            threading.Thread(target=self.recover, daemon=True).start()
        elif recover and self.job['phase']=='completed':
            self.cleanup_previous()

    def state(self, phase, **fields):
        self.job = {**self.job, **fields, 'phase': phase, 'updated_at': time.time()}
        atomic_json(self.control / 'job.json', self.job)

    def app(self):
        rows = self.docker.containers(self.project, 'gatyusha')
        if len(rows) != 1:
            raise RuntimeError('Expected exactly one application in this Compose project')
        app = rows[0]
        if app['Config'].get('Labels', {}).get('io.gatyusha.managed-updates') != '1':
            raise RuntimeError('This installation has not enabled the update integration')
        return app

    def preflight(self, app):
        labels=app['Config'].get('Labels',{})
        environment_files=labels.get('com.docker.compose.project.environment_file','')
        config_files=labels.get('com.docker.compose.project.config_files','')
        allowed={'compose.yaml','compose.analysis.yaml','compose.fingerprints.yaml','compose.network.yaml'}
        basename=lambda value:value.replace('\\','/').rsplit('/',1)[-1]
        if environment_files and (',' in environment_files or basename(environment_files)!='.env') or config_files and any(basename(value) not in allowed for value in config_files.split(',')):
            raise RuntimeError('Custom Compose definitions or environment files require their own upgrade procedure')
        databases = self.docker.containers(self.project, 'postgres')
        if len(databases) != 1:
            raise RuntimeError('Managed updates require this project\'s PostgreSQL service')
        database = databases[0]
        env = dict(item.split('=', 1) for item in app['Config']['Env'] if '=' in item)
        db_env = dict(item.split('=', 1) for item in database['Config']['Env'] if '=' in item)
        if env.get('GATYUSHA_CONFIG') or env.get('GATYUSHA_DB_HOST') != 'postgres' or env.get('GATYUSHA_DB_NAME', 'gatyusha') != db_env.get('POSTGRES_DB', 'postgres') or env.get('GATYUSHA_DB_USER', 'gatyusha') != db_env.get('POSTGRES_USER', 'postgres'):
            raise RuntimeError('Custom or external database deployments require their own upgrade procedure')
        if not any(m['Destination'] == '/var/lib/gatyusha' and m['Type'] == 'volume' for m in app['Mounts']):
            raise RuntimeError('Managed updates require a persistent runtime volume')
        env_file = self.workspace / '.env'
        if env_file.is_symlink() or not env_file.is_file():
            raise RuntimeError('Managed updates require the deployment\'s regular .env file')
        target = app['Config']['Labels'].get('io.gatyusha.variant', 'core')
        if target not in {'core', 'analysis', 'fingerprints', 'analysis-fingerprints'}:
            raise RuntimeError('Unsupported image variant')
        return database, db_env['POSTGRES_USER'], db_env['POSTGRES_DB'], target

    def status(self, force=False):
        app = self.app()
        current = app['Config']['Labels'].get('org.opencontainers.image.version', 'dev')
        result = {'repo': REPO, 'current': current, 'mode': 'docker', 'job': self.job, 'can_apply': False, 'has_update': False, 'comparable': False}
        try:
            self.preflight(app)
            result['can_apply'] = True
        except Exception as error:
            result['reason'] = str(error)
        try:
            release = self.github.latest(force)
            version(current)
            result['comparable'] = True
            if release:
                result.update(latest=release['tag_name'], notes=release.get('body', ''), html_url=release['html_url'], published_at=release.get('published_at'), has_update=version(release['tag_name']) > version(current))
        except Exception as error:
            result['error'] = str(error)
        return result

    def start(self, tag):
        version(tag)
        with self.lock:
            if self.job['phase'] not in TERMINAL | {'idle'}:
                raise RuntimeError('An update is already in progress')
            app = self.app()
            self.preflight(app)
            release = self.github.latest()
            if not release or release['tag_name'] != tag or version(tag) <= version(app['Config']['Labels']['org.opencontainers.image.version']):
                raise ValueError('The selected version is no longer an available upgrade')
            self.cancelled.clear()
            self.job = {'id': secrets.token_hex(12), 'target': tag, 'current': app['Config']['Labels']['org.opencontainers.image.version']}
            self.state('downloading', message='Downloading release source')
            threading.Thread(target=self.run, args=(app, release), daemon=True).start()
            return self.job

    def cancel(self, identifier):
        with self.lock:
            if self.job.get('id') != identifier or self.job['phase'] not in {'downloading', 'building', 'waiting'}:
                raise RuntimeError('This update can no longer be cancelled')
            self.cancelled.set()

    def check_cancel(self):
        if self.cancelled.is_set():
            raise InterruptedError('Update cancelled')

    def prepare(self, app):
        command = "const fs=require('fs');fetch('http://127.0.0.1:18887/api/update/prepare',{method:'POST',headers:{'x-gatyusha-updater':fs.readFileSync('/var/run/gatyusha-updater/token','utf8')},body:JSON.stringify({job:" + json.dumps(self.job['id']) + "})}).then(async r=>{if(!r.ok)throw Error('Readiness request failed: '+r.status);console.log(await r.text())}).catch(e=>{console.error(e.message);process.exit(1)})"
        return json.loads(self.docker.execute(app['Id'], ['node', '-e', command]))['ready']

    def build(self, context, image, variant, commit):
        sources = go_build_arguments(self.workspace)
        self.state('building', message='Building release image using the local Docker cache')
        arguments = {'t': image, 'dockerfile': 'Dockerfile', 'target': variant, 'rm': '1', 'forcerm': '1',
                     'buildargs': json.dumps({'GATYUSHA_VERSION': self.job['target'].removeprefix('v'), 'GATYUSHA_COMMIT': commit, **sources})}
        with open(context, 'rb') as body:
            connection = None
            try:
                connection, response = self.docker.stream('POST', '/build?' + urlencode(arguments), body,
                    {'Content-Type': 'application/x-tar', 'Content-Length': str(os.path.getsize(context))}, timeout=7200)
                while line := response.readline():
                    self.check_cancel()
                    event = json.loads(line)
                    if event.get('error'):
                        raise RuntimeError(redact_go_build_output(event['error'], sources))
                    if 'stream' in event:
                        # Persist bounded build progress without exposing application environment.
                        self.state('building', message=redact_go_build_output(event['stream'], sources).strip()[-500:] or 'Building release image')
            except InterruptedError:
                raise
            except Exception as error:
                raise RuntimeError(redact_go_build_output(error, sources)) from None
            finally:
                if connection:
                    connection.close()
        labels = self.docker.call('GET', '/images/' + quote(image, safe='') + '/json')['Config']['Labels']
        if labels.get('org.opencontainers.image.version') != self.job['target'].removeprefix('v') or labels.get('org.opencontainers.image.revision') != commit:
            raise RuntimeError('Built image does not match the selected release')

    def backup(self, app, directory):
        database, user, name, _ = self.preflight(app)
        dump = '/tmp/gatyusha-update-' + self.job['id'] + '.dump'
        self.docker.execute(database['Id'], ['pg_dump', '-U', user, '-d', name, '-Fc', '-f', dump])
        try:
            archive = directory / 'database.tar.gz'
            self.docker.archive(database['Id'], dump, archive)
            with tarfile.open(archive, 'r:gz') as source:
                entries = source.getmembers()
                if len(entries) != 1 or not entries[0].isfile() or entries[0].size == 0:
                    raise RuntimeError('Database backup is incomplete')
                with source.extractfile(entries[0]) as stream, open(directory / 'database.dump', 'wb') as output:
                    shutil.copyfileobj(stream, output)
            archive.unlink()
            self.docker.execute(database['Id'], ['pg_restore', '--list', dump])
        finally:
            self.docker.execute(database['Id'], ['rm', '-f', dump])
        self.docker.archive(app['Id'], '/var/lib/gatyusha', directory / 'runtime.tar.gz')
        with tarfile.open(directory / 'runtime.tar.gz', 'r:gz') as archive:
            if not archive.getmembers():
                raise RuntimeError('Runtime backup is empty')
        for name in ['database.dump','runtime.tar.gz','container.json','environment']:
            with open(directory/name,'rb') as saved:os.fsync(saved.fileno())
        sync_directory(directory)

    def healthy(self, container, target, timeout=300):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                record = self.docker.call('GET', '/containers/' + container + '/json')
            except RuntimeError as error:
                if ': 404:' in str(error):return False
                raise
            if not record['State']['Running']:
                return False
            command = "fetch('http://127.0.0.1:18887/api/health').then(async r=>{const j=await r.json();if(!r.ok||j.version!==" + json.dumps(target.removeprefix('v')) + ")process.exit(1)}).catch(()=>process.exit(1))"
            try:
                self.docker.execute(container, ['node', '-e', command])
                return True
            except Exception:
                self.state(self.job['phase'])
                time.sleep(2)
        return False

    def update_environment(self, image):
        path = self.workspace / '.env'
        if path.is_symlink():
            raise RuntimeError('Refusing to replace a symlinked deployment environment')
        old = path.read_text(encoding='utf-8')
        lines = old.splitlines()
        replacement = 'GATYUSHA_IMAGE=' + image
        indices = [i for i, line in enumerate(lines) if re.match(r'^\s*GATYUSHA_IMAGE\s*=', line)]
        if len(indices) > 1:
            raise RuntimeError('Duplicate GATYUSHA_IMAGE settings in .env')
        if indices:
            lines[indices[0]] = replacement
        else:
            lines.append(replacement)
        temporary = path.with_name('.env.update-tmp')
        with open(temporary, 'w', encoding='utf-8', newline='\n') as output:
            output.write('\n'.join(lines) + '\n')
            output.flush()
            os.fsync(output.fileno())
        temporary.chmod(path.stat().st_mode & 0o777)
        temporary.replace(path)
        sync_directory(path.parent)

    def run(self, app, release):
        directory = self.backups / self.job['id']
        stopped = False
        try:
            directory.mkdir(mode=0o700)
            atomic_json(directory / 'container.json', app)
            _, _, _, variant = self.preflight(app)
            context = directory / 'source.tar'
            commit = self.github.source(release, context, self.cancelled)
            self.check_cancel()
            image = f'gatyusha-update-{self.project}:{release["tag_name"]}-{commit[:12]}-{variant}'
            self.build(context, image, variant, commit)
            context.unlink()
            self.state('waiting', message='Waiting for tasks and conversations to become idle')
            while True:
                self.check_cancel()
                if self.prepare(app):
                    break
                time.sleep(3)
            self.check_cancel()
            shutil.copyfile(self.workspace / '.env', directory / 'environment')
            self.state('backing_up', original_id=app['Id'], original_name=app['Name'].lstrip('/'), message='Backing up database and runtime volume')
            stopped = True
            self.docker.call('POST', '/containers/' + app['Id'] + '/stop?t=60')
            self.backup(app, directory)
            self.state('restarting', backup_complete=True, message='Starting the selected version')
            name = self.job['original_name']
            previous = name + '-previous-' + self.job['id'][:8]
            self.docker.call('POST', '/containers/' + app['Id'] + '/rename?name=' + quote(previous))
            self.state('restarting', previous_name=previous)
            defaults=self.docker.call('GET','/images/'+quote(image,safe='')+'/json')['Config']
            previous=self.docker.call('GET','/images/'+quote(app['Image'],safe='')+'/json')['Config']
            created = self.docker.call('POST', '/containers/create?name=' + quote(name), replacement_config(app, image,defaults,previous))
            self.state('restarting', replacement_id=created['Id'], replacement_image=image)
            self.docker.call('POST', '/containers/' + created['Id'] + '/start')
            if not self.healthy(created['Id'], self.job['target']):
                raise RuntimeError('The new version did not pass its health and version checks')
            self.update_environment(image)
            self.state('completed', message='Update completed', commit=commit, backup=str(directory))
            self.cleanup_previous()
        except InterruptedError:
            self.state('cancelled', message='Update cancelled before restart')
        except Exception as error:
            if stopped:
                try:
                    self.restore(directory)
                    self.state('rolled_back', error=str(error), message='Update failed; the previous version and data were restored', backup=str(directory))
                except Exception as rollback:
                    self.state('failed', error=str(error) + '; recovery: ' + str(rollback), message='Recovery requires administrator attention', backup=str(directory))
            else:
                self.state('failed', error=str(error), message='Update failed before switching versions')
        finally:
            (directory / 'source.tar').unlink(missing_ok=True)

    def restore(self, directory):
        app = json.loads((directory / 'container.json').read_text(encoding='utf-8'))
        replacement = self.job.get('replacement_id')
        if not replacement and self.job.get('original_name'):
            try:
                candidate=self.docker.call('GET','/containers/'+quote(self.job['original_name'])+'/json')
                labels=candidate['Config'].get('Labels',{})
                if candidate['Id']!=app['Id']:
                    if labels.get('com.docker.compose.project')!=self.project or labels.get('com.docker.compose.service')!='gatyusha':
                        raise RuntimeError('The application name is occupied by an unrelated container')
                    replacement=candidate['Id']
            except RuntimeError as error:
                if ': 404:' not in str(error):raise
        if replacement:
            try:
                self.docker.call('POST', '/containers/' + replacement + '/stop?t=60')
                self.docker.call('DELETE', '/containers/' + replacement + '?force=1')
            except RuntimeError as error:
                if ': 404:' not in str(error):raise
        self.state('restoring', message='Restoring the previous version and its data')
        if replacement and self.job.get('backup_complete'):
            self.docker.call('POST','/containers/'+app['Id']+'/stop?t=60')
            database, user, name, _ = self.preflight(app)
            dump = directory / 'restore.tar'
            with tarfile.open(dump, 'w') as archive:
                archive.add(directory / 'database.dump', arcname='gatyusha-update-restore.dump')
            self.docker.put(database['Id'], '/tmp', dump)
            self.docker.execute(database['Id'], ['dropdb', '--force', '--if-exists', '-U', user, name])
            self.docker.execute(database['Id'], ['createdb', '-U', user, '-O', user, name])
            self.docker.execute(database['Id'], ['pg_restore', '-U', user, '-d', name, '--no-owner', '--exit-on-error', '/tmp/gatyusha-update-restore.dump'])
            self.docker.execute(database['Id'], ['rm', '-f', '/tmp/gatyusha-update-restore.dump'])
            dump.unlink()
            runtime = next(m for m in app['Mounts'] if m['Destination'] == '/var/lib/gatyusha')
            cleaner = self.docker.call('POST', '/containers/create', {'Image': app['Image'], 'Entrypoint': ['sh', '-c'],
                'Cmd': ['find /var/lib/gatyusha -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +'],
                'HostConfig': {'Binds': [runtime['Name'] + ':/var/lib/gatyusha'], 'NetworkMode': 'none'}})
            try:
                self.docker.call('POST', '/containers/' + cleaner['Id'] + '/start')
                done = self.docker.call('POST', '/containers/' + cleaner['Id'] + '/wait')
                if done['StatusCode'] != 0:
                    raise RuntimeError('Could not clear the runtime volume for recovery')
            finally:
                self.docker.call('DELETE', '/containers/' + cleaner['Id'] + '?force=1')
            runtime_tar = directory / 'runtime.tar'
            with gzip.open(directory / 'runtime.tar.gz', 'rb') as source, open(runtime_tar, 'wb') as output:
                shutil.copyfileobj(source, output)
            self.docker.put(app['Id'], '/var/lib', runtime_tar)
            runtime_tar.unlink()
        original_name=self.job.get('original_name',app['Name'].lstrip('/'))
        current=self.docker.call('GET','/containers/'+app['Id']+'/json')
        if current['Name'].lstrip('/')!=original_name:
            self.docker.call('POST', '/containers/' + app['Id'] + '/rename?name=' + quote(original_name))
        shutil.copyfile(directory / 'environment', self.workspace / '.env')
        self.docker.call('POST', '/containers/' + app['Id'] + '/start')
        if not self.healthy(app['Id'], self.job['current']):
            raise RuntimeError('The previous version failed its recovery health check')

    def recover(self):
        directory = self.backups / self.job['id']
        try:
            if self.job['phase'] in CUTOVER:
                replacement = self.job.get('replacement_id')
                if replacement and self.healthy(replacement, self.job['target'], timeout=10):
                    self.update_environment(self.job['replacement_image'])
                    self.state('completed', message='Update verified after updater restart', backup=str(directory))
                    self.cleanup_previous()
                else:
                    self.restore(directory)
                    self.state('rolled_back', message='Previous version recovered after updater restart', backup=str(directory))
            else:
                self.state('failed', message='Updater restarted before switching versions; the running version was preserved')
        except Exception as error:
            self.state('failed', error=str(error), message='Recovery requires administrator attention', backup=str(directory))

    def cleanup_previous(self):
        """Completed snapshots retain images/data, without duplicate Compose service replicas."""
        identifier=self.job.get('original_id')
        if not identifier:return
        try:
            previous=self.docker.call('GET','/containers/'+identifier+'/json')
            labels=previous['Config'].get('Labels',{})
            if previous['State']['Running'] or '-previous-'+self.job['id'][:8] not in previous['Name']:
                return
            if labels.get('com.docker.compose.project')!=self.project or labels.get('com.docker.compose.service')!='gatyusha':
                return
            self.docker.call('DELETE','/containers/'+identifier)
        except Exception as error:
            if ': 404:' not in str(error):print('Previous container cleanup pending: '+str(error),flush=True)
