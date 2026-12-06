#!/usr/bin/env python3
import argparse
import json
from pathlib import Path
import time

from worker import MODEL, normalize, recognize


def distance(a, b):
    row = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        next_row = [i]
        for j, y in enumerate(b, 1):
            next_row.append(min(next_row[-1] + 1, row[j] + 1, row[j - 1] + (x != y)))
        row = next_row
    return row[-1]


def run(name, samples, predict):
    start = time.monotonic()
    rows = []
    for i, (image, truth) in enumerate(samples, 1):
        text = normalize(predict(image))
        rows.append({'expected': truth, 'predicted': text, 'edits': distance(truth, text)})
        elapsed = time.monotonic() - start
        eta = elapsed * (len(samples) - i) / i
        print(f'{name}: {i}/{len(samples)} ({100*i/len(samples):.1f}%), {elapsed:.1f}s elapsed, ETA {eta:.1f}s', flush=True)
    elapsed = time.monotonic() - start
    chars = sum(len(row['expected']) for row in rows)
    return {'model': name, 'samples': len(rows), 'exact_accuracy': sum(r['expected'] == r['predicted'] for r in rows) / len(rows),
            'character_error_rate': sum(r['edits'] for r in rows) / chars if chars else None,
            'seconds': elapsed, 'samples_per_second': len(rows) / elapsed, 'predictions': rows}


def main():
    parser = argparse.ArgumentParser(description='Compare CPU OCR models on labelled plate crops')
    parser.add_argument('manifest', type=Path, help='JSON array of {image, text}; image paths are relative to manifest')
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    print('Loading labelled crop images; ETA unavailable', flush=True)
    import cv2
    entries = json.loads(args.manifest.read_text())
    if not entries:
        raise ValueError('Benchmark manifest must contain labelled crops')
    samples = []
    for item in entries:
        path = args.manifest.parent / item['image']
        image = cv2.imread(str(path))
        if image is None:
            raise ValueError(f'Cannot read {path}')
        samples.append((image, normalize(item['text'])))
    print(f'Loading {MODEL} on CPU; ETA unavailable', flush=True)
    from fast_plate_ocr import LicensePlateRecognizer
    fast = LicensePlateRecognizer(MODEL, device='cpu')
    results = [run(MODEL, samples, lambda image: recognize(fast, image)[0])]
    try:
        from paddleocr import TextRecognition
    except ImportError:
        print('PaddleOCR unavailable; comparison skipped', flush=True)
    else:
        print('Loading PaddleOCR recognition on CPU; ETA unavailable', flush=True)
        paddle = TextRecognition(device='cpu')
        results.append(run('PaddleOCR TextRecognition', samples,
                           lambda image: next(iter(paddle.predict(input=image, batch_size=1)))['rec_text']))
    args.output.write_text(json.dumps({'schema': 'plate-ocr-benchmark/v1', 'manifest': str(args.manifest), 'results': results}, indent=2))
    print(f'Benchmark complete: {args.output}', flush=True)


if __name__ == '__main__':
    main()
