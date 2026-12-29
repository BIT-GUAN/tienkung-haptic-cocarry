/* Zero-Dependency Real-Time 3D Perspective + Mouse-Drag Co-Carrying Studio
 * Mirrors interactive_cocarry_studio.py & haptic_cue_protocol.py directly in the browser:
 *  - Articulated 3D TienKung 3.0 humanoid (walking legs @ 0.85 s gait cycle + visible shoulder-roll cue)
 *  - Physically simulated 3D rigid carried box + virtual human partner + 3D force vector arrows
 *  - Direct mouse/touch drag on BOTH the 3D viewport and the top-down Force Pad
 *  - Silent / Open-Loop / Closed-Loop ACK / Closed-Loop Pre-Turn Veto-Abort
 *  - Load-adaptive timing (0.82 / 2.5 / 4.0 kg), Blind Random Turn, Energy Tank E(t), Live Scope & CSV Export
 */
(function () {
  const view3d = document.getElementById("sim3D");
  const pad = document.getElementById("simPad");
  const scope = document.getElementById("simScope");
  if (!view3d || !pad || !scope) return;

  const vctx = view3d.getContext("2d");
  const pctx = pad.getContext("2d");
  const sctx = scope.getContext("2d");

  const elStatus = document.getElementById("sbStatus");
  const elProto = document.getElementById("sbProto");
  const elLead = document.getElementById("sbLead");
  const elMass = document.getElementById("sbMass");
  const elTankBar = document.getElementById("sbTankBar");
  const elTankTxt = document.getElementById("sbTankTxt");
  const elMetrics = document.getElementById("sbMetrics");
  const elScore = document.getElementById("sbScore");

  const DT = 0.02;      // 50 Hz control step
  const GAIT_T = 0.85;  // carry53 gait cycle (s)
  const E_MAX = 0.20;
  const PULSE_DUR = 0.60;

  const state = {
    t: 0,
    paused: false,
    camMode: "chase", // chase | top | side
    camDist: 2.85,
    dragging: false,
    dragOrigin: null, // for 3D viewport relative drag
    dragX: 0,
    dragY: 0,         // +1 left, -1 right
    mass: 0.82,
    proto: "closed_loop_veto_abort",
    leadSetting: "auto",
    // World pose of robot & human
    rx: 0, ry: 0, rYaw: 0, rVx: 0.25, robWz: 0,
    humWz: 0, hYaw: 0,
    boxShift: 0,      // lateral box offset (m)
    boxTwist: 0,      // relative box yaw twist (rad)
    shRollCueRad: 0,  // actual lagged shoulder-roll cue deflection (rad)
    // Trial & closed-loop cue state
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
    fyOnRobotN: 0,
    userFyN: 0,
    scopeBuf: [],
    logRows: [],
    trail: [],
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

  function resetAll() {
    state.t = 0;
    state.rx = 0; state.ry = 0; state.rYaw = 0; state.rVx = 0.25; state.robWz = 0;
    state.humWz = 0; state.hYaw = 0;
    state.boxShift = 0; state.boxTwist = 0; state.shRollCueRad = 0;
    state.trial = null;
    state.fFeltN = 0; state.fyOnRobotN = 0; state.userFyN = 0; state.dqCueDeg = 0;
    state.scopeBuf = [];
    state.logRows = [];
    state.trail = [];
    resetCueEpisode();
    elScore.innerHTML =
      "等待试次：点击 <b>触发左转/右转</b> 或 <b>盲测随机转向</b>，看到箱体变金与橙色提示箭头后，<br/>" +
      "• <b>同向拖拽</b>（左侧 3D 视口或右侧力控面板均可）→ 协同转向 + 触发 <b>ACK 淡出</b>；<br/>" +
      "• <b>反向猛拉</b> → 模拟障碍物拒转，触发 <b>能量罐提前熔断 (Veto-Abort)</b>！";
  }

  function scheduleTurn(dir, blind) {
    state.trialId += 1;
    resetCueEpisode();
    const { lead, amp } = adaptiveParams(state.mass);
    const isSilent = state.proto === "silent";
    let useLead = null;
    let useAmp = 0.0;
    if (!isSilent) {
      if (state.leadSetting === "auto") {
        useLead = state.proto.startsWith("closed_loop") ? lead : 0.60;
      } else {
        useLead = parseFloat(state.leadSetting) / 1000.0;
      }
      useAmp = state.proto.startsWith("closed_loop") ? amp : 2.0;
    }
    const prep = Math.max(1.15, (useLead || 0) + 0.35);
    const tTurn = state.t + prep;
    state.trial = {
      id: state.trialId,
      dir,
      blind,
      proto: state.proto,
      leadMs: useLead === null ? null : Math.round(useLead * 1000),
      ampDeg: useAmp,
      tCue: useLead === null ? null : tTurn - useLead,
      tTurn,
      tTurnEnd: tTurn + 2.6,
      tEnd: tTurn + 3.3,
      vetoAborted: false,
      tRobOnset: null,
      tHumOnset: null,
      humDir: 0,
      peakF: 0,
      oppWork: 0,
    };
  }

  // ---- Mouse / Touch Drag Handlers on BOTH 2D Force Pad AND 3D Viewport ----
  function updatePadPointer(clientX, clientY) {
    const rect = pad.getBoundingClientRect();
    const x = ((clientX - rect.left) / rect.width) * pad.width;
    const y = ((clientY - rect.top) / rect.height) * pad.height;
    const cx = pad.width / 2, cy = pad.height / 2;
    state.dragY = Math.max(-1, Math.min(1, (cx - x) / (pad.width * 0.35)));
    state.dragX = Math.max(-1, Math.min(1, (cy - y) / (pad.height * 0.36)));
  }

  pad.addEventListener("pointerdown", (e) => {
    pad.setPointerCapture(e.pointerId);
    state.dragging = true;
    state.dragOrigin = null;
    updatePadPointer(e.clientX, e.clientY);
  });
  pad.addEventListener("pointermove", (e) => {
    if (state.dragging && !state.dragOrigin) updatePadPointer(e.clientX, e.clientY);
  });

  view3d.addEventListener("pointerdown", (e) => {
    view3d.setPointerCapture(e.pointerId);
    state.dragging = true;
    state.dragOrigin = { x: e.clientX, y: e.clientY };
    state.dragX = 0; state.dragY = 0;
  });
  view3d.addEventListener("pointermove", (e) => {
    if (state.dragging && state.dragOrigin) {
      state.dragY = Math.max(-1, Math.min(1, (state.dragOrigin.x - e.clientX) / 115));
      state.dragX = Math.max(-1, Math.min(1, (state.dragOrigin.y - e.clientY) / 95));
    }
  });
  view3d.addEventListener("wheel", (e) => {
    e.preventDefault();
    state.camDist = Math.max(1.75, Math.min(5.0, state.camDist + (e.deltaY > 0 ? 0.22 : -0.22)));
  }, { passive: false });

  function endDrag() {
    state.dragging = false;
    state.dragOrigin = null;
    state.dragX = 0;
    state.dragY = 0;
  }
  pad.addEventListener("pointerup", endDrag);
  pad.addEventListener("pointercancel", endDrag);
  view3d.addEventListener("pointerup", endDrag);
  view3d.addEventListener("pointercancel", endDrag);

  // Controls
  document.getElementById("btnLeft").addEventListener("click", () => scheduleTurn(+1, false));
  document.getElementById("btnRight").addEventListener("click", () => scheduleTurn(-1, false));
  document.getElementById("btnBlind").addEventListener("click", () => scheduleTurn(Math.random() < 0.5 ? -1 : 1, true));
  document.getElementById("btnPause").addEventListener("click", () => {
    state.paused = !state.paused;
    document.getElementById("btnPause").textContent = state.paused ? "▶ 继续" : "⏸ 暂停";
  });
  document.getElementById("btnReset").addEventListener("click", resetAll);
  document.getElementById("btnExport").addEventListener("click", () => {
    if (!state.logRows.length) return;
    const keys = Object.keys(state.logRows[0]);
    const lines = [keys.join(",")].concat(state.logRows.map((r) => keys.map((k) => r[k]).join(",")));
    const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `tienkung_cocarry_web_log_${Date.now()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  });

  document.querySelectorAll("[data-cam]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.camMode = btn.getAttribute("data-cam");
      document.querySelectorAll("[data-cam]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
    });
  });

  elProto.addEventListener("change", () => { state.proto = elProto.value; });
  if (elLead) elLead.addEventListener("change", () => { state.leadSetting = elLead.value; });
  elMass.addEventListener("change", () => { state.mass = parseFloat(elMass.value); });

  window.addEventListener("keydown", (e) => {
    if (e.target && ["INPUT", "SELECT", "TEXTAREA"].includes(e.target.tagName)) return;
    if (e.key === "a" || e.key === "A") scheduleTurn(+1, false);
    else if (e.key === "d" || e.key === "D") scheduleTurn(-1, false);
    else if (e.key === "b" || e.key === "B") scheduleTurn(Math.random() < 0.5 ? -1 : 1, true);
    else if (e.key === "r" || e.key === "R") resetAll();
  });

  // ---- 50 Hz Physics Step ----
  function step() {
    if (state.paused) return;
    state.t += DT;
    const tr = state.trial;
    let dqRaw = 0;
    let robWzDes = 0;
    let robVxDes = 0.25;

    if (tr) {
      if (state.t >= tr.tEnd) {
        if (tr.vetoAborted) {
          elScore.innerHTML =
            `<b>试次 #${tr.id}（原计划${tr.dir > 0 ? "左转" : "右转"} · ${tr.proto}）</b><br/>` +
            `<span style="color:#38bdf8;font-weight:700;">⚡ 提前拒转熔断成功 (Veto-Abort)！</span> 机器人入弯前已安全取消转向。<br/>` +
            `峰值力 F<sub>pk</sub> = <b>${tr.peakF.toFixed(2)} N</b> · 对抗功 W⁻ = <b>${tr.oppWork.toFixed(3)} J</b>`;
        } else {
          const syncStr = (tr.tHumOnset !== null && tr.tRobOnset !== null)
            ? `${Math.round((tr.tHumOnset - tr.tRobOnset) * 1000)} ms`
            : "未拖动响应";
          const dirBadge = tr.humDir === 0
            ? "未拖动"
            : (tr.humDir === tr.dir
                ? "<span style='color:#34d399;font-weight:700;'>方向正确 ✓</span>"
                : "<span style='color:#f87171;font-weight:700;'>方向相反 ✗</span>");
          elScore.innerHTML =
            `<b>试次 #${tr.id}（${tr.dir > 0 ? "左转" : "右转"} · 提前量 ${tr.leadMs ?? "Silent"} ms）</b><br/>` +
            `辨识结果：${dirBadge} · 同步误差 (t<sub>H</sub>−t<sub>R</sub>) = <b>${syncStr}</b><br/>` +
            `峰值力 F<sub>pk</sub> = <b>${tr.peakF.toFixed(2)} N</b> · 对抗功 W⁻ = <b>${tr.oppWork.toFixed(3)} J</b> · ACK = <b>${state.ack ? "已触发" : "未触发"}</b>`;
        }
        state.trial = null;
      } else {
        if (state.t >= tr.tTurn && state.t < tr.tTurnEnd) {
          if (tr.vetoAborted) {
            robWzDes = 0.0;
            robVxDes = 0.16;
          } else {
            robWzDes = tr.dir * 0.35;
            robVxDes = 0.15;
          }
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
    const userFy = state.dragging ? state.dragY * 8.5 : 0.0;
    state.userFyN = userFy;
    const isVetoDrag = tr && state.dragging && (state.dragY * tr.dir < -0.25) && state.t < tr.tTurn + 0.5;
    const humWzDes = (state.dragging && Math.abs(state.dragY) > 0.06 && !isVetoDrag)
      ? state.dragY * 0.45
      : 0.0;

    // Free-drag Passive Admittance Follow when no planned robot turn is overriding:
    // Dragging the box left/right pulls the robot smoothly into a cooperative turn!
    const inFreeMode = !tr || state.t < tr.tTurn || tr.vetoAborted;
    if (inFreeMode && state.dragging && Math.abs(state.dragY) > 0.08 && !isVetoDrag) {
      robWzDes = state.dragY * 0.40;
      robVxDes = Math.max(0.08, Math.min(0.35, 0.22 + state.dragX * 0.14));
    } else if (inFreeMode && state.dragging && Math.abs(state.dragX) > 0.10) {
      robVxDes = Math.max(0.05, Math.min(0.38, 0.25 + state.dragX * 0.15));
    }

    state.rVx += ((robVxDes - state.rVx) / 0.18) * DT;
    state.robWz += ((robWzDes - state.robWz) / 0.14) * DT;
    state.humWz += ((humWzDes - state.humWz) / 0.16) * DT;

    // Robot world locomotion update
    state.rYaw += state.robWz * DT;
    state.rx += state.rVx * Math.cos(state.rYaw) * DT;
    state.ry += state.rVx * Math.sin(state.rYaw) * DT;
    if (state.trail.length === 0 || Math.hypot(state.rx - state.trail[state.trail.length - 1][0], state.ry - state.trail[state.trail.length - 1][1]) > 0.09) {
      state.trail.push([state.rx, state.ry]);
      if (state.trail.length > 70) state.trail.shift();
    }
    // Human relative yaw twist (relaxes smoothly when aligned)
    state.boxTwist += ((state.robWz - state.humWz) * 0.55 - state.boxTwist * 2.4) * DT;
    state.boxTwist = Math.max(-0.42, Math.min(0.42, state.boxTwist));
    state.hYaw = state.rYaw - state.boxTwist;

    // Actuator lag ~155 ms on shoulder roll cue
    const dActTau = 0.14 + 0.01 * state.mass;
    const cueForce = (state.shRollCueRad * 180 / Math.PI) * 0.96;
    const turnMismatchForce = (state.robWz - state.humWz) * 11.2;
    const targetFelt = cueForce + turnMismatchForce;
    state.fFeltN += ((targetFelt - state.fFeltN) / 0.09) * DT;

    // Net lateral force on robot wrists (opposing cue is negative when aligned with cue_dir)
    const fyOnRobot = -cueForce + userFy - turnMismatchForce * 0.62;
    state.fyOnRobotN = fyOnRobot;

    // Closed-Loop ACK Fade & Energy-Tank Passivity Guard
    let dqOut = dqRaw;
    if (tr && tr.proto.startsWith("closed_loop") && Math.abs(dqRaw) > 0.02) {
      state.cueElapsed += DT;
      const s = tr.dir;
      const fAlign = s * fyOnRobot;
      const fResist = Math.max(0, -fAlign);

      if (fResist >= 0.45) {
        state.contactConfirmed = true;
        state.peakResist = Math.max(state.peakResist, fResist);
      }
      if (!state.ack && state.contactConfirmed && state.cueElapsed >= 0.24) {
        if (fResist <= 0.42 * state.peakResist || fAlign >= 0.18) {
          state.ack = true;
        }
      }
      if (state.ack) state.alphaAck = Math.max(0, state.alphaAck - DT / 0.12);

      const pCue = 0.045 * Math.abs(dqRaw);
      const excess = Math.max(0, fResist - 2.0);
      const pOpp = 0.36 * excess * excess;
      state.tankE = Math.max(0, state.tankE - (pCue + pOpp) * DT);

      if (fResist >= 2.5 || state.tankE <= 0.001) {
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
    const dqTargetRad = (dqOut * Math.PI) / 180.0;
    state.shRollCueRad += ((dqTargetRad - state.shRollCueRad) / dActTau) * DT;
    state.boxShift += (((state.fFeltN * 0.022 + state.dragY * 0.03) - state.boxShift) / 0.08) * DT;

    if (tr) {
      const gaitSwayF = 1.45 * Math.abs(Math.sin(2 * Math.PI * state.t / GAIT_T));
      const fMag = Math.abs(fyOnRobot) + gaitSwayF;
      tr.peakF = Math.max(tr.peakF, fMag);
      if (Math.abs(state.robWz - state.humWz) > 0.05) {
        tr.oppWork += Math.abs((state.robWz - state.humWz) * fyOnRobot) * 0.16 * DT;
      }
      if (tr.tRobOnset === null && state.t >= tr.tTurn - 0.02 && tr.dir * state.robWz >= 0.05) {
        tr.tRobOnset = state.t;
      }
      if (tr.tHumOnset === null && absVal(state.humWz) >= 0.06) {
        tr.tHumOnset = state.t;
        tr.humDir = state.humWz > 0 ? 1 : -1;
      }
    }

    // Status & HUD
    if (tr && tr.vetoAborted) {
      elStatus.textContent = "⚡ VETO-ABORT：检测到伙伴反推拒转，已在入弯前安全取消转向！";
    } else if (Math.abs(state.dqCueDeg) > 0.08) {
      elStatus.textContent = state.ack
        ? "✅ ACK FADE：检测到伙伴顺应跟随，主动提示平滑淡出"
        : (tr && tr.blind
            ? "🔔 盲测触觉提示中：观察 3D 箱体偏移与橙色箭头，拖拽鼠标协同或反向拒转！"
            : `🔔 触觉转向提示中：${tr && tr.dir > 0 ? "← 准备左转" : "准备右转 →"} (${tr ? tr.leadMs : 600} ms 提前量)`);
    } else if (tr && state.t >= tr.tTurn) {
      elStatus.textContent = "🔄 机器人正在转向 — 请拖拽鼠标保持人机同步！";
    } else if (tr) {
      elStatus.textContent = "⏳ 已排期转向 — 等待提前触觉提示触发...";
    } else if (state.dragging && Math.abs(state.dragY) > 0.08) {
      elStatus.textContent = `🖐 柔顺导纳跟随中：你正在向${state.dragY > 0 ? "左" : "右"}施力（${userFy >= 0 ? "+" : ""}${userFy.toFixed(1)} N），天工 3.0 跟随转向中`;
    } else {
      elStatus.textContent = "🚶 天工 3.0 稳定直行抱箱中（50 Hz）— 直接左右拖拽可引导机器人转弯，或点右侧触发主动提示！";
    }

    const frac = Math.max(0, Math.min(1, state.tankE / E_MAX));
    elTankBar.style.width = `${(frac * 100).toFixed(1)}%`;
    elTankBar.style.background = frac > 0.55 ? "#10b981" : (frac > 0.25 ? "#f59e0b" : "#ef4444");
    elTankTxt.textContent = `${state.tankE.toFixed(3)} / ${E_MAX.toFixed(2)} J`;
    if (elMetrics) {
      const tag = state.veto ? "VETO" : (state.ack ? "ACK" : "正常");
      elMetrics.textContent = `t=${state.t.toFixed(1)}s | 手感力:${state.fFeltN >= 0 ? "+" : ""}${state.fFeltN.toFixed(2)}N | 你的施力:${userFy >= 0 ? "+" : ""}${userFy.toFixed(1)}N | ${tag}`;
    }

    const row = {
      t: +state.t.toFixed(3),
      dq_cue_deg: +state.dqCueDeg.toFixed(3),
      f_felt_n: +state.fFeltN.toFixed(3),
      user_fy_n: +userFy.toFixed(3),
      rob_wz: +state.robWz.toFixed(3),
      hum_wz: +state.humWz.toFixed(3),
      tank_j: +state.tankE.toFixed(4),
      ack: state.ack ? 1 : 0,
      veto: state.veto ? 1 : 0,
    };
    state.scopeBuf.push(row);
    if (state.scopeBuf.length > 260) state.scopeBuf.shift();
    state.logRows.push(row);
    if (state.logRows.length > 6000) state.logRows.shift();
  }

  function absVal(x) { return x < 0 ? -x : x; }

  // ---- Zero-Dependency 3D Perspective Renderer (MuJoCo-inspired lighting & shadows) ----
  function makeCamera() {
    const yaw = state.rYaw;
    const look = [state.rx + 0.26 * Math.cos(yaw), state.ry + 0.26 * Math.sin(yaw), 0.90];
    let az, el;
    if (state.camMode === "top") { az = yaw - Math.PI * 0.5; el = 1.38; }
    else if (state.camMode === "side") { az = yaw - Math.PI * 0.5; el = 0.24; }
    else { az = yaw - 2.48; el = 0.40; }

    const d = state.camDist;
    const eye = [
      look[0] + d * Math.cos(el) * Math.cos(az),
      look[1] + d * Math.cos(el) * Math.sin(az),
      look[2] + d * Math.sin(el),
    ];
    // Basis vectors
    const f = norm3([look[0] - eye[0], look[1] - eye[1], look[2] - eye[2]]);
    const r = norm3(cross3(f, [0, 0, 1]));
    const u = cross3(r, f);
    return { eye, f, r, u };
  }

  function norm3(v) {
    const l = Math.hypot(v[0], v[1], v[2]) || 1e-9;
    return [v[0] / l, v[1] / l, v[2] / l];
  }
  function cross3(a, b) {
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  }
  function dot3(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }

  function project(pt, cam, W, H) {
    const d = [pt[0] - cam.eye[0], pt[1] - cam.eye[1], pt[2] - cam.eye[2]];
    const z = dot3(d, cam.f);
    if (z <= 0.15) return null;
    const x = dot3(d, cam.r);
    const y = dot3(d, cam.u);
    const focal = H * 1.15;
    return { sx: W * 0.5 + (x / z) * focal, sy: H * 0.52 - (y / z) * focal, depth: z, scale: focal / z };
  }

  function localToWorld(ox, oy, oz, yaw, lx, ly, lz) {
    const c = Math.cos(yaw), s = Math.sin(yaw);
    return [ox + c * lx - s * ly, oy + s * lx + c * ly, oz + lz];
  }

  function draw3D() {
    const W = view3d.width, H = view3d.height;
    // Deep MuJoCo-style sky/horizon gradient
    const grad = vctx.createLinearGradient(0, 0, 0, H);
    grad.addColorStop(0, "#050b16");
    grad.addColorStop(0.32, "#132238");
    grad.addColorStop(1, "#0b1424");
    vctx.fillStyle = grad;
    vctx.fillRect(0, 0, W, H);

    const cam = makeCamera();

    // 1) Checkerboard ground tiles around robot
    const gx0 = Math.floor(state.rx / 0.5);
    const gy0 = Math.floor(state.ry / 0.5);
    const tileS = 0.5;
    for (let ix = gx0 - 7; ix <= gx0 + 7; ix++) {
      for (let iy = gy0 - 7; iy <= gy0 + 7; iy++) {
        const x0 = ix * tileS, y0 = iy * tileS;
        const c0 = project([x0, y0, 0], cam, W, H);
        const c1 = project([x0 + tileS, y0, 0], cam, W, H);
        const c2 = project([x0 + tileS, y0 + tileS, 0], cam, W, H);
        const c3 = project([x0, y0 + tileS, 0], cam, W, H);
        if (!c0 || !c1 || !c2 || !c3) continue;
        const avgD = (c0.depth + c2.depth) * 0.5;
        if (avgD > 10.5) continue;
        const odd = ((ix + iy) & 1) === 0;
        const fade = Math.max(0.18, 1 - avgD / 11.0);
        vctx.fillStyle = odd
          ? `rgba(42, 65, 96, ${fade.toFixed(2)})`
          : `rgba(22, 36, 56, ${fade.toFixed(2)})`;
        vctx.beginPath();
        vctx.moveTo(c0.sx, c0.sy);
        vctx.lineTo(c1.sx, c1.sy);
        vctx.lineTo(c2.sx, c2.sy);
        vctx.lineTo(c3.sx, c3.sy);
        vctx.closePath();
        vctx.fill();
      }
    }

    // 1b) Glowing floor trajectory breadcrumb trail so turns are unmistakably visible
    if (state.trail.length > 1) {
      vctx.strokeStyle = "rgba(56, 189, 248, 0.78)";
      vctx.lineWidth = 3.2;
      vctx.beginPath();
      let started = false;
      for (const pt of state.trail) {
        const p = project([pt[0], pt[1], 0.02], cam, W, H);
        if (!p) { started = false; continue; }
        if (!started) { vctx.moveTo(p.sx, p.sy); started = true; }
        else vctx.lineTo(p.sx, p.sy);
      }
      vctx.stroke();
    }

    // Collect depth-sorted 3D drawables
    const drawList = [];
    const ph = (2 * Math.PI * state.t) / GAIT_T;
    const swayY = Math.sin(ph) * 0.022;
    const bobZ = Math.abs(Math.cos(ph)) * 0.014;
    const cueY = state.shRollCueRad * 0.45 * 3.2; // amplified slightly for visual legibility

    const R = (lx, ly, lz) => localToWorld(state.rx, state.ry, 0, state.rYaw, lx, ly + swayY, lz + bobZ);

    function addCapsule(pA, pB, rad, color) {
      const a = project(pA, cam, W, H), b = project(pB, cam, W, H);
      if (!a || !b) return;
      drawList.push({
        depth: (a.depth + b.depth) * 0.5,
        fn: () => {
          vctx.strokeStyle = color;
          vctx.lineCap = "round";
          vctx.lineWidth = Math.max(2, rad * 2 * ((a.scale + b.scale) * 0.5));
          vctx.beginPath();
          vctx.moveTo(a.sx, a.sy);
          vctx.lineTo(b.sx, b.sy);
          vctx.stroke();
        },
      });
    }

    function addSphere(pC, rad, fill, stroke) {
      const p = project(pC, cam, W, H);
      if (!p) return;
      drawList.push({
        depth: p.depth,
        fn: () => {
          const rr = Math.max(2.5, rad * p.scale);
          vctx.fillStyle = fill;
          vctx.beginPath();
          vctx.arc(p.sx, p.sy, rr, 0, Math.PI * 2);
          vctx.fill();
          if (stroke) { vctx.strokeStyle = stroke; vctx.lineWidth = 1.4; vctx.stroke(); }
        },
      });
    }

    function addBox3D(center, yaw, hx, hy, hz, topCol, sideCol, frontCol) {
      const corners = [
        [-hx, -hy, -hz], [hx, -hy, -hz], [hx, hy, -hz], [-hx, hy, -hz],
        [-hx, -hy, hz], [hx, -hy, hz], [hx, hy, hz], [-hx, hy, hz],
      ].map((c) => localToWorld(center[0], center[1], center[2], yaw, c[0], c[1], c[2]));
      const proj = corners.map((p) => project(p, cam, W, H));
      if (proj.some((p) => !p)) return;
      const faces = [
        { idx: [4, 5, 6, 7], col: topCol },
        { idx: [0, 1, 5, 4], col: sideCol },
        { idx: [2, 3, 7, 6], col: sideCol },
        { idx: [1, 2, 6, 5], col: frontCol },
        { idx: [3, 0, 4, 7], col: frontCol },
      ];
      for (const f of faces) {
        const d = f.idx.reduce((acc, i) => acc + proj[i].depth, 0) / 4;
        drawList.push({
          depth: d,
          fn: () => {
            vctx.fillStyle = f.col;
            vctx.strokeStyle = "rgba(15,23,42,0.55)";
            vctx.lineWidth = 1;
            vctx.beginPath();
            f.idx.forEach((id, k) => {
              if (k === 0) vctx.moveTo(proj[id].sx, proj[id].sy);
              else vctx.lineTo(proj[id].sx, proj[id].sy);
            });
            vctx.closePath();
            vctx.fill();
            vctx.stroke();
          },
        });
      }
    }

    function addArrow3D(p0, p1, color, lw) {
      const a = project(p0, cam, W, H), b = project(p1, cam, W, H);
      if (!a || !b) return;
      drawList.push({
        depth: Math.min(a.depth, b.depth) - 0.15,
        fn: () => {
          vctx.strokeStyle = color;
          vctx.fillStyle = color;
          vctx.lineWidth = lw;
          vctx.lineCap = "round";
          vctx.beginPath();
          vctx.moveTo(a.sx, a.sy);
          vctx.lineTo(b.sx, b.sy);
          vctx.stroke();
          const ang = Math.atan2(b.sy - a.sy, b.sx - a.sx);
          const hl = 12;
          vctx.beginPath();
          vctx.moveTo(b.sx, b.sy);
          vctx.lineTo(b.sx - hl * Math.cos(ang - 0.45), b.sy - hl * Math.sin(ang - 0.45));
          vctx.lineTo(b.sx - hl * Math.cos(ang + 0.45), b.sy - hl * Math.sin(ang + 0.45));
          vctx.closePath();
          vctx.fill();
        },
      });
    }

    // 2) Articulated 3D TienKung 3.0 Humanoid
    const lSwing = Math.sin(ph) * 0.14;
    const rSwing = -lSwing;
    const lLift = Math.max(0, Math.cos(ph)) * 0.06;
    const rLift = Math.max(0, -Math.cos(ph)) * 0.06;

    // Legs (silver-titanium)
    addCapsule(R(0, 0.11, 0.94), R(lSwing * 0.6, 0.11, 0.50 + lLift * 0.5), 0.055, "#94a3b8");
    addCapsule(R(lSwing * 0.6, 0.11, 0.50 + lLift * 0.5), R(lSwing, 0.11, 0.06 + lLift), 0.045, "#cbd5e1");
    addCapsule(R(0, -0.11, 0.94), R(rSwing * 0.6, -0.11, 0.50 + rLift * 0.5), 0.055, "#94a3b8");
    addCapsule(R(rSwing * 0.6, -0.11, 0.50 + rLift * 0.5), R(rSwing, -0.11, 0.06 + rLift), 0.045, "#cbd5e1");

    // Pelvis, Torso, Head
    addBox3D(R(0, 0, 0.96), state.rYaw, 0.11, 0.16, 0.08, "#cbd5e1", "#64748b", "#94a3b8");
    addBox3D(R(0, 0, 1.24), state.rYaw, 0.13, 0.18, 0.20, "#e2e8f0", "#94a3b8", "#cbd5e1");
    addSphere(R(0.02, 0, 1.56), 0.105, "#e2e8f0", "#475569");
    addSphere(R(0.11, 0, 1.57), 0.045, "#0f172a", "#38bdf8"); // visor

    // Arms + wrists (move laterally with real shoulder-roll haptic cue!)
    const wL = R(0.10, +0.32 + cueY, 0.89);
    const wR = R(0.10, -0.32 + cueY, 0.89);
    addCapsule(R(0.0, +0.22, 1.38), R(-0.04, +0.29 + cueY * 0.5, 1.11), 0.042, "#cbd5e1");
    addCapsule(R(-0.04, +0.29 + cueY * 0.5, 1.11), wL, 0.036, "#e2e8f0");
    addCapsule(R(0.0, -0.22, 1.38), R(-0.04, -0.29 + cueY * 0.5, 1.11), 0.042, "#cbd5e1");
    addCapsule(R(-0.04, -0.29 + cueY * 0.5, 1.11), wR, 0.036, "#e2e8f0");

    // 3) Physically Coupled 3D Cardboard Box
    const boxC = localToWorld(state.rx, state.ry, 0.89 + bobZ, state.rYaw, 0.34, swayY + state.boxShift + cueY * 0.7, 0);
    const boxYaw = state.rYaw - state.boxTwist * 0.5;
    let bTop = "#d99b52", bSide = "#925e25", bFront = "#b67934";
    if (state.trial && state.trial.vetoAborted) {
      bTop = "#38bdf8"; bSide = "#1d4ed8"; bFront = "#2563eb";
    } else if (Math.abs(state.dqCueDeg) > 0.12) {
      bTop = "#fde047"; bSide = "#b45309"; bFront = "#d97706";
    }
    addBox3D(boxC, boxYaw, 0.24, 0.32, 0.12, bTop, bSide, bFront);

    // 4) Virtual Human Partner Avatar (translucent blue torso + head + arms + green/red hands)
    const hHandL = localToWorld(boxC[0], boxC[1], boxC[2], boxYaw, +0.24, +0.32, 0);
    const hHandR = localToWorld(boxC[0], boxC[1], boxC[2], boxYaw, +0.24, -0.32, 0);
    const hTorso = localToWorld(boxC[0], boxC[1], 0, state.hYaw, +0.58, 0, 0);
    const hCol = state.dragging ? (state.veto ? "#ef4444" : "#10b981") : "#14b8a6";

    addCapsule([hTorso[0], hTorso[1], 0.10], [hTorso[0], hTorso[1], 1.34], 0.12, "rgba(56, 145, 226, 0.55)");
    addSphere([hTorso[0], hTorso[1], 1.54], 0.105, "rgba(96, 175, 245, 0.72)", "rgba(224,242,254,0.6)");
    const hShL = localToWorld(hTorso[0], hTorso[1], 1.28, state.hYaw, 0, +0.22, 0);
    const hShR = localToWorld(hTorso[0], hTorso[1], 1.28, state.hYaw, 0, -0.22, 0);
    addCapsule(hShL, hHandL, 0.032, "rgba(86, 170, 236, 0.68)");
    addCapsule(hShR, hHandR, 0.032, "rgba(86, 170, 236, 0.68)");
    addSphere(hHandL, 0.055, hCol, "#ffffff");
    addSphere(hHandR, 0.055, hCol, "#ffffff");

    // 5) 3D Force Vector Arrows above box (orange = robot haptic cue, green/red = human drag)
    if (Math.abs(state.fFeltN) > 0.25) {
      const p0 = [boxC[0], boxC[1], boxC[2] + 0.22];
      const len = Math.max(-0.55, Math.min(0.55, state.fFeltN * 0.20));
      const p1 = localToWorld(p0[0], p0[1], p0[2], boxYaw, 0, len, 0);
      addArrow3D(p0, p1, "#f59e0b", 4.5);
    }
    if (state.dragging && Math.abs(state.dragY) > 0.08) {
      const p0 = [hTorso[0] - 0.25 * Math.cos(state.hYaw), hTorso[1] - 0.25 * Math.sin(state.hYaw), 1.15];
      const p1 = localToWorld(p0[0], p0[1], p0[2], state.hYaw, state.dragX * 0.30, state.dragY * 0.50, 0);
      addArrow3D(p0, p1, state.veto ? "#ef4444" : "#10b981", 4.5);
    }

    // Painter's algorithm sort (far -> near)
    drawList.sort((a, b) => b.depth - a.depth);
    for (const item of drawList) item.fn();

    // Subtle overlay hint + live heading compass
    vctx.fillStyle = "rgba(15, 23, 42, 0.76)";
    vctx.fillRect(10, 10, 395, 24);
    vctx.fillStyle = "#e2e8f0";
    vctx.font = "600 11px Inter, Microsoft YaHei, sans-serif";
    vctx.textAlign = "left";
    const yawDeg = (((state.rYaw * 180 / Math.PI) % 360) + 360) % 360;
    vctx.fillText(`3D 实时视图 · 航向 ${yawDeg.toFixed(0)}° · ω_R=${state.robWz >= 0 ? "+" : ""}${state.robWz.toFixed(2)} rad/s | 拖拽可引导转向`, 16, 26);
  }

  function drawPadAndScope() {
    // 1) Top-Down Human Force Pad
    const W = pad.width, H = pad.height;
    const cx = W / 2, cy = H / 2;
    pctx.fillStyle = "#020617";
    pctx.fillRect(0, 0, W, H);

    pctx.strokeStyle = "#1e293b";
    pctx.lineWidth = 1;
    pctx.setLineDash([4, 4]);
    pctx.beginPath();
    pctx.moveTo(16, cy); pctx.lineTo(W - 16, cy);
    pctx.moveTo(cx, 14); pctx.lineTo(cx, H - 14);
    pctx.stroke();
    pctx.setLineDash([]);

    pctx.fillStyle = "#38bdf8";
    pctx.font = "bold 11px Inter, Microsoft YaHei, sans-serif";
    pctx.textAlign = "left";
    pctx.fillText("◀ 向左施力 / 左转", 12, cy - 10);
    pctx.textAlign = "right";
    pctx.fillText("向右施力 / 右转 ▶", W - 12, cy - 10);
    pctx.fillStyle = "#94a3b8";
    pctx.textAlign = "center";
    pctx.fillText("▲ 你的双手（拖拽操控区）", cx, 16);
    pctx.fillText("▼ 天工 3.0 人形机器人", cx, H - 8);

    const gaitPx = Math.sin(2 * Math.PI * state.t / GAIT_T) * 3.5;
    const bx = cx - Math.max(-48, Math.min(48, state.fFeltN * 16)) + gaitPx;
    pctx.save();
    pctx.translate(bx, cy);
    pctx.rotate(-state.boxTwist * 0.9);
    let bFill = "#92400e", bStroke = "#f59e0b";
    if (state.trial && state.trial.vetoAborted) { bFill = "#1d4ed8"; bStroke = "#60a5fa"; }
    else if (Math.abs(state.dqCueDeg) > 0.15) { bFill = "#b45309"; bStroke = "#fde047"; }
    pctx.fillStyle = bFill;
    pctx.strokeStyle = bStroke;
    pctx.lineWidth = 2;
    pctx.fillRect(-48, -22, 96, 44);
    pctx.strokeRect(-48, -22, 96, 44);
    pctx.fillStyle = "#fef3c7";
    pctx.font = "bold 11.5px Inter, Microsoft YaHei, sans-serif";
    pctx.fillText(`共享箱体 ${state.mass.toFixed(2)}kg`, 0, 4);
    pctx.restore();

    if (Math.abs(state.fFeltN) > 0.28) {
      const len = Math.max(-110, Math.min(110, -state.fFeltN * 28));
      pctx.strokeStyle = "#f59e0b"; pctx.fillStyle = "#f59e0b"; pctx.lineWidth = 4;
      pctx.beginPath(); pctx.moveTo(bx, cy - 36); pctx.lineTo(bx + len, cy - 36); pctx.stroke();
      const sgn = len >= 0 ? 1 : -1;
      pctx.beginPath();
      pctx.moveTo(bx + len, cy - 36);
      pctx.lineTo(bx + len - sgn * 10, cy - 42);
      pctx.lineTo(bx + len - sgn * 10, cy - 30);
      pctx.closePath(); pctx.fill();
      pctx.fillStyle = "#fde047"; pctx.font = "bold 11px Inter, Microsoft YaHei, sans-serif";
      pctx.fillText(`${state.fFeltN > 0 ? "← 提示左转" : "提示右转 →"} (${state.fFeltN.toFixed(2)} N)`, cx, cy - 50);
    }

    if (state.dragging) {
      const ux = cx - state.dragY * (W * 0.35);
      const uy = cy - state.dragX * (H * 0.36);
      const col = state.veto ? "#ef4444" : "#10b981";
      pctx.strokeStyle = col; pctx.fillStyle = col; pctx.lineWidth = 3.5;
      pctx.beginPath(); pctx.moveTo(cx, cy); pctx.lineTo(ux, uy); pctx.stroke();
      pctx.beginPath(); pctx.arc(ux, uy, 8, 0, Math.PI * 2); pctx.fill();
      pctx.strokeStyle = "#fff"; pctx.lineWidth = 1.8; pctx.stroke();
      pctx.fillStyle = col; pctx.font = "bold 11px JetBrains Mono, monospace";
      pctx.fillText(`${state.userFyN >= 0 ? "+" : ""}${state.userFyN.toFixed(1)} N`, ux, uy - 13);
    }

    // 2) Dual Oscilloscope
    const sw = scope.width, sh = scope.height;
    sctx.fillStyle = "#0b1220";
    sctx.fillRect(0, 0, sw, sh);
    const m1 = sh * 0.28, m2 = sh * 0.76;
    sctx.strokeStyle = "#334155";
    sctx.beginPath(); sctx.moveTo(0, sh * 0.5); sctx.lineTo(sw, sh * 0.5); sctx.stroke();
    sctx.fillStyle = "#94a3b8";
    sctx.font = "10.5px Inter, Microsoft YaHei, sans-serif";
    sctx.textAlign = "left";
    sctx.fillText("上：体感提示力 F_cue (橙) & 肩提示角 δq (黄)", 8, 13);
    sctx.fillText("下：机器人偏航 ω_R (白) vs 你的转向 ω_H (绿)", 8, sh * 0.5 + 13);

    const buf = state.scopeBuf;
    if (buf.length > 1) {
      const dx = sw / 260;
      const plotLine = (fn, mid, scale, color, lw) => {
        sctx.strokeStyle = color; sctx.lineWidth = lw;
        sctx.beginPath();
        for (let i = 0; i < buf.length; i++) {
          const x = sw - (buf.length - 1 - i) * dx;
          const y = Math.max(4, Math.min(sh - 4, mid - fn(buf[i]) * scale));
          if (i === 0) sctx.moveTo(x, y); else sctx.lineTo(x, y);
        }
        sctx.stroke();
      };
      plotLine((d) => d.dq_cue_deg, m1, 11, "#facc15", 1.5);
      plotLine((d) => d.f_felt_n, m1, 9, "#f97316", 2.0);
      plotLine((d) => d.rob_wz, m2, 62, "#e2e8f0", 1.6);
      plotLine((d) => d.hum_wz, m2, 62, "#10b981", 2.2);
    }
  }

  setInterval(() => {
    step();
    draw3D();
    drawPadAndScope();
  }, 20);
})();
