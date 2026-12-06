# OCR worker and benchmark

The worker reads `request.json` from a job directory and writes `status.json` and `result.json` there. It reads the original clip and saved box detections; it does not rerun segmentation. The worker verifies the source SHA-256 before and after processing. It chooses at most one crop from each of five temporal intervals per track, ranking crops by sharpness and size. It does not save crop images. Each result records its frame, timestamp, bounding box, sharpness, predicted text, and confidence. A track suggestion is the most frequent nonempty normalized prediction; confidence is the mean character confidence of the matching predictions. Suggestions require human review.

Install the dependencies in `requirements.txt` in a Python 3.10 or newer environment. The first model load downloads its weights and configuration. Model inference runs on CPU.

For a benchmark, prepare a JSON array of labelled crop images. Image paths are relative to the manifest:

```json
[{"image":"crops/example.jpg","text":"N 1234 AB"}]
```

Run `python ops/ocr/benchmark.py path/to/manifest.json --output path/to/results.json`. Install PaddleOCR and its CPU runtime separately to include its text recognition model. The report records normalized exact-match accuracy, character error rate, throughput, and per-image predictions. It reports performance only on the supplied crops; use a representative held-out set for comparisons.

## GPU worker (integration pending)

The GPU worker accepts `pp-ocrv6-medium` and `pp-ocrv6-small` recognition jobs. It needs CUDA-compatible ONNX Runtime, OpenCV, NumPy and PyYAML. Install the packages in `requirements-gpu.txt` into an isolated GPU environment. Each model directory must contain the official `inference.onnx`, `inference.yml`, and a `manifest.json` with a pinned `revision` and `sha256` mapping for both files. The worker verifies both files and records their checksums and revision in every result. It refuses to start inference when the CUDA provider is unavailable.

Run `gpu_worker.py --queue <remote-queue> --models <model-directory>` on the GPU host. Run `bridge.py --queue <host-queue> --exports <exports> --remote <ssh-host> --remote-queue <remote-queue>` on the application host with umask `0002` and group access to the queue and exports. The bridge uses SSH and SCP; this transport requires validation against the actual GPU host before deployment. The host extracts and checksums up to five crops per track and transfers only those crops. Interrupted remote jobs are marked failed on worker restart.

This integration has not yet been tested with actual PP-OCRv6 ONNX models, CUDA, or the GPU host. Verify model preprocessing, recognition accuracy, host transport, and the full queue lifecycle before using it for review.
