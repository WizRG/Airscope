/**
 * AirScope — Hand Tracking & Gesture Recognition Module
 * ======================================================
 * Steps covered: 2 (MediaPipe integration), 3 (cursor mapping + 1€ Filter),
 *                4 (pinch/click), 5 (scroll/zoom), 6 (control-mode gating),
 *                7 (viewer wiring), 9 (event logging)
 */

(function () {
    'use strict';

    /* ==================================================================
       1. CONFIGURATION — Tuneable thresholds
       ==================================================================
    */
    const CONFIG = {
        ENTRY_HOLD_MS: 1000,
        EXIT_HOLD_MS: 1000,
        AUTO_TIMEOUT_MS: 8000,
        ZONE_MARGIN: 0.20,

        // 1€ Filter Settings (Replaces EMA_ALPHA)
        ONE_EURO_FREQ: 60,
        ONE_EURO_MIN_CUTOFF: 1.0,
        ONE_EURO_BETA: 0.007,
        ONE_EURO_D_CUTOFF: 1.0,

        PINCH_THRESHOLD: 0.28,
        TAP_COOLDOWN_MS: 100,        // Ultra-short cooldown to prevent missed consecutive taps
        DRAG_MIN_PX: 12,
        ZOOM_UPPER_THRESHOLD: 0.50,
        ZOOM_DEAD_ZONE: 0.004,
        ZOOM_SENSITIVITY: -3.0,
        SCROLL_DEAD_ZONE: 0.006,
        SCROLL_SENSITIVITY: 800,
        EXTENSION_MARGIN: -0.01,
        LOG_DEBOUNCE_MS: 250,
        CAMERA_WIDTH: 640,
        CAMERA_HEIGHT: 480,
        MAX_HANDS: 1,
        MIN_DETECTION_CONFIDENCE: 0.7,
        MIN_TRACKING_CONFIDENCE: 0.6,
    };

    /* ==================================================================
       2. STATE — mutable state tracking
       ================================================================== */
    const state = {
        controlMode: 'INACTIVE',
        openPalmStart: null,
        fistStart: null,
        lastHandInZone: 0,
        cursorX: 0,
        cursorY: 0,
        lastSmoothedX: 0,
        lastSmoothedY: 0,
        lastActiveX: 0,
        lastActiveY: 0,
        rawCursorX: 0,
        rawCursorY: 0,

        // 1€ Filter Instances
        filterX: null,
        filterY: null,

        isPinching: false,
        pinchStartTime: 0,
        pinchStartX: 0,
        pinchStartY: 0,
        pinchStartedInImage: false,
        isDragging: false,
        lastTapTime: 0,
        lastPinchDist: null,
        zoomDirection: null,
        lastScrollY: null,
        lastLogTime: {},
        cameraRunning: false,
        frameTimestamp: 0,
    };

    /* ==================================================================
       3. DOM REFERENCES
       ================================================================== */
    const dom = {
        debugVideo: document.getElementById('debug-video'),
        debugCanvas: document.getElementById('debug-canvas'),
        videoDebug: document.getElementById('video-debug'),
        gestureCursor: document.getElementById('gesture-cursor'),
        statusBadge: document.getElementById('status-badge'),
        statusLabel: document.getElementById('status-label'),
        btnCamera: document.getElementById('btn-toggle-camera'),
    };

    let canvasCtx = null;

    /* ==================================================================
       4. UTILITY FUNCTIONS & FILTERS
       ================================================================== */
    function dist(a, b) {
        const dx = a.x - b.x;
        const dy = a.y - b.y;
        const dz = (a.z || 0) - (b.z || 0);
        return Math.sqrt(dx * dx + dy * dy + dz * dz);
    }

    function handSpan(lm) {
        return dist(lm[0], lm[9]);
    }

    function isInZone(x, y) {
        const m = CONFIG.ZONE_MARGIN;
        return x >= m && x <= (1 - m) && y >= m && y <= (1 - m);
    }

    // 1€ Filter Implementation
    class OneEuroFilter {
        constructor(freq, mincutoff = 1.0, beta = 0.0, dcutoff = 1.0) {
            this.freq = freq;
            this.mincutoff = mincutoff;
            this.beta = beta;
            this.dcutoff = dcutoff;
            this.xPrev = null;
            this.dxPrev = null;
            this.tPrev = null;
        }

        alpha(cutoff) {
            const tau = 1.0 / (2.0 * Math.PI * cutoff);
            const te = 1.0 / this.freq;
            return 1.0 / (1.0 + tau / te);
        }

        filter(x, timestamp = Date.now()) {
            if (this.tPrev === null) {
                this.xPrev = x;
                this.dxPrev = 0.0;
                this.tPrev = timestamp;
                return x;
            }

            const te = (timestamp - this.tPrev) / 1000.0;
            if (te <= 0) return this.xPrev;
            this.freq = 1.0 / te;

            const dx = (x - this.xPrev) / te;
            const edx = this.alpha(this.dcutoff) * dx + (1.0 - this.alpha(this.dcutoff)) * this.dxPrev;
            const cutoff = this.mincutoff + this.beta * Math.abs(edx);

            const a = this.alpha(cutoff);
            const filteredX = a * x + (1.0 - a) * this.xPrev;

            this.xPrev = filteredX;
            this.dxPrev = edx;
            this.tPrev = timestamp;

            return filteredX;
        }
    }

    /* ==================================================================
       5. GESTURE DETECTION FUNCTIONS
       ==================================================================
    */
    function detect_finger_extended(lm, finger) {
        const margin = CONFIG.EXTENSION_MARGIN;
        switch (finger) {
            case 'thumb': {
                const wristX = lm[0].x;
                const tipDist = Math.abs(lm[4].x - wristX);
                const ipDist = Math.abs(lm[3].x - wristX);
                return tipDist > ipDist;
            }
            case 'index':
                return (lm[8].y - lm[6].y) < margin;
            case 'middle':
                return (lm[12].y - lm[10].y) < margin;
            case 'ring':
                return (lm[16].y - lm[14].y) < margin;
            case 'pinky':
                return (lm[20].y - lm[18].y) < margin;
            default:
                return false;
        }
    }

    function detect_open_palm(lm) {
        return (
            detect_finger_extended(lm, 'thumb') &&
            detect_finger_extended(lm, 'index') &&
            detect_finger_extended(lm, 'middle') &&
            detect_finger_extended(lm, 'ring') &&
            detect_finger_extended(lm, 'pinky')
        );
    }

    function detect_fist(lm) {
        return (
            !detect_finger_extended(lm, 'thumb') &&
            !detect_finger_extended(lm, 'index') &&
            !detect_finger_extended(lm, 'middle') &&
            !detect_finger_extended(lm, 'ring') &&
            !detect_finger_extended(lm, 'pinky')
        );
    }

    function detect_pinch(lm) {
        const span = handSpan(lm);
        if (span < 0.01) return { isPinching: false, distance: 1 };

        const d = dist(lm[4], lm[8]) / span;
        return {
            isPinching: d < CONFIG.PINCH_THRESHOLD,
            distance: d,
        };
    }

    function detect_pointer(lm) {
        return (
            !detect_finger_extended(lm, 'thumb') &&
            detect_finger_extended(lm, 'index') &&
            !detect_finger_extended(lm, 'middle') &&
            !detect_finger_extended(lm, 'ring') &&
            !detect_finger_extended(lm, 'pinky')
        );
    }

    function detect_two_finger_scroll(lm) {
        const isScrolling = (
            detect_finger_extended(lm, 'index') &&
            detect_finger_extended(lm, 'middle') &&
            !detect_finger_extended(lm, 'ring') &&
            !detect_finger_extended(lm, 'pinky')
        );
        const midpointY = (lm[8].y + lm[12].y) / 2;
        return { isScrolling, midpointY };
    }

    function detect_zoom_pose(lm, isCurrentlyZooming) {
        const span = handSpan(lm);
        if (span < 0.01) return { isZooming: false, distance: 0 };

        const isZoomShape = (
            detect_finger_extended(lm, 'thumb') &&
            detect_finger_extended(lm, 'index') &&
            !detect_finger_extended(lm, 'middle') &&
            !detect_finger_extended(lm, 'ring') &&
            !detect_finger_extended(lm, 'pinky')
        );

        const distance = dist(lm[4], lm[8]) / span;
        const isZooming = isZoomShape && (isCurrentlyZooming || distance >= CONFIG.PINCH_THRESHOLD);

        if (window.airscope && window.airscope.isZoomMode && !window.airscope.isZoomMode()) {
            return { isZooming: false, distance: 0 };
        }

        return {
            isZooming: isZooming,
            distance: distance,
        };
    }

    /* ==================================================================
       6. CONTROL-MODE STATE MACHINE
       ==================================================================
    */
    function updateControlMode(lm, inZone, now) {
        if (state.controlMode === 'INACTIVE') {
            if (inZone && detect_open_palm(lm)) {
                if (state.openPalmStart === null) {
                    state.openPalmStart = now;
                } else if (now - state.openPalmStart >= CONFIG.ENTRY_HOLD_MS) {
                    state.controlMode = 'ARMED';
                    state.openPalmStart = null;
                    state.lastHandInZone = now;
                    updateStatusUI('ARMED');
                    logEvent('system', 'control_mode_enter', true, 0);
                    if (window.airscope) window.airscope.showToast('Control Mode: ACTIVE ✋', 'success');
                }
            } else {
                state.openPalmStart = null;
            }

        } else if (state.controlMode === 'ARMED') {
            if (detect_fist(lm)) {
                if (state.fistStart === null) {
                    state.fistStart = now;
                } else if (now - state.fistStart >= CONFIG.EXIT_HOLD_MS) {
                    exitControlMode('fist');
                }
            } else {
                state.fistStart = null;
            }
            if (inZone) {
                state.lastHandInZone = now;
            }
        }
    }

    function checkAutoTimeout(now) {
        if (state.controlMode === 'ARMED') {
            if (now - state.lastHandInZone > CONFIG.AUTO_TIMEOUT_MS) {
                exitControlMode('timeout');
            }
        }
    }

    function exitControlMode(reason) {
        state.controlMode = 'INACTIVE';
        state.fistStart = null;
        state.openPalmStart = null;
        state.isPinching = false;
        state.isDragging = false;
        state.pinchStartedInImage = false;
        state.lastPinchDist = null;
        state.zoomDirection = null;
        state.lastScrollY = null;
        state.lastActiveX = 0;
        state.lastActiveY = 0;
        state.lastTapTime = 0;
        updateStatusUI('INACTIVE');
        logEvent('system', 'control_mode_exit', false, 0, { reason });
        hideCursor();
        if (window.airscope) {
            const msg = reason === 'timeout'
                ? 'Control Mode: AUTO-TIMEOUT ⏱'
                : 'Control Mode: DEACTIVATED ✊';
            window.airscope.showToast(msg, 'warning');
        }
    }

    /* ==================================================================
       7. CURSOR MAPPING & 1€ SMOOTHING
       ==================================================================
    */
    function mapToScreen(lmX, lmY) {
        const m = CONFIG.ZONE_MARGIN;
        const zoneW = 1 - 2 * m;
        const zoneH = 1 - 2 * m;

        let nx = 1 - ((lmX - m) / zoneW);
        let ny = (lmY - m) / zoneH;

        nx = Math.max(0, Math.min(1, nx));
        ny = Math.max(0, Math.min(1, ny));

        const screenX = nx * window.innerWidth;
        const screenY = ny * window.innerHeight;

        return { screenX, screenY };
    }

    function applyOneEuroFilter(rawX, rawY, timestamp) {
        state.rawCursorX = rawX;
        state.rawCursorY = rawY;

        if (!state.filterX || !state.filterY) {
            state.filterX = new OneEuroFilter(CONFIG.ONE_EURO_FREQ, CONFIG.ONE_EURO_MIN_CUTOFF, CONFIG.ONE_EURO_BETA, CONFIG.ONE_EURO_D_CUTOFF);
            state.filterY = new OneEuroFilter(CONFIG.ONE_EURO_FREQ, CONFIG.ONE_EURO_MIN_CUTOFF, CONFIG.ONE_EURO_BETA, CONFIG.ONE_EURO_D_CUTOFF);
        }

        state.cursorX = state.filterX.filter(rawX, timestamp);
        state.cursorY = state.filterY.filter(rawY, timestamp);

        return { x: state.cursorX, y: state.cursorY };
    }

    /* ==================================================================
       8. UI UPDATES
       ==================================================================
    */
    function updateStatusUI(mode) {
        if (!dom.statusBadge || !dom.statusLabel) return;
        dom.statusBadge.className = 'status-badge ' + (mode === 'ARMED' ? 'armed' : 'inactive');
        dom.statusLabel.textContent = mode === 'ARMED' ? 'CONTROL MODE: ACTIVE' : 'INACTIVE';
    }

    function showCursor(x, y, clicking) {
        if (!dom.gestureCursor) return;
        dom.gestureCursor.style.display = 'block';
        dom.gestureCursor.style.transform = `translate(${x}px, ${y}px) translate(-50%, -50%)`;
        dom.gestureCursor.classList.add('visible');
        dom.gestureCursor.classList.toggle('clicking', !!clicking);
    }

    function hideCursor() {
        if (!dom.gestureCursor) return;
        dom.gestureCursor.style.display = 'none';
        dom.gestureCursor.classList.remove('visible');
    }

    function drawControlZone(ctx, w, h) {
        const m = CONFIG.ZONE_MARGIN;
        const x = m * w;
        const y = m * h;
        const zw = (1 - 2 * m) * w;
        const zh = (1 - 2 * m) * h;

        ctx.strokeStyle = state.controlMode === 'ARMED'
            ? 'rgba(6, 214, 160, 0.7)'
            : 'rgba(100, 180, 255, 0.35)';
        ctx.lineWidth = 2;
        ctx.setLineDash([8, 6]);
        ctx.strokeRect(x, y, zw, zh);
        ctx.setLineDash([]);

        ctx.fillStyle = state.controlMode === 'ARMED'
            ? 'rgba(6, 214, 160, 0.8)'
            : 'rgba(100, 180, 255, 0.5)';
        ctx.font = '11px Inter, sans-serif';
        ctx.fillText('CONTROL ZONE', x + 6, y + 16);
    }

    /* ==================================================================
       9. EVENT LOGGING
       ==================================================================
    */
    function logEvent(type, gesture, inControl, latencyMs, details) {
        if (gesture === 'cursor_move') return;

        const now = Date.now();
        const key = type + ':' + gesture;
        if (state.lastLogTime[key] && (now - state.lastLogTime[key]) < CONFIG.LOG_DEBOUNCE_MS) {
            return;
        }
        state.lastLogTime[key] = now;

        const payload = {
            type: type,
            gesture: gesture,
            in_control: inControl,
            latency_ms: Math.round(latencyMs),
            success: inControl,
            details: Object.assign({
                raw_x: Math.round(state.rawCursorX),
                raw_y: Math.round(state.rawCursorY),
                smooth_x: Math.round(state.cursorX),
                smooth_y: Math.round(state.cursorY),
            }, details || {}),
        };

        fetch('/api/log', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
        }).catch(() => { });
    }

    /* ==================================================================
       10. MAIN PROCESSING — onResults callback
       ==================================================================
    */
    function onResults(results) {
        const now = performance.now();
        state.frameTimestamp = now;

        if (canvasCtx && dom.debugCanvas) {
            const w = dom.debugCanvas.width;
            const h = dom.debugCanvas.height;
            canvasCtx.save();
            canvasCtx.clearRect(0, 0, w, h);
            canvasCtx.drawImage(results.image, 0, 0, w, h);
            drawControlZone(canvasCtx, w, h);

            if (results.multiHandLandmarks && results.multiHandLandmarks.length > 0) {
                for (const landmarks of results.multiHandLandmarks) {
                    if (window.drawConnectors && window.HAND_CONNECTIONS) {
                        window.drawConnectors(canvasCtx, landmarks, window.HAND_CONNECTIONS, {
                            color: 'rgba(6, 214, 160, 0.5)',
                            lineWidth: 1.5,
                        });
                    }
                    if (window.drawLandmarks) {
                        window.drawLandmarks(canvasCtx, landmarks, {
                            color: 'rgba(34, 211, 238, 0.8)',
                            lineWidth: 1,
                            radius: 2.5,
                        });
                    }

                    const tip = landmarks[8];
                    canvasCtx.beginPath();
                    canvasCtx.arc(tip.x * w, tip.y * h, 6, 0, 2 * Math.PI);
                    canvasCtx.fillStyle = state.controlMode === 'ARMED'
                        ? 'rgba(6, 214, 160, 0.8)'
                        : 'rgba(244, 63, 94, 0.6)';
                    canvasCtx.fill();
                }
            }

            canvasCtx.fillStyle = state.controlMode === 'ARMED' ? '#06d6a0' : '#64748b';
            canvasCtx.font = 'bold 13px Inter, sans-serif';
            canvasCtx.fillText(
                state.controlMode === 'ARMED' ? '● ARMED' : '○ INACTIVE',
                8, h - 10
            );
            canvasCtx.restore();
        }

        if (!results.multiHandLandmarks || results.multiHandLandmarks.length === 0) {
            checkAutoTimeout(Date.now());
            state.openPalmStart = null;
            state.fistStart = null;
            state.lastPinchDist = null;
            state.zoomDirection = null;
            state.lastScrollY = null;
            if (state.controlMode === 'ARMED') {
                hideCursor();
            }
            return;
        }

        const lm = results.multiHandLandmarks[0];
        const indexTip = lm[8];
        const inZone = isInZone(indexTip.x, indexTip.y);
        const epochNow = Date.now();

        updateControlMode(lm, inZone, epochNow);

        if (state.controlMode !== 'ARMED') {
            if (detect_pinch(lm).isPinching) {
                logEvent('gesture', 'pinch', false, 0);
            }
            return;
        }

        state.lastHandInZone = epochNow;
        const latency = performance.now() - now;

        const { screenX, screenY } = mapToScreen(indexTip.x, indexTip.y);

        // --- 1€ Filter applied here ---
        const smoothed = applyOneEuroFilter(screenX, screenY, epochNow);

        const deltaX = state.lastSmoothedX ? (smoothed.x - state.lastSmoothedX) : 0;
        const deltaY = state.lastSmoothedY ? (smoothed.y - state.lastSmoothedY) : 0;
        state.lastSmoothedX = smoothed.x;
        state.lastSmoothedY = smoothed.y;

        const isPointing = detect_pointer(lm);
        let pinch = detect_pinch(lm);

        // Hysteresis to prevent pinch flickering (narrow band so release still registers)
        if (state.isPinching && pinch.distance < (CONFIG.PINCH_THRESHOLD + 0.05)) {
            pinch.isPinching = true;
        }

        if (isPointing) {
            state.lastActiveX = smoothed.x;
            state.lastActiveY = smoothed.y;
        } else if (pinch.isPinching && state.isPinching) {
            state.lastActiveX += deltaX;
            state.lastActiveY += deltaY;
        }

        let displayX = state.lastActiveX !== 0 ? state.lastActiveX : smoothed.x;
        let displayY = state.lastActiveY !== 0 ? state.lastActiveY : smoothed.y;

        // --- TWO-FINGER SCROLL ---
        const scroll = detect_two_finger_scroll(lm);
        if (scroll.isScrolling) {
            showCursor(displayX, displayY, false);

            const canvasEl = document.getElementById('viewer-canvas');
            let isOverImage = false;
            if (canvasEl) {
                const rect = canvasEl.getBoundingClientRect();
                isOverImage = (
                    displayX >= rect.left &&
                    displayX <= rect.right &&
                    displayY >= rect.top &&
                    displayY <= rect.bottom
                );
            }

            if (isOverImage && state.lastScrollY !== null) {
                const deltaY = scroll.midpointY - state.lastScrollY;
                if (Math.abs(deltaY) > CONFIG.SCROLL_DEAD_ZONE) {
                    const scrollPx = -deltaY * CONFIG.SCROLL_SENSITIVITY;
                    if (window.airscope) {
                        if (typeof window.airscope.getSlice === 'function' && typeof window.airscope.setSlice === 'function') {
                            const curSlice = window.airscope.getSlice();
                            window.airscope.setSlice(curSlice + Math.round(scrollPx * 0.05));
                        } else if (typeof window.airscope.scroll === 'function') {
                            window.airscope.scroll(scrollPx);
                        }
                    }
                    logEvent('gesture', 'scroll', true, latency, { delta: deltaY });
                }
            }
            state.lastScrollY = scroll.midpointY;
            state.isPinching = false;
            state.lastPinchDist = null;
            state.zoomDirection = null;
            return;
        }
        state.lastScrollY = null;

        // --- ZOOM POSE ---
        const isCurrentlyZooming = state.lastPinchDist !== null;
        const zoom = detect_zoom_pose(lm, isCurrentlyZooming);

        if (zoom.isZooming) {
            showCursor(displayX, displayY, false);

            const canvasEl = document.getElementById('viewer-canvas');
            let isOverImage = false;

            if (canvasEl) {
                const rect = canvasEl.getBoundingClientRect();
                isOverImage = (
                    displayX >= rect.left &&
                    displayX <= rect.right &&
                    displayY >= rect.top &&
                    displayY <= rect.bottom
                );
            }

            if (isOverImage) {
                if (state.lastPinchDist !== null) {
                    const delta = zoom.distance - state.lastPinchDist;

                    if (Math.abs(delta) > CONFIG.ZOOM_DEAD_ZONE) {
                        const zoomDelta = delta * CONFIG.ZOOM_SENSITIVITY;

                        if (window.airscope) {
                            const curZoom = window.airscope.getZoom();
                            window.airscope.setZoom(curZoom + zoomDelta);
                        }

                        logEvent('gesture', 'zoom', true, latency, {
                            delta: delta,
                            distance: zoom.distance
                        });

                        state.lastPinchDist = zoom.distance;
                    }
                } else {
                    state.lastPinchDist = zoom.distance;
                }
            } else {
                state.lastPinchDist = null;
                state.zoomDirection = null;
            }

            // Only reset isPinching if we weren't already in a pinch —
            // otherwise the tap-release branch (line 705+) would never fire.
            if (!state.isPinching) {
                return;
            }
            // Fall through so the pinch-release logic below can handle the tap.
        }

        state.lastPinchDist = null;
        state.zoomDirection = null;


        // --- PINCH / CLICK / DRAG (CONTEXT AWARE) ---
        if (pinch.isPinching) {
            if (!state.isPinching) {
                // 1. Pinch just started.
                state.isPinching = true;
                state.pinchStartTime = epochNow;

                // CRITICAL FIX: Lock in the START coordinates. 
                // This permanently defeats the "release flinch" inaccuracy.
                state.pinchStartX = displayX;
                state.pinchStartY = displayY;
                state.isDragging = false;

                // Ensure lastActive coords are seeded so tap target isn't stale (0,0)
                if (state.lastActiveX === 0 && state.lastActiveY === 0) {
                    state.lastActiveX = displayX;
                    state.lastActiveY = displayY;
                }

                // 2. Check if the start coordinate is inside the image canvas
                const canvasEl = document.getElementById('viewer-canvas');
                let overImage = false;
                if (canvasEl) {
                    const rect = canvasEl.getBoundingClientRect();
                    overImage = (
                        displayX >= rect.left &&
                        displayX <= rect.right &&
                        displayY >= rect.top &&
                        displayY <= rect.bottom
                    );
                }
                state.pinchStartedInImage = overImage;

            } else {
                // Pinch is being held. ONLY allow dragging if we started inside the image.
                const dx = displayX - state.pinchStartX;
                const dy = displayY - state.pinchStartY;
                const movedPx = Math.sqrt(dx * dx + dy * dy);

                if (state.pinchStartedInImage && movedPx > CONFIG.DRAG_MIN_PX) {
                    if (!state.isDragging) {
                        state.isDragging = true;
                        logEvent('gesture', 'drag_start', true, latency);
                    }

                    if (window.airscope) {
                        const pan = window.airscope.getPan();
                        window.airscope.setPan(
                            pan.x + deltaX * 1.5,
                            pan.y + deltaY * 1.5
                        );
                    }
                }
            }

            showCursor(displayX, displayY, true);
            return;

        } else if (state.isPinching) {
            // Pinch just released.

            if (!state.pinchStartedInImage) {
                // --- OUTSIDE CANVAS (TAP LOGIC) ---
                // If started outside the canvas, ANY pinch/release is a tap. 
                // We completely removed the strict duration limits.

                if (epochNow - state.lastTapTime > CONFIG.TAP_COOLDOWN_MS) {
                    state.lastTapTime = epochNow;
                    logEvent('gesture', 'click', true, latency);
                    if (window.airscope) window.airscope.showToast('Tap ✓', 'info', 1200);

                    // FIRE CLICK AT EXACT INTENT COORDINATES
                    const clickX = state.pinchStartX;
                    const clickY = state.pinchStartY;

                    // Momentarily hide cursor to ensure it doesn't intercept the raycast
                    if (dom.gestureCursor) {
                        dom.gestureCursor.style.display = 'none';
                    }

                    const target = document.elementFromPoint(clickX, clickY);

                    if (target) {
                        const eventOpts = {
                            view: window,
                            bubbles: true,
                            cancelable: true,
                            clientX: clickX,
                            clientY: clickY
                        };

                        // Dispatch full pointer/mouse event lifecycle natively
                        target.dispatchEvent(new PointerEvent('pointerdown', eventOpts));
                        target.dispatchEvent(new MouseEvent('mousedown', eventOpts));
                        target.dispatchEvent(new PointerEvent('pointerup', eventOpts));
                        target.dispatchEvent(new MouseEvent('mouseup', eventOpts));
                        target.dispatchEvent(new MouseEvent('click', eventOpts));

                        // Bruteforce fallback for custom UI components (React/Vue/etc)
                        const interactiveParent = target.closest('button, a, .patient-card, .tool-btn, [role="button"]');
                        if (interactiveParent && typeof interactiveParent.click === 'function') {
                            interactiveParent.click();
                        }
                    }

                    if (dom.gestureCursor) {
                        dom.gestureCursor.style.display = 'block';
                    }
                }
            } else {
                // --- INSIDE CANVAS (DRAG LOGIC) ---
                if (state.isDragging) {
                    logEvent('gesture', 'drag_end', true, latency);
                }
            }

            // Reset states
            state.isPinching = false;
            state.isDragging = false;
            state.pinchStartedInImage = false;
        }

        // --- POINTER (index only) — cursor move ---
        if (isPointing) {
            showCursor(displayX, displayY, false);
            logEvent('gesture', 'cursor_move', true, latency);
            return;
        }

        // --- DEFAULT: Fallback state (Open Hand / Resting) ---
        showCursor(displayX, displayY, false);
    }

    /* ==================================================================
       11. MEDIAPIPE INITIALISATION
       ==================================================================
    */
    async function initMediaPipe() {
        if (typeof window.Hands === 'undefined') {
            console.warn('[AirScope] MediaPipe Hands not loaded yet — retrying in 500ms');
            setTimeout(initMediaPipe, 500);
            return;
        }

        console.log('[AirScope] Initialising MediaPipe Hands…');

        const hands = new window.Hands({
            locateFile: (file) => {
                return `https://cdn.jsdelivr.net/npm/@mediapipe/hands/${file}`;
            }
        });

        hands.setOptions({
            maxNumHands: CONFIG.MAX_HANDS,
            modelComplexity: 0,
            minDetectionConfidence: CONFIG.MIN_DETECTION_CONFIDENCE,
            minTrackingConfidence: CONFIG.MIN_TRACKING_CONFIDENCE,
        });

        hands.onResults(onResults);

        if (dom.debugCanvas) {
            dom.debugCanvas.width = CONFIG.CAMERA_WIDTH;
            dom.debugCanvas.height = CONFIG.CAMERA_HEIGHT;
            canvasCtx = dom.debugCanvas.getContext('2d');
        }

        if (dom.debugVideo) {
            let isProcessing = false;
            const camera = new window.Camera(dom.debugVideo, {
                onFrame: async () => {
                    if (isProcessing) return;
                    if (dom.debugVideo && dom.debugVideo.readyState >= 2 && !dom.debugVideo.paused) {
                        isProcessing = true;
                        try {
                            await hands.send({ image: dom.debugVideo });
                        } catch (err) {
                            console.warn('[AirScope] MediaPipe frame skipped:', err);
                        } finally {
                            isProcessing = false;
                        }
                    }
                },
                width: CONFIG.CAMERA_WIDTH,
                height: CONFIG.CAMERA_HEIGHT,
            });

            dom.btnCamera.addEventListener('click', () => {
                if (!state.cameraRunning) {
                    camera.start();
                    state.cameraRunning = true;
                    dom.videoDebug.classList.remove('hidden');
                    if (window.airscope) window.airscope.showToast('Camera started — show open palm to enter control mode', 'info', 4000);
                } else {
                    dom.videoDebug.classList.toggle('hidden');
                }
            });

            const btnClose = document.getElementById('btn-close-debug');
            if (btnClose) {
                btnClose.addEventListener('click', () => {
                    dom.videoDebug.classList.add('hidden');
                });
            }
        }

        console.log('[AirScope] MediaPipe Hands ready. Click "Camera" to start.');
    }

    /* ==================================================================
       12. AUTO-TIMEOUT CHECKER
       ==================================================================
    */
    setInterval(() => {
        checkAutoTimeout(Date.now());
    }, 1000);

    /* ==================================================================
       13. BOOT
       ==================================================================
    */
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initMediaPipe);
    } else {
        initMediaPipe();
    }

    console.log('[AirScope] hand_tracking.js loaded');
})();