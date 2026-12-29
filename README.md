# Plan-Sourced Haptic Turn Cues & Bidirectional Negotiation for Humanoid Co-Carrying

Official GitHub Pages project website for the **TienKung 3.0 (65.8 kg) Humanoid Co-Carrying** project (Beijing Institute of Technology).

## Highlights
- **Post-Policy Reference-Layer Haptic Cueing** on a frozen 23-DoF whole-body RL locomotion policy (`840 -> 23 @ 50 Hz`, zero retraining).
- **Load-Adaptive Preview Timing Law** ($h_{\mathrm{peak}} = h - T/2 - d_{\mathrm{act}}(m)$): reduces turn-sync error by 96% (`520 ms -> 20 ms`, and `0 ms` at 4 kg).
- **3-Harmonic Gait-Phase Sway Canceller + ACK Early Fade + Energy-Tank Pre-Turn Veto-Abort**: detects partner opposition `240 ms` before scheduled turn onset, cutting peak conflict force by 43% and box twist by 88%.
- **Live Browser Interactive Sandbox**: drag the shared box right in your browser to experience cooperative turn sync and pre-turn veto-abort.

## Local Preview
```bash
python -m http.server 8000
# Open http://localhost:8000
```

## Deployment
Configured with `.github/workflows/pages.yml` for automatic **GitHub Pages (GitHub Actions)** deployment on every push to `main`.
