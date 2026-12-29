/* Browser-side interactive Human-in-the-Loop Co-Carrying Physics Sandbox
 * Mirrors haptic_cue_protocol.py (Load-Adaptive 600 ms Timing, 3-Harmonic
 * Gait-Phase Sway Canceller, ACK Early Fade, and Energy-Tank Pre-Turn Veto-Abort).
 */
(function () {
  const pad = document.getElementById("simPad");
  const scope = document.getElementById("simScope");
  if (!pad || !scope) return;

  const pctx = pad.getContext("2d");
  const sctx = scope.getContext("2d");

  const elStatus = document.getElementById("sbStatus");
  const elProto = document.getElementById("sbProto");
  const elMass = document.getElementById("sbMass");
  const elTankBar = document.getElementById("sbTankBar");
  const elTankTxt = document.getElementById("sbTankTxt");
  const elScore = document.getElementById("sbScore");

  const DT = 0.02; // 50 Hz
  const E_MAX = 0.20;
  const PULSE_DUR = 0.60;

  const state = {
    t: 0,
    dragging: false,
    dragX: 0,
    dragY: 0, // +1 left, -1 right
    mass: 0.82,
    proto: "closed_loop_veto_abort",
    trial: null,
    trialId: 0,
    tankE: E_MAX,
    ack: false,
    veto: false,
    alphaAck: 1.0,
    alphaVeto: 1.0,
    contactConfirmed: false,
    peakResist: 0,
    cueElapsed: 0,
    dqCueDeg: 0,
    fFeltN: 0,
    robWz: 0,
    humWz: 0,
    boxShift: 0,
    scopeBuf: [],
  };

  function adaptiveParams(m) {
    const dAct = Math.min(0.20, Math.max(0.14, 0.145 + 0.009 * m));
    const lead = Math.min(0.72, Math.max(0.55, 0.16 + 0.5 * PULSE_DUR + dAct));
    const amp = Math.min(2.5, Math.max(2.0, 2.0 * (1.0 + 0.075 * Math.max(0, m - 0.82))));
    return { lead, amp };
  }

  function resetCueEpisode() {
    state.tankE = E_MAX;
    state.ack = false;
    state.veto = false;
    state.alphaAck = 1.0;
    state.alphaVeto = 1.0;
    state.contactConfirmed = false;
    state.peakResist = 0;
    state.cueElapsed = 0;
  }

  function scheduleTurn(dir, blind) {
    state.trialId += 1;
    resetCueEpisode();
    const { lead, amp } = adaptiveParams(state.mass);
    const isSilent = state.proto === "silent";
    const useLead = isSilent ? null : (state.proto.startsWith("closed_loop") ? lead : 0.60);
    const useAmp = isSilent ? 0.0 : (state.proto.startsWith("closed_loop") ? amp : 2.0);
    const tTurn = state.t + 1.15;
    state.trial = {
      id: state.trialId,
      dir,
      blind,
      proto: state.proto,
      leadMs: useLead === null ? null : Math.round(useLead * 1000),
      ampDeg: useAmp,
      tCue: useLead === null ? null : tTurn - useLead,
      tTurn,
      tEnd: tTurn + 2.6,
      vetoAborted: false,
      tRobOnset: null,
      tHumOnset: null,
      humDir: 0,
      peakF: 0,
      oppWork: 0,
    };
  }

  function updatePointer(clientX, clientY) {
    const rect = pad.getBoundingClientRect();
    const x = ((clientX - rect.left) / rect.width) * pad.width;
    const y = ((clientY - rect.top) / rect.height) * pad.height;
    const cx = pad.width / 2;
    const cy = pad.height / 2;
    state.dragY = Math.max(-1, Math.min(1, (cx - x) / (pad.width * 0.34)));
    state.dragX = Math.max(-1, Math.min(1, (cy - y) / (pad.height * 0.36)));
  }

  pad.addEventListener("pointerdown", (e) => {
    pad.setPointerCapture(e.pointerId);
    state.dragging = true;
    updatePointer(e.clientX, e.clientY);
  });
  pad.addEventListener("pointermove", (e) => {
    if (state.dragging) updatePointer(e.clientX, e.clientY);
  });
  function endDrag() {
    state.dragging = false;
    state.dragX = 0;
    state.dragY = 0;
  }
  pad.addEventListener("pointerup", endDrag);
  pad.addEventListener("pointercancel", endDrag);

  document.getElementById("btnLeft").addEventListener("click", () => scheduleTurn(+1, false));
  document.getElementById("btnRight").addEventListener("click", () => scheduleTurn(-1, false));
  document.getElementById("btnBlind").addEventListener("click", () =>
    scheduleTurn(Math.random() < 0.5 ? -1 : 1, true)
  );
  document.getElementById("btnReset").addEventListener("click", () => {
    state.trial = null;
    resetCueEpisode();
    state.robWz = 0;
    state.humWz = 0;
    state.fFeltN = 0;
    state.scopeBuf = [];
    elScore.innerHTML = "Ready. Click <b>Trigger Left / Right</b> or <b>Blind Random Turn</b>, then drag left/right on the box!";
  });
  elProto.addEventListener("change", () => { state.proto = elProto.value; });
  elMass.addEventListener("change", () => { state.mass = parseFloat(elMass.value); });

  function step() {
    state.t += DT;
    const tr = state.trial;
    let dqRaw = 0;
    let robWzDes = 0;

    if (tr) {
      if (state.t >= tr.tEnd) {
        if (tr.vetoAborted) {
          elScore.innerHTML =
            `<b>Trial #${tr.id} (${tr.dir > 0 ? "Left" : "Right"} · ${tr.proto})</b><br>` +
            `<span style="color:#38bdf8;font-weight:700;">VETO-ABORT TRIGGERED!</span> Robot safely cancelled turn before onset.<br>` +
            `Peak Force: <b>${tr.peakF.toFixed(2)} N</b> · Opposing Work: <b>${tr.oppWork.toFixed(3)} J</b>`;
        } else {
          const syncStr = (tr.tHumOnset !== null && tr.tRobOnset !== null)
            ? `${Math.round((tr.tHumOnset - tr.tRobOnset) * 1000)} ms`
            : "No drag response";
          const dirBadge = tr.humDir === 0
            ? "No response"
            : (tr.humDir === tr.dir ? "<span style='color:#34d399;font-weight:700;'>Correct ✓</span>" : "<span style='color:#f87171;font-weight:700;'>Opposite ✗</span>");
          elScore.innerHTML =
            `<b>Trial #${tr.id} (${tr.dir > 0 ? "Left" : "Right"} · Lead ${tr.leadMs ?? "Silent"} ms)</b><br>` +
            `Direction: ${dirBadge} · Turn Sync (t_H − t_R): <b>${syncStr}</b><br>` +
            `Peak Force: <b>${tr.peakF.toFixed(2)} N</b> · Opposing Work: <b>${tr.oppWork.toFixed(3)} J</b> · ACK: <b>${state.ack ? "Yes" : "No"}</b>`;
        }
        state.trial = null;
      } else {
        if (state.t >= tr.tTurn && state.t < tr.tEnd - 0.5 && !tr.vetoAborted) {
          robWzDes = tr.dir * 0.35;
        }
        if (tr.tCue !== null && state.t >= tr.tCue) {
          const u = (state.t - tr.tCue) / PULSE_DUR;
          if (u >= 0 && u <= 1) {
            dqRaw = tr.dir * tr.ampDeg * 0.5 * (1 - Math.cos(2 * Math.PI * u));
          }
        }
      }
    }

    // Human drag force & steering
    const userFy = state.dragging ? state.dragY * 8.0 : 0.0;
    const isVetoDrag = tr && state.dragging && (state.dragY * tr.dir < -0.25) && state.t < tr.tTurn + 0.5;
    const humWzDes = (state.dragging && Math.abs(state.dragY) > 0.08 && !isVetoDrag)
      ? state.dragY * 0.42
      : 0.0;

    state.robWz += ((robWzDes - state.robWz) / 0.14) * DT;
    state.humWz += ((humWzDes - state.humWz) / 0.16) * DT;

    // Physical cue force + turn mismatch force felt by human (after 3-harmonic gait cancellation)
    const cueForce = dqRaw * 0.92 * (1.0 / (1.0 + 0.06 * (state.mass - 0.82)));
    const turnMismatchForce = (state.robWz - state.humWz) * 11.5;
    const targetFelt = cueForce + turnMismatchForce;
    state.fFeltN += ((targetFelt - state.fFeltN) / 0.10) * DT;

    // Net lateral force on robot wrists (opposing cue is negative when aligned with cue_dir)
    const fyOnRobot = -cueForce + userFy - turnMismatchForce * 0.65;

    // Closed-Loop ACK Fade & Energy-Tank Passivity Guard
    let dqOut = dqRaw;
    if (tr && tr.proto.startsWith("closed_loop") && Math.abs(dqRaw) > 0.02) {
      state.cueElapsed += DT;
      const s = tr.dir;
      const fAlign = s * fyOnRobot;
      const fResist = Math.max(0, -fAlign);

      if (fResist >= 0.50) {
        state.contactConfirmed = true;
        state.peakResist = Math.max(state.peakResist, fResist);
      }
      if (!state.ack && state.contactConfirmed && state.cueElapsed >= 0.24) {
        if (fResist <= 0.42 * state.peakResist || fAlign >= 0.20) {
          state.ack = true;
        }
      }
      if (state.ack) state.alphaAck = Math.max(0, state.alphaAck - DT / 0.12);

      // Energy tank drain under active cue + partner opposition
      const pCue = 0.045 * Math.abs(dqRaw);
      const excess = Math.max(0, fResist - 2.0);
      const pOpp = 0.35 * excess * excess;
      state.tankE = Math.max(0, state.tankE - (pCue + pOpp) * DT);

      if (fResist >= 2.6 || state.tankE <= 0.001) {
        state.veto = true;
      }
      if (state.veto) {
        state.alphaVeto = Math.max(0, state.alphaVeto - DT / 0.10);
        if (tr.proto === "closed_loop_veto_abort" && state.t < tr.tTurn + 0.30) {
          tr.vetoAborted = true;
        }
      }
      const tankGain = state.tankE >= 0.35 * E_MAX ? 1.0 : state.tankE / (0.35 * E_MAX);
      dqOut = dqRaw * state.alphaAck * tankGain * state.alphaVeto;
    }

    state.dqCueDeg = dqOut;
    state.boxShift += ((state.fFeltN * 18 - state.boxShift) / 0.08) * DT;

    // Trial telemetry
    if (tr) {
      const fMag = Math.abs(fyOnRobot) + 1.2 * Math.abs(Math.sin(2 * Math.PI * state.t / 0.85));
      tr.peakF = Math.max(tr.peakF, fMag);
      if (Math.abs(state.robWz - state.humWz) > 0.05) {
        tr.oppWork += Math.abs((state.robWz - state.humWz) * fyOnRobot) * 0.16 * DT;
      }
      if (tr.tRobOnset === null && state.t >= tr.tTurn - 0.02 && tr.dir * state.robWz >= 0.05) {
        tr.tRobOnset = state.t;
      }
      if (tr.tHumOnset === null && Math.abs(state.humWz) >= 0.06) {
        tr.tHumOnset = state.t;
        tr.humDir = state.humWz > 0 ? 1 : -1;
      }
    }

    // Status text
    if (tr && tr.vetoAborted) {
      elStatus.textContent = "⚡ VETO-ABORT: Partner opposition detected pre-turn — planned turn cancelled safely!";
    } else if (Math.abs(state.dqCueDeg) > 0.08) {
      elStatus.textContent = state.ack
        ? "✅ ACK FADE: Partner compliance detected — cue smoothly fading out"
        : (tr && tr.blind
            ? "🔔 BLIND HAPTIC CUE ACTIVE — Feel the box nudge and drag to follow (or pull opposite to VETO)!"
            : `🔔 HAPTIC TURN CUE: ${tr && tr.dir > 0 ? "← LEFT TURN" : "RIGHT TURN →"} (600 ms preview)`);
    } else if (tr && state.t >= tr.tTurn) {
      elStatus.textContent = "🔄 Robot Turning — Drag with the box to stay synchronized!";
    } else if (tr) {
      elStatus.textContent = "⏳ Turn scheduled — Waiting for anticipatory haptic cue...";
    } else {
      elStatus.textContent = "🚶 TienKung 3.0 walking straight (50 Hz) — Click a turn button or drag box to test";
    }

    // Tank bar
    const frac = Math.max(0, Math.min(1, state.tankE / E_MAX));
    elTankBar.style.width = `${(frac * 100).toFixed(1)}%`;
    elTankBar.style.background = frac > 0.55 ? "#10b981" : (frac > 0.25 ? "#f59e0b" : "#ef4444");
    elTankTxt.textContent = `${state.tankE.toFixed(3)} / ${E_MAX.toFixed(2)} J`;

    state.scopeBuf.push({
      f: state.fFeltN,
      dq: state.dqCueDeg,
      rw: state.robWz,
      hw: state.humWz,
    });
    if (state.scopeBuf.length > 260) state.scopeBuf.shift();
  }

  function draw() {
    // 1) Interactive Force Pad
    const W = pad.width, H = pad.height;
    const cx = W / 2, cy = H / 2;
    pctx.fillStyle = "#020617";
    pctx.fillRect(0, 0, W, H);

    // Subtle gait sway grid
    pctx.strokeStyle = "#1e293b";
    pctx.lineWidth = 1;
    pctx.setLineDash([4, 4]);
    pctx.beginPath();
    pctx.moveTo(20, cy); pctx.lineTo(W - 20, cy);
    pctx.moveTo(cx, 16); pctx.lineTo(cx, H - 16);
    pctx.stroke();
    pctx.setLineDash([]);

    pctx.fillStyle = "#38bdf8";
    pctx.font = "bold 12px Inter, sans-serif";
    pctx.textAlign = "left";
    pctx.fillText("◀ DRAG LEFT (Left Turn / Veto Right)", 16, cy - 12);
    pctx.textAlign = "right";
    pctx.fillText("DRAG RIGHT (Right Turn / Veto Left) ▶", W - 16, cy - 12);
    pctx.fillStyle = "#94a3b8";
    pctx.textAlign = "center";
    pctx.fillText("▲ YOUR HANDS (Human Partner)", cx, 20);
    pctx.fillText("▼ TIENKUNG 3.0 (65.8 kg Humanoid)", cx, H - 10);

    // Box graphic with real-time lateral shift & gentle yaw tilt
    const gaitSway = Math.sin(2 * Math.PI * state.t / 0.85) * 4.5;
    const bx = cx - Math.max(-55, Math.min(55, state.boxShift)) + gaitSway;
    const tilt = -(state.robWz - state.humWz) * 0.45;

    pctx.save();
    pctx.translate(bx, cy);
    pctx.rotate(tilt);
    let bFill = "#92400e", bStroke = "#f59e0b";
    if (state.trial && state.trial.vetoAborted) { bFill = "#1d4ed8"; bStroke = "#60a5fa"; }
    else if (Math.abs(state.dqCueDeg) > 0.15) { bFill = "#b45309"; bStroke = "#fde047"; }
    pctx.fillStyle = bFill;
    pctx.strokeStyle = bStroke;
    pctx.lineWidth = 2.5;
    pctx.fillRect(-62, -30, 124, 60);
    pctx.strokeRect(-62, -30, 124, 60);
    pctx.fillStyle = "#fef3c7";
    pctx.font = "bold 13px Inter, sans-serif";
    pctx.textAlign = "center";
    pctx.fillText(`Shared Box`, 0, -4);
    pctx.font = "12px JetBrains Mono, monospace";
    pctx.fillText(`${state.mass.toFixed(2)} kg`, 0, 14);
    pctx.restore();

    // Haptic cue arrow
    if (Math.abs(state.fFeltN) > 0.30) {
      const len = Math.max(-135, Math.min(135, -state.fFeltN * 34));
      pctx.strokeStyle = "#f59e0b";
      pctx.fillStyle = "#f59e0b";
      pctx.lineWidth = 5;
      pctx.beginPath();
      pctx.moveTo(bx, cy - 46);
      pctx.lineTo(bx + len, cy - 46);
      pctx.stroke();
      const sgn = len >= 0 ? 1 : -1;
      pctx.beginPath();
      pctx.moveTo(bx + len, cy - 46);
      pctx.lineTo(bx + len - sgn * 12, cy - 53);
      pctx.lineTo(bx + len - sgn * 12, cy - 39);
      pctx.closePath();
      pctx.fill();
      pctx.fillStyle = "#fde047";
      pctx.font = "bold 12px Inter, sans-serif";
      pctx.fillText(
        `${state.fFeltN > 0 ? "← Haptic Cue: LEFT" : "Haptic Cue: RIGHT →"} (${state.fFeltN.toFixed(2)} N)`,
        cx, cy - 62
      );
    }

    // Active mouse drag handle
    if (state.dragging) {
      const ux = cx - state.dragY * (W * 0.34);
      const uy = cy - state.dragX * (H * 0.36);
      const col = state.veto ? "#ef4444" : "#10b981";
      pctx.strokeStyle = col;
      pctx.fillStyle = col;
      pctx.lineWidth = 4;
      pctx.beginPath();
      pctx.moveTo(cx, cy);
      pctx.lineTo(ux, uy);
      pctx.stroke();
      pctx.beginPath();
      pctx.arc(ux, uy, 10, 0, Math.PI * 2);
      pctx.fill();
      pctx.strokeStyle = "#fff";
      pctx.lineWidth = 2;
      pctx.stroke();
      pctx.fillStyle = col;
      pctx.font = "bold 12px JetBrains Mono, monospace";
      pctx.fillText(`Human Force: ${(state.dragY * 8).toFixed(1)} N`, ux, uy - 16);
    }

    // 2) Live Dual Oscilloscope
    const sw = scope.width, sh = scope.height;
    sctx.fillStyle = "#0b1220";
    sctx.fillRect(0, 0, sw, sh);
    const m1 = sh * 0.27, m2 = sh * 0.75;
    sctx.strokeStyle = "#334155";
    sctx.beginPath(); sctx.moveTo(0, sh * 0.5); sctx.lineTo(sw, sh * 0.5); sctx.stroke();
    sctx.fillStyle = "#94a3b8";
    sctx.font = "11px Inter, sans-serif";
    sctx.textAlign = "left";
    sctx.fillText("Top: Net Haptic Force F_cue (orange) & Shoulder Cue δq (gold)", 8, 14);
    sctx.fillText("Bottom: Robot Yaw ω_R (white) vs. Human Turn ω_H (green)", 8, sh * 0.5 + 14);

    const buf = state.scopeBuf;
    if (buf.length > 1) {
      const dx = sw / 260;
      const plotLine = (fn, mid, scale, color, lw) => {
        sctx.strokeStyle = color;
        sctx.lineWidth = lw;
        sctx.beginPath();
        for (let i = 0; i < buf.length; i++) {
          const x = sw - (buf.length - 1 - i) * dx;
          const y = Math.max(4, Math.min(sh - 4, mid - fn(buf[i]) * scale));
          if (i === 0) sctx.moveTo(x, y); else sctx.lineTo(x, y);
        }
        sctx.stroke();
      };
      plotLine((d) => d.dq, m1, 12, "#facc15", 1.5);
      plotLine((d) => d.f, m1, 10, "#f97316", 2.0);
      plotLine((d) => d.rw, m2, 68, "#e2e8f0", 1.6);
      plotLine((d) => d.hw, m2, 68, "#10b981", 2.2);
    }
  }

  setInterval(() => {
    step();
    draw();
  }, 20);
})();
