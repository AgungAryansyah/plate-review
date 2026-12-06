#!/usr/bin/env python3
import argparse
import fcntl
import json
import math
import os
from pathlib import Path
import shlex
import subprocess
import time

from worker import atomic, sha256


def run(cmd, timeout=60):
    return subprocess.run(cmd, check=True, capture_output=True, text=True, timeout=timeout).stdout


def prepare(root, source, req, update):
    import cv2
    if sha256(source) != req['source_sha256']:
        raise ValueError('Source checksum does not match the queued clip')
    by_frame, bounds = {}, {}
    for track in req['tracks']:
        detections = sorted(track['detections'], key=lambda d: d['frame'])
        if detections:
            bounds[track['id']] = (detections[0]['frame'], detections[-1]['frame'])
        for d in detections:
            by_frame.setdefault(d['frame'], []).append((track['id'], d))
    capture = cv2.VideoCapture(str(source))
    if not capture.isOpened():
        raise ValueError('Cannot open source video')
    chosen, frame = {}, 0
    total = int(req['meta']['frame_count'])
    start, last = time.monotonic(), 0
    try:
        while True:
            ok, image = capture.read()
            if not ok:
                break
            for track_id, d in by_frame.get(frame, []):
                h, w = image.shape[:2]
                x1, y1 = max(0, math.floor(d['x_min'])), max(0, math.floor(d['y_min']))
                x2, y2 = min(w, math.ceil(d['x_max'])), min(h, math.ceil(d['y_max']))
                if x2 <= x1 or y2 <= y1:
                    continue
                crop = image[y1:y2, x1:x2]
                sharpness = float(cv2.Laplacian(cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY), cv2.CV_64F).var())
                score = sharpness * math.sqrt((x2-x1)*(y2-y1))
                first, end = bounds[track_id]
                bin_id = min(4, (frame-first)*5 // max(1, end-first+1))
                key = (track_id, bin_id)
                if key not in chosen or score > chosen[key][0]:
                    chosen[key] = (score, crop.copy(), {'frame': frame, 'timestamp_ms': d.get('timestamp_ms'),
                                  'box': [x1,y1,x2,y2], 'sharpness': sharpness})
            frame += 1
            if time.monotonic() - last >= 2:
                elapsed = time.monotonic()-start
                update('selecting crops', min(frame,total), total, .35*min(frame/max(total,1),1),
                       elapsed*(total-frame)/frame if 0 < frame < total else None)
                last = time.monotonic()
    finally:
        capture.release()
    if frame != total:
        raise ValueError(f'Source frame count mismatch: decoded {frame}, expected {total}')
    if sha256(source) != req['source_sha256']:
        raise ValueError('Source changed during crop selection')
    crop_dir = root / 'crops'
    crop_dir.mkdir(exist_ok=True)
    output = {track['id']: [] for track in req['tracks']}
    for i, ((track_id, _), (_, image, details)) in enumerate(sorted(chosen.items())):
        path = crop_dir / f'{i}.png'
        if not cv2.imwrite(str(path), image):
            raise ValueError('Cannot write crop')
        details.update(path=f'crops/{path.name}', sha256=sha256(path))
        output[track_id].append(details)
    result = {key: req[key] for key in ('model','source_sha256','track_fingerprint')}
    result['tracks'] = [{'id': t['id'], 'crops': output[t['id']]} for t in req['tracks']]
    atomic(root / 'gpu-request.json', result)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--queue', type=Path, required=True)
    parser.add_argument('--exports', type=Path, required=True)
    parser.add_argument('--remote', required=True)
    parser.add_argument('--remote-queue', required=True)
    parser.add_argument('--port', default='22')
    args = parser.parse_args()
    args.queue.mkdir(parents=True, exist_ok=True)
    ssh = ['ssh','-o','BatchMode=yes','-o','ConnectTimeout=15','-p',args.port,args.remote]
    scp = ['scp','-q','-o','BatchMode=yes','-o','ConnectTimeout=15','-P',args.port]
    with (args.queue / '.bridge.lock').open('w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        while True:
            if (args.queue / 'PAUSED').exists():
                time.sleep(3)
                continue
            for ready in sorted(args.queue.glob('*/READY')):
                root = ready.parent
                status_path = root / 'status.json'
                previous = json.loads(status_path.read_text()) if status_path.exists() else {}
                if previous.get('status') in ('complete','failed'):
                    continue
                start = time.monotonic()
                def update(phase, completed=0, total=0, progress=0., eta=None, state='running', error=None):
                    atomic(status_path, {'status':state,'phase':phase,'completed':completed,'total':total,
                        'progress':progress,'elapsed_seconds':round(time.monotonic()-start,1),
                        'eta_seconds':round(eta,1) if eta is not None else None,'error':error})
                try:
                    req = json.loads((root / 'request.json').read_text())
                    job = req['job_id']
                    if job != root.name or any(c not in '0123456789abcdef-' for c in job):
                        raise ValueError('Invalid job identifier')
                    source = (args.exports / req['source_relative']).resolve()
                    if not source.is_relative_to(args.exports.resolve()) or not source.is_file():
                        raise ValueError('Source file is missing or outside the export root')
                    remote = f'{args.remote_queue.rstrip("/")}/{job}'
                    if not (root / 'gpu-request.json').exists():
                        update('verifying source')
                        prepare(root, source, req, update)
                    if not (root / 'uploaded.json').exists():
                        update('transferring crops', progress=.36)
                        published = run(ssh + [f'if [ -e {shlex.quote(remote)}/READY ] || [ -e {shlex.quote(remote)}/RUNNING ] || [ -e {shlex.quote(remote)}/status.json ]; then echo yes; fi']).strip()
                        if not published:
                            run(ssh + [f'mkdir -p {shlex.quote(remote)}/crops'])
                            crops = sorted((root / 'crops').glob('*.png'))
                            if crops:
                                run(scp + [str(p) for p in crops] + [f'{args.remote}:{remote}/crops/'], timeout=1800)
                            run(scp + [str(root / 'gpu-request.json'), f'{args.remote}:{remote}/request.json'])
                            run(ssh + [f'touch {shlex.quote(remote)}/READY'])
                        atomic(root / 'uploaded.json', {'remote':remote})
                    while True:
                        raw = run(ssh + [f'if [ -f {shlex.quote(remote)}/status.json ]; then cat {shlex.quote(remote)}/status.json; else echo "{{}}"; fi'])
                        state = json.loads(raw)
                        if state.get('status') == 'complete':
                            temp = root / 'result.part'
                            run(scp + [f'{args.remote}:{remote}/result.json',str(temp)])
                            result = json.loads(temp.read_text())
                            if any(result.get(k) != req[k] for k in ('source_sha256','track_fingerprint','model')):
                                raise ValueError('GPU result identity does not match the request')
                            temp.replace(root / 'result.json')
                            atomic(status_path,state)
                            break
                        if state.get('status') == 'failed':
                            atomic(status_path,state)
                            break
                        update(state.get('phase','waiting for GPU'), state.get('completed',0), state.get('total',0),
                               .4+.6*state.get('progress',0), state.get('eta_seconds'))
                        time.sleep(3)
                except (subprocess.CalledProcessError, subprocess.TimeoutExpired, OSError):
                    update('connection wait', progress=previous.get('progress',0))
                    time.sleep(15)
                    break
                except Exception as exc:
                    update('failed', state='failed', error=str(exc))
            time.sleep(3)


if __name__ == '__main__':
    main()
