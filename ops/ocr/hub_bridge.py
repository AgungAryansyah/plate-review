#!/usr/bin/env python3
import argparse
import base64
import fcntl
import json
from pathlib import Path
import time
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlsplit
from urllib.request import Request, urlopen
from uuid import UUID

from bridge import prepare
from worker import atomic, sha256


class Hub:
    def __init__(self, url, token_file, project):
        if urlsplit(url).scheme != 'https':
            raise ValueError('The Jupyter server URL must use HTTPS')
        self.url = url.rstrip('/') + '/'
        self.token_file = token_file
        self.project = project.strip('/')

    def request(self, endpoint, method='GET', data=None, read_json=True):
        headers = {'Authorization': 'token ' + self.token_file.read_text().strip()}
        if data is not None:
            headers['Content-Type'] = 'application/json'
            data = json.dumps(data).encode()
        try:
            with urlopen(Request(self.url + endpoint, method=method, data=data, headers=headers), timeout=50) as response:
                return json.load(response) if read_json else response.read()
        except HTTPError as error:
            if error.code == 404 and method == 'GET':
                return None
            raise

    def contents(self, path):
        return 'api/contents/' + quote(f'{self.project}/{path}', safe='/')

    def mkdir(self, path):
        if self.request(self.contents(path) + '?content=0') is None:
            self.request(self.contents(path), 'PUT', {'type':'directory'})

    def put_file(self, path, data):
        self.request(self.contents(path), 'PUT', {'type':'file', 'format':'base64',
                     'content':base64.b64encode(data).decode('ascii')})

    def get_file(self, path):
        return self.request('files/' + quote(f'{self.project}/{path}', safe='/'), read_json=False)

    def get_json(self, path):
        data = self.get_file(path)
        return json.loads(data) if data is not None else None

    def start_worker(self, python, script, queue, models):
        self.request('api/terminals', 'POST', {'shell_command':[str(python),str(script),
                     '--queue',str(queue / 'jobs'),'--models',str(models)]})


def stage(hub, exports, root, request, update):
    source = (exports / request['source_relative']).resolve()
    if not source.is_relative_to(exports) or not source.is_file():
        raise ValueError('Source file is missing or outside the export root')
    if not (root / 'gpu-request.json').exists():
        update('verifying source')
        prepare(root, source, request, update)
    prepared = json.loads((root / 'gpu-request.json').read_text())
    identity = {key: request[key] for key in ('source_sha256','track_fingerprint','model')}
    if any(prepared.get(key) != value for key, value in identity.items()):
        raise ValueError('Prepared crops do not match the request')
    remote = f'jobs/{root.name}'
    hub.mkdir(remote)
    manifest = hub.get_json(f'{remote}/upload.json')
    if manifest is not None and manifest != identity:
        raise ValueError('Remote job ID belongs to a different request')
    if manifest is None:
        hub.mkdir(f'{remote}/crops')
        total = sum(len(track['crops']) for track in prepared['tracks'])
        completed = 0
        started = time.monotonic()
        update('transferring crops', 0, total, .35)
        for track in prepared['tracks']:
            for item in track['crops']:
                crop = root / item['path']
                if sha256(crop) != item['sha256']:
                    raise ValueError('Local crop checksum mismatch')
                hub.put_file(f'{remote}/{item["path"]}', crop.read_bytes())
                completed += 1
                elapsed = time.monotonic() - started
                eta = elapsed * (total - completed) / completed if completed < total else None
                update('transferring crops', completed, total, .35 + .05 * completed / max(total, 1), eta)
        hub.put_file(f'{remote}/request.json', (root / 'gpu-request.json').read_bytes())
        hub.put_file(f'{remote}/upload.json', json.dumps(identity).encode())
    ready = hub.get_file(f'{remote}/READY')
    running = hub.get_file(f'{remote}/RUNNING')
    status = hub.get_json(f'{remote}/status.json')
    if ready is None and running is None and status is None:
        hub.put_file(f'{remote}/READY', b'ready')
    return remote


def sync(hub, exports, root):
    req = json.loads((root / 'request.json').read_text())
    if req['job_id'] != root.name or str(UUID(root.name)) != root.name:
        raise ValueError('Invalid job identifier')
    start = time.monotonic()
    status_path = root / 'status.json'
    def update(phase, completed=0, total=0, progress=0., eta=None, state='running', error=None):
        atomic(status_path, {'status':state,'phase':phase,'completed':completed,'total':total,
               'progress':progress,'elapsed_seconds':round(time.monotonic()-start,1),
               'eta_seconds':round(eta,1) if eta is not None else None,'error':error})
    remote = stage(hub, exports, root, req, update)
    status = hub.get_json(f'{remote}/status.json')
    if status is None:
        update('waiting for GPU', progress=.4)
        return True
    if status['status'] == 'complete':
        result = hub.get_json(f'{remote}/result.json')
        if result is None:
            return True
        if any(result.get(k) != req[k] for k in ('source_sha256','track_fingerprint','model')):
            raise ValueError('GPU result identity does not match the request')
        atomic(root / 'result.json', result)
        atomic(status_path, status)
        return False
    if status['status'] == 'failed':
        atomic(status_path, status)
        return False
    update(status.get('phase','waiting for GPU'), status.get('completed',0),status.get('total',0),
           .4+.6*status.get('progress',0),status.get('eta_seconds'))
    return True


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--queue', type=Path, required=True)
    parser.add_argument('--exports', type=Path, required=True)
    parser.add_argument('--url', required=True)
    parser.add_argument('--project', required=True, help='Jupyter contents path to the remote OCR queue')
    parser.add_argument('--token-file', type=Path, required=True)
    parser.add_argument('--remote-queue', type=Path, required=True)
    parser.add_argument('--remote-models', type=Path, required=True)
    parser.add_argument('--remote-python', type=Path, required=True)
    parser.add_argument('--remote-script', type=Path, required=True, help='gpu_worker.py in the existing Git checkout')
    args = parser.parse_args()
    args.queue.mkdir(parents=True, exist_ok=True)
    hub = Hub(args.url,args.token_file,args.project)
    last_launch = 0
    with (args.queue / '.bridge.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        while True:
            if (args.queue / 'PAUSED').exists():
                time.sleep(5)
                continue
            try:
                hub.mkdir('jobs')
                heartbeat = hub.get_json('jobs/heartbeat.json') or {}
                if time.time() - heartbeat.get('time',0) > 30:
                    if time.time() - last_launch > 60:
                        last_launch = time.time()
                        hub.start_worker(args.remote_python,args.remote_script,args.remote_queue,args.remote_models)
                    time.sleep(5)
                    continue
                if not heartbeat.get('paused'):
                    for ready in sorted(args.queue.glob('*/READY')):
                        root = ready.parent
                        previous = json.loads((root / 'status.json').read_text()) if (root / 'status.json').is_file() else {}
                        if previous.get('status') in ('complete','failed'):
                            continue
                        try:
                            if sync(hub,args.exports.resolve(),root):
                                break
                        except (ValueError, KeyError) as error:
                            atomic(root / 'status.json', {'status':'failed','phase':'failed','completed':0,'total':0,
                                   'progress':0.,'elapsed_seconds':0.,'eta_seconds':None,'error':str(error)})
            except (HTTPError, URLError, OSError) as error:
                print(f'Hub connection interrupted: {type(error).__name__}', flush=True)
                time.sleep(15)
            time.sleep(3)


if __name__ == '__main__':
    main()
