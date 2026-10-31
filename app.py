"""
AirScope — Flask Backend
========================
Serves the gesture-and-voice-controlled medical image viewer,
provides image listing API, session event logging, and metrics dashboard.
"""

import os
import json
import time
from datetime import datetime
from flask import Flask, render_template, jsonify, request, send_from_directory

# ---------------------------------------------------------------------------
# App configuration
# ---------------------------------------------------------------------------
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
IMAGES_DIR = os.path.join(BASE_DIR, 'images')
LOGS_DIR = os.path.join(BASE_DIR, 'logs')
SESSION_LOG = os.path.join(LOGS_DIR, 'session_log.json')

app = Flask(__name__)

# Ensure directories exist
os.makedirs(IMAGES_DIR, exist_ok=True)
os.makedirs(LOGS_DIR, exist_ok=True)


# ---------------------------------------------------------------------------
# Helper — read / write session log
# ---------------------------------------------------------------------------
_log_cache = None

def _read_log():
    """Read the session log JSON file with in-memory caching."""
    global _log_cache
    if _log_cache is not None:
        return _log_cache
    if not os.path.exists(SESSION_LOG):
        _log_cache = []
        return _log_cache
    try:
        with open(SESSION_LOG, 'r') as f:
            _log_cache = json.load(f)
    except (json.JSONDecodeError, IOError):
        _log_cache = []
    return _log_cache


def _write_log(events):
    """Write the full event list back to disk and update memory cache."""
    global _log_cache
    _log_cache = events
    try:
        with open(SESSION_LOG, 'w') as f:
            json.dump(events, f, indent=2)
    except IOError:
        pass


# ---------------------------------------------------------------------------
# Routes — Pages
# ---------------------------------------------------------------------------
@app.route('/')
def index():
    """Main image viewer page."""
    return render_template('index.html')


@app.route('/metrics')
def metrics():
    """Metrics / analytics dashboard page."""
    return render_template('metrics.html')


# ---------------------------------------------------------------------------
# Routes — API
# ---------------------------------------------------------------------------
@app.route('/api/images')
def list_images():
    """
    Return a list of available medical image sets.
    Each 'patient' has a name, modality, and list of image filenames.
    """
    # Scan the images/ directory for files
    supported_ext = {'.jpg', '.jpeg', '.png', '.bmp', '.webp'}
    files = sorted([
        f for f in os.listdir(IMAGES_DIR)
        if os.path.splitext(f)[1].lower() in supported_ext
    ])

    # Group into mock "patient" sets for the viewer
    patients = [
        {
            'id': 'patient-001',
            'name': 'Patient A — Chest PA',
            'modality': 'X-Ray',
            'images': [f for f in files if 'chest' in f.lower()],
        },
        {
            'id': 'patient-002',
            'name': 'Patient B — Brain Axial',
            'modality': 'CT',
            'images': [f for f in files if 'brain' in f.lower()],
        },
        {
            'id': 'patient-003',
            'name': 'Patient C — Knee Sagittal',
            'modality': 'MRI',
            'images': [f for f in files if 'knee' in f.lower()],
        },
        {
            'id': 'patient-004',
            'name': 'Patient D — Hand / Wrist PA',
            'modality': 'X-Ray',
            'images': [f for f in files if 'hand' in f.lower()],
        },
        {
            'id': 'patient-005',
            'name': 'Patient E — Spine Lateral',
            'modality': 'X-Ray',
            'images': [f for f in files if 'spine' in f.lower()],
        },
        {
            'id': 'patient-006',
            'name': 'Patient F — Abdomen Axial',
            'modality': 'CT',
            'images': [f for f in files if 'abdomen' in f.lower()],
        },
    ]

    # Filter out empty patients (no matching images found)
    patients = [p for p in patients if p['images']]

    return jsonify(patients)


@app.route('/images/<path:filename>')
def serve_image(filename):
    """Serve an image from the images/ directory."""
    return send_from_directory(IMAGES_DIR, filename)


# ---------------------------------------------------------------------------
# Routes — Event Logging
# ---------------------------------------------------------------------------
@app.route('/api/log', methods=['POST'])
def log_event():
    """
    Log a gesture / voice / system event.

    Expected JSON body:
    {
        "type":        "gesture" | "voice" | "system",
        "gesture":     "pinch" | "open_palm" | "fist" | "scroll" | "zoom" | … ,
        "in_control":  true | false,
        "latency_ms":  <number>,
        "success":     true | false,
        "details":     { ... optional extra data ... }
    }
    """
    data = request.get_json(force=True) or {}
    event = {
        'timestamp': datetime.utcnow().isoformat() + 'Z',
        'epoch_ms': int(time.time() * 1000),
        'type': data.get('type', 'unknown'),
        'gesture': data.get('gesture', ''),
        'in_control': data.get('in_control', False),
        'latency_ms': data.get('latency_ms', 0),
        'success': data.get('success', True),
        'details': data.get('details', {}),
    }

    events = _read_log()
    events.append(event)
    _write_log(events)

    return jsonify({'status': 'ok', 'logged': event}), 201


@app.route('/api/log', methods=['DELETE'])
def clear_log():
    """Clear all session log data (for fresh trials)."""
    _write_log([])
    return jsonify({'status': 'cleared'})


@app.route('/api/metrics')
def get_metrics():
    """
    Compute and return aggregate metrics from the session log.
    Used by the metrics dashboard to render charts.
    """
    events = _read_log()

    # ----- per-gesture accuracy -----
    gesture_stats = {}
    for e in events:
        if e['type'] != 'gesture':
            continue
        g = e.get('gesture', 'unknown')
        if g not in gesture_stats:
            gesture_stats[g] = {'attempts': 0, 'successes': 0}
        gesture_stats[g]['attempts'] += 1
        if e.get('success'):
            gesture_stats[g]['successes'] += 1

    accuracy = {}
    for g, s in gesture_stats.items():
        accuracy[g] = {
            'attempts': s['attempts'],
            'successes': s['successes'],
            'rate': round(s['successes'] / s['attempts'], 4) if s['attempts'] else 0,
        }

    # ----- false trigger count -----
    false_triggers = sum(
        1 for e in events
        if e['type'] == 'gesture' and not e.get('in_control')
    )

    # ----- average latency -----
    latencies = [e['latency_ms'] for e in events if e.get('latency_ms', 0) > 0]
    avg_latency = round(sum(latencies) / len(latencies), 2) if latencies else 0

    # ----- cursor jitter data (raw vs smoothed) -----
    raw_path = []
    smoothed_path = []
    for e in events:
        details = e.get('details', {})
        if 'raw_x' in details and 'raw_y' in details:
            raw_path.append({'x': details['raw_x'], 'y': details['raw_y']})
        if 'smooth_x' in details and 'smooth_y' in details:
            smoothed_path.append({'x': details['smooth_x'], 'y': details['smooth_y']})

    return jsonify({
        'total_events': len(events),
        'accuracy': accuracy,
        'false_triggers': false_triggers,
        'avg_latency_ms': avg_latency,
        'latencies': latencies[-200:],   # last 200 for charting
        'raw_path': raw_path[-300:],
        'smoothed_path': smoothed_path[-300:],
    })


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------
if __name__ == '__main__':
    app.run(debug=True, host='0.0.0.0', port=5000)
