/* Melon Mayhem — garden-artillery vs. zombie-horde defense game.
 *
 * Copyright (C) 2026 Nixon Cheaz
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 */

/* ============================================================
   MELON MAYHEM — engine.js
   Core helpers: math, input, camera shake, time, projection.
   ============================================================ */
'use strict';
window.G = window.G || {};

const M = {
  clamp: (v, a, b) => v < a ? a : (v > b ? b : v),
  lerp: (a, b, t) => a + (b - a) * t,
  rand: (a, b) => a + Math.random() * (b - a),
  randi: (a, b) => Math.floor(a + Math.random() * (b - a + 1)),
  pick: arr => arr[Math.floor(Math.random() * arr.length)],
  dist: (x1, y1, x2, y2) => Math.hypot(x2 - x1, y2 - y1),
  // frame-rate independent smoothing
  damp: (a, b, k, dt) => M.lerp(a, b, 1 - Math.exp(-k * dt)),
};
G.M = M;

/* ---------------- Input (Unified: Touch · Mouse · Keyboard · Gamepad) ---------------- */
class Input {
  constructor(canvas) {
    this.canvas = canvas;
    this.mx = 640; this.my = 360;
    this.rawMx = 640; this.rawMy = 360;
    this.lmb = false; this.rmb = false;
    this.lmbPressed = false; this.lmbReleased = false;
    this.rmbPressed = false;
    this.keys = {};
    this.keyPressed = {};

    // Active device detection: switches automatically on any input
    const coarse = (typeof window !== 'undefined' && window.matchMedia &&
      window.matchMedia('(pointer: coarse)').matches) || ('ontouchstart' in window);
    this.device = coarse ? 'touch' : 'mouse';
    this.gamepadConnected = false;
    this.gamepadName = '';

    // Canonical aim angle (10°..80°), shared across all input devices
    this.aimAngle = 48;
    this.aimByStick = false;

    // Board pointer tracking (row 0..3, col u 0..10)
    this.hoverRow = null;
    this.hoverU = 5.4;
    this.hoverOnBoard = false;
    this.pointerRowActive = false;   // "last-moved lane wins" between mouse Y and W/S/wheel
    this._lastHoverRow = null;
    this._activePointerId = null;
    this._activePointers = new Set();
    this.primaryPointerType = this.device;

    // Unified per-frame semantic actions
    this.laneStep = 0;               // -1 up, +1 down (edge)
    this.menuNavX = 0;               // -1 left, +1 right (edge)
    this.chargeKeyHold = false;      // Space / Gamepad A or RT held
    this.heavyInstantPressed = false;// RMB / Gamepad X or LT
    this.heavyTogglePressed = false; // E / Shift / Gamepad Y
    this.cancelPressed = false;      // 2nd finger tap / C / Gamepad B
    this.pausePressed = false;       // P / Esc / Gamepad Start
    this.mutePressed = false;        // M / Gamepad Y (when paused)
    this.restartPressed = false;     // R / Gamepad Select
    this.confirmPressed = false;     // Enter / Space (menus) / Gamepad A
    this.skipPressed = false;        // Enter / Gamepad Start (intentional cutscene skip only)
    this.backPressed = false;        // Q / Gamepad B (menus)

    // Wheel & gamepad debounce state
    this._wheelCooldown = 0;
    this._gpPrevBtns = [];
    this._gpStickYDir = 0;
    this._gpStickYRepeat = 0;
    this._gpStickXDir = 0;
    this._gpStickXRepeat = 0;
    this._gpLtDown = false;
    this._gpRtDown = false;
    this._gpChargeHold = false;

    const toCanvas = (clientX, clientY) => {
      const r = canvas.getBoundingClientRect();
      return {
        x: (clientX - r.left) * (canvas.width / Math.max(1, r.width)),
        y: (clientY - r.top) * (canvas.height / Math.max(1, r.height)),
      };
    };

    const updatePointerPos = (rx, ry, pType, isDownEvent) => {
      this.rawMx = rx;
      this.rawMy = ry;
      this.my = ry;
      const overHud = !!(G.game && G.game.isHudPoint && G.game.isHudPoint(rx, ry));
      const b = this.pointerToBoard(rx, ry);
      const onPlayfield = b.onBoard && !overHud;
      this.hoverU = b.u;
      this.hoverRow = onPlayfield ? b.row : null;
      this.hoverOnBoard = onPlayfield;
      if (pType === 'touch') {
        this.device = 'touch';
        this.primaryPointerType = 'touch';
        if (onPlayfield) {
          this.pointerRowActive = true;
          this._lastHoverRow = b.row;
        }
      } else {
        this.device = 'mouse';
        this.primaryPointerType = 'mouse';
        if (onPlayfield && b.row !== this._lastHoverRow) {
          this.pointerRowActive = true;
          this._lastHoverRow = b.row;
        }
      }
      // Keep legacy mx synced for any code/probe reading input.mx
      if (onPlayfield && G.game) {
        this.mx = G.Board.colX(G.game.pult.row, M.clamp(b.u, 0, G.Board.COLS));
      } else {
        this.mx = rx;
      }
      // Aim angle from board X (active gameplay only) — tapping the left lane rail
      // or any HUD button preserves your current angle so you never lose a high-arc setup
      if (onPlayfield && G.game && G.game.state === 'play' && !G.game.paused) {
        const onLeftRailTap = isDownEvent && b.u < 0.65;
        if (!onLeftRailTap) {
          this.setAimFromU(b.u);
          this.aimByStick = false;
        }
      }
    };

    // Unified Pointer Events (Mouse + Touch + Pen)
    canvas.addEventListener('pointerdown', e => {
      e.preventDefault();
      G.Audio.unlock();
      const pt = toCanvas(e.clientX, e.clientY);
      this._activePointers.add(e.pointerId);

      // Multi-touch: a second finger tap while already holding cancels charge cleanly
      if (e.pointerType === 'touch' && this._activePointerId !== null && e.pointerId !== this._activePointerId) {
        this.cancelPressed = true;
        return;
      }

      if (e.button === 2) {
        this.device = 'mouse';
        updatePointerPos(pt.x, pt.y, 'mouse', true);
        this.rmb = true;
        this.rmbPressed = true;
        this.heavyInstantPressed = true;
        return;
      }

      if (e.button === 0 || e.pointerType === 'touch' || e.pointerType === 'pen') {
        this._activePointerId = e.pointerId;
        try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
        updatePointerPos(pt.x, pt.y, e.pointerType === 'touch' ? 'touch' : 'mouse', true);
        this.lmb = true;
        this.lmbPressed = true;
      }
    }, { passive: false });

    canvas.addEventListener('pointermove', e => {
      if (e.pointerType === 'touch') {
        if (this._activePointerId !== e.pointerId) return;
        e.preventDefault();
      }
      const pt = toCanvas(e.clientX, e.clientY);
      updatePointerPos(pt.x, pt.y, e.pointerType === 'touch' ? 'touch' : 'mouse', false);
    }, { passive: false });

    const endPointer = (e, cancelled) => {
      this._activePointers.delete(e.pointerId);
      if (e.button === 2) { this.rmb = false; return; }
      if (this._activePointerId === e.pointerId || (e.pointerType === 'mouse' && e.button === 0)) {
        const pt = toCanvas(e.clientX, e.clientY);
        this.rawMx = pt.x; this.rawMy = pt.y;
        this._activePointerId = null;
        if (cancelled) {
          if (this.lmb) this.cancelPressed = true;
          this.lmb = false;
        } else {
          if (this.lmb) this.lmbReleased = true;
          this.lmb = false;
        }
      }
    };
    window.addEventListener('pointerup', e => endPointer(e, false));
    window.addEventListener('pointercancel', e => endPointer(e, true));

    // Mouse wheel: quick 1-handed lane hopping on desktop
    canvas.addEventListener('wheel', e => {
      if (!G.game || G.game.state !== 'play' || G.game.paused) return;
      e.preventDefault();
      this.device = 'mouse';
      if (this._wheelCooldown <= 0 && Math.abs(e.deltaY) > 4) {
        this.laneStep = e.deltaY > 0 ? 1 : -1;
        this.pointerRowActive = false;
        this._wheelCooldown = 0.11;
      }
    }, { passive: false });

    canvas.addEventListener('contextmenu', e => e.preventDefault());

    // Keyboard (full compatibility + arrow keys, Space charge, E/Shift iron toggle, C cancel)
    window.addEventListener('keydown', e => {
      G.Audio.unlock();
      const k = e.key.toLowerCase();
      if ([' ', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright'].includes(k)) e.preventDefault();
      const fresh = !this.keys[k];
      if (fresh) {
        this.keyPressed[k] = true;
        if (this.device === 'gamepad') this.device = 'mouse';
        if (k === 'w' || k === 'arrowup') { this.laneStep = -1; this.pointerRowActive = false; }
        if (k === 's' || k === 'arrowdown') { this.laneStep = 1; this.pointerRowActive = false; }
        if (k === 'arrowleft' || k === 'a') this.menuNavX = -1;
        if (k === 'arrowright' || k === 'd') this.menuNavX = 1;
        if (k === 'p' || k === 'escape') this.pausePressed = true;
        if (k === 'm') this.mutePressed = true;
        if (k === 'r') this.restartPressed = true;
        if (k === 'enter') { this.confirmPressed = true; this.skipPressed = true; }
        if (k === ' ') this.confirmPressed = true;
        if (k === 'q') this.backPressed = true;
        if (k === 'e' || k === 'shift') this.heavyTogglePressed = true;
        if (k === 'c' || k === 'x') this.cancelPressed = true;
      }
      this.keys[k] = true;
    });
    window.addEventListener('keyup', e => { this.keys[e.key.toLowerCase()] = false; });

    window.addEventListener('gamepadconnected', e => {
      this.gamepadConnected = true;
      this.gamepadName = (e.gamepad && e.gamepad.id) || 'Controller';
    });
    window.addEventListener('gamepaddisconnected', () => {
      this.gamepadConnected = this._findGamepad() != null;
      if (!this.gamepadConnected) this._gpChargeHold = false;
    });

    window.addEventListener('blur', () => {
      this.keys = {}; this.lmb = false; this.rmb = false;
      this._activePointerId = null; this._activePointers.clear();
      this._gpChargeHold = false;
    });
  }

  setAimAngle(deg) {
    this.aimAngle = M.clamp(deg, G.ANGLE_MIN, G.ANGLE_MAX);
    const u = ((this.aimAngle - G.ANGLE_MIN) / (G.ANGLE_MAX - G.ANGLE_MIN)) * G.Board.COLS;
    if (G.game) this.mx = G.Board.colX(G.game.pult.row, u);
  }

  setAimFromU(u) {
    const cu = M.clamp(u, 0, G.Board.COLS);
    this.setAimAngle(G.ANGLE_MIN + (cu / G.Board.COLS) * (G.ANGLE_MAX - G.ANGLE_MIN));
  }

  pointerToBoard(rx, ry) {
    if (G.IS3D && G.R3 && G.R3.ready && G.R3.pointerToBoard) {
      const hit = G.R3.pointerToBoard(rx, ry);
      if (hit) return hit;
    }
    const B = G.Board;
    // Pick nearest lane in 2D canvas space
    let bestRow = 0, bestD = Infinity;
    for (let r = 0; r < B.ROWS; r++) {
      const d = Math.abs(ry - (B.laneY[r] - 28 * B.scale(r)));
      if (d < bestD) { bestD = d; bestRow = r; }
    }
    const u = B.toU(bestRow, rx);
    const onBoard = ry >= B.laneY[0] - 105 && ry <= B.laneY[B.ROWS - 1] + 52
      && u >= -1.1 && u <= B.COLS + 0.9;
    return { u, row: bestRow, onBoard };
  }

  _findGamepad() {
    if (!navigator.getGamepads) return null;
    const pads = navigator.getGamepads();
    let fallback = null;
    for (let i = 0; i < pads.length; i++) {
      const gp = pads[i];
      if (!gp || !gp.connected) continue;
      if (gp.mapping === 'standard') return gp;
      if (!fallback) fallback = gp;
    }
    return fallback;
  }

  rumble(durationMs = 80, weak = 0.25, strong = 0.45) {
    if (this.device !== 'gamepad') return;
    const gp = this._findGamepad();
    if (!gp || !gp.vibrationActuator || !gp.vibrationActuator.playEffect) return;
    try {
      gp.vibrationActuator.playEffect('dual-rumble', {
        startDelay: 0,
        duration: durationMs,
        weakMagnitude: M.clamp(weak, 0, 1),
        strongMagnitude: M.clamp(strong, 0, 1),
      });
    } catch (_) {}
  }

  poll(dt) {
    if (this._wheelCooldown > 0) this._wheelCooldown = Math.max(0, this._wheelCooldown - dt);

    // Optional keyboard angle sweep (ArrowLeft/Right or A/D during gameplay)
    if (G.game && G.game.state === 'play' && !G.game.paused) {
      const kDir = (this.keys['arrowright'] || this.keys['d'] ? 1 : 0)
                 - (this.keys['arrowleft'] || this.keys['a'] ? 1 : 0);
      if (kDir !== 0) {
        this.setAimAngle(this.aimAngle + kDir * 68 * dt);
        this.aimByStick = true;
      }
    }

    // Standard Gamepad polling
    const gp = this._findGamepad();
    this.gamepadConnected = !!gp;
    let gpCharge = false;
    if (gp) {
      const btn = i => !!(gp.buttons[i] && (gp.buttons[i].pressed || gp.buttons[i].value > 0.35));
      const val = i => (gp.buttons[i] ? gp.buttons[i].value : 0);
      const edge = i => btn(i) && !this._gpPrevBtns[i];

      const lx = gp.axes[0] || 0;
      const ly = gp.axes[1] || 0;
      const rx = gp.axes[2] || 0;
      const DZ = 0.22;

      // Detect any live gamepad activity to switch active prompts
      let active = false;
      for (let i = 0; i < Math.min(gp.buttons.length, 17); i++) {
        if (btn(i)) { active = true; break; }
      }
      if (!active && (Math.abs(lx) > DZ || Math.abs(ly) > DZ || Math.abs(rx) > DZ)) active = true;
      if (active) { this.device = 'gamepad'; G.Audio.unlock(); }

      // Lane hopping: D-Pad Up/Down (12/13), LB/RB (4/5), or Left Stick Y with repeat
      if (edge(12) || edge(4)) { this.laneStep = -1; this.pointerRowActive = false; }
      if (edge(13) || edge(5)) { this.laneStep = 1; this.pointerRowActive = false; }
      const yDir = ly < -0.52 ? -1 : ly > 0.52 ? 1 : 0;
      if (yDir !== 0) {
        if (yDir !== this._gpStickYDir) {
          this.laneStep = yDir;
          this.pointerRowActive = false;
          this._gpStickYDir = yDir;
          this._gpStickYRepeat = 0.26;
        } else {
          this._gpStickYRepeat -= dt;
          if (this._gpStickYRepeat <= 0) {
            this.laneStep = yDir;
            this.pointerRowActive = false;
            this._gpStickYRepeat = 0.20;
          }
        }
      } else {
        this._gpStickYDir = 0;
        this._gpStickYRepeat = 0;
      }

      // Menu horizontal nav: D-Pad Left/Right (14/15) or Left Stick X edge
      if (edge(14)) this.menuNavX = -1;
      if (edge(15)) this.menuNavX = 1;
      const xDir = lx < -0.55 ? -1 : lx > 0.55 ? 1 : 0;
      if (xDir !== 0) {
        if (xDir !== this._gpStickXDir) {
          this.menuNavX = xDir;
          this._gpStickXDir = xDir;
          this._gpStickXRepeat = 0.28;
        } else {
          this._gpStickXRepeat -= dt;
          if (this._gpStickXRepeat <= 0) {
            this.menuNavX = xDir;
            this._gpStickXRepeat = 0.20;
          }
        }
      } else {
        this._gpStickXDir = 0;
        this._gpStickXRepeat = 0;
      }

      // Smooth analog aim angle from Left Stick X or Right Stick X (whichever deflects further)
      const aimAxis = Math.abs(rx) > Math.abs(lx) ? rx : lx;
      if (Math.abs(aimAxis) > DZ && G.game && G.game.state === 'play' && !G.game.paused) {
        const mag = (Math.abs(aimAxis) - DZ) / (1 - DZ);
        const curved = Math.sign(aimAxis) * Math.pow(mag, 1.35);
        this.setAimAngle(this.aimAngle + curved * 92 * dt);
        this.aimByStick = true;
      }

      // Triggers & Face Buttons
      const rtNow = val(7) > 0.25 || btn(7);
      const ltNow = val(6) > 0.25 || btn(6);
      gpCharge = btn(0) || rtNow;

      if (edge(2) || (ltNow && !this._gpLtDown)) this.heavyInstantPressed = true;
      if (edge(3)) this.heavyTogglePressed = true;
      if (edge(1)) { this.cancelPressed = true; this.backPressed = true; }
      if (edge(9)) this.pausePressed = true;
      if (edge(8)) this.restartPressed = true;
      if (edge(0)) this.confirmPressed = true;
      if (edge(9) && G.game && G.game.state !== 'play') {
        this.confirmPressed = true;
        this.skipPressed = true;
      }

      this._gpLtDown = ltNow;
      this._gpRtDown = rtNow;
      this._gpPrevBtns = [];
      for (let i = 0; i < Math.min(gp.buttons.length, 18); i++) this._gpPrevBtns[i] = btn(i);
    } else {
      this._gpPrevBtns = [];
      this._gpLtDown = false;
      this._gpRtDown = false;
    }

    this._gpChargeHold = gpCharge;
    this.chargeKeyHold = !!this.keys[' '] || gpCharge;
  }

  postUpdate() {
    this.lmbPressed = false; this.lmbReleased = false; this.rmbPressed = false;
    this.keyPressed = {};
    this.laneStep = 0;
    this.menuNavX = 0;
    this.heavyInstantPressed = false;
    this.heavyTogglePressed = false;
    this.cancelPressed = false;
    this.pausePressed = false;
    this.mutePressed = false;
    this.restartPressed = false;
    this.confirmPressed = false;
    this.skipPressed = false;
    this.backPressed = false;
  }
}
G.Input = Input;

/* ---------------- Camera (screenshake) ---------------- */
class Camera {
  constructor() { this.shake = 0; this.x = 0; this.y = 0; this.flash = 0; this.flashColor = '#fff'; }
  kick(amount) { this.shake = Math.min(22, this.shake + amount); }
  hitFlash(a, color) { this.flash = a; this.flashColor = color; }
  update(dt) {
    this.shake = M.damp(this.shake, 0, 8, dt);
    const s = this.shake;
    this.x = M.rand(-s, s); this.y = M.rand(-s, s);
    this.flash = Math.max(0, this.flash - dt * 3.5);
  }
  apply(ctx) { ctx.translate(Math.round(this.x), Math.round(this.y)); }
}
G.Camera = Camera;

/* ---------------- Board projection (near-side view) ----------------
   4 rows x 10 cols (grid unchanged). The FIELD is zoomed in: lane gaps
   84→120 px and colW 88→100 px, so the lawn fills the frame — slim dusk-sky
   strip on top (horizon ≈ y150), field from y≈204 down to y≈648, slim
   foreground below. Margins stay readable, never black voids.              */
const Board = {
  ROWS: 4, COLS: 10,
  centerX: 668,
  // 4x10 board viewed nearly side-on: lane gaps are uniform (120 px) and
  // scale is uniform across rows, so lane lines are PARALLEL and column
  // divisions NON-CONVERGING — the lawn reads as four stacked side-view
  // corridors (PvZ-style), never a floor plane seen from above.
  laneY: [246, 366, 486, 606],
  rowScale: [1.0, 1.0, 1.0, 1.0],
  colW: 100,
  pultU: 0.0,                   // pult sits ON the leftmost square of its lane
  pxPerHeight: 38,              // pixels per height-unit at scale 1
  gravity: 19,                  // world units / s^2
  // Visual reference ceiling in height units (blob-shrink math, aim rail).
  // REAL trajectories are no longer clamped — see shotCalc.
  maxApexH: 14,

  scale(r) { return this.rowScale[r]; },
  // world u (col units, can be fractional) -> screen x for row r.
  // With uniform rowScale this is row-independent: vertical column lines.
  colX(r, u) { return this.centerX + (u - 4.5) * this.colW * this.scale(r); },
  // screen x -> world u for row r
  toU(r, sx) { return (sx - this.centerX) / (this.colW * this.scale(r)) + 4.5; },
  // height h (world units) -> pixel offset above lane line for row r
  heightPx(r, h) { return h * this.pxPerHeight * this.scale(r); },
};
G.Board = Board;

/* ---------------- Ballistic shot calculator ----------------
   Two decoupled skill inputs, realistic projectile motion:
     · AIM  — mouse X across the board maps to launch angle 10°..80°.
     · POWER — held input ramps launch speed vMin→vMax (see G.POWER).
   Flight is a true parabola under Board.gravity from launch height 2.0:
     apex above ground  H = 2 + (v·sinθ)² / 2g
     time to apex       tApex = v·sinθ / g
   No clamp: angle + power alone decide the arc.                       */
G.ANGLE_MIN = 10;
G.ANGLE_MAX = 80;
G.POWER = {
  vMin: 5,       // launch speed at charge 0 (wu/s)
  vMax: 16,      // launch speed at charge 1 (wu/s)
  rampT: 1.1,    // seconds 0→1
  dwellT: 0.5,   // seconds held at max before resetting to 0
};
/* ---------------- Catapult arm angles ----------------
   One convention, shared by all three places that need to agree: the 2D
   sprite painter, the 3D rig, and the point the melon actually leaves from.

     a = 0        arm horizontal, pointing at the field
     a > 0        tip raised FORWARD and UP
     a < 0        tip swung BACK and DOWN

   Canvas rotate() is inverted relative to this (canvas +y points down), so
   the 2D painter is handed -a. Getting this wrong is what made the arm swing
   backwards on one render path and the melon leave from the wrong point.

   Cycle: idle/charging winds REST → COCK (smooth, charge-driven), the release
   whips COCK → LAUNCH in `stroke` seconds, then eases LAUNCH → REST. */
G.PULT_ARM = {
  rest: 0.95,     // ready pose: scoop up-forward, melon loaded high
  cock: -2.50,    // wound back and LOW
  launch: 1.30,   // forward and HIGH — the melon leaves the scoop here
  stroke: 0.07,   // s, power stroke (fast enough to read as a whip)
  settle: 0.50,   // s, return to the ready pose
};

G.shotCalc = function (thetaDeg, speed) {
  const B = G.Board;
  const th = M.clamp(thetaDeg, G.ANGLE_MIN, G.ANGLE_MAX) * Math.PI / 180;
  const vu = speed * Math.cos(th);
  const vh = speed * Math.sin(th);
  const tApex = vh / B.gravity;
  const H = 2 + vh * vh / (2 * B.gravity); // apex above GROUND (launch h=2)
  return { vu, vh, H, tApex, deg: M.clamp(thetaDeg, G.ANGLE_MIN, G.ANGLE_MAX) };
};
// Time until a projectile launched at height h0 with vertical speed vh
// returns to the ground (h=0). Single source of truth for landing rings,
// the aim preview and the heavy-shot range solver.
G.landTime = function (vh, g, h0) {
  return (vh + Math.sqrt(vh * vh + 2 * g * h0)) / g;
};

/* ---------------- Misc canvas helpers ---------------- */
function outlinedText(ctx, txt, x, y, size, fill, align = 'center', outline = '#1a1208', ow = null) {
  ctx.font = `900 ${size}px 'Trebuchet MS', sans-serif`;
  ctx.textAlign = align;
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = outline;
  ctx.lineWidth = ow || Math.max(3, size * 0.18);
  ctx.strokeText(txt, x, y);
  ctx.fillStyle = fill;
  ctx.fillText(txt, x, y);
}
G.outlinedText = outlinedText;

function roundRectPath(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
G.roundRectPath = roundRectPath;
