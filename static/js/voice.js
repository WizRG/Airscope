/**
 * AirScope — Voice Command Module (Step 8)
 * =========================================
 * Uses the Web Speech API (SpeechRecognition) for continuous listening.
 *
 * Safety design — Wake-word gating:
 *   ALL commands must be preceded by the wake word "computer" to avoid
 *   ambient operating-room conversation from triggering actions.
 *
 *   Flow:
 *     1. Microphone is always listening (continuous mode).
 *     2. Transcript is scanned for the wake word "computer".
 *     3. If found, the NEXT words are parsed as a command.
 *     4. Recognised commands dispatch viewer actions.
 *     5. Unrecognised commands are ignored (logged as failed).
 *
 * Supported commands (after "computer"):
 *   "next patient"   → load next patient image set
 *   "reset view"     → reset zoom and pan to default
 *   "confirm"        → confirm a pending destructive action
 *   "next image"     → next image in current stack
 *   "previous image" → previous image in current stack
 *   "zoom in"        → zoom in on current image
 *   "zoom out"       → zoom out on current image
 *   "pan left"       → pan image to the left
 *   "pan right"      → pan image to the right
 *   "pan up"         → pan image upwards
 *   "pan down"       → pan image downwards
 *   "invert colors"  → toggle color inversion
 *
 * Browser support:
 *   Web Speech API is supported in Chrome, Edge, Safari.
 *   Firefox has partial support.  The module gracefully degrades
 *   if the API is unavailable.
 */

(function () {
    'use strict';

    /* ==================================================================
       1. CONFIGURATION
       ================================================================== */
    const WAKE_WORD = 'computer';

    /**
     * Command map: keyword(s) → handler function name.
     * Each entry is [regex pattern, handler].
     * Patterns are tested against the transcript AFTER the wake word.
     */
    const COMMANDS = [
        { pattern: /next\s*patient/i,           action: 'nextPatient',   label: 'Next Patient' },
        { pattern: /reset\s*view/i,             action: 'resetView',     label: 'Reset View' },
        { pattern: /confirm/i,                  action: 'confirm',       label: 'Confirm' },
        { pattern: /next\s*image/i,             action: 'nextImage',     label: 'Next Image' },
        { pattern: /prev(ious)?\s*image/i,       action: 'prevImage',    label: 'Previous Image' },
        { pattern: /zoom\s*in/i,                action: 'zoomIn',        label: 'Zoom In' },
        { pattern: /zoom\s*out/i,               action: 'zoomOut',       label: 'Zoom Out' },
        
        // --- NEW COMMANDS ---
        { pattern: /pan\s*left|move\s*left/i,   action: 'panLeft',       label: 'Pan Left' },
        { pattern: /pan\s*right|move\s*right/i, action: 'panRight',      label: 'Pan Right' },
        { pattern: /pan\s*up|move\s*up/i,       action: 'panUp',         label: 'Pan Up' },
        { pattern: /pan\s*down|move\s*down/i,   action: 'panDown',       label: 'Pan Down' },
        { pattern: /invert(\s*colors)?/i,       action: 'invertColors',  label: 'Invert Colors' }
    ];

    /* ==================================================================
       2. STATE
       ================================================================== */
    const state = {
        recognition: null,
        isListening: false,
        pendingConfirm: null,   // callback if a confirm is pending
    };

    /* ==================================================================
       3. DOM REFERENCES
       ================================================================== */
    const dom = {
        voiceBadge:   document.getElementById('voice-badge'),
        voiceToast:   document.getElementById('voice-toast'),
        voiceToastTx: document.getElementById('voice-toast-text'),
    };

    /* ==================================================================
       4. UI HELPERS
       ================================================================== */

    function showVoiceToast(text, duration) {
        if (!dom.voiceToast || !dom.voiceToastTx) return;
        dom.voiceToastTx.textContent = text;
        dom.voiceToast.classList.add('visible');
        clearTimeout(state._toastTimer);
        state._toastTimer = setTimeout(() => {
            dom.voiceToast.classList.remove('visible');
        }, duration || 2500);
    }

    function updateBadge(listening) {
        if (!dom.voiceBadge) return;
        dom.voiceBadge.style.display = 'flex';
        if (listening) {
            dom.voiceBadge.className = 'status-badge listening';
        } else {
            dom.voiceBadge.className = 'status-badge inactive';
        }
    }

    /* ==================================================================
       5. COMMAND DISPATCH
       ================================================================== */

    function dispatchCommand(cmd) {
        const as = window.airscope;
        if (!as) return;
        
        // Define a standard movement distance for voice panning
        const panAmount = 100;

        switch (cmd.action) {
            case 'nextPatient':
                if (as.nextPatient) as.nextPatient();
                showVoiceToast('🎙 Next Patient', 2000);
                break;

            case 'resetView':
                if (as.resetView) as.resetView();
                showVoiceToast('🎙 View Reset', 2000);
                break;

            case 'confirm':
                if (state.pendingConfirm) {
                    state.pendingConfirm();
                    state.pendingConfirm = null;
                    showVoiceToast('🎙 Confirmed ✓', 2000);
                } else {
                    showVoiceToast('🎙 Nothing to confirm', 2000);
                }
                break;

            case 'nextImage':
                if (as.nextImage) as.nextImage();
                showVoiceToast('🎙 Next Image', 2000);
                break;

            case 'prevImage':
                if (as.prevImage) as.prevImage();
                showVoiceToast('🎙 Previous Image', 2000);
                break;

            case 'zoomIn':
                if (as.getZoom && as.setZoom) as.setZoom(as.getZoom() + 0.25);
                showVoiceToast('🎙 Zoom In', 2000);
                break;

            case 'zoomOut':
                if (as.getZoom && as.setZoom) as.setZoom(as.getZoom() - 0.25);
                showVoiceToast('🎙 Zoom Out', 2000);
                break;

            case 'panLeft':
                if (as.getPan && as.setPan) {
                    const currentPanL = as.getPan();
                    as.setPan(currentPanL.x - panAmount, currentPanL.y);
                }
                showVoiceToast('🎙 Pan Left', 2000);
                break;

            case 'panRight':
                if (as.getPan && as.setPan) {
                    const currentPanR = as.getPan();
                    as.setPan(currentPanR.x + panAmount, currentPanR.y);
                }
                showVoiceToast('🎙 Pan Right', 2000);
                break;

            case 'panUp':
                if (as.getPan && as.setPan) {
                    const currentPanU = as.getPan();
                    as.setPan(currentPanU.x, currentPanU.y - panAmount);
                }
                showVoiceToast('🎙 Pan Up', 2000);
                break;

            case 'panDown':
                if (as.getPan && as.setPan) {
                    const currentPanD = as.getPan();
                    as.setPan(currentPanD.x, currentPanD.y + panAmount);
                }
                showVoiceToast('🎙 Pan Down', 2000);
                break;
                
            case 'invertColors':
                if (as.invertColors) as.invertColors();
                showVoiceToast('🎙 Colors Inverted', 2000);
                break;

            default:
                break;
        }

        // Log the voice event
        logVoiceEvent(cmd.label, true);
    }

    /* ==================================================================
       6. TRANSCRIPT PARSING
       ==================================================================
       The transcript is scanned for the wake word "computer".  If found,
       the text AFTER it is matched against the command patterns.
       
       This two-stage approach (wake word + command) is the safety gate
       for voice: ambient speech like "pass me the computer" will match
       the wake word but fail to match any command pattern, so it's
       safely ignored.
    */

    function parseTranscript(transcript) {
        const lower = transcript.toLowerCase().trim();

        // Find the wake word
        const wakeIdx = lower.lastIndexOf(WAKE_WORD);
        if (wakeIdx === -1) return null;

        // Extract everything after the wake word
        const afterWake = lower.substring(wakeIdx + WAKE_WORD.length).trim();
        if (!afterWake) return null;

        // Match against command patterns
        for (const cmd of COMMANDS) {
            if (cmd.pattern.test(afterWake)) {
                return cmd;
            }
        }

        return null; // wake word heard, but no recognised command
    }

    /* ==================================================================
       7. EVENT LOGGING
       ================================================================== */

    function logVoiceEvent(commandLabel, success) {
        const payload = {
            type: 'voice',
            gesture: commandLabel,
            in_control: true,
            latency_ms: 0,
            success: success,
            details: {},
        };

        fetch('/api/log', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
        }).catch(() => {});
    }

    /* ==================================================================
       8. SPEECH RECOGNITION SETUP
       ================================================================== */

    function initSpeechRecognition() {
        // Check browser support
        const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
        if (!SpeechRecognition) {
            console.warn('[AirScope] Web Speech API not supported in this browser.');
            if (window.airscope) {
                window.airscope.showToast('Voice commands unavailable — use Chrome or Edge', 'warning', 5000);
            }
            return;
        }

        const recognition = new SpeechRecognition();
        state.recognition = recognition;

        // Configuration
        recognition.continuous = true;       // keep listening
        recognition.interimResults = true;   // show partial results
        recognition.lang = 'en-US';
        recognition.maxAlternatives = 1;

        // ----- Event handlers -----

        recognition.onstart = () => {
            state.isListening = true;
            updateBadge(true);
            console.log('[AirScope] Voice recognition started');
        };

        recognition.onend = () => {
            state.isListening = false;
            updateBadge(false);
            // Auto-restart (continuous listening)
            // Small delay to prevent tight restart loops on errors
            setTimeout(() => {
                if (state.recognition) {
                    try { state.recognition.start(); }
                    catch (e) { /* already running */ }
                }
            }, 300);
        };

        recognition.onerror = (event) => {
            console.warn('[AirScope] Speech error:', event.error);
            // 'no-speech' and 'aborted' are normal — don't alarm the user
            if (event.error !== 'no-speech' && event.error !== 'aborted') {
                if (window.airscope) {
                    window.airscope.showToast(`Voice error: ${event.error}`, 'warning', 3000);
                }
            }
        };

        recognition.onresult = (event) => {
            // Get the latest result
            let transcript = '';
            let isFinal = false;

            for (let i = event.resultIndex; i < event.results.length; i++) {
                transcript += event.results[i][0].transcript;
                if (event.results[i].isFinal) {
                    isFinal = true;
                }
            }

            // Show interim transcript in toast (so user sees feedback)
            if (transcript.toLowerCase().includes(WAKE_WORD)) {
                showVoiceToast('🎙 "' + transcript.trim() + '"', 3000);
            }

            // Only process final results for command dispatch
            if (isFinal) {
                const cmd = parseTranscript(transcript);
                if (cmd) {
                    dispatchCommand(cmd);
                } else if (transcript.toLowerCase().includes(WAKE_WORD)) {
                    // Wake word heard but no valid command
                    showVoiceToast('🎙 Command not recognised', 2000);
                    logVoiceEvent('unrecognised', false);
                }
            }
        };

        // Start listening
        try {
            recognition.start();
        } catch (e) {
            console.warn('[AirScope] Could not start speech recognition:', e);
        }
    }

    /* ==================================================================
       9. PUBLIC API
       ================================================================== */

    window.airscope = window.airscope || {};

    /**
     * Set a pending confirmation callback.
     * The voice command "computer, confirm" will invoke it.
     */
    window.airscope.setPendingConfirm = function (callback) {
        state.pendingConfirm = callback;
    };

    /* ==================================================================
       10. BOOT
       ================================================================== */

    // Start voice recognition after a short delay (let page settle)
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => {
            setTimeout(initSpeechRecognition, 1000);
        });
    } else {
        setTimeout(initSpeechRecognition, 1000);
    }

    console.log('[AirScope] voice.js loaded');
})();