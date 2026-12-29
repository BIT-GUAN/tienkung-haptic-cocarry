#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Build optimized web figures, OpenGraph social preview, and real 3D MuJoCo
side-by-side animated WebP demos for the GitHub Pages project website.

Outputs strictly under E:/ROBOT C/web/project_page/static/.
"""

from __future__ import annotations

import math
import pathlib
import sys
import time

_WEB_DIR = pathlib.Path(__file__).resolve().parent
_ROOT = _WEB_DIR.parents[1]
_SIM_DIR = _ROOT / "realrobot" / "sim2sim_local"
_DEPLOY_DIR = _ROOT / "realrobot" / "deploy_carry53"
_PYLIBS = _ROOT / ".pylibs"
for _p in (str(_PYLIBS), str(_SIM_DIR), str(_DEPLOY_DIR)):
    if pathlib.Path(_p).exists() and _p not in sys.path:
        sys.path.insert(0, _p)

import mujoco
import numpy as np
import onnxruntime as ort
from PIL import Image, ImageDraw, ImageFont

import sim2sim_evt2_local as base_sim
from haptic_cue_protocol import ClosedLoopCueController, GaitPhaseSwayCanceller, ProtocolConfig, compute_load_adaptive_params
import interactive_cocarry_studio as studio

IMG_DIR = _WEB_DIR / "static" / "images"
VID_DIR = _WEB_DIR / "static" / "videos"
IMG_DIR.mkdir(parents=True, exist_ok=True)
VID_DIR.mkdir(parents=True, exist_ok=True)


def _get_font(size: int, bold: bool = False):
    candidates = [
        r"C:\Windows\Fonts\msyhbd.ttc" if bold else r"C:\Windows\Fonts\msyh.ttc",
        r"C:\Windows\Fonts\arialbd.ttf" if bold else r"C:\Windows\Fonts\arial.ttf",
        r"C:\Windows\Fonts\segoeui.ttf",
    ]
    for p in candidates:
        if pathlib.Path(p).exists():
            try:
                return ImageFont.truetype(p, size)
            except Exception:
                pass
    return ImageFont.load_default()


def optimize_figures():
    """Copy & web-optimize publication figures into static/images/."""
    sources = {
        "fig1_system_overview.png": _ROOT / "paper" / "ieee" / "ral_v4_planned" / "figs" / "fig1_system_overview.png",
        "fig_timing_response.png": _ROOT / "paper" / "ieee" / "ral_v4_planned" / "figs" / "fig_timing_response.png",
        "fig_coupled_closedloop.png": _SIM_DIR / "fig_coupled_closedloop.png",
        "fig2_bidirectional_analysis.png": _ROOT / "paper" / "ieee" / "ral_v2" / "figs" / "fig2_bidirectional_analysis.png",
        "fig4_real_admittance.png": _ROOT / "paper" / "ieee" / "ral_v2" / "figs" / "fig4_real_admittance.png",
        "fig5_expAB_cue_recognition.png": _ROOT / "paper" / "ieee" / "ral_v2" / "figs" / "fig5_expAB_cue_recognition.png",
        "fig3_sim2sim_evt2.png": _ROOT / "paper" / "ieee" / "ral_v2" / "figs" / "fig3_sim2sim_evt2.png",
    }
    for dst_name, src in sources.items():
        if not src.exists():
            print(f"[WARN] Missing source figure: {src}")
            continue
        im = Image.open(src)
        if im.width > 1800:
            nh = int(round(im.height * (1800.0 / im.width)))
            im = im.resize((1800, nh), Image.Resampling.LANCZOS)
        dst = IMG_DIR / dst_name
        im.save(dst, format="PNG", optimize=True)
        print(f"[OK] Image {dst_name:34s} {im.size[0]}x{im.size[1]} ({dst.stat().st_size/1024:.0f} KB)")

    # Build 1200x630 OpenGraph social preview card
    card = Image.new("RGB", (1200, 630), (11, 37, 69))
    draw = ImageDraw.Draw(card)
    # Top accent stripe
    draw.rectangle([0, 0, 1200, 10], fill=(217, 119, 6))
    f_tag = _get_font(22, bold=True)
    f_title = _get_font(38, bold=True)
    f_sub = _get_font(22, bold=False)
    draw.text((48, 34), "TIENKUNG 3.0  |  HUMANOID CO-CARRYING & HAPTIC NEGOTIATION", fill=(56, 189, 248), font=f_tag)
    draw.text((48, 74), "Plan-Sourced Haptic Turn Cues for Humanoid Co-Carrying", fill=(248, 250, 252), font=f_title)
    draw.text((48, 128), "Frozen 23-DoF RL Gait  ·  600 ms Preview Timing  ·  Energy-Tank Pre-Turn Veto-Abort", fill=(203, 213, 225), font=f_sub)

    fig_c = Image.open(IMG_DIR / "fig_coupled_closedloop.png").convert("RGB")
    target_w = 1104
    target_h = int(round(fig_c.height * (target_w / fig_c.width)))
    if target_h > 420:
        target_h = 420
        target_w = int(round(fig_c.width * (target_h / fig_c.height)))
    fig_c = fig_c.resize((target_w, target_h), Image.Resampling.LANCZOS)
    bx = (1200 - target_w) // 2
    by = 178
    draw.rounded_rectangle([bx - 10, by - 10, bx + target_w + 10, by + target_h + 10], radius=12, fill=(255, 255, 255))
    card.paste(fig_c, (bx, by))
    og_path = IMG_DIR / "social_preview.png"
    card.save(og_path, format="PNG", optimize=True)
    print(f"[OK] Social preview {og_path.name} ({og_path.stat().st_size/1024:.0f} KB)")


def _render_coupled_frames(
    mode: str,
    protocol: str,
    title_top: str,
    accent_rgb: tuple[int, int, int],
    n_capture_steps: int = 160,
    stride: int = 3,
) -> list[Image.Image]:
    """Run real 1 kHz coupled MuJoCo scenario and render annotated 480x320 frames."""
    eng = studio.InteractiveCoCarryEngine()
    eng.protocol_mode = protocol
    eng.box_mass_kg = 0.82
    eng.lead_setting = "auto" if protocol.startswith("closed_loop") else "600"
    eng.reset()

    # Warm up steady straight gait (2.2 s = 110 ticks)
    for _ in range(110):
        eng.step_50hz()

    eng.schedule_turn(+1, blind=False)
    t_turn = eng.active_trial["t_turn"]
    renderer = mujoco.Renderer(eng.rig.m, height=300, width=440)
    cam = mujoco.MjvCamera()
    cam.type = mujoco.mjtCamera.mjCAMERA_FREE

    f_hdr = _get_font(15, bold=True)
    f_hud = _get_font(13, bold=True)
    frames: list[Image.Image] = []

    # Automated realistic human reaction for deterministic clean video recording
    hum_triggered_t = None
    for k in range(n_capture_steps):
        t_rel = eng.t_now - t_turn
        if mode == "coop":
            # Detect either haptic cue (when f_hum_ma > 0.55 N) or natural turn drag
            if hum_triggered_t is None and abs(eng.f_hum_ma) > 0.55 and t_rel > -0.60:
                hum_triggered_t = eng.t_now + 0.22
            if hum_triggered_t is not None and eng.t_now >= hum_triggered_t:
                eng.mouse_active = True
                eng.drag_y = +0.78  # cooperative left turn
            else:
                eng.mouse_active = False
                eng.drag_y = 0.0
        elif mode == "veto":
            # Partner detects cue/drag then firmly pushes RIGHT (-0.90) to veto!
            if hum_triggered_t is None and (abs(eng.dq_cue_deg) > 0.45 or t_rel > 0.05):
                hum_triggered_t = eng.t_now + 0.06
            if hum_triggered_t is not None and eng.t_now >= hum_triggered_t:
                if eng.active_trial and eng.active_trial.get("veto_aborted") and t_rel > 0.35:
                    eng.mouse_active = False
                    eng.drag_y = 0.0
                else:
                    eng.mouse_active = True
                    eng.drag_y = -0.92
            else:
                eng.mouse_active = False
                eng.drag_y = 0.0

        eng.step_50hz()

        if k % stride == 0:
            pel = eng.rig.d.qpos[:3]
            yaw_deg = math.degrees(studio._body_yaw(eng.rig.d.qpos[3:7]))
            cam.lookat[:] = [pel[0] + 0.25 * math.cos(math.radians(yaw_deg)),
                             pel[1] + 0.25 * math.sin(math.radians(yaw_deg)), 0.90]
            cam.distance = 2.45
            cam.elevation = -23.0
            cam.azimuth = yaw_deg - 142.0
            renderer.update_scene(eng.rig.d, camera=cam)
            eng.add_3d_overlays(renderer.scene)
            rgb = renderer.render()

            im = Image.fromarray(rgb)
            draw = ImageDraw.Draw(im)
            # Top title bar
            draw.rectangle([0, 0, 440, 28], fill=(15, 23, 42))
            draw.rectangle([0, 28, 440, 31], fill=accent_rgb)
            draw.text((10, 5), title_top, fill=(248, 250, 252), font=f_hdr)

            # Bottom live telemetry bar
            draw.rectangle([0, 270, 440, 300], fill=(15, 23, 42))
            badge = "STRAIGHT"
            bcol = (148, 163, 184)
            if eng.active_trial and eng.active_trial.get("veto_aborted"):
                badge, bcol = "VETO-ABORT (-240 ms)", (56, 189, 248)
            elif abs(eng.dq_cue_deg) > 0.12:
                badge = "ACK FADE" if eng.last_ack else f"CUE {eng.dq_cue_deg:+.1f} deg"
                bcol = (52, 211, 153) if eng.last_ack else (251, 191, 36)
            elif t_rel >= 0.0:
                badge, bcol = "TURNING", (248, 113, 113) if mode == "veto" else (52, 211, 153)

            hud = f"t-t_turn={t_rel:+4.2f}s | F={abs(eng.fl_body_avg[1]+eng.fr_body_avg[1]):4.1f}N | E={eng.last_tank_j:.2f}J"
            draw.text((8, 277), hud, fill=(226, 232, 240), font=f_hud)
            draw.text((290, 277), badge, fill=bcol, font=f_hud)
            frames.append(im)

    renderer.close()
    return frames


def save_side_by_side_webp(left_frames, right_frames, out_path: pathlib.Path, duration_ms: int = 65):
    combined = []
    for lf, rf in zip(left_frames, right_frames):
        w = lf.width + rf.width + 6
        h = lf.height
        canvas = Image.new("RGB", (w, h), (30, 41, 59))
        canvas.paste(lf, (0, 0))
        canvas.paste(rf, (lf.width + 6, 0))
        combined.append(canvas)
    combined[0].save(
        out_path,
        format="WEBP",
        save_all=True,
        append_images=combined[1:],
        duration=duration_ms,
        loop=0,
        quality=76,
        method=4,
    )
    print(f"[OK] Animated WebP {out_path.name} | {len(combined)} frames | {out_path.stat().st_size/1024:.0f} KB")


def main():
    t0 = time.time()
    optimize_figures()

    print("Recording Clip 1: Silent vs. Closed-Loop 600 ms Cooperative Sync ...", flush=True)
    f_sil = _render_coupled_frames("coop", "silent", "Baseline: Silent (No Haptic Cue)", (234, 88, 12))
    f_cl  = _render_coupled_frames("coop", "closed_loop", "Ours: Closed-Loop 600 ms Preview + ACK", (16, 185, 129))
    save_side_by_side_webp(f_sil, f_cl, VID_DIR / "demo_sync_compare.webp")

    print("Recording Clip 2: Open-Loop vs. Closed-Loop Pre-Turn Veto-Abort ...", flush=True)
    f_vol = _render_coupled_frames("veto", "open_loop", "Open-Loop 600 ms (Ignores Partner Veto)", (220, 38, 38))
    f_vab = _render_coupled_frames("veto", "closed_loop_veto_abort", "Ours: Energy-Tank Pre-Turn Veto-Abort", (14, 165, 233))
    save_side_by_side_webp(f_vol, f_vab, VID_DIR / "demo_veto_compare.webp")

    print(f"[DONE] Web media built in {time.time() - t0:.1f} s")


if __name__ == "__main__":
    main()
