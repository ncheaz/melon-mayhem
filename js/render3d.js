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
   MELON MAYHEM — render3d.js
   Real 3D rendering layer (Three.js). The simulation in game.js
   is untouched: it still runs in board space (u = column units,
   row = lane, h = height units) with the same physics. This file
   mirrors that state into a perspective 3D scene:

     world x = (u - 4.5) * COL_W3D
     world z = (row - 1.5) * LANE_D3D      (row 0 far, row 3 near)
     world y = h * H3D

   and then re-derives Board.laneY / Board.rowScale from the live
   camera projection, so ALL existing 2D overlay math (popups, aim
   arc, force bar, FX anchors) keeps working — now projected from
   real 3D. With a yaw-free camera lanes project to horizontal
   screen lines and columns stay linear per row, which is exactly
   the shape the 2D code already assumes.
   ============================================================ */
'use strict';
(function () {
  const T = THREE;
  /* ============================================================
     COLOUR MANAGEMENT — the single most important line in this file.
     With r149's legacy colour pipeline the renderer sRGB-ENCODES an
     already-sRGB material colour, which crushes the palette toward
     mid-grey: dark cloth reads as grey felt, near-white eye whites went
     cream, and every hue drifted. That double gamma is exactly what the
     old hand-rolled `expose()` compensation was fighting, and why the
     3D cast never matched the 2D painter's tones. With colour management
     on, a material authored at the roster hex LANDS on that hex under
     neutral light — so the 3D path and the 2D path finally agree.
     ============================================================ */
  if (T.ColorManagement) T.ColorManagement.legacyMode = false;
  const K = 10 / 88;                    // world units per sprite px
  const COL_W3D = 10;                   // wu per column
  // Deep lane pitch for the wide-lens rig: ~190 sprite-px between lane
  // centrelines so the 4 lanes fan naturally under the ~30° camera.
  const LANE_D3D = 190 * K;             // wu between lane centrelines
  const H3D = 38 * K;                   // wu per height-unit h
  const TAU_ = Math.PI * 2;
  const PX = v => v * K;                // sprite px -> world units

  const worldPos = (u, row, h) => new T.Vector3((u - 4.5) * COL_W3D, h * H3D, (row - 1.5) * LANE_D3D);

  /* ---------------- the setting sun ----------------
     One world position, two textures that must agree on it. The backdrop
     plane is 1400 wide at z −136; the hill planes are only 620 wide at
     z −122/−128, so the same world x is a different u in each canvas.
     Sun world x = −14: inside the frame at that depth (frame spans ±120),
     left of centre, clear of the HUD and of the windmill. */
  const SUN_WX = -14;
  const SUN_U_BACKDROP = 0.5 + SUN_WX / 1400;   // 0.490
  const SUN_U_HILL = 0.5 + SUN_WX / 620;        // 0.477

  /* ---------------- toon gradient ---------------- */
  function makeGradientMap(steps) {
    const tex = new T.DataTexture(steps || new Uint8Array([90, 150, 210, 255]), (steps || [1, 2, 3, 4]).length, 1, T.RedFormat);
    tex.minFilter = T.NearestFilter; tex.magFilter = T.NearestFilter;
    tex.generateMipmaps = false; tex.needsUpdate = true;
    return tex;
  }

  /* ---------------- canvas texture helpers ---------------- */
  function canvasTex(w, h, draw) {
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    draw(c.getContext('2d'), w, h);
    const t = new T.CanvasTexture(c);
    t.encoding = T.sRGBEncoding;
    t.anisotropy = 4;
    return t;
  }

  const R3 = {
    K, COL_W3D, LANE_D3D, H3D, worldPos,
    renderer: null, scene: null, camera: null, sun: null,
    ready: false,
    zombiePool: new Map(),   // zombie.id -> model
    projPool: new Map(),     // Projectile -> mesh
    obstPool: new Map(),     // obstacle ref -> mesh
    craterPool: new Map(),   // crater ref -> mesh
    menuZombie: null,
    windmill: null, clouds: [],
    camBase: null,
  };
  G.R3 = R3;

  /* ---------------- shared geometry ---------------- */
  const GEO = {};
  const GRAD = makeGradientMap();
  // zombies get their own harder toon ramp: deeper shadow bands make the
  // rounded forms read as volumes under the dusk key light
  const GRAD_Z = makeGradientMap(new Uint8Array([46, 120, 196, 255]));
  // metal gets a five-stop ramp with a HOT top band — the extra stop is what
  // separates "steel" from "grey felt" without a specular pass
  const GRAD_M = makeGradientMap(new Uint8Array([38, 92, 158, 226, 255]));

  /* ============================================================
     RIM LIGHT — the single biggest readability win on a character.
     A toon ramp gives flat bands; a fresnel rim separates the figure
     from the lawn behind it and gives every rounded form an edge that
     reads at gameplay size. Patched into the toon fragment shader
     (r149: the injection point is <output_fragment>; the shader already
     carries the vViewPosition varying and a view-space `normal`).
     ============================================================ */
  const RIM_CHUNK = [
    '#include <output_fragment>',
    '{',
    '  vec3 rimN = normalize( normal );',
    '  vec3 rimV = normalize( vViewPosition );',
    '  float rimK = pow( 1.0 - clamp( dot( rimN, rimV ), 0.0, 1.0 ), uRimPower );',
    '  gl_FragColor.rgb += uRimColor * rimK * uRimStrength;',
    '}',
  ].join('\n');

  function rim(mat, color, power, strength) {
    const col = new T.Color(color);
    mat.onBeforeCompile = (sh) => {
      sh.uniforms.uRimColor = { value: col };
      sh.uniforms.uRimPower = { value: power };
      sh.uniforms.uRimStrength = { value: strength };
      sh.fragmentShader =
        'uniform vec3 uRimColor;\nuniform float uRimPower;\nuniform float uRimStrength;\n' + sh.fragmentShader;
      sh.fragmentShader = sh.fragmentShader.replace('#include <output_fragment>', RIM_CHUNK);
    };
    // without a cache key every rim variant compiles to the same program
    mat.customProgramCacheKey = () => 'rim' + col.getHexString() + power.toFixed(2) + strength.toFixed(2);
    mat.needsUpdate = true;
    return mat;
  }
  R3.rim = rim;

  /* ---------------- material classes ----------------
     cloth: matte, wide soft ramp, strong rim (the silhouette cue)
     skin : matte but a tighter rim, slightly warmer
     metal: 5-stop hot ramp, blown rim
     eye  : near-white, untouched by the exposure push, low rim */
  const LOOK = {
    cloth: { color: 0xffd6a8, power: 2.2, strength: 0.30 },
    skin: { color: 0xffd2a0, power: 2.6, strength: 0.26 },
    metal: { color: 0xdff0ff, power: 1.9, strength: 0.30 },
    prop: { color: 0xffe0b4, power: 2.4, strength: 0.34 },
    eye: { color: 0xffffff, power: 3.0, strength: 0.10 },
    scenery: { color: 0xffd0a0, power: 3.0, strength: 0.16 },
  };
  function toon(color, opts = {}) {
    const m = new T.MeshToonMaterial(Object.assign({ color, gradientMap: GRAD }, opts.flags || {}));
    const l = LOOK[opts.cls] || null;
    if (l && opts.rim !== false) rim(m, opts.rimColor || l.color, opts.rimPower || l.power, opts.rimStrength === undefined ? l.strength : opts.rimStrength);
    return m;
  }
  function toonZ(color, opts = {}) {
    const cls = opts.cls || 'cloth';
    const l = LOOK[cls] || LOOK.cloth;
    const m = new T.MeshToonMaterial(Object.assign(
      { color, gradientMap: cls === 'metal' ? GRAD_M : GRAD_Z }, opts.flags || {}));
    if (opts.rim !== false) rim(m, opts.rimColor || l.color, opts.rimPower || l.power, opts.rimStrength === undefined ? l.strength : opts.rimStrength);
    return m;
  }
  /* FLAT — unlit, for the tiny high-value details that must never take the
     scene's colour cast: eye whites, pupils, teeth. The warm fill turned
     sclera yellow in every capture; an unlit material keeps them clean and
     also makes the eyes pop at gameplay size. */
  function flat(color, opts = {}) {
    return new T.MeshBasicMaterial(Object.assign({ color }, opts.flags || {}));
  }
  R3.toon = toon; R3.toonZ = toonZ; R3.flat = flat; R3.GRAD_M = GRAD_M;

  function buildSharedGeo() {
    GEO.box = new T.BoxGeometry(1, 1, 1);
    GEO.sphere = new T.SphereGeometry(1, 14, 12);
    GEO.sphereHi = new T.SphereGeometry(1, 22, 16);   // cranium-grade
    GEO.sphereLo = new T.SphereGeometry(1, 10, 8);
    GEO.cyl = new T.CylinderGeometry(1, 1, 1, 14);
    GEO.cylHi = new T.CylinderGeometry(1, 1, 1, 20);
    GEO.cone = new T.ConeGeometry(1, 1, 14);
    GEO.coneHi = new T.ConeGeometry(1, 1, 22);
    GEO.capsule = new T.CapsuleGeometry(1, 1, 4, 14);
    GEO.taper = new T.CylinderGeometry(1, 0.72, 1, 18);   // rTop=1 (shoulders), rBottom=0.72 (waist)
    GEO.hemi = new T.SphereGeometry(1, 20, 12, 0, Math.PI * 2, 0, Math.PI * 0.5);
    GEO.melon = new T.SphereGeometry(1, 16, 14);
    GEO.iron = new T.IcosahedronGeometry(1, 1);
    GEO.circle = new T.CircleGeometry(1, 22);
    GEO.torus = new T.TorusGeometry(1, 0.18, 10, 18);
    GEO.torusHi = new T.TorusGeometry(1, 0.14, 8, 22);
    GEO.blobGeo = new T.CircleGeometry(1, 26);
    /* Contact shadow: a radial falloff texture, not a flat disc. A hard-edged
       disc reads as a hole punched in the lawn; the soft core keeps the foot
       planted and the feathered edge lets it sit under the grass tone. */
    const btex = canvasTex(64, 64, (c, w, h) => {
      const g = c.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, w / 2);
      g.addColorStop(0.00, 'rgba(10,18,7,0.98)');
      g.addColorStop(0.38, 'rgba(12,22,9,0.80)');
      g.addColorStop(0.66, 'rgba(16,28,11,0.40)');
      g.addColorStop(0.86, 'rgba(20,34,14,0.12)');
      g.addColorStop(1.00, 'rgba(24,40,16,0)');
      c.fillStyle = g; c.fillRect(0, 0, w, h);
    });
    R3.blobMat = new T.MeshBasicMaterial({ map: btex, transparent: true, opacity: 0.88, depthWrite: false, color: 0xffffff });
  }

  function mesh(geo, mat, sx, sy, sz, x, y, z) {
    const m = new T.Mesh(geo, mat);
    m.scale.set(sx, sy, sz); m.position.set(x, y, z);
    m.castShadow = true; m.receiveShadow = false;
    return m;
  }

  /* ================= TERRAIN & BACKDROP ================= */
  function buildSky() {
    // dusk: indigo zenith → violet → burnt orange → gold at the horizon,
    // matching the 2D sunset strip so both render paths read as one world
    const tex = canvasTex(16, 256, (c, w, h) => {
      const g = c.createLinearGradient(0, 0, 0, h);
      g.addColorStop(0, '#3a3560');
      g.addColorStop(0.35, '#8a4a6e');
      g.addColorStop(0.62, '#d4695a');
      g.addColorStop(0.85, '#f2954e');
      g.addColorStop(1, '#ffd98a');
      c.fillStyle = g; c.fillRect(0, 0, w, h);
    });
    R3.scene.background = tex;
    // telephoto rig: camera sits ~575 wu out — keep fog beyond the whole
    // scene or everything washes to a flat silhouette. Brought in close
    // enough to actually layer: the back fence and hills sit in real haze,
    // which is what gives the lawn any depth at all.
    R3.scene.fog = new T.Fog(0xe0a273, 230, 950);
  }

  function buildLawn() {
    // 4 lanes x 10 cols checkerboard + mow stripes + blade noise
    const tex = canvasTex(1000, 392, (c, w, h) => {
      const cw = w / 10, ch = h / 4;
      /* Checker contrast matters: at this camera a 3% value split between the
         squares is invisible and the whole board flattens into one green. */
      for (let r = 0; r < 4; r++) for (let u = 0; u < 10; u++) {
        c.fillStyle = (r + u) % 2 ? '#5ea33f' : '#77c257';
        c.fillRect(u * cw, r * ch, cw, ch);
      }
      // mow stripes: every other column lighter, strong enough to read as mown turf
      c.globalAlpha = 0.10;
      for (let u = 0; u < 10; u += 2) { c.fillStyle = '#ffffff'; c.fillRect(u * cw, 0, cw, h); }
      // a second, finer stripe set across the lanes = the mower turn pattern
      c.globalAlpha = 0.07;
      for (let r = 0; r < 4; r += 2) { c.fillStyle = '#0d2f10'; c.fillRect(0, r * ch, w, ch * 0.5); }
      c.globalAlpha = 1;
      // worn patches + clover — quiet mid-field variation so the lawn never
      // reads as an empty checkerboard
      for (let i = 0; i < 16; i++) {
        const px = Math.random() * w, py = Math.random() * h, pr = 26 + Math.random() * 54;
        const wg = c.createRadialGradient(px, py, pr * 0.2, px, py, pr);
        const dry = Math.random() < 0.55;
        wg.addColorStop(0, dry ? 'rgba(156,126,62,0.16)' : 'rgba(46,96,34,0.16)');
        wg.addColorStop(1, 'rgba(150,120,60,0)');
        c.fillStyle = wg;
        c.beginPath(); c.arc(px, py, pr, 0, Math.PI * 2); c.fill();
      }
      // dirt wear along the fence lines (top + bottom edges of the board)
      for (const [y0, y1] of [[0, 20], [h - 22, h]]) {
        const gg = c.createLinearGradient(0, y0, 0, y1);
        gg.addColorStop(0, 'rgba(96,74,40,0.34)');
        gg.addColorStop(1, 'rgba(96,74,40,0)');
        c.fillStyle = gg; c.fillRect(0, y0, w, y1 - y0);
      }
      c.globalAlpha = 0.55;
      for (let i = 0; i < 44; i++) {
        const px = Math.random() * w, py = Math.random() * h;
        c.fillStyle = Math.random() < 0.5 ? '#86d164' : '#9ade72';
        for (let b = 0; b < 3; b++) {
          c.beginPath(); c.ellipse(px + (b - 1) * 4, py - b * 2, 3, 2, b * 0.6, 0, Math.PI * 2); c.fill();
        }
      }
      c.globalAlpha = 1;
      // grass blade noise
      for (let i = 0; i < 4200; i++) {
        c.fillStyle = Math.random() < 0.5 ? 'rgba(34,80,26,0.30)' : 'rgba(206,255,176,0.22)';
        const x = Math.random() * w, y = Math.random() * h;
        c.fillRect(x, y, 2, 3);
      }
      // faint lane divider lines
      c.strokeStyle = 'rgba(24,60,20,0.26)'; c.lineWidth = 3;
      for (let r = 1; r < 4; r++) { c.beginPath(); c.moveTo(0, r * ch); c.lineTo(w, r * ch); c.stroke(); }
      // soil border
      c.strokeStyle = 'rgba(70,50,28,0.55)'; c.lineWidth = 14;
      c.strokeRect(0, 0, w, h);
    });
    const lawn = new T.Mesh(new T.PlaneGeometry(COL_W3D * 10, LANE_D3D * 4 + PX(10)), new T.MeshToonMaterial({ map: tex, gradientMap: GRAD }));
    lawn.rotation.x = -Math.PI / 2;
    lawn.position.set(0, 0, 0);
    lawn.receiveShadow = true;
    R3.scene.add(lawn);

    // meadow around the board
    const mtex = canvasTex(512, 512, (c, w, h) => {
      c.fillStyle = '#54953c'; c.fillRect(0, 0, w, h);
      for (let i = 0; i < 3200; i++) {
        c.fillStyle = Math.random() < 0.5 ? 'rgba(40,90,30,0.22)' : 'rgba(190,240,150,0.15)';
        c.fillRect(Math.random() * w, Math.random() * h, 3, 3);
      }
    });
    mtex.wrapS = mtex.wrapT = T.RepeatWrapping; mtex.repeat.set(5, 5);
    // meadow ends at z ≈ −111 so the HORIZON sits inside the frame — the
    // sunset backdrop and hills rise behind it
    const meadow = new T.Mesh(new T.PlaneGeometry(560, 230), new T.MeshToonMaterial({ map: mtex, gradientMap: GRAD }));
    meadow.rotation.x = -Math.PI / 2;
    meadow.position.set(0, -0.4, 4);
    meadow.receiveShadow = true;
    R3.scene.add(meadow);

    // sunset backdrop — the plane spans y −30..30 but only an ≈11 wu slice
    // (v 0.34..0.52) sits in the visible band above the horizon, so the
    // sunset money-shot (gold → half-set sun → pink) is painted THERE
    const btex = canvasTex(1024, 256, (c, w, h) => {
      const g = c.createLinearGradient(0, 0, 0, h);
      g.addColorStop(0.00, '#2e2a55');
      g.addColorStop(0.22, '#5e3768');
      g.addColorStop(0.30, '#93456e');
      g.addColorStop(0.36, '#e05a4e');
      g.addColorStop(0.42, '#ff8a3e');
      g.addColorStop(0.48, '#ffab4e');
      g.addColorStop(0.52, '#ffdd9a');
      g.addColorStop(1.00, '#ffdd9a');
      c.fillStyle = g; c.fillRect(0, 0, w, h);
      // Setting sun. The disc has to sit INSIDE the visible slice: at this
      // depth the frame spans world x ±120 and the open sky above the ridge
      // is only ~70px tall, so the sun is placed at u 0.515 (≈ world x +21,
      // screen x 0.59) at v 0.402 — high enough to clear the hill tops and
      // low enough that its crown stays under the frame edge. It used to be
      // painted at u 0.66 (world x +224), which is more than twice the
      // half-width: off-screen, so nobody ever saw it.
      /* Disc radius is set by the sky band, not by taste. At that depth the
         frame top is 12° below horizontal and the hill ridge sits at ~14.9°,
         so the open sky is a ~70px strip on a 720 canvas. A 23px texture
         radius projects to ~29px radius (58px across) — big enough to read,
         small enough that the crown clears the frame edge and the base
         settles onto the ridge. */
      const sx = w * SUN_U_BACKDROP, sy = h * 0.428, sr = 23;
      // halo kept TIGHT: a wide glow just blows out the narrow sky band and
      // the disc stops reading as a disc
      const sg = c.createRadialGradient(sx, sy, sr, sx, sy, sr * 2.1);
      sg.addColorStop(0, 'rgba(255,230,164,0.62)');
      sg.addColorStop(0.45, 'rgba(255,196,116,0.30)');
      sg.addColorStop(1, 'rgba(255,176,96,0)');
      c.fillStyle = sg;
      c.beginPath(); c.arc(sx, sy, sr * 2.1, 0, Math.PI * 2); c.fill();
      // the disc itself: hot core, defined edge, warm limb
      const dg = c.createRadialGradient(sx, sy - sr * 0.25, sr * 0.12, sx, sy, sr);
      dg.addColorStop(0, '#fffdf0');
      dg.addColorStop(0.55, '#fff2c4');
      dg.addColorStop(0.86, '#ffd98a');
      dg.addColorStop(1, '#ffb463');
      c.fillStyle = dg;
      c.beginPath(); c.arc(sx, sy, sr, 0, Math.PI * 2); c.fill();
      c.strokeStyle = 'rgba(255,190,110,0.85)'; c.lineWidth = 2.4;
      c.beginPath(); c.arc(sx, sy, sr, 0, Math.PI * 2); c.stroke();
      // a few short rays, low alpha — accent, not fog
      c.save();
      c.globalCompositeOperation = 'lighter';
      c.strokeStyle = 'rgba(255,208,140,0.22)'; c.lineCap = 'round';
      for (let i = 0; i < 10; i++) {
        const a = i / 10 * Math.PI * 2 + 0.19;
        c.lineWidth = i % 2 ? 4 : 2;
        c.beginPath();
        c.moveTo(sx + Math.cos(a) * (sr + 3), sy + Math.sin(a) * (sr + 3));
        c.lineTo(sx + Math.cos(a) * (sr + 16 + (i % 3) * 7), sy + Math.sin(a) * (sr + 16 + (i % 3) * 7));
        c.stroke();
      }
      c.restore();
      // banded haze + painterly clouds INSIDE the visible slice (v 0.34..0.52
      // ≈ y 87..133): two violet streaks up high, warm cloud puffs near the sun
      c.globalAlpha = 0.35;
      c.fillStyle = '#6a3f6e';
      for (const [by, bh] of [[0.345, 0.018], [0.375, 0.012]]) {
        c.beginPath(); c.ellipse(w * 0.3, h * by, w * 0.42, h * bh, 0, 0, Math.PI * 2); c.fill();
        c.beginPath(); c.ellipse(w * 0.78, h * (by + 0.02), w * 0.3, h * bh * 0.8, 0, 0, Math.PI * 2); c.fill();
      }
      c.globalAlpha = 1;
      const puff = (px, py, pr, col) => {
        const pg = c.createRadialGradient(px - pr * 0.25, py - pr * 0.35, pr * 0.15, px, py, pr);
        pg.addColorStop(0, col);
        pg.addColorStop(1, 'rgba(255,200,140,0)');
        c.fillStyle = pg;
        c.beginPath(); c.arc(px, py, pr, 0, Math.PI * 2); c.fill();
      };
      puff(w * 0.14, h * 0.455, 34, 'rgba(255,214,170,0.85)');
      puff(w * 0.19, h * 0.47, 22, 'rgba(255,230,190,0.9)');
      puff(w * 0.44, h * 0.44, 26, 'rgba(255,220,180,0.7)');
      puff(w * 0.86, h * 0.46, 30, 'rgba(255,224,180,0.8)');
      puff(w * 0.9, h * 0.44, 18, 'rgba(255,240,205,0.9)');
    });
    const backdrop = new T.Mesh(new T.PlaneGeometry(1400, 60),
      new T.MeshBasicMaterial({ map: btex, fog: false }));
    backdrop.position.set(0, 0, -136);
    R3.scene.add(backdrop);
  }

  /* ---------------- surface grain ----------------
     Flat toon panels are the fastest way to look unfinished at gameplay size:
     a fence, a roof and a wall in one flat colour read as painted cardboard.
     These three cheap canvas textures put grain on them without a shader. */
  function plankTex(base, dark, light, cols) {
    return canvasTex(256, 128, (c, w, h) => {
      c.fillStyle = base; c.fillRect(0, 0, w, h);
      const n = cols || 6, pw = w / n;
      for (let i = 0; i < n; i++) {
        c.fillStyle = i % 2 ? dark : base;
        c.globalAlpha = 0.22; c.fillRect(i * pw, 0, pw, h); c.globalAlpha = 1;
        c.strokeStyle = dark; c.lineWidth = 1.6; c.globalAlpha = 0.5;
        c.beginPath(); c.moveTo(i * pw, 0); c.lineTo(i * pw, h); c.stroke(); c.globalAlpha = 1;
      }
      for (let i = 0; i < 260; i++) {
        c.fillStyle = Math.random() < 0.5 ? dark : light;
        c.globalAlpha = 0.10 + Math.random() * 0.10;
        c.fillRect(Math.random() * w, Math.random() * h, 8 + Math.random() * 30, 1.2);
      }
      c.globalAlpha = 1;
    });
  }
  function tileTex(base, dark, light) {
    return canvasTex(256, 256, (c, w, h) => {
      c.fillStyle = base; c.fillRect(0, 0, w, h);
      const rows = 8, cols = 6, rh = h / rows, cw = w / cols;
      for (let r = 0; r < rows; r++) {
        for (let i = 0; i < cols; i++) {
          const off = (r % 2) * cw * 0.5;
          const x = i * cw + off - cw * 0.5, y = r * rh;
          c.fillStyle = (i + r) % 2 ? base : light;
          c.fillRect(x + 1, y + 1, cw - 2, rh - 2);
          c.strokeStyle = dark; c.lineWidth = 2; c.strokeRect(x + 1, y + 1, cw - 2, rh - 2);
        }
      }
      // grime in the course lines
      c.globalAlpha = 0.25; c.fillStyle = dark;
      for (let r = 0; r < rows; r++) c.fillRect(0, r * rh, w, 2);
      c.globalAlpha = 1;
    });
  }

  function buildFence() {
    const g = new T.Group();
    /* Cream pickets with GRAIN, POINTED tips, post caps and a per-picket wobble.
       A row of identical flat slabs is what made the old fence read as plastic. */
    const woodTex = plankTex('#e9e2cf', '#b8ad90', '#fffaf0', 5);
    const wood = toon(0xffffff, { cls: 'scenery', flags: { map: woodTex } });
    const wood2 = toon(0xd8cdb2, { cls: 'scenery' });
    const woodD = toon(0xb9ad90, { cls: 'scenery' });
    const zBack = -1.5 * LANE_D3D - PX(30);
    const x0 = -COL_W3D * 5 - PX(16), x1 = COL_W3D * 5 + PX(70);
    let i = 0;
    for (let x = x0; x <= x1; x += PX(19), i++) {
      const hh = PX(30) * (0.97 + ((i * 37) % 7) * 0.009);
      const p = mesh(GEO.box, wood, PX(7), hh, PX(2.4), x, hh / 2 + PX(2.2), zBack);
      p.rotation.z = (((i * 53) % 5) - 2) * 0.006;
      p.receiveShadow = true; g.add(p);
      const cap = mesh(GEO.coneHi, wood, PX(5.4), PX(5), PX(2.4), x, hh + PX(2.2) + PX(2.2), zBack);
      cap.rotation.y = Math.PI / 2; g.add(cap);
    }
    // posts every 6th picket, with a cap and a shadow line
    for (let j = 0, x = x0; x <= x1; x += PX(19) * 6, j++) {
      g.add(mesh(GEO.box, woodD, PX(10), PX(36), PX(4.4), x, PX(18), zBack - PX(1)));
      g.add(mesh(GEO.box, wood2, PX(12), PX(3), PX(5.4), x, PX(36), zBack - PX(1)));
    }
    g.add(mesh(GEO.box, wood2, x1 - x0, PX(4), PX(2), (x0 + x1) / 2, PX(24), zBack));
    g.add(mesh(GEO.box, wood2, x1 - x0, PX(4), PX(2), (x0 + x1) / 2, PX(9), zBack));
    R3.scene.add(g);
  }

  /* ============================================================
     THE COTTAGE
     Sized against the zombies AND against the frame. A zombie stands
     ≈19 world units tall, so the front door is 16 wu (a zombie just
     clears it), the eaves 20.5 wu and the ridge 34 wu — about 1.8
     zombie heights, which is what a cottage looks like beside a
     person. The old box was 6.4 wu, a third of a zombie: a doll house.
     Height is also capped by the camera: at z −20 the ground line sits
     at y≈334 and one world unit is ~8.9px, so anything over ~37 wu
     would run off the top of the frame.
     ============================================================ */
  function buildCottage() {
    const g = new T.Group();
    /* Real surface texture on the three biggest flat areas — roof tiles, wall
       planks and a stone base — because a cottage made of untextured slabs
       reads as a toy no matter how good its silhouette is. */
    const roofTex = tileTex('#a0492f', '#6d2f1c', '#bd5c3c');
    roofTex.wrapS = roofTex.wrapT = T.RepeatWrapping; roofTex.repeat.set(3, 2);
    const wallTex = plankTex('#e3d3ae', '#bda87c', '#f6ecd4', 7);
    wallTex.wrapS = wallTex.wrapT = T.RepeatWrapping; wallTex.repeat.set(2, 2);
    const stoneTex = tileTex('#8f8a7e', '#6a655b', '#a5a094');
    stoneTex.wrapS = stoneTex.wrapT = T.RepeatWrapping; stoneTex.repeat.set(4, 1);
    const wall = toon(0xffffff, { cls: 'scenery', flags: { map: wallTex } });
    const roof = toon(0xffffff, { cls: 'scenery', flags: { map: roofTex } });
    const roofD = toon(0x78331f, { cls: 'scenery' });
    const stone = toon(0xffffff, { cls: 'scenery', flags: { map: stoneTex } });
    const stoneD = toon(0x736e63, { cls: 'scenery' });
    const timber = toon(0x66452a, { cls: 'scenery' }), timberD = toon(0x4d331e, { cls: 'scenery' });
    const lit = new T.MeshBasicMaterial({ color: 0xffd98a });
    const glass = new T.MeshBasicMaterial({ color: 0xffeec2, transparent: true, opacity: 0.55 });
    const dark = toon(0x2c2a24, { cls: 'scenery' });
    const leaf = toon(0x4e8a3c, { cls: 'scenery' });

    const W = 24, D = 19;            // width, depth
    const Y0 = 2.4, Y1 = 20.5;       // floor slab top, eaves
    const J1 = 27.5;                 // top of the jettied upper storey
    const RISE = 6.5, OVER = 1.8;    // roof rise and overhang
    const half = W / 2, zf = D / 2;
    const add = (geo, mat, sx, sy, sz, x, y, z) => { const m = mesh(geo, mat, sx, sy, sz, x, y, z); g.add(m); return m; };

    // ---- masonry base + walls
    // ---- masonry base: individual stones on the front face, not one slab
    add(GEO.box, stoneD, W + 1.6, Y0, D + 1.6, 0, Y0 / 2, 0);
    for (let i = 0; i < 9; i++) {
      const sx2 = 3.2 + ((i * 17) % 5) * 0.32;
      add(GEO.box, i % 3 ? stone : stoneD, sx2, 2.0, 0.9, -half + 1.4 + i * 3.1, 1.2 + (i % 2) * 1.1, zf + 0.6);
    }
    add(GEO.box, wall, W, Y1 - Y0, D, 0, (Y0 + Y1) / 2, 0);
    // ---- jettied upper storey, slightly wider than the base (storybook)
    add(GEO.box, wall, W + 3, J1 - Y1, D + 2.4, 0, (Y1 + J1) / 2, 0);
    add(GEO.box, timberD, W + 3.4, 1.0, D + 2.8, 0, Y1 + 0.4, 0);   // jetty beam

    // ---- pitched roof: two slabs + ridge cap + finial
    const span = (W + 3) / 2 + OVER;
    const slabLen = Math.hypot(span, RISE), ang = Math.atan2(RISE, span);
    for (const s of [-1, 1]) {
      const slab = add(GEO.box, roof, slabLen, 1.2, D + 4.4, s * span / 2, J1 + RISE / 2 - 0.5, 0);
      slab.rotation.z = -s * ang;
    }
    add(GEO.box, roofD, 1.8, 1.4, D + 4.6, 0, J1 + RISE - 0.3, 0);      // ridge cap
    add(GEO.cyl, timberD, 0.3, 3.4, 0.3, 0, J1 + RISE + 1.8, 0);        // finial post
    const vane = add(GEO.box, dark, 2.8, 0.45, 0.35, 1.4, J1 + RISE + 3.0, 0);
    vane.rotation.y = 0.4;                                             // weathervane
    add(GEO.cone, timberD, 1.2, 1.8, 1.2, 0, J1 + RISE + 4.0, 0);

    // ---- dormer window through the front roof slope
    const dz = zf + 1.6;
    add(GEO.box, wall, 7.2, 6.6, 4.6, -4.0, J1 + 1.6, dz);
    const droof = add(GEO.box, roof, 10.6, 1.0, 6.4, -4.0, J1 + 5.4, dz);
    droof.rotation.z = -0.42;
    add(GEO.box, dark, 4.6, 3.8, 0.6, -4.0, J1 + 1.8, dz + 2.4);
    add(GEO.box, lit, 3.4, 2.6, 0.5, -4.0, J1 + 1.8, dz + 2.7);

    // ---- chimney, back-left, with a cap
    add(GEO.box, stone, 4.6, 22, 4.6, -W / 2 + 2.6, 24, -D / 2 + 3);
    add(GEO.box, stoneD, 5.6, 1.2, 5.6, -W / 2 + 2.6, 35.6, -D / 2 + 3);
    add(GEO.cyl, dark, 2.0, 1.0, 2.0, -W / 2 + 2.6, 36.7, -D / 2 + 3);

    // ---- facade (+z, camera side): framing, windows, flower boxes
    const fz = zf + 0.3;
    for (const s of [-1, 1]) add(GEO.box, timber, 1.8, Y1 - Y0, 1.2, s * (half - 1.0), (Y0 + Y1) / 2, fz);
    add(GEO.box, timber, W, 1.4, 1.2, 0, Y0 + 2.0, fz);          // sill band
    add(GEO.box, timber, W, 1.4, 1.2, 0, Y1 - 0.7, fz);          // head band
    for (const s of [-1, 1]) {                                    // fachwerk braces
      const br = add(GEO.box, timber, 1.3, 8, 1.0, s * (half - 4.2), (Y0 + Y1) / 2, fz);
      br.rotation.z = s * 0.62;
    }
    // two ground-floor windows: frame, lit pane, mullions, shutters, flower box
    for (const wx of [-5.6, 5.4]) {
      add(GEO.box, dark, 6.0, 7.0, 0.7, wx, 13.0, fz);
      add(GEO.box, lit, 4.7, 5.7, 0.5, wx, 13.0, fz + 0.5);
      add(GEO.box, glass, 4.7, 5.7, 0.3, wx, 13.0, fz + 0.62);
      add(GEO.box, timber, 0.6, 5.7, 0.5, wx, 13.0, fz + 0.85);
      add(GEO.box, timber, 4.7, 0.6, 0.5, wx, 13.0, fz + 0.85);
      add(GEO.box, timber, 4.7, 0.34, 0.5, wx, 11.0, fz + 0.85);   // extra muntin
      add(GEO.box, timber, 7.2, 1.0, 1.9, wx, 9.3, fz + 0.35);   // sill
      for (const s of [-1, 1]) add(GEO.box, roofD, 1.7, 7.6, 0.9, wx + s * 4.2, 13.0, fz + 1.0);
      add(GEO.box, timber, 6.0, 1.7, 2.1, wx, 8.3, fz + 0.8);    // window box
      for (let i = 0; i < 4; i++) {
        const fx2 = wx - 2.2 + i * 1.5;
        add(GEO.sphereLo, i % 2 ? toon(0xd8586a, { cls: 'scenery' }) : toon(0xe8b84a, { cls: 'scenery' }), 0.8, 0.8, 0.8, fx2, 9.6, fz + 1.3);
        add(GEO.box, leaf, 0.3, 1.1, 0.3, fx2, 9.0, fz + 1.1);
      }
    }
    // upper storey windows
    for (const wx of [-5.4, 5.4]) {
      add(GEO.box, dark, 4.2, 4.4, 0.7, wx, 24.0, fz + 0.6);
      add(GEO.box, lit, 3.2, 3.4, 0.5, wx, 24.0, fz + 1.1);
      add(GEO.box, timber, 4.9, 0.8, 1.4, wx, 21.6, fz + 0.8);
    }

    // ---- the door, on the +x side so it faces the garden
    const dx = half + 0.3;
    add(GEO.box, timberD, 0.8, 16.8, 8.4, dx, 10.8, -1.6);          // frame
    add(GEO.box, toon(0x5c3d22), 0.8, 15.6, 7.2, dx + 0.3, 10.6, -1.6);
    add(GEO.box, timber, 0.5, 0.8, 7.2, dx + 0.75, 14.0, -1.6);     // rail
    add(GEO.sphere, toon(0xd8b23c), 0.5, 0.5, 0.5, dx + 0.85, 10.2, 1.0);   // knob
    add(GEO.box, stone, 3.2, 1.4, 8.8, dx + 1.4, 0.7, -1.6);        // step
    // porch canopy on two posts
    add(GEO.box, roof, 5.8, 1.1, 9.6, dx + 2.4, 20.4, -1.6);
    for (const pz of [2.4, -5.6]) add(GEO.cyl, timber, 0.4, 19, 0.4, dx + 4.6, 10.5, pz);
    // lantern beside the door
    add(GEO.box, dark, 1.4, 2.0, 1.4, dx + 0.8, 17.8, 2.6);
    add(GEO.sphere, lit, 0.6, 0.8, 0.6, dx + 0.8, 17.8, 2.6);

    // x −64 keeps the whole footprint outside the lawn's −50 edge (so it never
    // stands on a play column) while staying inside the frame at that depth
    g.position.set(-64, 0, -20);
    g.traverse(o => { if (o.isMesh) o.castShadow = true; });
    R3.scene.add(g);
  }

  function buildGraveyard() {
    const g = new T.Group();
    const stone = toon(0x8d968f), stoneD = toon(0x767f79);
    const x = COL_W3D * 5 + PX(56);
    const z0 = -1.5 * LANE_D3D - PX(20), z1 = 1.5 * LANE_D3D + PX(26);
    // side wall with arch gap at lane center
    for (let z = z0; z <= z1; z += PX(22)) {
      if (Math.abs(z - PX(4)) < PX(30)) continue; // gate gap
      const seg = mesh(GEO.box, stone, PX(6), PX(26), PX(20), 0, PX(13), z);
      seg.receiveShadow = true; g.add(seg);
      // pointed cap — reads as graveyard wall, not a generic gray fence
      const cap = mesh(GEO.cone, stoneD, PX(4.5), PX(5), PX(14), 0, PX(28.5), z);
      cap.rotation.x = Math.PI / 2;
      cap.rotation.z = Math.PI / 2;
      g.add(cap);
    }
    // gate pillars + arch
    g.add(mesh(GEO.box, stoneD, PX(9), PX(38), PX(9), 0, PX(19), PX(4) - PX(22)));
    g.add(mesh(GEO.box, stoneD, PX(9), PX(38), PX(9), 0, PX(19), PX(4) + PX(22)));
    g.add(mesh(GEO.box, stoneD, PX(7), PX(8), PX(58), 0, PX(40), PX(4)));
    // arch sign rails
    g.add(mesh(GEO.box, toon(0x4a3a28), PX(40), PX(3), PX(3), PX(24), PX(33), PX(4)));
    // static dressing tombstones behind the wall
    for (const [dz, rot] of [[-PX(40), 0.3], [-PX(16), -0.2], [PX(34), 0.15]]) {
      const t = new T.Group();
      t.add(mesh(GEO.box, stone, PX(18), PX(24), PX(5), 0, PX(12), 0));
      const top = mesh(GEO.cyl, stone, PX(9), PX(5), PX(9), 0, PX(24), 0);
      top.rotation.x = Math.PI / 2;
      t.add(top);
      t.rotation.y = rot;
      t.position.set(x + PX(34), 0, PX(4) + dz);
      t.traverse(o => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; } });
      g.add(t);
    }
    g.position.set(x, 0, 0);
    R3.scene.add(g);
  }

  function buildHedge() {
    // Treeline right behind the fence. Kept LOW and pushed BACK so no canopy
    // leans over the board — shrubbery hugging the horizon, with only rare
    // modest accents for rhythm. The silhouette sits against the sunset.
    const g = new T.Group();
    const mH1 = toon(0x2e6630), mH2 = toon(0x3a7d38), mH3 = toon(0x265426);
    const zH = -1.5 * LANE_D3D - PX(96);
    let x = -COL_W3D * 5 - PX(140);
    let i = 0;
    while (x < COL_W3D * 5 + PX(190)) {
      // low canopy: h ≈ 8..11 wu — below the fence-top sightline
      const h = 8 + Math.sin(i * 1.7) * 1.6 + Math.random() * 1.4;
      const r = h * 0.5;
      const m = [mH1, mH2, mH3][i % 3];
      const bush = new T.Group();
      const n = 3;
      for (let b = 0; b < n; b++) {
        const bx = (Math.random() - 0.5) * r * 1.2;
        const by = h * 0.4 + Math.random() * h * 0.3;
        const bz = (Math.random() - 0.5) * 3;
        const br = r * (0.7 + Math.random() * 0.5);
        const s = mesh(GEO.sphere, m, br, br * 0.85, br, bx, by, bz);
        bush.add(s);
      }
      /* Accent tree. Doubling these is only safe OUTSIDE the lawn footprint:
         this treeline sits close to camera (z ≈ −43), so a 2x tree in the
         middle of the frame is ~250px tall, reaches the top of the frame and
         swallows the sunset horizon. Out past the fence line there is room,
         so the big ones grow at the ends and the centre stays low scrub. */
      const outside = Math.abs(x) > COL_W3D * 5;
      if (i % 7 === 4 || outside) {
        const th = h * (outside ? 2.2 + ((i * 13) % 5) * 0.28 : 1.5);
        bush.add(mesh(GEO.cyl, toon(0x6a4a2c), outside ? 2.0 : 1.2, th * 0.5, outside ? 2.0 : 1.2, 0, th * 0.25, 0));
        bush.add(mesh(GEO.cone, mH3, h * (outside ? 1.25 : 0.7), th * 0.8, h * (outside ? 1.25 : 0.7), 0, th * 0.75, 0));
        if (outside) bush.add(mesh(GEO.sphere, mH2, h * 0.9, h * 0.6, h * 0.9, 0, th * 0.55, 0));
      }
      bush.position.set(x, 0, zH);
      bush.traverse(o => { if (o.isMesh) o.castShadow = true; });
      g.add(bush);
      x += 14 + Math.random() * 8;
      i++;
    }
    R3.scene.add(g);
  }

  function buildNearFence() {
    // low picket framing the near edge — grounds the board like BTD6 map
    // borders, kept short so row 3 never occludes
    const g = new T.Group();
    const woodTex = plankTex('#e4dcc6', '#b3a88c', '#f7f1e2', 5);
    const wood = toon(0xffffff, { cls: 'scenery', flags: { map: woodTex } });
    const wood2 = toon(0xd2c6aa, { cls: 'scenery' });
    const woodD = toon(0xb0a48a, { cls: 'scenery' });
    const zN = 1.5 * LANE_D3D + PX(52);
    const x0 = -COL_W3D * 5 - PX(30), x1 = COL_W3D * 5 + PX(90);
    let i = 0;
    for (let x = x0; x <= x1; x += PX(19), i++) {
      const hh = PX(20) * (0.97 + ((i * 41) % 7) * 0.009);
      const p = mesh(GEO.box, wood, PX(6), hh, PX(2.2), x, hh / 2 + PX(1.6), 0);
      p.rotation.z = (((i * 29) % 5) - 2) * 0.008;
      p.receiveShadow = true; g.add(p);
      const cap = mesh(GEO.coneHi, wood, PX(4.6), PX(4.4), PX(2.2), x, hh + PX(1.6) + PX(1.9), 0);
      cap.rotation.y = Math.PI / 2; g.add(cap);
    }
    for (let x = x0; x <= x1; x += PX(19) * 7) {
      g.add(mesh(GEO.box, woodD, PX(9), PX(26), PX(4), x, PX(13), -PX(1)));
      g.add(mesh(GEO.box, wood2, PX(11), PX(3), PX(5), x, PX(26), -PX(1)));
    }
    g.add(mesh(GEO.box, wood2, x1 - x0, PX(3.4), PX(2), (x0 + x1) / 2, PX(16), 0));
    g.add(mesh(GEO.box, wood2, x1 - x0, PX(3.4), PX(2), (x0 + x1) / 2, PX(6), 0));
    g.position.set(0, 0, zN);
    g.traverse(o => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; } });
    R3.scene.add(g);
  }

  function buildDressing() {
    // scatter props across the meadow voids — bushes, flowers, rocks
    const rng = (a, b) => a + Math.random() * (b - a);
    const mBush = [toon(0x2f6e30, { cls: 'scenery' }), toon(0x3a8038, { cls: 'scenery' }), toon(0x275c28, { cls: 'scenery' })];
    const mRock = toon(0x9a9c92, { cls: 'scenery' }), mRockD = toon(0x84867c, { cls: 'scenery' });
    const mFlow = [toon(0xe86a8a, { cls: 'scenery' }), toon(0xf0c040, { cls: 'scenery' }), toon(0xffffff, { cls: 'scenery' }), toon(0xd66ae8, { cls: 'scenery' })];
    const mStem = toon(0x3a7d38, { cls: 'scenery' });
    function bush(x, z, s) {
      const g = new T.Group();
      for (let b = 0; b < 3; b++) {
        const r = rng(6, 10) * s;
        g.add(mesh(GEO.sphere, mBush[b % 3], r, r * 0.8, r, rng(-5, 5) * s, r * 0.55, rng(-4, 4) * s));
      }
      g.position.set(x, 0, z);
      g.traverse(o => { if (o.isMesh) o.castShadow = true; });
      R3.scene.add(g);
    }
    /* GRASS SCATTER. The critic's top environment note was "no ground scatter" —
       a painted lawn is a plane no matter how good its texture is. These tufts
       are cheap crossed cones and they stay OFF the play columns (|x| > 50) and
       outside the lane footprint, so they can never occlude a zombie. */
    function tuft(x, z, s) {
      const g2 = new T.Group();
      /* Lighter and shorter than the bushes: 6-13px dark cones read as tiny fir
         trees on the meadow, not as turf. These sit at the lawn's own value. */
      const blades = [toon(0x62b247, { cls: 'scenery' }), toon(0x71c252, { cls: 'scenery' }), toon(0x559b3f, { cls: 'scenery' })];
      for (let b = 0; b < 3; b++) {
        const a = Math.random() * Math.PI * 2;
        const blade = mesh(GEO.coneHi, blades[b], rng(0.9, 1.5) * s, rng(3.5, 7) * s, rng(0.9, 1.5) * s,
          rng(-2, 2) * s, rng(1.8, 3.6) * s, rng(-2, 2) * s);
        blade.rotation.z = rng(-0.5, 0.5); blade.rotation.x = Math.sin(a) * 0.35;
        g2.add(blade);
      }
      g2.position.set(x, 0, z);
      R3.scene.add(g2);
    }
    for (let i = 0; i < 80; i++) {
      const side = Math.random() < 0.5 ? -1 : 1;
      tuft(side * rng(52, 235), rng(-100, 96), rng(0.8, 1.5));
    }
    // and a light dusting right along the board's own soil border
    for (let i = 0; i < 30; i++) {
      const alongX = Math.random() < 0.5;
      const x = alongX ? rng(-62, 126) : (Math.random() < 0.5 ? -1 : 1) * rng(48, 60);
      const z = alongX ? (Math.random() < 0.5 ? rng(-62, -52) : rng(52, 62)) : rng(-60, 62);
      tuft(x, z, rng(0.7, 1.3));
    }
    // pebbles for ground interest
    for (let i = 0; i < 26; i++) {
      const p = new T.Group();
      p.add(mesh(GEO.iron, Math.random() < 0.5 ? mRock : mRockD, rng(1.2, 3.4), rng(0.8, 1.8), rng(1.2, 3.0), 0, 0.6, 0));
      p.position.set((Math.random() < 0.5 ? -1 : 1) * rng(52, 220), 0, rng(-100, 96));
      p.rotation.y = Math.random() * 3;
      p.traverse(o => { if (o.isMesh) o.castShadow = true; });
      R3.scene.add(p);
    }
    function flower(x, z) {
      const g = new T.Group();
      g.add(mesh(GEO.cyl, mStem, 0.35, 5, 0.35, 0, 2.5, 0));
      const c = mFlow[Math.floor(rng(0, 4))];
      for (let p = 0; p < 4; p++) {
        const a = p * Math.PI / 2;
        g.add(mesh(GEO.sphere, c, 1.6, 0.8, 1.6, Math.cos(a) * 1.7, 5.4, Math.sin(a) * 1.7));
      }
      g.add(mesh(GEO.sphere, toon(0xf0c040), 1.1, 1.1, 1.1, 0, 5.4, 0));
      g.position.set(x, 0, z);
      R3.scene.add(g);
    }
    function rock(x, z, s) {
      const g = new T.Group();
      g.add(mesh(GEO.sphere, mRock, 5 * s, 3.6 * s, 4.2 * s, 0, 1.8 * s, 0));
      g.add(mesh(GEO.sphere, mRockD, 2.6 * s, 1.8 * s, 2.2 * s, 3 * s, 1 * s, 1 * s));
      g.position.set(x, 0, z);
      g.traverse(o => { if (o.isMesh) o.castShadow = true; });
      R3.scene.add(g);
    }
    // right void (between graveyard and windmill)
    for (let i = 0; i < 7; i++) bush(rng(72, 130), rng(-70, 60), rng(0.9, 1.5));
    for (let i = 0; i < 5; i++) rock(rng(70, 140), rng(-80, 60), rng(0.8, 1.6));
    for (let i = 0; i < 10; i++) flower(rng(60, 150), rng(-80, 70));
    // left void (behind/left of cottage)
    for (let i = 0; i < 5; i++) bush(rng(-150, -85), rng(-60, 60), rng(0.9, 1.4));
    for (let i = 0; i < 8; i++) flower(rng(-160, -90), rng(-70, 70));
    // near-side flowers (below the board, sparse so gameplay reads)
    for (let i = 0; i < 8; i++) flower(rng(-80, 120), rng(75, 105));
    for (let i = 0; i < 3; i++) bush(rng(-60, 100), rng(80, 100), rng(0.7, 1.0));
  }

  function buildHills() {
    // silhouette hills on alpha planes, two depths — LOW ridges that top out
    // inside the ≈85px sky band (tops ≈ 8/4 wu above the horizon line), so
    // sunset glow stays visible above and between them
    function hill(color, z, hgt, seed, rim) {
      const tex = canvasTex(1024, 256, (c, w, h) => {
        c.clearRect(0, 0, w, h);
        // ridge points kept so the silhouette can be lit along its top edge
        const pts = [];
        for (let x = 0; x <= w; x += 16) {
          const y = h - (h * 0.35 + h * 0.3 * Math.abs(Math.sin(x * 0.006 * seed + 1.3)) + h * 0.22 * Math.sin(x * 0.0023 * seed));
          pts.push([x, y]);
        }
        c.fillStyle = color;
        c.beginPath(); c.moveTo(0, h);
        for (const [px, py] of pts) c.lineTo(px, py);
        c.lineTo(w, h); c.closePath(); c.fill();
        // sun-facing rim: the peaks catch the light that spills over them,
        // brightest directly beneath the sun (u 0.534) and falling off
        if (rim) {
          const rg = c.createLinearGradient(w * SUN_U_HILL - 340, 0, w * SUN_U_HILL + 340, 0);
          rg.addColorStop(0, 'rgba(255,196,120,0)');
          rg.addColorStop(0.42, 'rgba(255,214,146,0.30)');
          rg.addColorStop(0.5, 'rgba(255,232,176,0.85)');
          rg.addColorStop(0.58, 'rgba(255,214,146,0.30)');
          rg.addColorStop(1, 'rgba(255,196,120,0)');
          c.strokeStyle = rg; c.lineWidth = 2.6; c.lineJoin = 'round';
          c.beginPath();
          c.moveTo(pts[0][0], pts[0][1]);
          for (const [px, py] of pts) c.lineTo(px, py);
          c.stroke();
        }
      });
      const m = new T.Mesh(new T.PlaneGeometry(620, hgt),
        new T.MeshBasicMaterial({ map: tex, transparent: true, fog: false }));
      m.position.set(0, hgt / 2 - 6, z);
      R3.scene.add(m);
    }
    hill('#9ecf8e', -128, 9, 1.7, true);   // tops peek ~3 wu above the horizon
    hill('#7cbb6c', -122, 7, 2.6, false);
  }

  function buildClouds() {
    const tex = canvasTex(256, 128, (c, w, h) => {
      c.clearRect(0, 0, w, h);
      for (let i = 0; i < 14; i++) {
        const x = w / 2 + (Math.random() - 0.5) * w * 0.7;
        const y = h * 0.6 + (Math.random() - 0.5) * h * 0.35;
        const r = 18 + Math.random() * 30;
        const g = c.createRadialGradient(x, y, 0, x, y, r);
        g.addColorStop(0, 'rgba(255,255,255,0.95)');
        g.addColorStop(1, 'rgba(255,255,255,0)');
        c.fillStyle = g; c.beginPath(); c.arc(x, y, r, 0, Math.PI * 2); c.fill();
      }
    });
    for (let i = 0; i < 7; i++) {
      const sm = new T.SpriteMaterial({ map: tex, transparent: true, opacity: 0.85, fog: true });
      const s = new T.Sprite(sm);
      // small world-sized puffs drifting INSIDE the sky band (y 2..9 wu at
      // z ≈ −129 — the visible horizon strip)
      const sc = 16 + Math.random() * 20;
      s.scale.set(sc, sc * 0.45, 1);
      s.position.set((Math.random() - 0.5) * 420, 2 + Math.random() * 7, -125 - Math.random() * 8);
      s.userData.speed = 1.2 + Math.random() * 1.6;
      R3.scene.add(s); R3.clouds.push(s);
    }
  }

  function buildWindmill() {
    /* Stands ON the horizon. The meadow's far edge is at z ≈ −111 and lands
       at the bottom of the visible sky band; at that depth the whole band is
       only ~100px of screen, so the mill is sized to ~13 wu — any taller and
       it runs off the top of the frame. It used to sit at z −17, in the
       middle of the field, where it read as a garden ornament. */
    const g = new T.Group();
    const stone = toon(0xcfc2a4), stoneD = toon(0xa8997c);
    // tapered tower
    g.add(mesh(GEO.cyl, stone, PX(15), PX(74), PX(15), 0, PX(37), 0));
    g.add(mesh(GEO.cyl, stoneD, PX(16.6), PX(5), PX(16.6), 0, PX(2.6), 0));    // base course
    g.add(mesh(GEO.cyl, stoneD, PX(13.4), PX(4), PX(13.4), 0, PX(71), 0));     // gallery ring
    g.add(mesh(GEO.cyl, stoneD, PX(9), PX(3), PX(9), 0, PX(58), 0));           // hoist band
    // cap
    g.add(mesh(GEO.cone, toon(0x9e4a34), PX(17.5), PX(20), PX(17.5), 0, PX(82), 0));
    // door + window so it reads as a building, not a pole
    g.add(mesh(GEO.box, toon(0x6a4526), PX(8), PX(14), PX(2), -PX(14), PX(8), PX(0)));
    g.add(mesh(GEO.box, toon(0x2a2a22), PX(1.6), PX(7), PX(1.4), -PX(14.6), PX(34), 0));
    // sails — offset in +z so they clear the tower; long arms, a windmill
    // is mostly sail
    const hub = new T.Group(); hub.position.set(0, PX(78), PX(14));
    for (let i = 0; i < 4; i++) {
      const arm = new T.Group(); arm.rotation.z = i * Math.PI / 2;
      arm.add(mesh(GEO.box, toon(0xf0e8d4), PX(5.0), PX(54), PX(1.7), 0, PX(31), 0));
      arm.add(mesh(GEO.box, toon(0x8a7a5c), PX(1.9), PX(54), PX(2.6), PX(3.2), PX(31), 0));
      arm.add(mesh(GEO.box, toon(0x8a7a5c), PX(15), PX(1.7), PX(2.6), 0, PX(24), 0));
      hub.add(arm);
    }
    g.add(hub);
    g.position.set(COL_W3D * 5 + PX(110), 0, -104);
    g.traverse(o => { if (o.isMesh) o.castShadow = true; });
    R3.scene.add(g);
    R3.windmill = hub;
  }

  /* ================= BLOB SHADOWS ================= */
  // Genre look (BTD6): every actor gets a dark ground-contact blob that
  // reads at gameplay scale regardless of sun angle. Pooled per actor.
  function makeBlob(radius) {
    const m = new T.Mesh(GEO.blobGeo, R3.blobMat);
    m.scale.setScalar(radius);
    m.rotation.x = -Math.PI / 2;
    m.renderOrder = 2;
    R3.scene.add(m);
    return m;
  }

  /* ================= MODELS ================= */
  function melonMaterial() {
    const tex = canvasTex(128, 128, (c, w, h) => {
      c.fillStyle = '#4a9c30'; c.fillRect(0, 0, w, h);
      c.strokeStyle = '#144f1c'; c.lineWidth = 13;
      for (let i = 0; i < 5; i++) {
        c.beginPath();
        c.moveTo((i + 0.5) * w / 5 - 8, 0);
        c.bezierCurveTo((i + 0.5) * w / 5 + 12, h * 0.33, (i + 0.5) * w / 5 - 12, h * 0.66, (i + 0.5) * w / 5 + 8, h);
        c.stroke();
      }
      c.fillStyle = 'rgba(30,80,20,0.12)'; c.fillRect(0, 0, w, h);
    });
    return new T.MeshToonMaterial({ map: tex, gradientMap: GRAD });
  }

  /* ============================================================
     ZOMBIE 3D RIG
     Mirrors zombie_art2d.js: same roster row drives colours,
     proportions, props and gait, so a zombie looks like the same
     character in both render paths.
     Local space: feet at y=0, faces -x. All sizes in sprite px
     through PX().
     ============================================================ */
  const HEX = c => '#' + String(c).replace('#', '');

  /* Exposure compensation.
     The scene is lit dusk-bright (hemi 0.42 + warm sun 1.05 ≈ 1.47x, with
     an orange cast) and rendered with sRGB output. Materials authored at
     their literal artwork value come out bleached and desaturated, which
     is exactly what killed the old cast. Zombie materials are therefore
     authored DOWN: darker, more saturated, so what lands on screen
     matches the 2D palette instead of a washed-out cousin of it. */
  /* Exposure compensation now only fine-tunes: with colour management on,
     E = identity renders the authored palette 1:1. Anything above 1 would
     re-introduce the blow-out the old build was compensating for. */
  const EXPO = { l: 1.0, s: 1.0, h: 0.0 };
  /* expose() is the ONE place the authored palette is bent to survive the
     scene's lighting, so the calibration probe needs to re-run it with a
     different lightness stop — hence the override argument + R3 hook. */
  function expose(col, lOverride) {
    const EXPO_L = lOverride === undefined ? EXPO.l : lOverride;
    const c = new T.Color(col);
    const hsl = { h: 0, s: 0, l: 0 };
    c.getHSL(hsl);
    /* Only push COLOUR. Near-neutral materials — eye whites, teeth, metal —
       must survive untouched, otherwise the sun's warm cast turns sclera
       yellow and steel into brass. The weight ramps in over s 0.22..0.50. */
    const w = Math.max(0, Math.min(1, (hsl.s - 0.22) / 0.28));
    const h = (hsl.h + EXPO.h * w + 1) % 1;
    const s = Math.min(1, hsl.s * (1 + (EXPO.s - 1) * w));
    const l = Math.max(0, hsl.l * (1 - (1 - EXPO_L) * w));
    c.setHSL(h, s, l);
    return c.getHex();
  }
  R3.expose = expose;
  R3.exposeHex = (col, lOverride) => '#' + new T.Color(expose(col, lOverride)).getHexString();
  R3.EXPO = EXPO;

  /* prop builders, keyed by the same ids the 2D painter uses.
     Upgraded to authentic Plants vs. Zombies 1 likenesses: red-paint-dripping
     bucket, square-base traffic cone, crimson #99 football helmet with tubular
     facemask, glowing headlamp hard hat, V-folded Daily Zombie newspaper,
     horizontal fiberglass vaulting pole, and waving pink-brain flag! */
  const ZPROP3D = {
    /* head-local (origin = neck top; cranium centred at +PX(15), crown at PX(31)) */
    cone(g, M_) {
      const c = M_('#f0721e'), cD = M_('#b84a0c'), band = M_('#f7f5ee');
      const b = new T.Group(); b.rotation.z = -0.10; b.rotation.x = 0.08;
      // Classic PvZ square rubber traffic-cone base + tall safety-orange cone with 2 white stripes
      b.add(mesh(GEO.box, cD, PX(33), PX(4.5), PX(33), 0, PX(22.5), 0));
      b.add(mesh(GEO.coneHi, c, PX(14.5), PX(44), PX(14.5), 0, PX(45), 0));
      b.add(mesh(GEO.cylHi, band, PX(11.6), PX(4.4), PX(11.6), 0, PX(31), 0));
      b.add(mesh(GEO.cylHi, band, PX(8.4), PX(3.6), PX(8.4), 0, PX(41), 0));
      g.add(b); return b;
    },
    bucket(g, M_, MK_) {
      const MK = MK_ || M_;
      // Iconic PvZ Buckethead: galvanized steel bucket with DRIPPING RED PAINT splashes!
      const bTex = canvasTex(256, 128, (c, w, h) => {
        const gr = c.createLinearGradient(0, 0, w, 0);
        gr.addColorStop(0, '#9aa5b0'); gr.addColorStop(0.35, '#cfd8e0');
        gr.addColorStop(0.7, '#adb7c2'); gr.addColorStop(1, '#9aa5b0');
        c.fillStyle = gr; c.fillRect(0, 0, w, h);
        // Subtle horizontal bucket rib lines
        c.fillStyle = 'rgba(70,80,90,0.28)';
        c.fillRect(0, h * 0.16, w, 4); c.fillRect(0, h * 0.80, w, 4);
        // Thick crimson-red paint coat on top rim with organic PvZ drips down the sides!
        c.fillStyle = '#c82422';
        c.fillRect(0, 0, w, h * 0.28);
        const drips = [
          [0.08, 0.72, 16], [0.19, 0.50, 12], [0.30, 0.86, 18], [0.43, 0.58, 14],
          [0.54, 0.78, 17], [0.67, 0.48, 12], [0.78, 0.82, 16], [0.90, 0.60, 13],
        ];
        for (const [u, len, rw] of drips) {
          c.beginPath();
          c.roundRect ? c.roundRect(u * w - rw / 2, h * 0.18, rw, len * h * 0.76, rw / 2)
            : c.fillRect(u * w - rw / 2, h * 0.18, rw, len * h * 0.76);
          c.fill();
        }
        // Bright highlight glints on wet red paint drips
        c.fillStyle = 'rgba(255,165,150,0.45)';
        for (const [u, len] of drips) {
          c.beginPath(); c.arc(u * w - 2, h * (0.18 + len * 0.62), 3, 0, TAU_); c.fill();
        }
      });
      const mPainted = new T.MeshToonMaterial({ map: bTex, color: 0xffffff, gradientMap: GRAD_M });
      rim(mPainted, 0xdff0ff, 2.0, 0.28);
      const mD = MK('#7c858e'), mH = MK('#d4dce4'), mRed = M_('#c82422');
      const b = new T.Group(); b.rotation.z = 0.08; b.rotation.x = -0.05;
      // Slightly tapered inverted bucket (narrower at top bottom-of-bucket, wider at open rim)
      const bodyGeo = new T.CylinderGeometry(PX(16.0), PX(20.2), PX(38), 22);
      const bodyM = new T.Mesh(bodyGeo, mPainted);
      bodyM.position.set(0, PX(41), 0); bodyM.castShadow = true; b.add(bodyM);
      b.add(mesh(GEO.cylHi, mRed, PX(16.2), PX(3.5), PX(16.2), 0, PX(60), 0));      // red-painted top base
      const lip = mesh(GEO.torusHi, mH, PX(20.2), PX(20.2), PX(4.5), 0, PX(22.5), 0); // rolled open rim
      lip.rotation.x = Math.PI / 2; b.add(lip);
      // Iconic bent wire bail handle hanging forward over his face/jaw!
      const bail = new T.Mesh(new T.TorusGeometry(PX(19.5), PX(1.3), 8, 22, Math.PI), mD);
      bail.position.set(-PX(1), PX(30), 0);
      bail.rotation.y = Math.PI / 2;
      bail.rotation.x = 2.35;
      b.add(bail);
      const d1 = mesh(GEO.sphereLo, mD, PX(6), PX(3.8), PX(6), -PX(17), PX(40), 0);
      const d2 = mesh(GEO.sphereLo, mD, PX(4.6), PX(3.2), PX(4.6), PX(15), PX(52), 0);
      const d3 = mesh(GEO.sphereLo, mD, PX(5.2), PX(3.4), PX(5.2), 0, PX(34), PX(18));
      b.add(d1); b.add(d2); b.add(d3);
      b.userData.dents = [d1, d2, d3];
      b.userData.tint = mPainted;
      g.add(b); return b;
    },
    helmet(g, M_, MK_) {
      // Iconic PvZ Football Zombie crimson shell + white center stripe + metallic grey facemask cage!
      const MK = MK_ || M_;
      const c = M_('#cc2420'), cD = M_('#861210'), stripe = M_('#f6f5ef'), met = MK('#9aa4ae');
      const b = new T.Group();
      const dome = new T.Mesh(new T.SphereGeometry(1, 24, 16, 0, TAU_, 0, Math.PI * 0.62), c);
      dome.scale.set(PX(21.5), PX(21.5), PX(21.5)); dome.position.set(PX(1), PX(15), 0);
      dome.castShadow = true; b.add(dome);
      // Bold curved white racing stripe front-to-back across crown
      const stGeo = new T.TorusGeometry(PX(21.4), PX(2.4), 8, 22, Math.PI * 0.92);
      const st = new T.Mesh(stGeo, stripe);
      st.position.set(PX(1), PX(15), 0);
      st.rotation.z = 0.14;
      b.add(st);
      // Side ear-flap shells & jaw guards
      for (const s of [-1, 1]) {
        b.add(mesh(GEO.sphere, c, PX(10), PX(11), PX(5.5), -PX(1), PX(6), s * PX(19)));
        b.add(mesh(GEO.sphereLo, cD, PX(3.2), PX(3.2), PX(2), PX(1), PX(6), s * PX(23))); // ear hole
      }
      // 3D tubular metallic grey football facemask cage wrapping across the FRONT (-X) of his jaw!
      for (const fy of [PX(4.5), -PX(2.0), -PX(8.0)]) {
        const bar = new T.Mesh(new T.TorusGeometry(PX(15.5), PX(1.55), 8, 20, Math.PI * 0.90), met);
        bar.position.set(-PX(7.5), fy, 0);
        bar.rotation.order = 'YXZ';
        bar.rotation.x = Math.PI / 2;
        bar.rotation.y = Math.PI * 0.55;  // sweeps right across -X (front of face!)
        b.add(bar);
      }
      for (const s of [-1, 1]) {
        b.add(mesh(GEO.cylHi, met, PX(1.55), PX(16), PX(1.55), -PX(21.8), -PX(1.8), s * PX(6.8)));
      }
      b.add(mesh(GEO.cylHi, met, PX(1.45), PX(14.5), PX(1.45), -PX(23.0), -PX(1.8), 0));
      g.add(b); return b;
    },
    hardhat(g, M_) {
      // Iconic PvZ Digger Zombie bright yellow ribbed miner's helmet + glowing headlamp!
      const c = M_('#f4c424'), cD = M_('#b8890e'), housing = M_('#383c44');
      const bulb = flat('#fffbe0');
      const b = new T.Group(); b.rotation.z = 0.04;
      b.add(mesh(GEO.hemi, c, PX(19.5), PX(20), PX(19.5), PX(1), PX(16), 0));
      // Rolled full brim + front visor
      const brim = mesh(GEO.torusHi, cD, PX(19.8), PX(19.8), PX(4.0), PX(1), PX(16.5), 0);
      brim.rotation.x = Math.PI / 2; b.add(brim);
      b.add(mesh(GEO.box, c, PX(14), PX(3.2), PX(32), -PX(11), PX(17), 0));
      // Molded center & side crown ribs
      for (const rz of [-PX(6.5), 0, PX(6.5)]) {
        const rib = new T.Mesh(new T.TorusGeometry(PX(19.2), PX(1.6), 6, 16, Math.PI * 0.82), cD);
        rib.position.set(PX(1), PX(16.5), rz); rib.rotation.z = 0.28; b.add(rib);
      }
      // Miner's headlamp: dark metallic housing + glowing unlit white-yellow lens!
      const lampH = mesh(GEO.cylHi, housing, PX(6.2), PX(7.5), PX(6.2), -PX(16.5), PX(24.5), 0);
      lampH.rotation.z = Math.PI / 2; b.add(lampH);
      const lens = mesh(GEO.cylHi, bulb, PX(5.0), PX(2.0), PX(5.0), -PX(20.2), PX(24.5), 0);
      lens.rotation.z = Math.PI / 2; b.add(lens);
      g.add(b); return b;
    },
    headband(g, M_) {
      // Iconic PvZ Pole Vaulter red-and-white striped 80s sweatband + fluttering knot tails!
      const c = M_('#d82420'), w = M_('#f8f7f0'), cD = M_('#8f1512');
      const b = new T.Group();
      const band = mesh(GEO.torusHi, c, PX(18.6), PX(18.6), PX(7.2), PX(0.5), PX(19.0), 0);
      band.rotation.x = Math.PI / 2; b.add(band);
      const stripe = mesh(GEO.torusHi, w, PX(19.1), PX(19.1), PX(2.5), PX(0.5), PX(19.0), 0);
      stripe.rotation.x = Math.PI / 2; b.add(stripe);
      for (const s of [-1, 1]) {
        const tail = mesh(GEO.box, cD, PX(14), PX(3.6), PX(2.8), PX(22), PX(17.0), s * PX(4.5));
        tail.rotation.y = s * 0.35; tail.rotation.z = -0.35; b.add(tail);
      }
      g.add(b); return b;
    },
    /* torso-local */
    tie(g, M_, y) {
      // Iconic PvZ Browncoat bright crimson red necktie!
      const c = M_('#d42420'), cD = M_('#8c1412');
      const b = new T.Group(); b.position.set(-PX(13.2), y, 0);
      b.add(mesh(GEO.box, cD, PX(3.4), PX(5.4), PX(6.0), 0, 0, 0));                   // Windsor knot
      b.add(mesh(GEO.box, c, PX(2.8), PX(20), PX(5.6), -PX(0.8), -PX(12.0), 0));      // crimson blade
      const tip = mesh(GEO.cone, c, PX(3.8), PX(6.8), PX(3.8), -PX(0.8), -PX(24.5), 0);
      tip.rotation.x = Math.PI; tip.scale.set(0.45, 1, 1); b.add(tip);
      g.add(b); return b;
    },
    pads(g, M_, shoY) {
      // Massive Football Zombie crimson-and-white contoured shoulder pads!
      const pad = M_('#f4f2ea'), red = M_('#cc2a24');
      const b = new T.Group();
      for (const s of [-1, 1]) {
        b.add(mesh(GEO.sphere, red, PX(17), PX(10), PX(16), -PX(1), shoY + PX(4), s * PX(19)));
        b.add(mesh(GEO.box, pad, PX(16), PX(3.2), PX(16), -PX(1), shoY + PX(11.5), s * PX(18.5)));
        b.add(mesh(GEO.sphere, pad, PX(13), PX(6), PX(13), -PX(2), shoY + PX(2), s * PX(22)));
      }
      g.add(b); return b;
    },
    /* held in the world, anchored on the body */
    screen(g, M_, MK_) {
      const MK = MK_ || M_;
      const frame = M_('#ece6d6'), frameD = M_('#c9c2ad'), kick = M_('#e2b638'),
            brass = MK('#e8bf42'), latch = M_('#4a4741');
      const b = new T.Group(); b.position.set(-PX(38), PX(54), 0); b.rotation.y = 0.28; b.rotation.z = 0.04;
      for (const s of [-1, 1]) b.add(mesh(GEO.box, frame, PX(5), PX(112), PX(9), 0, 0, s * PX(24)));
      b.add(mesh(GEO.box, frameD, PX(5), PX(9), PX(57), 0, PX(52), 0));
      b.add(mesh(GEO.box, frameD, PX(5), PX(7), PX(54), 0, PX(4), 0));    // classic mid mullion bar
      b.add(mesh(GEO.box, frameD, PX(5), PX(9), PX(57), 0, -PX(52), 0));
      b.add(mesh(GEO.box, kick, PX(3.2), PX(18), PX(40), 0, -PX(38), 0));
      const meshTex = canvasTex(128, 128, (c, w, h) => {
        c.clearRect(0, 0, w, h);
        c.fillStyle = 'rgba(38,46,42,0.58)'; c.fillRect(0, 0, w, h);
        c.strokeStyle = 'rgba(205,218,210,0.95)'; c.lineWidth = 1.5;
        for (let i = -h; i < w + h; i += 4) {
          c.beginPath(); c.moveTo(i, 0); c.lineTo(i + h, h); c.stroke();
          c.beginPath(); c.moveTo(i + h, 0); c.lineTo(i, h); c.stroke();
        }
      });
      meshTex.wrapS = meshTex.wrapT = T.RepeatWrapping; meshTex.repeat.set(9, 14);
      const screenMesh = new T.Mesh(GEO.box,
        new T.MeshBasicMaterial({ map: meshTex, transparent: true, alphaTest: 0.03, side: T.DoubleSide, depthWrite: false }));
      screenMesh.scale.set(PX(2), PX(86), PX(39));
      screenMesh.position.set(0, PX(8), 0);
      screenMesh.userData.noShadow = true;
      b.add(screenMesh);
      b.add(mesh(GEO.sphere, brass, PX(4.2), PX(4.2), PX(4.2), -PX(4), -PX(28), PX(20)));
      b.add(mesh(GEO.box, latch, PX(3), PX(10), PX(3), -PX(4), PX(2), -PX(21)));
      return b;
    },
    paper(g, M_) {
      // Iconic PvZ open V-folded two-page newspaper with real masthead & columns!
      const pTex = canvasTex(256, 192, (c, w, h) => {
        c.fillStyle = '#ece6d4'; c.fillRect(0, 0, w, h);
        c.strokeStyle = '#9e9784'; c.lineWidth = 4; c.strokeRect(4, 4, w - 8, h - 8);
        c.fillStyle = '#2a2622';
        c.font = '900 22px Georgia, serif'; c.textAlign = 'center';
        c.fillText('THE DAILY ZOMBIE', w * 0.5, 30);
        c.fillRect(14, 38, w - 28, 3);
        // Cartoon photo box + text columns
        c.fillStyle = '#687464'; c.fillRect(18, 48, 92, 66);
        c.fillStyle = '#3a3530';
        for (let r = 0; r < 6; r++) c.fillRect(122, 52 + r * 11, 114, 5);
        for (let r = 0; r < 5; r++) {
          c.fillRect(18, 126 + r * 11, 96, 5);
          c.fillRect(126, 126 + r * 11, 110, 5);
        }
      });
      const mPaper = new T.MeshToonMaterial({ map: pTex, gradientMap: GRAD_Z, side: T.DoubleSide });
      const b = new T.Group(); b.position.set(-PX(36), PX(74), 0); b.rotation.y = 0.25;
      // Left and right folded pages in a crisp open reading V!
      for (const s of [-1, 1]) {
        const page = new T.Mesh(new T.BoxGeometry(PX(2.2), PX(46), PX(28)), mPaper);
        page.position.set(-PX(3.5), 0, s * PX(13.5));
        page.rotation.y = s * -0.26;
        page.castShadow = true;
        b.add(page);
      }
      return b;
    },
    pole(g, M_, MK_) {
      // Iconic PvZ Pole Vaulting Zombie: long fiberglass pole held HORIZONTALLY ready to plant!
      const MK = MK_ || M_;
      const p = MK('#d8dee4'), red = M_('#cc2622'), grip = M_('#2a2a2e');
      const b = new T.Group(); b.position.set(-PX(16), PX(68), PX(14));
      b.rotation.z = 1.46;   // nearly horizontal, angled slightly down forward!
      b.add(mesh(GEO.cylHi, p, PX(3.4), PX(138), PX(3.4), 0, 0, 0));
      b.add(mesh(GEO.cylHi, grip, PX(3.9), PX(24), PX(3.9), 0, -PX(10), 0));          // hand grip
      b.add(mesh(GEO.cylHi, red, PX(4.0), PX(7), PX(4.0), 0, PX(42), 0));
      b.add(mesh(GEO.cylHi, red, PX(4.0), PX(7), PX(4.0), 0, PX(24), 0));
      b.add(mesh(GEO.sphere, grip, PX(4.2), PX(4.2), PX(4.2), 0, PX(69), 0));         // rubber tip
      return b;
    },
    pick(g, M_, MK_) {
      // Authentic curved double-pointed miner's steel pickaxe!
      const MK = MK_ || M_;
      const w = M_('#9a6832'), m = MK('#8c96a0');
      const b = new T.Group(); b.position.set(-PX(26), PX(74), PX(22)); b.rotation.z = -0.32; b.rotation.y = 0.22;
      b.add(mesh(GEO.cylHi, w, PX(3.2), PX(68), PX(3.2), 0, 0, 0));
      b.add(mesh(GEO.box, m, PX(7), PX(7), PX(14), 0, PX(34), 0));                    // collar
      for (const s of [-1, 1]) {
        const blade = mesh(GEO.coneHi, m, PX(4.2), PX(24), PX(3.2), 0, PX(31), s * PX(16));
        blade.rotation.x = s * (Math.PI * 0.5 + 0.24);
        b.add(blade);
      }
      return b;
    },
    flag(g, M_, MK_) {
      // Iconic PvZ Flag Zombie: tattered crimson pennant with PINK BRAIN emblem waving in the breeze!
      const MK = MK_ || M_;
      const p = M_('#8a6234'), capM = MK('#d8b048');
      const fTex = canvasTex(256, 160, (c, w, h) => {
        c.clearRect(0, 0, w, h);
        // Tattered crimson pennant banner
        c.fillStyle = '#c82420';
        c.beginPath();
        c.moveTo(0, 8); c.lineTo(w - 8, 12);
        c.lineTo(w - 36, h * 0.34); c.lineTo(w - 6, h * 0.54);
        c.lineTo(w - 30, h * 0.78); c.lineTo(w - 10, h - 10);
        c.lineTo(0, h - 6); c.closePath();
        c.fill();
        c.strokeStyle = '#7c1210'; c.lineWidth = 6; c.stroke();
        // Iconic PvZ PINK BRAIN emblem in the center of the flag!
        const cx = w * 0.44, cy = h * 0.50;
        c.fillStyle = '#f49cb2'; c.strokeStyle = '#8e384e'; c.lineWidth = 5;
        c.beginPath(); c.ellipse(cx - 12, cy, 24, 28, -0.15, 0, TAU_); c.fill(); c.stroke();
        c.beginPath(); c.ellipse(cx + 14, cy, 24, 28, 0.15, 0, TAU_); c.fill(); c.stroke();
        // Brain squiggle folds
        c.strokeStyle = '#b44f68'; c.lineWidth = 3.5;
        for (const ox of [-14, 14]) {
          c.beginPath(); c.arc(cx + ox, cy - 8, 9, 0.2, Math.PI * 1.4); c.stroke();
          c.beginPath(); c.arc(cx + ox, cy + 9, 8, Math.PI, Math.PI * 2.1); c.stroke();
        }
      });
      const mFlag = new T.MeshBasicMaterial({ map: fTex, transparent: true, alphaTest: 0.1, side: T.DoubleSide });
      const b = new T.Group(); b.position.set(-PX(24), PX(114), PX(15));
      b.rotation.z = -0.18; b.rotation.y = 0.65;
      b.add(mesh(GEO.cylHi, p, PX(3.0), PX(108), PX(3.0), 0, 0, 0));
      b.add(mesh(GEO.sphere, capM, PX(4.4), PX(4.4), PX(4.4), 0, PX(55), 0));
      const cloth = new T.Group(); cloth.position.set(0, PX(34), 0);
      const plane = new T.Mesh(new T.PlaneGeometry(PX(56), PX(38)), mFlag);
      plane.position.set(0, 0, -PX(28));
      plane.rotation.y = Math.PI / 2;
      plane.userData.noShadow = true;
      cloth.add(plane);
      b.add(cloth);
      b.userData.cloth = cloth;
      return b;
    },
  };
  const HEAD_PROP_IDS = { cone: 1, bucket: 1, helmet: 1, hardhat: 1, headband: 1 };

  /* ================= THE BOSS (3D) =================
     The Don, modelled against the SAME rig contract as every other corpse —
     group / torso / head / legL / legR / armL / armR / mats / hipY / spec —
     so poseZombie() animates him with no special cases. Two extra handles
     come back: `rug` and `cap`, which poseZombie toggles straight from the
     live phase flags.

     SIZE IS DERIVED, NOT TYPED. The body is authored at rig scale and then
     normalised so its total height equals its OWN HIT BOX —
     (FIG_PX.crown + headwear) × roster scale. That one rule keeps the mesh
     and the projectile test in agreement however the roster is retuned, which
     is exactly the bug class that used to let shots sail through hats.
     It also makes him 2.3× a 3D zombie: the frame can hold him in rows 2-3,
     which is the only place he ever spawns. */
  /* ---------------- the boss's FACE & SKIN TEXTURE ----------------
     Ultra-smooth airbrushed matte-satin collectible vinyl skin texture mapped
     onto the sculpted Tonie head (u=0.5 faces -x straight forward, u=0.25 is
     his right -z, u=0.75 is his left +z). Matches ref_don.jpg: luminous warm
     golden-peach-apricot vinyl, soft sculptural cheek/forehead/nose highlights,
     hairline cast shadow, and ultra-soft feathered warm terracotta recesses
     (ZERO harsh drawn brown lines!). */
  function drawBossFace(c, w, h, blink) {
    const X = v => v * w, Y = v => v * h;
    c.clearRect(0, 0, w, h);
    c.lineJoin = 'round'; c.lineCap = 'round';

    // 1. Rich, warm studio peach-apricot vinyl base (exact ref_don.jpg palette!)
    const baseGrad = c.createLinearGradient(0, 0, 0, h);
    baseGrad.addColorStop(0.00, '#f4b57c');
    baseGrad.addColorStop(0.32, '#f1ab6d');
    baseGrad.addColorStop(0.64, '#ec9f60');
    baseGrad.addColorStop(0.88, '#e39152');
    baseGrad.addColorStop(1.00, '#d88246');
    c.fillStyle = baseGrad;
    c.fillRect(0, 0, w, h);

    // Faint blonde side-fringe (visible only when rug is ripped off in Phase 3)
    c.strokeStyle = 'rgba(246,208,96,0.30)';
    c.lineWidth = 2.0;
    for (let i = 0; i < 34; i++) {
      const t = i / 33;
      const fx = t < 0.5 ? (t * 0.38) : (0.81 + (t - 0.5) * 0.38);
      const fy = 0.43 + Math.sin(i * 1.7) * 0.02;
      c.beginPath(); c.moveTo(X(fx), Y(fy)); c.lineTo(X(fx), Y(fy + 0.11)); c.stroke();
    }

    // Smooth radial airbrush helper (ZERO hard box seams!)
    const addGlow = (cx, cy, rx, ry, col, a) => {
      const r = Math.max(rx, ry);
      const g = c.createRadialGradient(X(cx), Y(cy), 0, X(cx), Y(cy), X(r));
      g.addColorStop(0.0, `rgba(${col},${a})`);
      g.addColorStop(0.52, `rgba(${col},${a * 0.44})`);
      g.addColorStop(1.0, `rgba(${col},0)`);
      c.save();
      c.translate(X(cx), Y(cy));
      c.scale(rx / r, ry / r);
      c.fillStyle = g;
      c.beginPath(); c.arc(0, 0, X(r), 0, TAU_); c.fill();
      c.restore();
    };

    // Soft diffused forehead cast shadow under hair overhang (radial — zero hard edge on bare head!)
    addGlow(0.50, 0.31, 0.20, 0.07, '178,92,38', 0.24);

    // 2. Luminous creamy-peach highlights (brow bone, straight nose bridge, nose tip, upper cheeks, chin)
    addGlow(0.50, 0.40, 0.10, 0.038, '255,226,194', 0.34);
    addGlow(0.50, 0.525, 0.018, 0.068, '255,230,200', 0.52);   // crisp nose bridge highlight
    addGlow(0.50, 0.578, 0.022, 0.016, '255,232,204', 0.48);   // nose tip sheen
    for (const s of [-1, 1]) {
      addGlow(0.50 + s * 0.085, 0.558, 0.056, 0.044, '255,216,178', 0.26);
      addGlow(0.50 + s * 0.068, 0.508, 0.036, 0.013, '255,228,198', 0.42);  // lower-lid rim light
    }
    addGlow(0.50, 0.722, 0.048, 0.028, '255,222,188', 0.34);   // rounded chin highlight

    // 3. Sculptural warm terracotta studio depth shading (exact ref_don.jpg facial definition!)
    // Deep warm knitted glabella frown crease between the golden eyebrows ("11" lines!)
    addGlow(0.50, 0.448, 0.016, 0.042, '162,76,30', 0.48);
    c.strokeStyle = 'rgba(148,66,26,0.44)';
    c.lineWidth = 2.6;
    for (const gx of [0.491, 0.509]) {
      c.beginPath();
      c.moveTo(X(gx), Y(0.418));
      c.quadraticCurveTo(X(0.50 + (gx < 0.5 ? -0.005 : 0.005)), Y(0.446), X(gx), Y(0.474));
      c.stroke();
    }
    // Warm sculptural shadow along BOTH sides of the nose bridge & cleanly underneath the nose tip!
    for (const s of [-1, 1]) {
      addGlow(0.50 + s * 0.028, 0.538, 0.014, 0.052, '172,82,34', 0.30);
      addGlow(0.50 + s * 0.018, 0.598, 0.012, 0.008, '126,52,22', 0.54); // crisp soft nostrils
      // Soft sculptural cheek-to-mouth nasolabial fold (feathered airbrush, matching ref_don.jpg!)
      addGlow(0.50 + s * 0.048, 0.638, 0.018, 0.046, '174,84,38', 0.26);
      // Soft lower-lid shadow tuck
      c.strokeStyle = 'rgba(166,82,36,0.34)';
      c.lineWidth = 1.8;
      c.beginPath();
      c.moveTo(X(0.50 + s * 0.042), Y(0.514));
      c.quadraticCurveTo(X(0.50 + s * 0.068), Y(0.520), X(0.50 + s * 0.092), Y(0.511));
      c.stroke();
      // Delicate outer-eye squint lines
      c.strokeStyle = 'rgba(168,86,40,0.28)';
      c.lineWidth = 1.6;
      for (let k = -1; k <= 1; k++) {
        c.beginPath();
        c.moveTo(X(0.50 + s * 0.098), Y(0.492 + k * 0.006));
        c.lineTo(X(0.50 + s * 0.118), Y(0.491 + k * 0.011));
        c.stroke();
      }
      if (blink > 0.5) {
        c.strokeStyle = '#68381c';
        c.lineWidth = 3.0;
        c.beginPath();
        c.moveTo(X(0.50 + s * 0.068 - 0.026), Y(0.486));
        c.quadraticCurveTo(X(0.50 + s * 0.068), Y(0.498), X(0.50 + s * 0.068 + 0.026), Y(0.486));
        c.stroke();
      }
    }
    addGlow(0.50, 0.606, 0.032, 0.015, '160,74,30', 0.46);     // shadow under nose tip
    addGlow(0.50, 0.684, 0.034, 0.014, '154,68,30', 0.44);     // crescent shadow under lower lip
    addGlow(0.50, 0.770, 0.095, 0.028, '158,74,32', 0.30);     // soft double-chin fold shadow
  }

  /* Helper: sculpted chunky square-jawed vinyl Tonie head matching ref_don.jpg:
     sturdy straight-sided cheeks & strong rounded jawline, pronounced knitted
     brow ridge, crisp SEAMLESSLY SCULPTED vinyl nose, sculpted mouth/pout mound,
     and full double-chin cushion sitting cleanly on the white shirt collar. */
  function makeBossHeadGeo() {
    const geo = new T.SphereGeometry(1, 72, 52, Math.PI, Math.PI * 2);
    const pos = geo.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      let x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
      const az = Math.abs(z);
      const front = Math.max(0, -x);

      // Sturdy, manly, square-jawed Tonie collectible head proportions (exact ref_don.jpg!)
      y *= 1.13;
      x *= 0.89;
      z *= 0.89;

      // Straighten temples & lower jaw into a firm square-rounded portrait silhouette (NOT round baby-face!)
      const sideBand = Math.exp(-Math.pow((y + 0.04) / 0.58, 2));
      const rHoriz = Math.hypot(x, z);
      if (rHoriz > 0.001) {
        const sq = 1.0 + 0.10 * sideBand * Math.pow(Math.min(1, az / (rHoriz + 0.001)), 2);
        z *= sq;
      }
      if (y < -0.24 && y > -0.84) {
        const jowl = Math.sin(((y + 0.84) / 0.60) * Math.PI);
        z *= 1.0 + 0.04 * jowl;
      }

      // Gently sculpted portrait front plane so nose, brows, eyes & lips project crisply!
      const faceFlat = Math.exp(-Math.pow(az / 0.64, 2)) * Math.exp(-Math.pow((y - 0.02) / 0.72, 2));
      x += 0.075 * front * faceFlat;

      // Pronounced sculpted furrowed brow ridge + twin raised glabella frown pads
      const browY = 0.17 - 0.045 * Math.exp(-Math.pow(az / 0.15, 2));
      const browD = Math.exp(-Math.pow((y - browY) / 0.085, 2)) * Math.exp(-Math.pow(az / 0.58, 2));
      x -= 0.135 * front * browD;
      for (const s of [-1, 1]) {
        const pad = Math.exp(-Math.pow((y - 0.175) / 0.095, 2)) * Math.exp(-Math.pow((z - s * 0.085) / 0.055, 2));
        x -= 0.045 * front * pad;
      }
      const glabD = Math.exp(-Math.pow((y - 0.165) / 0.095, 2)) * Math.exp(-Math.pow(az / 0.040, 2));
      x += 0.055 * front * glabD;

      // Smooth compact eye sockets directly beneath the brow ridge
      for (const s of [-1, 1]) {
        const dEye = Math.hypot((y - 0.038) / 0.092, (z - s * 0.345) / 0.175);
        if (dEye < 1.25) {
          const sock = Math.cos(Math.min(1, dEye / 1.25) * Math.PI * 0.5);
          x += 0.125 * front * sock * sock;
        }
        // Subtle crisp lower-eyelid rim
        const lidR = Math.exp(-Math.pow((y + 0.048) / 0.032, 2)) * Math.exp(-Math.pow((z - s * 0.345) / 0.145, 2));
        x -= 0.028 * front * lidR;
      }

      // CRISP SEAMLESSLY SCULPTED VINYL NOSE (pronounced bridge + defined rounded tip + neat wings!)
      if (y < 0.15 && y > -0.28 && az < 0.25) {
        const nt = clamp01((0.11 - y) / 0.29);       // 0 at bridge top, 1 at nose tip
        const bridgeW = 0.062 + nt * 0.046;
        const bridgeP = Math.exp(-Math.pow(az / bridgeW, 2)) * Math.sin(Math.pow(nt, 0.70) * Math.PI);
        x -= 0.225 * front * bridgeP;
        // Defined compact rounded vinyl nose tip
        const tipD = Math.hypot((y + 0.175) / 0.066, az / 0.092);
        if (tipD < 1.15) {
          const tp = Math.cos(Math.min(1, tipD / 1.15) * Math.PI * 0.5);
          x -= 0.125 * front * tp * tp;
          y += 0.018 * front * tp * tp;
        }
        // Compact sculpted nostril wings (alae)
        for (const s of [-1, 1]) {
          const alaD = Math.hypot((y + 0.195) / 0.046, (z - s * 0.094) / 0.056);
          if (alaD < 1.15) {
            const al = Math.cos(Math.min(1, alaD / 1.15) * Math.PI * 0.5);
            x -= 0.072 * front * al * al;
          }
        }
      }
      // Crisp undercut shadow tuck directly beneath the nose tip
      const philD = Math.exp(-Math.pow((y + 0.258) / 0.044, 2)) * Math.exp(-Math.pow(az / 0.11, 2));
      x += 0.038 * front * philD;

      // Firm, sculpted cheeks framing the nose & pout
      for (const s of [-1, 1]) {
        const dChk = Math.hypot((y + 0.21) / 0.27, (z - s * 0.48) / 0.26);
        if (dChk < 1.25) {
          const ck = Math.cos(Math.min(1, dChk / 1.25) * Math.PI * 0.5);
          x -= 0.075 * front * ck * ck;
        }
      }

      // Sculpted pout mound + crisp under-lip cleft + generous rounded chin cushion!
      const mouthD = Math.exp(-Math.pow((y + 0.355) / 0.095, 2)) * Math.exp(-Math.pow(az / 0.23, 2));
      x -= 0.072 * front * mouthD;
      const underLip = Math.exp(-Math.pow((y + 0.475) / 0.046, 2)) * Math.exp(-Math.pow(az / 0.19, 2));
      x += 0.048 * front * underLip;
      const chinD = Math.exp(-Math.pow((y + 0.655) / 0.22, 2)) * Math.exp(-Math.pow(az / 0.36, 2));
      x -= 0.125 * front * chinD;

      pos.setXYZ(i, x, y, z);
    }
    geo.computeVertexNormals();
    return geo;
  }

  /* Helper: sculpted chunky tailored royal-navy suit torso matching the
     reference vinyl figurine — smooth sloping shoulders, clean boxy-rounded
     jacket body, subtle front open-V cut for the white shirt & wide red tie. */
  function makeBossJacketGeo() {
    const geo = new T.CylinderGeometry(1, 1, 1, 36, 20, false);
    const pos = geo.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      let x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
      const t = y + 0.5;   // 0 at jacket hem, 1 at shoulder top

      // Smooth chunky figurine torso taper: sturdy hips -> slightly broader upper torso -> smooth sloped shoulders
      let wz = 0.96 + 0.06 * Math.sin(t * Math.PI);
      let wx = 0.74 + 0.08 * Math.sin(t * Math.PI);
      if (t > 0.78) {
        // Smooth rounded shoulder slope into the collar (zero lumpy shoulder pads!)
        const sh = (t - 0.78) / 0.22;
        const slope = 1.0 - 0.30 * sh * sh;
        wz *= slope;
        wx *= 1.0 - 0.24 * sh * sh;
      }
      if (t < 0.14) {
        // Crisp rounded bottom hem of the suit jacket
        const hb = (0.14 - t) / 0.14;
        wz *= 1.0 - 0.04 * hb * hb;
        wx *= 1.0 - 0.04 * hb * hb;
      }
      // Subtle flat front chest plane so shirt V, lapels, tie & flag pin sit cleanly
      if (x < 0) {
        const cf = Math.exp(-Math.pow(z / 0.55, 2));
        wx *= (1.0 - 0.08 * cf);
        // Gentle open-front groove down the center of the jacket
        if (Math.abs(z) < 0.34) {
          const inset = Math.cos((Math.abs(z) / 0.34) * Math.PI * 0.5);
          x += 0.15 * inset * (0.55 + 0.45 * t);
        }
      }
      pos.setXYZ(i, x * wx, y, z * wz);
    }
    geo.computeVertexNormals();
    return geo;
  }

  /* Helper: tapered sculpted hair-wave ribbon along a 3D CatmullRomCurve3. */
  function makeHairWave(pts, rX, rY, mat, segs) {
    const curve = new T.CatmullRomCurve3(pts);
    const geo = new T.TubeGeometry(curve, segs || 20, 1, 10, false);
    const pos = geo.attributes.position;
    const frames = curve.computeFrenetFrames(segs || 20, false);
    const radialSegs = 10;
    const tubularSegs = segs || 20;
    for (let i = 0; i <= tubularSegs; i++) {
      const u = i / tubularSegs;
      const taper = Math.sin(Math.pow(u, 0.75) * Math.PI);
      const scale = 0.24 + 0.76 * Math.pow(Math.max(0, taper), 0.50);
      const center = curve.getPointAt(u);
      const N = frames.normals[i], B = frames.binormals[i];
      for (let j = 0; j <= radialSegs; j++) {
        const idx = i * (radialSegs + 1) + j;
        const v = (j / radialSegs) * TAU_;
        const cs = Math.cos(v), sn = Math.sin(v);
        const px = center.x + (N.x * cs * rX + B.x * sn * rY) * scale;
        const py = center.y + (N.y * cs * rX + B.y * sn * rY) * scale;
        const pz = center.z + (N.z * cs * rX + B.z * sn * rY) * scale;
        pos.setXYZ(idx, px, py, pz);
      }
    }
    geo.computeVertexNormals();
    const m = new T.Mesh(geo, mat);
    m.castShadow = true;
    return m;
  }

  /* ================= THE BOSS (3D) =================
     Collectible vinyl-figurine style 3D Donald Trump matching the reference
     image: large expressive sculpted head with furrowed golden eyebrows,
     intense blue eyes, serious downturned frown, lush buttery-blonde sculpted
     comb-over wave, chunky matte royal-navy suit with crisp lapels, flag pin,
     wide bright red tie, white cuffs, expressive chunky hands, and sturdy
     short navy trousers over rounded matte-black shoes.
     Preserves the full articulated rig contract & hitbox height normalisation. */
  function buildBossModel(z) {
    const ZT = G.ZT;
    const t = ZT.get(z.type);
    const g = new T.Group();
    const inner = new T.Group();
    g.add(inner);
    const mats = [];

    /* Dedicated Soft Studio-Vinyl Lighting Patch for Donald's materials ONLY!
       Matches ref_don.jpg's sculptural studio softbox lighting: angled upper-right
       key light carves clean 3D depth across nose bridge, brow furrow, cheeks,
       lips, chin, and golden hair waves with warm terracotta/honey shadow wrap! */
    const VINYL_CHUNK = [
      '{',
      '  vec3 vN = normalize( normal );',
      '  vec3 vV = normalize( vViewPosition );',
      '  vec3 vLkey  = normalize( vec3( 0.56, 0.54, 0.63 ) );',
      '  vec3 vLfill = normalize( vec3( -0.72, 0.10, 0.68 ) );',
      '  float vWkey  = clamp( ( dot( vN, vLkey ) + 0.28 ) / 1.28, 0.0, 1.0 );',
      '  float vWfill = clamp( ( dot( vN, vLfill ) + 0.55 ) / 1.55, 0.0, 1.0 );',
      '  vec3 vShade = mix( uVShadow, vec3( 1.08, 1.03, 0.99 ), smoothstep( 0.04, 0.94, vWkey ) );',
      '  vShade += uVFill * ( 0.12 * vWfill );',
      '  vec3 vH = normalize( vLkey + vV );',
      '  float vSpec = pow( max( dot( vN, vH ), 0.0 ), uVSpecPow ) * uVSpecStr;',
      '  float vFres = pow( 1.0 - clamp( dot( vN, vV ), 0.0, 1.0 ), 2.8 ) * uVRimStr;',
      '  vec3 vLit = diffuseColor.rgb * vShade + vec3( 1.0, 0.97, 0.92 ) * vSpec + uVRimCol * vFres;',
      '  vec3 vScene = max( outgoingLight - totalEmissiveRadiance, vec3( 0.0 ) );',
      '  outgoingLight = mix( vScene, vLit, uVMix ) + totalEmissiveRadiance;',
      '}',
      '#include <output_fragment>',
    ].join('\n');

    const std = (opts, vCfg) => {
      const m = new T.MeshStandardMaterial(opts);
      const vc = Object.assign({
        shadow: [0.50, 0.36, 0.28],
        fill: [0.85, 0.78, 0.72],
        specPow: 20.0,
        specStr: 0.075,
        rimCol: [1.0, 0.90, 0.78],
        rimStr: 0.06,
        mix: 0.88,
      }, vCfg || {});
      const uSh = new T.Vector3(vc.shadow[0], vc.shadow[1], vc.shadow[2]);
      const uFi = new T.Vector3(vc.fill[0], vc.fill[1], vc.fill[2]);
      const uRm = new T.Vector3(vc.rimCol[0], vc.rimCol[1], vc.rimCol[2]);
      m.onBeforeCompile = (sh) => {
        sh.uniforms.uVShadow = { value: uSh };
        sh.uniforms.uVFill = { value: uFi };
        sh.uniforms.uVSpecPow = { value: vc.specPow };
        sh.uniforms.uVSpecStr = { value: vc.specStr };
        sh.uniforms.uVRimCol = { value: uRm };
        sh.uniforms.uVRimStr = { value: vc.rimStr };
        sh.uniforms.uVMix = { value: vc.mix };
        sh.fragmentShader = [
          'uniform vec3 uVShadow;',
          'uniform vec3 uVFill;',
          'uniform float uVSpecPow;',
          'uniform float uVSpecStr;',
          'uniform vec3 uVRimCol;',
          'uniform float uVRimStr;',
          'uniform float uVMix;',
        ].join('\n') + '\n' + sh.fragmentShader;
        sh.fragmentShader = sh.fragmentShader.replace('#include <output_fragment>', VINYL_CHUNK);
      };
      m.customProgramCacheKey = () =>
        'vinyl_' + vc.shadow.join('_') + '_' + vc.specPow + '_' + vc.specStr + '_' + vc.mix;
      m.needsUpdate = true;
      mats.push(m);
      return m;
    };

    // ---- Clean Satin-Vinyl Procedural Textures (exact ref_don.jpg studio palette!) ----
    // 1. Rich sunny butter-yellow-gold vinyl hair (creamy golden sheen, ZERO olive/green!)
    const hairTex = canvasTex(256, 256, (c, w, h) => {
      const bg = c.createLinearGradient(0, 0, 0, h);
      bg.addColorStop(0.0, '#fce082');
      bg.addColorStop(0.42, '#f8cc54');
      bg.addColorStop(0.78, '#eeb63c');
      bg.addColorStop(1.0, '#dfa02c');
      c.fillStyle = bg;
      c.fillRect(0, 0, w, h);
      for (let i = 0; i < 34; i++) {
        const y = (i / 34) * h;
        c.strokeStyle = (i % 2 === 0) ? 'rgba(255,248,208,0.52)' : 'rgba(206,136,24,0.30)';
        c.lineWidth = 3.0;
        c.beginPath();
        c.moveTo(0, y);
        c.bezierCurveTo(w * 0.35, y + 2.2, w * 0.65, y - 2.2, w, y);
        c.stroke();
      }
    });
    hairTex.wrapS = hairTex.wrapT = T.RepeatWrapping;

    // 2. Vivid cobalt-steel-blue iris eyeball texture (crisp white sclera + catchlight like ref_don.jpg!)
    const eyeTex = canvasTex(128, 128, (c, w, h) => {
      c.fillStyle = '#fcfbf8';
      c.fillRect(0, 0, w, h);
      const cx = w * 0.5, cy = h * 0.5, ir = w * 0.21;
      const ig = c.createRadialGradient(cx, cy, ir * 0.20, cx, cy, ir);
      ig.addColorStop(0.0, '#5a96cf');
      ig.addColorStop(0.52, '#3468a2');
      ig.addColorStop(0.84, '#1f4470');
      ig.addColorStop(1.0, '#122846');
      c.fillStyle = ig;
      c.beginPath(); c.arc(cx, cy, ir, 0, TAU_); c.fill();
      c.fillStyle = '#0c1018';
      c.beginPath(); c.arc(cx, cy, ir * 0.48, 0, TAU_); c.fill();
      c.fillStyle = '#ffffff';
      c.beginPath(); c.arc(cx - ir * 0.34, cy - ir * 0.28, ir * 0.24, 0, TAU_); c.fill();
    });

    // 3. Crisp American flag lapel pin texture
    const flagTex = canvasTex(128, 84, (c, w, h) => {
      for (let i = 0; i < 13; i++) {
        c.fillStyle = (i % 2 === 0) ? '#c41e24' : '#ffffff';
        c.fillRect(0, (i / 13) * h, w, h / 13 + 1);
      }
      c.fillStyle = '#18326a';
      c.fillRect(0, 0, w * 0.46, h * 0.54);
      c.fillStyle = '#ffffff';
      for (let r = 0; r < 4; r++) {
        for (let k = 0; k < 5; k++) {
          c.beginPath();
          c.arc(w * (0.06 + k * 0.085), h * (0.09 + r * 0.125), 2.3, 0, TAU_);
          c.fill();
        }
      }
    });

    // 4. Red cotton twill MAGA cap texture
    const hatTex = canvasTex(256, 256, (c, w, h) => {
      c.fillStyle = '#cc1f24';
      c.fillRect(0, 0, w, h);
      c.strokeStyle = 'rgba(84,10,12,0.28)';
      c.lineWidth = 2.6;
      for (let p = 0; p < 6; p++) {
        const x = (p / 6) * w;
        c.beginPath(); c.moveTo(x, 0); c.lineTo(x, h); c.stroke();
      }
    });

    // ---- Satin-Matte Collectible Vinyl Materials (matched to ref_don.jpg studio colors!) ----
    const vSuit = { shadow: [0.34, 0.40, 0.58], fill: [0.60, 0.68, 0.90], specPow: 18, specStr: 0.055, rimStr: 0.05 };
    const vSkin = { shadow: [0.54, 0.28, 0.15], fill: [0.96, 0.72, 0.52], specPow: 24, specStr: 0.085, rimCol: [1.0, 0.86, 0.72], rimStr: 0.05 };
    const vHair = { shadow: [0.60, 0.36, 0.10], fill: [1.0, 0.86, 0.50], specPow: 20, specStr: 0.10, rimCol: [1.0, 0.94, 0.66], rimStr: 0.07 };
    const vTie  = { shadow: [0.56, 0.16, 0.14], fill: [1.0, 0.62, 0.58], specPow: 26, specStr: 0.11, rimStr: 0.05 };

    const mSuit = std({ color: 0x22366a, roughness: 0.54, metalness: 0.02 }, vSuit);
    const mSuitD = std({ color: 0x17264d, roughness: 0.60, metalness: 0.02 }, vSuit);
    const mSuitLapel = std({ color: 0x28407a, roughness: 0.50, metalness: 0.02 }, vSuit);
    const mPants = std({ color: 0x203364, roughness: 0.56, metalness: 0.02 }, vSuit);
    const mShirt = std({ color: 0xfbfaf6, roughness: 0.50, metalness: 0.01 }, { shadow: [0.76, 0.77, 0.80], specStr: 0.04, rimStr: 0.02 });
    const mTie = std({ color: 0xd92520, roughness: 0.36, metalness: 0.03 }, vTie);
    const mButton = std({ color: 0x121f40, roughness: 0.34, metalness: 0.10 }, vSuit);
    const mBelt = std({ color: 0x181a20, roughness: 0.36, metalness: 0.08 }, { shadow: [0.42, 0.42, 0.46], specStr: 0.08 });
    const mShoe = std({ color: 0x1b1c20, roughness: 0.28, metalness: 0.06 }, { shadow: [0.40, 0.40, 0.44], specPow: 34, specStr: 0.18, rimStr: 0.06 });
    const mFlag = std({ map: flagTex, color: 0xffffff, roughness: 0.32, metalness: 0.12 }, { shadow: [0.72, 0.72, 0.75], specStr: 0.06 });
    const mSilver = std({ color: 0xd0d6e0, roughness: 0.28, metalness: 0.50 }, { shadow: [0.66, 0.68, 0.74], specStr: 0.14 });

    // Luminous warm golden-peach vinyl skin & bright sunny butter-gold hair (exact ref_don.jpg!)
    const faceTex = canvasTex(512, 512, (c, w, h) => drawBossFace(c, w, h, 0));
    const mHead = std({ map: faceTex, color: 0xffffff, roughness: 0.46, metalness: 0.01 }, vSkin);
    const mSkin = std({ color: 0xf1ab6d, roughness: 0.46, metalness: 0.01 }, vSkin);
    const mSkinL = std({ color: 0xf6ba80, roughness: 0.44, metalness: 0.01 }, vSkin);
    const mSkinD = std({ color: 0xe39554, roughness: 0.50, metalness: 0.01 }, vSkin);
    const mLip = std({ color: 0xf1ae93, roughness: 0.44, metalness: 0.01 }, { shadow: [0.68, 0.38, 0.28], specPow: 24, specStr: 0.08, rimStr: 0.02 });
    const mLipIn = std({ color: 0xb26446, roughness: 0.56, metalness: 0.01 }, { shadow: [0.55, 0.30, 0.20], specStr: 0.02, rimStr: 0.0 });
    const mEyeBall = std({ map: eyeTex, color: 0xffffff, roughness: 0.10, metalness: 0.02 }, { shadow: [0.84, 0.85, 0.88], fill: [0.95, 0.95, 0.98], specPow: 56, specStr: 0.22, rimStr: 0.0 });
    const mLash = std({ color: 0x1c1410, roughness: 0.55, metalness: 0.0 }, { shadow: [0.35, 0.28, 0.25], specStr: 0.02, rimStr: 0.0 });
    const mBrow = std({ color: 0xf6ca4c, roughness: 0.44, metalness: 0.02 }, vHair);
    const mHair = std({ map: hairTex, color: 0xfff2c2, roughness: 0.42, metalness: 0.02 }, vHair);
    const mHairL = std({ map: hairTex, color: 0xfff7d4, roughness: 0.38, metalness: 0.02 }, vHair);
    const mHairD = std({ map: hairTex, color: 0xf2c254, roughness: 0.48, metalness: 0.02 }, vHair);
    const mHat = std({ map: hatTex, color: 0xffffff, roughness: 0.52, metalness: 0.02 }, vTie);
    const mHatD = std({ color: 0xa4161a, roughness: 0.58, metalness: 0.02 }, vTie);

    /* ---------------- FIGURINE LAYOUT (sprite px, total ~248px) ----------------
       Collectible Tonie-figurine silhouette:
         shoes 0..16 · sturdy navy legs 16..56 · chunky royal-navy suit 52..136 ·
         NO visible neck · big broad sculpted head 130..234 · lush butter-gold wave */
    const LY = {
      ankle: 16, knee: 36, hip: 56,
      waist: 64, belly: 92, chest: 118, shoulder: 129, collar: 135,
      head: 130, crown: 232, crest: 248,
      legHalf: 18.5,
      armHalf: 42.2,
    };
    const hipY = PX(LY.hip);
    const THIGH = LY.hip - LY.knee;    // 20
    const SHIN = LY.knee - LY.ankle;   // 20
    const ANKLE = LY.ankle;            // 16
    const TY = v => PX(v) - hipY;

    /* ---------------- SHORT STURDY NAVY TROUSERS & CHUNKY ROUNDED BLACK SHOES ---------------- */
    const mkLeg = (side) => {
      const grp = new T.Group();
      grp.position.set(0, hipY, side * PX(LY.legHalf));

      grp.add(mesh(GEO.sphere, mPants, PX(17.5), PX(12), PX(17.5), 0, -PX(2), 0));
      grp.add(mesh(GEO.cylHi, mPants, PX(16.8), PX(THIGH + 2), PX(16.8), 0, -PX(THIGH * 0.5), 0));

      const knee = new T.Group();
      knee.position.set(0, -PX(THIGH), 0);
      knee.add(mesh(GEO.sphere, mPants, PX(16.4), PX(9), PX(16.4), 0, 0, 0));
      const shinMesh = new T.Mesh(new T.CylinderGeometry(PX(16.2), PX(15.2), PX(SHIN + 1), 20), mPants);
      shinMesh.position.set(0, -PX(SHIN * 0.45), 0);
      shinMesh.castShadow = true;
      knee.add(shinMesh);
      // Clean vinyl trouser hem lip over the shoe
      const hem = mesh(GEO.torusHi, mSuitD, PX(15.2), PX(15.2), PX(3.4), 0, -PX(SHIN - 2.5), 0);
      hem.rotation.x = Math.PI / 2;
      knee.add(hem);

      const foot = new T.Group();
      foot.position.set(0, -PX(SHIN), 0);
      // Chunky smooth rounded matte-black vinyl shoes (bottom cleanly at -PX(ANKLE))
      foot.add(mesh(GEO.sphereHi, mShoe, PX(15.0), PX(8.8), PX(14.0), -PX(1.5), -PX(7.4), 0));
      foot.add(mesh(GEO.sphereHi, mShoe, PX(13.0), PX(7.2), PX(12.2), -PX(12.5), -PX(8.8), 0));
      foot.add(mesh(GEO.cylHi, mShoe, PX(15.2), PX(4.0), PX(13.6), -PX(5.5), -PX(14.0), 0));
      knee.add(foot);
      grp.add(knee);
      return { grp, knee, foot };
    };
    const legLc = mkLeg(1), legRc = mkLeg(-1);
    const legL = legLc.grp, legR = legRc.grp;
    inner.add(legL); inner.add(legR);

    /* ---------------- CHUNKY ROYAL-NAVY SUIT TORSO ---------------- */
    const torso = new T.Group();
    torso.position.set(0, hipY, 0);

    // Solid navy trouser pelvis + black belt peeking under the open front
    torso.add(mesh(GEO.sphere, mPants, PX(28), PX(16), PX(38), 0, TY(LY.hip + 4), 0));
    const beltMesh = new T.Mesh(new T.CylinderGeometry(PX(29.5), PX(29.8), PX(6.0), 28), mBelt);
    beltMesh.scale.set(0.84, 1, 1.18);
    beltMesh.position.set(-PX(2.0), TY(LY.waist), 0);
    torso.add(beltMesh);

    // Smooth sculpted chunky vinyl royal-navy suit jacket (hem at y=58, top at y=138)
    const jacketH = 82;
    const jacketGeo = makeBossJacketGeo();
    const jacket = new T.Mesh(jacketGeo, mSuit);
    jacket.scale.set(PX(39), PX(jacketH), PX(44));
    jacket.position.set(0, TY(57 + jacketH * 0.5), 0);
    jacket.castShadow = true;
    torso.add(jacket);

    // Crisp bright white dress shirt V-front (cleanly filling the open jacket center)
    const shirtShape = new T.Shape();
    shirtShape.moveTo(-PX(14.5), PX(0));
    shirtShape.lineTo(PX(14.5), PX(0));
    shirtShape.lineTo(PX(18.5), PX(68));
    shirtShape.lineTo(-PX(18.5), PX(68));
    shirtShape.closePath();
    const shirtGeo = new T.ExtrudeGeometry(shirtShape, { depth: PX(2.4), bevelEnabled: false });
    const shirtFront = new T.Mesh(shirtGeo, mShirt);
    shirtFront.rotation.y = -Math.PI / 2;
    shirtFront.position.set(-PX(25.2), TY(66), 0);
    torso.add(shirtFront);

    // Crisp 3D Sculpted Royal-Navy Suit Lapels + Jacket Front Edges (framing the white shirt cleanly!)
    for (const s of [-1, 1]) {
      // Lower jacket front side panel (vertical clean open cut right to the belt!)
      const frontEdge = new T.Shape();
      frontEdge.moveTo(0, 0);
      frontEdge.lineTo(s * PX(22), 0);
      frontEdge.lineTo(s * PX(24), PX(74));
      frontEdge.lineTo(s * PX(16), PX(76));
      frontEdge.lineTo(s * PX(19), PX(60));   // crisp classic lapel notch
      frontEdge.lineTo(s * PX(22), PX(57));   // lapel peak
      frontEdge.lineTo(s * PX(10), PX(26));   // jacket V-taper down to waist
      frontEdge.lineTo(s * PX(10), 0);
      frontEdge.closePath();
      const feGeo = new T.ExtrudeGeometry(frontEdge, { depth: PX(3.6), bevelEnabled: true, bevelSize: PX(0.8), bevelThickness: PX(0.8), bevelSegments: 2 });
      const fe = new T.Mesh(feGeo, mSuitLapel);
      fe.rotation.y = -Math.PI / 2;
      fe.position.set(-PX(25.6), TY(60), s * PX(2.4));
      fe.castShadow = true;
      torso.add(fe);

      // Subtle sculpted lapel crease line (dark navy accent)
      const crease = mesh(GEO.box, mSuitD, PX(1.6), PX(44), PX(1.4), -PX(29.4), TY(104), s * PX(16.8));
      crease.rotation.x = s * -0.18;
      torso.add(crease);

      // Rectangular sculpted hip pocket flap (just like reference figurine!)
      const flap = mesh(GEO.box, mSuitD, PX(2.2), PX(11.0), PX(16.0), -PX(25.0), TY(76), s * PX(26.5));
      flap.rotation.y = s * 0.45;
      torso.add(flap);
      const flapIn = mesh(GEO.box, mSuit, PX(2.4), PX(8.6), PX(13.8), -PX(25.1), TY(75.5), s * PX(26.5));
      flapIn.rotation.y = s * 0.45;
      torso.add(flapIn);
    }

    // Crisp White Spread Dress-Shirt Collar right under the chin
    for (const s of [-1, 1]) {
      const wing = mesh(GEO.box, mShirt, PX(3.8), PX(11.0), PX(16.0), -PX(21.5), TY(LY.collar - 3.5), s * PX(9.5));
      wing.rotation.y = s * 0.36;
      wing.rotation.x = s * 0.42;
      torso.add(wing);
    }

    // Two Clean Navy Jacket Buttons on his right front edge (-z)
    for (const by of [88, 74]) {
      const btn = mesh(GEO.cylHi, mButton, PX(2.6), PX(1.6), PX(2.6), -PX(29.8), TY(by), -PX(15.5));
      btn.rotation.z = Math.PI / 2;
      torso.add(btn);
    }

    // Crisp American Flag Lapel Pin on his LEFT lapel (+z, exact placement from ref!)
    const pinGroup = new T.Group();
    pinGroup.position.set(-PX(30.2), TY(118.5), PX(21.8));
    pinGroup.rotation.y = -Math.PI / 2 + 0.12;
    pinGroup.rotation.z = 0.14;
    pinGroup.add(mesh(GEO.box, mSilver, PX(8.4), PX(5.8), PX(1.4), 0, 0, 0));
    pinGroup.add(mesh(GEO.box, mFlag, PX(7.2), PX(4.8), PX(1.7), 0, 0, PX(0.2)));
    torso.add(pinGroup);

    // ---- WIDE, BOLD BRIGHT-RED VINYL TIE (hanging cleanly down the white shirt to the belt!) ----
    const tieGroup = new T.Group();
    tieGroup.position.set(-PX(25.2), TY(LY.collar - 3.5), 0);
    // Clean sculpted chunky Windsor knot
    const knot = new T.Mesh(new T.CylinderGeometry(PX(6.2), PX(4.2), PX(9.5), 14), mTie);
    knot.scale.set(0.62, 1, 1.12);
    knot.position.set(-PX(2.8), -PX(4.8), 0);
    knot.castShadow = true;
    tieGroup.add(knot);
    tieGroup.add(mesh(GEO.sphere, mTie, PX(3.6), PX(2.4), PX(6.4), -PX(2.6), -PX(0.6), 0));
    // Wide straight red tie blade ending in a crisp diamond point right at the hem!
    const tieShape = new T.Shape();
    tieShape.moveTo(-PX(3.8), PX(0));
    tieShape.lineTo(PX(3.8), PX(0));
    tieShape.lineTo(PX(9.2), -PX(48));
    tieShape.lineTo(0, -PX(60));
    tieShape.lineTo(-PX(9.2), -PX(48));
    tieShape.closePath();
    const tieGeo = new T.ExtrudeGeometry(tieShape, { depth: PX(3.4), bevelEnabled: true, bevelSize: PX(0.9), bevelThickness: PX(0.9), bevelSegments: 2 });
    const tieBlade = new T.Mesh(tieGeo, mTie);
    tieBlade.rotation.y = -Math.PI / 2;
    tieBlade.position.set(-PX(2.4), -PX(9.0), 0);
    tieBlade.castShadow = true;
    tieGroup.add(tieBlade);
    torso.add(tieGroup);

    /* ---------------- CHUNKY VINYL SUIT ARMS & EXPRESSIVE COLLECTIBLE HANDS ---------------- */
    const mkArm = (side) => {
      const grp = new T.Group();
      grp.position.set(-PX(1), TY(LY.shoulder - 3), side * PX(LY.armHalf));
      grp.rotation.order = 'YXZ';

      // Smooth blended shoulder sleeve (zero seam notch with sloping jacket shoulder!)
      grp.add(mesh(GEO.sphere, mSuit, PX(14.5), PX(14.0), PX(14.8), 0, -PX(0.5), -side * PX(5.2)));
      const upSleeve = new T.Mesh(new T.CylinderGeometry(PX(12.2), PX(11.4), PX(27), 20), mSuit);
      upSleeve.position.set(0, -PX(14.5), 0);
      upSleeve.castShadow = true;
      grp.add(upSleeve);

      const elbow = new T.Group();
      elbow.position.set(0, -PX(27), 0);
      elbow.add(mesh(GEO.sphere, mSuit, PX(11.2), PX(10.8), PX(11.2), 0, 0, 0));

      const loSleeve = new T.Mesh(new T.CylinderGeometry(PX(11.0), PX(10.0), PX(24), 20), mSuit);
      loSleeve.position.set(0, -PX(12), 0);
      loSleeve.castShadow = true;
      elbow.add(loSleeve);
      // Clean thin crisp white dress-shirt cuff peeking at the wrist
      const cuff = new T.Mesh(new T.CylinderGeometry(PX(8.8), PX(8.6), PX(4.2), 18), mShirt);
      cuff.position.set(0, -PX(24.2), 0);
      elbow.add(cuff);

      // Plump, expressive sculpted vinyl hand (chunky fingers & thumb, great for thumbs-up & YMCA fists!)
      const hand = new T.Group();
      hand.position.set(0, -PX(26.5), 0);
      hand.add(mesh(GEO.sphere, mSkin, PX(6.8), PX(5.6), PX(6.2), 0, -PX(1.6), 0));
      hand.add(mesh(GEO.sphere, mSkin, PX(7.8), PX(7.8), PX(6.4), -PX(0.6), -PX(7.2), 0));     // plump palm

      // Chunky articulated thumb (great for his signature thumbs-up & YMCA loose fists!)
      const thumb = new T.Group();
      thumb.position.set(-PX(5.6), -PX(6.0), -side * PX(2.0));
      const thSeg = mesh(GEO.capsule, mSkinL, PX(2.9), PX(5.4), PX(2.9), -PX(1.0), -PX(4.0), 0);
      thSeg.rotation.z = -0.35;
      thumb.add(thSeg);
      hand.add(thumb);

      // Chunky articulated index finger
      const index = new T.Group();
      index.position.set(-PX(3.6), -PX(11.2), -side * PX(0.6));
      index.add(mesh(GEO.capsule, mSkinL, PX(2.3), PX(5.4), PX(2.3), 0, -PX(3.6), 0));
      hand.add(index);

      // Chunky middle, ring & pinky fingers
      const fingers = new T.Group();
      fingers.position.set(PX(0.5), -PX(11.2), 0);
      const fSpecs = [
        { x: -1.4, len: 5.6, r: 2.3 },
        { x: 1.6,  len: 5.0, r: 2.1 },
        { x: 4.2,  len: 4.0, r: 1.9 },
      ];
      for (const fs of fSpecs) {
        fingers.add(mesh(GEO.capsule, mSkin, PX(fs.r), PX(fs.len), PX(fs.r), PX(fs.x), -PX(fs.len * 0.62), 0));
      }
      hand.add(fingers);

      elbow.add(hand);
      grp.add(elbow);
      return { grp, elbow, hand, rig: { thumb, index, fingers, side } };
    };
    const armLc = mkArm(1), armRc = mkArm(-1);
    const armL = armLc.grp, armR = armRc.grp;
    torso.add(armL); torso.add(armR);

    /* ---------------- BIG EXPRESSIVE SCULPTED VINYL HEAD ----------------
       No visible neck: plump double chin rests directly onto the white shirt
       collar and red Windsor knot, just like the reference figurine! */
    const head = new T.Group();
    head.position.set(0, TY(LY.head), 0);

    // Subtle double-chin blend (matching skin tone so chin flows cleanly onto the white shirt collar)
    head.add(mesh(GEO.sphere, mSkin, PX(25), PX(9.5), PX(29), -PX(3.5), PX(8.5), 0));

    // Main broad, square-jawed sculpted Tonie head!
    const headGeo = makeBossHeadGeo();
    const skull = new T.Mesh(headGeo, mHead);
    const HR = PX(43.2);
    skull.scale.setScalar(HR);
    skull.position.set(0, PX(48.6), 0);
    skull.castShadow = true;
    head.add(skull);

    // Crisp, seamlessly-shaded sculpted Tonie vinyl nose (same vSkin studio shader -> zero tonal seam,
    // catches crisp studio bridge highlight & warm side/underside shadow just like ref_don.jpg!)
    const noseGrp = new T.Group();
    const nBridge = new T.Mesh(new T.CylinderGeometry(PX(2.8), PX(4.6), PX(15.5), 16), mSkin);
    nBridge.position.set(-PX(40.2), PX(45.8), 0);
    nBridge.rotation.z = -0.22;
    nBridge.scale.set(0.95, 1, 0.88);
    noseGrp.add(nBridge);
    // Compact rounded vinyl nose tip protruding cleanly in front of the bridge
    noseGrp.add(mesh(GEO.sphereHi, mSkinL, PX(4.6), PX(3.6), PX(4.6), -PX(43.4), PX(39.4), 0));
    // Neat sculpted nostril wings & subtle dark nostril recesses tucked cleanly underneath
    for (const s of [-1, 1]) {
      noseGrp.add(mesh(GEO.sphere, mSkin, PX(3.2), PX(2.5), PX(3.2), -PX(40.8), PX(38.6), s * PX(4.1)));
      noseGrp.add(mesh(GEO.sphereLo, mLipIn, PX(1.1), PX(0.75), PX(1.3), -PX(42.0), PX(37.1), s * PX(2.7)));
    }
    head.add(noseGrp);

    // Tight, intense cobalt-blue eyes cleanly proud of the socket right beneath straight golden brows!
    const eyelids = [];
    for (const s of [-1, 1]) {
      const eyeG = new T.Group();
      eyeG.position.set(-PX(36.0), PX(50.6), s * PX(14.8));
      const eb = new T.Mesh(new T.SphereGeometry(PX(5.7), 22, 16, Math.PI, Math.PI * 2), mEyeBall);
      eb.rotation.y = s * -0.05;
      eyeG.add(eb);

      // Crisp straight dark upper eyelash line cutting sharply across the upper ~28% of the blue iris!
      const lash = new T.Mesh(new T.SphereGeometry(PX(5.88), 20, 8, Math.PI * 0.64, Math.PI * 0.72, Math.PI * 0.35, Math.PI * 0.14), mLash);
      lash.rotation.z = -0.08;
      lash.rotation.x = s * 0.12;
      eyeG.add(lash);

      // Firm, straight upper eyelid hugging right over the dark lash line (confident focused squint!)
      const uLid = new T.Mesh(new T.SphereGeometry(PX(6.02), 20, 10, 0, Math.PI * 2, 0, Math.PI * 0.44), mSkinL);
      uLid.rotation.z = -0.10;
      uLid.rotation.x = s * 0.11;
      eyeG.add(uLid);
      eyelids.push(uLid);

      // Subtle clean lower eyelid rim framing the bottom of the blue iris
      const lLid = new T.Mesh(new T.SphereGeometry(PX(5.90), 20, 8, 0, Math.PI * 2, Math.PI * 0.66, Math.PI * 0.34), mSkinL);
      lLid.rotation.z = 0.04;
      eyeG.add(lLid);
      head.add(eyeG);

      // STRAIGHTER, LOWER, SCULPTED BUTTER-GOLD EYEBROWS hugging right above the eyes (exact ref_don.jpg!)
      const brow = makeHairWave([
        new T.Vector3(-PX(41.2), PX(54.2), s * PX(3.6)),    // low knitted inner point above nose bridge
        new T.Vector3(-PX(41.2), PX(56.2), s * PX(13.6)),   // firm sculpted golden straight-arch bar
        new T.Vector3(-PX(35.4), PX(55.4), s * PX(24.0)),   // crisp tapered outer brow tip
      ], PX(2.4), PX(2.9), mBrow, 16);
      head.add(brow);
    }

    // SIGNATURE COMPACT, CLOSED, SERIOUS SOFT-PEACH POUT cleanly proud of the front face (exact ref_don.jpg!)
    const upperLip = makeHairWave([
      new T.Vector3(-PX(37.6), PX(29.8), -PX(9.4)),    // subtly downturned right corner
      new T.Vector3(-PX(41.0), PX(32.8), -PX(3.1)),
      new T.Vector3(-PX(41.8), PX(33.2), 0),           // delicate Cupid's bow center
      new T.Vector3(-PX(41.0), PX(32.8), PX(3.1)),
      new T.Vector3(-PX(37.6), PX(29.8), PX(9.4)),     // subtly downturned left corner
    ], PX(1.75), PX(1.90), mLip, 16);
    head.add(upperLip);
    const lowerLip = makeHairWave([
      new T.Vector3(-PX(37.6), PX(29.0), -PX(8.2)),
      new T.Vector3(-PX(41.0), PX(31.0), -PX(2.8)),
      new T.Vector3(-PX(41.9), PX(31.2), 0),           // soft sculpted lower lip cushion
      new T.Vector3(-PX(41.0), PX(31.0), PX(2.8)),
      new T.Vector3(-PX(37.6), PX(29.0), PX(8.2)),
    ], PX(2.05), PX(2.15), mLip, 16);
    head.add(lowerLip);
    // Crisp, thin closed lip-parting line cleanly visible between upper & lower lip
    const lipLine = makeHairWave([
      new T.Vector3(-PX(38.2), PX(29.4), -PX(9.0)),
      new T.Vector3(-PX(41.6), PX(32.0), -PX(2.9)),
      new T.Vector3(-PX(42.6), PX(32.2), 0),
      new T.Vector3(-PX(41.6), PX(32.0), PX(2.9)),
      new T.Vector3(-PX(38.2), PX(29.4), PX(9.0)),
    ], PX(0.42), PX(0.42), mLipIn, 14);
    head.add(lipLine);

    // Clean sculpted ears visibly framing the cheeks right below the golden side sweeps (exact ref_don.jpg!)
    for (const s of [-1, 1]) {
      const ear = new T.Group();
      ear.position.set(PX(3.0), PX(42.5), s * PX(40.2));
      ear.rotation.y = s * -0.14;
      ear.add(mesh(GEO.sphere, mSkin, PX(6.8), PX(11.4), PX(4.2), 0, 0, 0));
      ear.add(mesh(GEO.sphereLo, mSkinD, PX(3.6), PX(6.8), PX(2.2), -PX(0.9), -PX(0.4), s * PX(1.8)));
      ear.add(mesh(GEO.sphereLo, mSkin, PX(4.2), PX(4.4), PX(3.0), -PX(1.1), -PX(8.6), 0));
      head.add(ear);
    }

    /* ---------------- LUSH SCULPTED BUTTER-GOLD VINYL HAIR ("RUG") ----------------
       Matches ref_don.jpg: plush, tall, rounded sunny butter-gold sweeping wave
       sitting snug and low across the forehead with smooth diagonal comb waves
       sweeping from viewer's left (-z) UP & ACROSS to a thick rounded curl on
       viewer's right (+z), plus sleek sculpted side sweeps hugging both temples! */
    const rug = new T.Group();

    // Lush back + side vinyl hair crown hugging the broad head seamlessly down to the ears
    const backHairGeo = new T.SphereGeometry(1, 44, 30);
    const bhPos = backHairGeo.attributes.position;
    for (let i = 0; i < bhPos.count; i++) {
      let x = bhPos.getX(i), y = bhPos.getY(i), z = bhPos.getZ(i);
      if (x < -0.20 && y < 0.34) x = -0.20;
      const groove = 1.0 + 0.016 * Math.sin(Math.atan2(z, x) * 16 + y * 5);
      const nape = y < -0.2 ? (1.0 - 0.14 * Math.min(1, (-0.2 - y) / 0.8)) : 1.0;
      bhPos.setXYZ(i, x * PX(43.0) * groove * nape, y * PX(40.5), z * PX(44.2) * groove * nape);
    }
    backHairGeo.computeVertexNormals();
    const backHair = new T.Mesh(backHairGeo, mHair);
    backHair.position.set(PX(4.8), PX(58.0), 0);
    backHair.castShadow = true;
    rug.add(backHair);

    // Sleek sculpted golden temple/side sweeps framing BOTH sides of his face down to mid-ear
    for (const s of [-1, 1]) {
      rug.add(makeHairWave([
        new T.Vector3(-PX(23), PX(76), s * PX(34.5)),
        new T.Vector3(-PX(14), PX(64), s * PX(40.2)),
        new T.Vector3(-PX(7),  PX(53), s * PX(40.4)),
        new T.Vector3(PX(2),   PX(44), s * PX(38.8)),
      ], PX(6.8), PX(7.8), mHair, 18));
      rug.add(makeHairWave([
        new T.Vector3(-PX(12), PX(75), s * PX(37.4)),
        new T.Vector3(-PX(3),  PX(61), s * PX(41.6)),
        new T.Vector3(PX(6),   PX(48), s * PX(40.4)),
      ], PX(6.0), PX(7.2), mHairD, 14));
    }

    // THE QUIFF: Lush, smooth, tall rounded sunny butter-gold pompadour wave (exact ref_don.jpg!)
    const quiff = new T.Group();
    const pompGeo = new T.SphereGeometry(1, 56, 36);
    const pPos = pompGeo.attributes.position;
    for (let i = 0; i < pPos.count; i++) {
      let x = pPos.getX(i), y = pPos.getY(i), z = pPos.getZ(i);
      let px = x * PX(44.5);
      let py = y * PX(25.5);
      let pz = z * PX(48.5);
      const frontK = Math.max(0, -x);
      px -= frontK * PX(12.5) * Math.exp(-Math.pow((y + 0.10) / 0.64, 2));
      const sweepArc = Math.sin((z + 1) * Math.PI * 0.5);
      py += -z * PX(1.8) + frontK * sweepArc * PX(5.8);
      if (y < -0.30) {
        py = -PX(7.6) + (y + 0.30) * PX(8.0);
      }
      // Smooth, broad diagonal comb-over wave contours (exact ref_don.jpg — NOT tight pinstripes!)
      const combPhase = (y * 3.1 - z * 1.55 + x * 0.75) * Math.PI;
      const ridge = 1.0 + 0.022 * Math.sin(combPhase);
      pPos.setXYZ(i, px * ridge, py * ridge, pz * ridge);
    }
    pompGeo.computeVertexNormals();
    const pompMesh = new T.Mesh(pompGeo, mHairL);
    pompMesh.position.set(-PX(3.8), PX(79.2), PX(0.5));
    pompMesh.rotation.z = -0.04;
    pompMesh.castShadow = true;
    quiff.add(pompMesh);

    rug.add(quiff);
    rug.userData.quiff = quiff;
    head.add(rug);

    /* ---------------- THE RED MAGA CAP (Stage 5 final boss, phase 1) ---------------- */
    const cap = new T.Group();
    const crownDome = new T.Mesh(new T.SphereGeometry(1, 30, 18, 0, TAU_, 0, Math.PI * 0.54), mHat);
    crownDome.scale.set(PX(46.0), PX(34.5), PX(44.5));
    crownDome.position.set(PX(3.0), PX(69.0), 0);
    crownDome.castShadow = true;
    cap.add(crownDome);
    cap.add(mesh(GEO.sphere, mHatD, PX(4.0), PX(2.5), PX(4.0), PX(3.0), PX(104.0), 0));

    // Curved bent baseball visor/brim sitting cleanly above his straight furrowed golden eyebrows
    const brimGeo = new T.BoxGeometry(PX(38), PX(3.5), PX(66), 8, 1, 14);
    const bPos = brimGeo.attributes.position;
    for (let i = 0; i < bPos.count; i++) {
      let bx = bPos.getX(i), by = bPos.getY(i), bz = bPos.getZ(i);
      const zn = bz / PX(33);
      const xn = (PX(19) - bx) / PX(38);
      const roundBack = zn * zn * PX(14.0) * Math.max(0.25, xn);
      bx += roundBack;
      by -= zn * zn * PX(5.4) * (0.3 + 0.7 * xn);
      bPos.setXYZ(i, bx, by, bz);
    }
    brimGeo.computeVertexNormals();
    const brim = new T.Mesh(brimGeo, mHatD);
    brim.position.set(-PX(46.0), PX(74.0), 0);
    brim.rotation.z = 0.12;
    brim.castShadow = true;
    cap.add(brim);

    // Curved front embroidery patch hugging the front red crown panels
    const labelTex = canvasTex(512, 224, (c, w, h) => {
      c.clearRect(0, 0, w, h);
      c.textAlign = 'center'; c.textBaseline = 'middle';
      c.font = "900 116px 'Georgia', 'Times New Roman', serif";
      c.lineWidth = 10; c.strokeStyle = 'rgba(72,6,8,0.85)';
      c.strokeText('MAGA', w / 2, h * 0.44);
      c.fillStyle = '#ffffff';
      c.fillText('MAGA', w / 2, h * 0.44);
      c.font = "700 28px 'Trebuchet MS', sans-serif";
      c.fillStyle = 'rgba(255,244,240,0.92)';
      c.fillText('MAKE AMERICA GREAT AGAIN', w / 2, h * 0.82);
    });
    const labelMat = new T.MeshBasicMaterial({ map: labelTex, transparent: true, depthWrite: false, side: T.DoubleSide });
    labelMat.userData.keepTransparent = true;
    mats.push(labelMat);
    const patchGeo = new T.CylinderGeometry(PX(44.2), PX(46.6), PX(24.5), 18, 1, true, -Math.PI * 0.5 - 0.66, 1.32);
    const patch = new T.Mesh(patchGeo, labelMat);
    patch.position.set(PX(2.5), PX(84.0), 0);
    patch.castShadow = false;
    patch.userData.noShadow = true;
    cap.add(patch);
    head.add(cap);

    torso.add(head);
    inner.add(torso);

    /* ---------------- normalise to the hit box ----------------
       Normalise against the non-cap silhouette height (with quiff visible) so
       the figurine stands at the exact gameplay boss height on the lawn. */
    cap.visible = false;
    inner.updateMatrixWorld(true);
    const box = new T.Box3().setFromObject(inner);
    cap.visible = true;
    const h0 = Math.max(1e-4, box.max.y - box.min.y);
    const WALKER3D_PX = 141;
    const targetPx = WALKER3D_PX * ((t.figCrown || ZT.FIG_PX.crown) / ZT.FIG_PX.crown) * (t.scale || 1);
    const S = PX(targetPx) / h0;
    inner.scale.setScalar(S);
    inner.position.y = -box.min.y * S;

    /* ---------------- SHIMMERING 3D GOLDEN DANCE INVINCIBILITY AURA ----------------
       Visible ONLY while Donald performs a signature move (YMCA, accordion hands,
       OK-pinch, thumbs-up, crowd-point). Uses a crystal-clear Fresnel edge-glow
       energy dome + twin orbiting golden halo rings + ground spotlight + rising
       sparkle motes so his face & dance remain 100% crisp while signaling invincibility!
       Intentionally NOT added to `mats` so hitFlash/opacity loops leave it untouched. */
    const auraGroup = new T.Group();
    auraGroup.visible = false;
    const auraUniforms = {
      uTime: { value: 0 },
      uAlpha: { value: 0 },
      uHit: { value: 0 },
    };
    const auraShellMat = new T.ShaderMaterial({
      uniforms: auraUniforms,
      vertexShader: [
        'varying vec3 vNorm;',
        'varying vec3 vViewDir;',
        'varying float vLocalY;',
        'void main() {',
        '  vLocalY = position.y;',
        '  vec4 mvPos = modelViewMatrix * vec4( position, 1.0 );',
        '  vNorm = normalize( normalMatrix * normal );',
        '  vViewDir = normalize( -mvPos.xyz );',
        '  gl_Position = projectionMatrix * mvPos;',
        '}',
      ].join('\n'),
      fragmentShader: [
        'uniform float uTime;',
        'uniform float uAlpha;',
        'uniform float uHit;',
        'varying vec3 vNorm;',
        'varying vec3 vViewDir;',
        'varying float vLocalY;',
        'void main() {',
        '  float ndv = abs( dot( normalize( vNorm ), normalize( vViewDir ) ) );',
        '  float fres = pow( clamp( 1.0 - ndv, 0.0, 1.0 ), 1.45 );',
        '  float wave = 0.78 + 0.22 * sin( vLocalY * 14.0 - uTime * 6.5 );',
        '  float shimmer = 0.88 + 0.12 * sin( vLocalY * 26.0 + uTime * 11.0 );',
        '  vec3 goldCol = mix( vec3( 1.0, 0.72, 0.08 ), vec3( 1.0, 0.96, 0.62 ), fres * 0.6 + uHit * 0.55 );',
        '  float a = ( fres * 0.92 * wave * shimmer + 0.10 + uHit * 0.36 ) * uAlpha;',
        '  gl_FragColor = vec4( goldCol, clamp( a, 0.0, 0.96 ) );',
        '}',
      ].join('\n'),
      transparent: true,
      depthWrite: false,
      blending: T.NormalBlending,
      side: T.FrontSide,
    });
    // Tall enough to fully envelop both plain Don AND Final Boss Don's red MAGA cap!
    const auraShell = new T.Mesh(new T.SphereGeometry(1, 32, 24), auraShellMat);
    auraShell.scale.set(PX(72), PX(154), PX(72));
    auraShell.position.set(0, PX(130), 0);
    auraShell.userData.noShadow = true;
    auraGroup.add(auraShell);

    const auraRingMat = new T.MeshBasicMaterial({
      color: 0xffd633, transparent: true, opacity: 0.68,
      depthWrite: false, blending: T.NormalBlending, side: T.DoubleSide,
    });
    // Three orbiting golden shield rings (knees, waist, and upper crown halo)
    const auraRing1 = new T.Mesh(new T.TorusGeometry(PX(68), PX(2.0), 8, 44), auraRingMat);
    auraRing1.position.set(0, PX(46), 0);
    auraRing1.rotation.set(Math.PI * 0.46, 0, 0.14);
    auraRing1.userData.noShadow = true;
    auraGroup.add(auraRing1);

    const auraRing2 = new T.Mesh(new T.TorusGeometry(PX(64), PX(1.8), 8, 40), auraRingMat);
    auraRing2.position.set(0, PX(112), 0);
    auraRing2.rotation.set(Math.PI * 0.54, 0, -0.14);
    auraRing2.userData.noShadow = true;
    auraGroup.add(auraRing2);

    const auraRing3 = new T.Mesh(new T.TorusGeometry(PX(58), PX(1.6), 8, 40), auraRingMat);
    auraRing3.position.set(0, PX(208), 0);
    auraRing3.rotation.set(Math.PI * 0.48, 0, 0.12);
    auraRing3.userData.noShadow = true;
    auraGroup.add(auraRing3);

    // Glowing golden ground spotlight ring at his feet
    const groundTex = canvasTex(128, 128, (c, w, h) => {
      const gr = c.createRadialGradient(w / 2, h / 2, w * 0.16, w / 2, h / 2, w * 0.5);
      gr.addColorStop(0.0, 'rgba(255,244,170,0.0)');
      gr.addColorStop(0.55, 'rgba(255,212,52,0.68)');
      gr.addColorStop(0.80, 'rgba(255,184,24,0.92)');
      gr.addColorStop(1.0, 'rgba(255,170,20,0.0)');
      c.fillStyle = gr; c.fillRect(0, 0, w, h);
    });
    const auraBaseMat = new T.MeshBasicMaterial({
      map: groundTex, transparent: true, opacity: 0.9,
      depthWrite: false, blending: T.NormalBlending, side: T.DoubleSide,
    });
    const auraBase = new T.Mesh(new T.CircleGeometry(PX(78), 32), auraBaseMat);
    auraBase.rotation.x = -Math.PI / 2;
    auraBase.position.set(0, PX(2.4), 0);
    auraBase.userData.noShadow = true;
    auraGroup.add(auraBase);

    // 10 soft glowing golden star-sparkle sprites spiraling gently around the outer silhouette!
    const sparkTex = canvasTex(64, 64, (c, w, h) => {
      const cx = w / 2, cy = h / 2;
      const sg = c.createRadialGradient(cx, cy, 0, cx, cy, w * 0.48);
      sg.addColorStop(0.0, 'rgba(255,255,235,1.0)');
      sg.addColorStop(0.28, 'rgba(255,228,110,0.85)');
      sg.addColorStop(0.65, 'rgba(255,190,42,0.22)');
      sg.addColorStop(1.0, 'rgba(255,170,20,0.0)');
      c.fillStyle = sg; c.fillRect(0, 0, w, h);
    });
    const moteMat = new T.SpriteMaterial({
      map: sparkTex, color: 0xffe880, transparent: true, opacity: 0.88,
      depthWrite: false, blending: T.AdditiveBlending,
    });
    const auraMotes = [];
    for (let i = 0; i < 10; i++) {
      const m = new T.Sprite(moteMat);
      m.userData.noShadow = true;
      auraGroup.add(m);
      auraMotes.push({ mesh: m, phase: (i / 10) * TAU_, rad: PX(62 + (i % 3) * 8) });
    }
    inner.add(auraGroup);

    g.traverse(o => { if (o.isMesh) o.castShadow = true; });
    g.traverse(o => { if (o.userData && o.userData.noShadow) o.castShadow = false; });

    return {
      group: g, mats, torso, head,
      legL, legR, kneeL: legLc.knee, kneeR: legRc.knee, footL: legLc.foot, footR: legRc.foot,
      armL, armR, elbowL: armLc.elbow, elbowR: armRc.elbow, handL: armLc.hand, handR: armRc.hand,
      thigh: PX(THIGH), shin: PX(SHIN), ankle: PX(ANKLE),
      handRigL: armLc.rig, handRigR: armRc.rig,
      tieGroup, eyelids,
      aura: { group: auraGroup, uniforms: auraUniforms, ring1: auraRing1, ring2: auraRing2, ring3: auraRing3, ringMat: auraRingMat, base: auraBase, baseMat: auraBaseMat, motes: auraMotes, moteMat },
      headProp: null, held: null, rug, cap, isBoss: true, faceTex,
      innerS: S,
      hipY, shoY: PX(LY.shoulder), headY: TY(LY.head), spec: t,
    };
  }

  function buildZombieModel(z) {
    const ZT = G.ZT;
    const t = ZT.get(z.type);
    if (t.boss) return buildBossModel(z);
    const L = ZT.look(z.type, z.seed === undefined ? 3 : z.seed);
    const b = t.build, bulk = b.bulk;
    const g = new T.Group();
    const mats = [];
    /* Three material factories, because a zombie is THREE materials wearing one
       body: matte cloth, matte-but-warmer skin, and hard metal with a hotter
       toon ramp. `flat` is unlit and reserved for the small high-value details
       (eye whites, pupils, teeth) that must never take the scene's colour cast. */
    const M_ = (c, cls) => { const m = toonZ(expose(c), { cls }); mats.push(m); return m; };
    const MK_ = c => { const m = toonZ(expose(c), { cls: 'metal' }); mats.push(m); return m; };
    const MF_ = c => { const m = flat(c); mats.push(m); return m; };

    // personal grime tint, same rule as the 2D painter
    const tint = (col, f) => {
      const c = new T.Color(col);
      c.r = Math.min(1, c.r * f); c.g = Math.min(1, c.g * f); c.b = Math.min(1, c.b * f);
      return c.getHex();
    };
    const jf = L.grime;
    const isNews = t.id === 'newspaper';
    const isRunner = t.id === 'runner';
    const isBrute = t.id === 'brute';
    const isDigger = t.id === 'digger';

    const mSkin = M_(tint(L.skin.base, jf), 'skin'), mSkinD = M_(tint(L.skin.dark, jf), 'skin'),
          mSkinL = M_(tint(L.skin.light, jf), 'skin');
    const mCloth = M_(tint(L.suit.base, jf)), mClothD = M_(tint(L.suit.dark, jf)),
          mClothL = M_(tint(L.suit.light, jf));
    const mPants = M_(tint(L.pants.base, jf)), mPantsD = M_(tint(L.pants.dark, jf));
    const mShoe = isNews ? M_('#6e4884')
      : isRunner ? M_('#cc2c28')
      : isBrute ? M_('#1e1f24')
      : M_('#422c1b');
    const mShoeD = isRunner ? M_('#f4f2ea') : M_('#241811');
    const mDark = M_('#22201c'), mHairGray = M_('#d8d6ce'), mHairBrown = M_('#5c3820');
    const mBone = MF_('#ece8d6'), mEye = MF_('#faf8f2'), mPup = MF_('#181410'), mGlint = MF_('#ffffff');
    const mMouth = M_('#3d1216'), mTongue = M_('#963a44');
    const mShirt = M_('#f2efe6'), mButton = MK_('#d8cfae');
    const mWhite = M_('#f4f2ec'), mRed = M_('#cc2a24'), mDenim = M_('#334e7c'), mBrass = MK_('#e2b846');
    const mSocket = M_('#5d6e4c');

    // Character-specific procedural costume textures (exact PvZ 1 details!)
    let mTorsoMain = mCloth;
    let mBoxer = mPants;
    if (isBrute) {
      // Football Zombie crimson #99 jersey texture!
      const jTex = canvasTex(256, 256, (c, w, h) => {
        c.fillStyle = '#cc2824'; c.fillRect(0, 0, w, h);
        c.fillStyle = '#f6f5ef';
        c.fillRect(0, h * 0.06, w, 12);
        c.font = "900 108px 'Impact', 'Arial Black', sans-serif";
        c.textAlign = 'center'; c.textBaseline = 'middle';
        c.strokeStyle = '#6c100e'; c.lineWidth = 8;
        c.strokeText('99', w * 0.5, h * 0.54);
        c.fillText('99', w * 0.5, h * 0.54);
      });
      mTorsoMain = new T.MeshToonMaterial({ map: jTex, gradientMap: GRAD_Z });
      rim(mTorsoMain, 0xffd6a8, 2.2, 0.28); mats.push(mTorsoMain);
    } else if (isDigger) {
      // Digger Zombie red-and-black plaid flannel shirt!
      const plTex = canvasTex(128, 128, (c, w, h) => {
        c.fillStyle = '#c43226'; c.fillRect(0, 0, w, h);
        c.fillStyle = 'rgba(28,16,14,0.55)';
        for (let i = 0; i < w; i += 24) { c.fillRect(i, 0, 7, h); c.fillRect(0, i, w, 7); }
        c.fillStyle = 'rgba(255,215,160,0.22)';
        for (let i = 12; i < w; i += 24) { c.fillRect(i, 0, 2, h); c.fillRect(0, i, w, 2); }
      });
      mTorsoMain = new T.MeshToonMaterial({ map: plTex, gradientMap: GRAD_Z });
      rim(mTorsoMain, 0xffd6a8, 2.2, 0.28); mats.push(mTorsoMain);
    } else if (isNews) {
      // Iconic PvZ Newspaper Zombie pink boxers with cute little red hearts!
      const bxTex = canvasTex(128, 128, (c, w, h) => {
        c.fillStyle = '#f5a6b8'; c.fillRect(0, 0, w, h);
        c.fillStyle = '#e0364c';
        for (let r = 0; r < 4; r++) {
          for (let k = 0; k < 4; k++) {
            const hx = (k + (r % 2) * 0.5) * 32 + 12, hy = r * 32 + 14;
            c.beginPath(); c.arc(hx - 4, hy, 4.5, 0, TAU_); c.arc(hx + 4, hy, 4.5, 0, TAU_);
            c.moveTo(hx - 8.5, hy + 1); c.lineTo(hx, hy + 11); c.lineTo(hx + 8.5, hy + 1);
            c.fill();
          }
        }
      });
      mBoxer = new T.MeshToonMaterial({ map: bxTex, gradientMap: GRAD_Z });
      rim(mBoxer, 0xffd6a8, 2.4, 0.22); mats.push(mBoxer);
    }

    const hipY = PX(56 * b.legLen);
    const shoY = hipY + PX(32);
    const shoW = PX(21 * b.shoulder * bulk);
    const legW = PX(7.4 * bulk);
    const THIGH = 26, SHIN = 18, ANKLE = 12;

    /* ---------------- legs (hip → knee → ankle, properly spaced LEFT/RIGHT along ±Z!) ---------------- */
    const mkLeg = (side, back) => {
      const grp = new T.Group();
      grp.position.set(0, hipY, side * PX(7.2 * bulk));
      const matUpper = isNews ? mBoxer : (back ? mPantsD : mPants);
      const matShin = (isNews || isRunner) ? (back ? mSkinD : mSkin)
        : (side < 0 && !isBrute && !isDigger ? (back ? mSkinD : mSkin) : (back ? mPantsD : mPants)); // PvZ Browncoat torn pant cuff!
      const matShoe = back ? mShoeD : mShoe;

      grp.add(mesh(GEO.sphere, matUpper, PX(8.6 * bulk), PX(7.8), PX(8.0), 0, -PX(2), 0));
      if (isNews || isRunner) {
        // Shorts / Boxers upper half + bare green knee/lower thigh
        grp.add(mesh(GEO.cylHi, matUpper, legW * 1.15, PX(14), legW * 1.15, 0, -PX(8.5), 0));
        grp.add(mesh(GEO.capsule, back ? mSkinD : mSkin, legW * 0.78, PX(10), legW * 0.78, 0, -PX(20), 0));
      } else {
        grp.add(mesh(GEO.capsule, matUpper, legW, PX(14), legW, 0, -PX(13.5), 0));
        if (isBrute) grp.add(mesh(GEO.box, mRed, PX(2.4), PX(20), PX(2.2), 0, -PX(13), side * PX(legW * 0.95)));
      }

      const knee = new T.Group(); knee.position.set(0, -PX(THIGH), 0);
      knee.add(mesh(GEO.sphereLo, matShin, PX(6.4 * bulk), PX(6.0), PX(6.2), 0, 0, 0));
      knee.add(mesh(GEO.capsule, matShin, legW * 0.82, PX(9), legW * 0.82, 0, -PX(9), 0));
      if (isRunner) {
        // Pole Vaulter iconic white tube socks with red stripes!
        knee.add(mesh(GEO.cylHi, mWhite, legW * 0.88, PX(11), legW * 0.88, 0, -PX(11), 0));
        knee.add(mesh(GEO.cylHi, mRed, legW * 0.91, PX(2.2), legW * 0.91, 0, -PX(7.2), 0));
      } else if (!isNews) {
        const cuff = mesh(GEO.torusHi, matUpper, PX(7.2), PX(7.2), PX(4.4), 0, -PX(15.5), 0);
        cuff.rotation.x = Math.PI / 2; knee.add(cuff);
      }

      const foot = new T.Group(); foot.position.set(0, -PX(SHIN), 0);
      foot.add(mesh(GEO.sphereLo, matShoe, PX(6.4), PX(5.4), PX(6.6), -PX(1), -PX(0.6), 0));
      foot.add(mesh(GEO.box, matShoe, PX(11), PX(6.4), PX(9.4), -PX(2.6), -PX(6.4), 0));
      foot.add(mesh(GEO.sphere, isRunner ? mWhite : matShoe, PX(5.4), PX(4.4), PX(7.4), -PX(8), -PX(7.6), 0));
      foot.add(mesh(GEO.box, mBone, PX(21), PX(2.2), PX(11.6), -PX(3.4), -PX(9.6), 0));
      foot.add(mesh(GEO.box, isBrute ? mDark : mShoeD, PX(21.6), PX(3.0), PX(11.2), -PX(3.4), -PX(11.7), 0));
      foot.add(mesh(GEO.box, mShoeD, PX(4.6), PX(5.2), PX(8.4), PX(2.4), -PX(8.4), 0));
      knee.add(foot);
      grp.add(knee);
      return { grp, knee, foot };
    };
    const legLc = mkLeg(1, false), legRc = mkLeg(-1, true);
    const legL = legLc.grp, legR = legRc.grp;
    g.add(legL); g.add(legR);

    /* ---------------- torso (character-specific PvZ costumes!) ---------------- */
    const torso = new T.Group(); torso.position.set(0, hipY, 0);
    // Chest depth along X (front-to-back), shoulder breadth along Z (left-to-right)!
    const chestX = PX(12.2 * bulk), chestZ = shoW * 0.84;
    torso.add(mesh(GEO.sphere, isNews ? mBoxer : mPants, PX(11.8 * bulk), PX(11.0), PX(13.8 * bulk), 0, PX(4), 0));
    torso.add(mesh(GEO.taper, mTorsoMain, chestX, PX(31), chestZ, 0, PX(20), 0));
    for (const s of [-1, 1]) {
      torso.add(mesh(GEO.sphere, isRunner ? mSkin : mCloth, PX(9.2 * bulk), PX(8.6), PX(9.8), -PX(0.5), PX(33.5), s * PX(13.5 * b.shoulder)));
    }
    if (isBrute) {
      // Football #99 front plate standing cleanly proud of the crimson jersey
      const nPlate = new T.Mesh(new T.PlaneGeometry(PX(19), PX(19)), mTorsoMain);
      nPlate.position.set(-PX(13.6 * bulk), PX(22), 0); nPlate.rotation.y = -Math.PI / 2;
      torso.add(nPlate);
      const belt = mesh(GEO.torusHi, mWhite, PX(12.4 * bulk), PX(14.0 * bulk), PX(4.2), 0, PX(6.5), 0);
      belt.rotation.x = Math.PI / 2; torso.add(belt);
    } else if (isDigger) {
      // Iconic PvZ Digger blue denim bib overalls + brass suspender buttons!
      torso.add(mesh(GEO.box, mDenim, PX(4.0), PX(24), PX(18 * bulk), -PX(11.5 * bulk), PX(17), 0));
      for (const s of [-1, 1]) {
        torso.add(mesh(GEO.box, mDenim, PX(16), PX(18), PX(3.6), 0, PX(27), s * PX(8.2)));
        torso.add(mesh(GEO.sphereLo, mBrass, PX(2.2), PX(2.2), PX(2.2), -PX(13.6 * bulk), PX(25.5), s * PX(6.2)));
      }
      const belt = mesh(GEO.torusHi, mDark, PX(12.2 * bulk), PX(13.8 * bulk), PX(4.4), 0, PX(6.5), 0);
      belt.rotation.x = Math.PI / 2; torso.add(belt);
    } else if (isRunner) {
      // Pole Vaulter 80s athletic tank top with crisp white side stripes!
      for (const s of [-1, 1]) {
        torso.add(mesh(GEO.box, mWhite, PX(4.0), PX(28), PX(2.2), -PX(1), PX(20), s * PX(15.5)));
      }
      const trim = mesh(GEO.torusHi, mWhite, PX(9.8), PX(10.8), PX(3.2), 0, PX(34.5), 0);
      trim.rotation.x = Math.PI / 2; torso.add(trim);
    } else {
      // Browncoat & Newspaper: open jacket/vest + crisp white shirt V + lapels + snug belt!
      torso.add(mesh(GEO.sphere, mClothD, PX(12.4 * bulk), PX(5.2), PX(14.2 * bulk), 0, PX(5), 0));
      const belt = mesh(GEO.torusHi, mDark, PX(11.8 * bulk), PX(13.6 * bulk), PX(4.4), 0, PX(6.5), 0);
      belt.rotation.x = Math.PI / 2; torso.add(belt);
      torso.add(mesh(GEO.box, mButton, PX(2.4), PX(4.8), PX(6.0), -PX(12.6 * bulk), PX(6.5), 0));
      torso.add(mesh(GEO.box, mShirt, PX(3.6), PX(24), PX(13.5), -PX(11.6 * bulk), PX(22), 0));
      for (const s of [-1, 1]) {
        const lap = mesh(GEO.taper, mClothD, PX(4.0), PX(26), PX(3.2), -PX(12.2 * bulk), PX(22), s * PX(7.2));
        lap.rotation.x = s * 0.28; lap.rotation.z = 0.14; torso.add(lap);
      }
      const collar = mesh(GEO.torusHi, mShirt, PX(9.2), PX(10.2), PX(5.0), 0, PX(34.5), 0);
      collar.rotation.x = Math.PI / 2; torso.add(collar);
      if (isNews) {
        // Grandpa black tie on Newspaper Zombie
        torso.add(mesh(GEO.box, mDark, PX(2.6), PX(18), PX(4.2), -PX(13.6 * bulk), PX(21), 0));
      }
    }
    if (t.props.includes('tie')) ZPROP3D.tie(torso, M_, PX(32));
    if (t.props.includes('pads')) ZPROP3D.pads(torso, M_, PX(32));

    /* ---------------- arms (shoulder → elbow → hand, authentic sleeve lengths per PvZ type!) ---------------- */
    const mkArm = (side, back) => {
      const grp = new T.Group();
      grp.position.set(-PX(2), PX(31), side * PX(13.5 * b.shoulder));
      const matUp = isRunner ? (back ? mSkinD : mSkin) : (back ? mClothD : mCloth);
      const matLo = (isRunner || isBrute || isDigger) ? (back ? mSkinD : mSkin)
        : (isNews ? mShirt : (back ? mClothD : mCloth)); // Browncoats wear full sleeves!
      const matS = back ? mSkinD : mSkin;
      grp.add(mesh(GEO.sphere, matUp, PX(9.0), PX(8.2), PX(9.0), 0, 0, 0));
      grp.add(mesh(GEO.capsule, matUp, PX(6.4), PX(10), PX(6.4), 0, -PX(13), 0));
      if (!isRunner) {
        const cuff = mesh(GEO.torusHi, isBrute ? mWhite : matUp, PX(7.2), PX(7.2), PX(4.2), 0, -PX(20.5), 0);
        cuff.rotation.x = Math.PI / 2; grp.add(cuff);
      }
      const elbow = new T.Group(); elbow.position.set(0, -PX(24), 0);
      elbow.add(mesh(GEO.sphereLo, matLo, PX(6.0), PX(5.8), PX(6.0), 0, 0, 0));
      elbow.add(mesh(GEO.capsule, matLo, PX(5.6), PX(8.5), PX(5.6), 0, -PX(8.5), 0));
      if (!isRunner && !isBrute && !isDigger) {
        const wc = mesh(GEO.torusHi, mShirt, PX(5.8), PX(5.8), PX(2.8), 0, -PX(15.5), 0);
        wc.rotation.x = Math.PI / 2; elbow.add(wc);
      }
      const hand = new T.Group(); hand.position.set(0, -PX(18), 0);
      hand.add(mesh(GEO.sphere, matS, PX(6.4), PX(5.6), PX(7.4), -PX(1), -PX(2), 0));
      const th = mesh(GEO.capsule, matS, PX(2.4), PX(3.4), PX(2.4), -PX(5), -PX(5.2), side * PX(4.8));
      th.rotation.z = -0.55; th.rotation.x = side * 0.6; hand.add(th);
      for (let i = 0; i < 3; i++) {
        const f = mesh(GEO.capsule, matS, PX(2.5), PX(5.8), PX(2.5), -PX(4.2), -PX(8.0), (i - 1) * PX(3.9));
        f.rotation.z = -0.24 - i * 0.05; hand.add(f);
      }
      elbow.add(hand);
      grp.add(elbow);
      return { grp, elbow, hand };
    };
    const armLc = mkArm(1, false), armRc = mkArm(-1, true);
    const armL = armLc.grp, armR = armRc.grp;
    torso.add(armL); torso.add(armR);

    /* ---------------- CLASSIC PvZ ZOMBIE HEAD (gaunt skull, hooded recessed eyes, slack jaw) ---------------- */
    const head = new T.Group(); head.position.set(0, PX(42), 0);
    const sk = b.headScale;
    head.add(mesh(GEO.cylHi, mSkinD, PX(5.8), PX(13), PX(5.8), PX(0.5), -PX(5), 0));              // thin undead neck
    // Classic PvZ elongated skull cranium: fuller rounded dome tapering into gaunt sunken cheeks
    head.add(mesh(GEO.sphereHi, mSkin, PX(16.8 * sk), PX(17.8 * sk), PX(15.6 * sk), PX(1.6 * sk), PX(16.6 * sk), 0));
    head.add(mesh(GEO.sphere, mSkinD, PX(14.4 * sk), PX(13.2 * sk), PX(13.8 * sk), PX(5.2 * sk), PX(13.6 * sk), 0));
    // Pronounced overhanging PvZ brow ridge casting shade over the eye sockets
    head.add(mesh(GEO.sphere, mSkin, PX(11.6 * sk), PX(4.4 * sk), PX(14.4 * sk), -PX(6.4 * sk), PX(18.0 * sk), 0));
    head.add(mesh(GEO.sphere, mSkinD, PX(10.8 * sk), PX(2.8 * sk), PX(13.6 * sk), -PX(7.2 * sk), PX(16.2 * sk), 0));
    // Upper muzzle & gaunt cheekbones + dark sunken cheek hollows + low ears
    head.add(mesh(GEO.sphere, mSkin, PX(10.8 * sk), PX(6.8 * sk), PX(11.8 * sk), -PX(6.4 * sk), PX(3.8 * sk), 0));
    for (const s of [-1, 1]) {
      // prominent gaunt cheekbone
      head.add(mesh(GEO.sphere, mSkin, PX(5.2 * sk), PX(3.8 * sk), PX(5.4 * sk), -PX(10.6 * sk), PX(5.2 * sk), s * PX(9.0 * sk)));
      // sunken dark hollow under cheekbone
      head.add(mesh(GEO.sphereLo, mSkinD, PX(4.4 * sk), PX(3.4 * sk), PX(3.0 * sk), -PX(8.4 * sk), PX(1.6 * sk), s * PX(11.0 * sk)));
      // classic low PvZ ear
      head.add(mesh(GEO.sphereLo, mSkin, PX(3.8 * sk), PX(5.4 * sk), PX(2.8 * sk), PX(2.4 * sk), PX(9.6 * sk), s * PX(15.2 * sk)));
      head.add(mesh(GEO.sphereLo, mSkinD, PX(2.0 * sk), PX(3.0 * sk), PX(1.4 * sk), PX(2.4 * sk), PX(9.6 * sk), s * PX(16.2 * sk)));
    }
    // Compact upturned PvZ stub nose with recessed dark nostrils (never a giant clown ball)
    head.add(mesh(GEO.sphere, mSkinL, PX(3.4 * sk), PX(2.7 * sk), PX(3.6 * sk), -PX(15.0 * sk), PX(5.4 * sk), 0));
    for (const s of [-1, 1]) {
      head.add(mesh(GEO.sphereLo, mDark, PX(1.0 * sk), PX(0.95 * sk), PX(0.95 * sk), -PX(17.1 * sk), PX(4.4 * sk), s * PX(1.4 * sk)));
    }

    // HINGED SLACK PvZ JAW (bobs when shambling, drops wide when shocked/enraged!)
    const jaw = new T.Group();
    jaw.position.set(-PX(3.8 * sk), -PX(1.6 * sk), 0);
    jaw.add(mesh(GEO.sphere, mSkin, PX(11.6 * sk), PX(6.8 * sk), PX(11.6 * sk), -PX(4.2 * sk), -PX(4.2 * sk), 0));
    jaw.add(mesh(GEO.sphere, mSkinD, PX(7.0 * sk), PX(2.8 * sk), PX(7.8 * sk), -PX(7.8 * sk), -PX(9.6 * sk), 0));
    jaw.add(mesh(GEO.sphereLo, mMouth, PX(8.6 * sk), PX(4.8 * sk), PX(10.6 * sk), -PX(8.2 * sk), -PX(2.4 * sk), 0));
    jaw.add(mesh(GEO.sphere, mTongue, PX(4.4 * sk), PX(1.8 * sk), PX(6.2 * sk), -PX(10.0 * sk), -PX(4.8 * sk), 0));
    // Classic PvZ sparse crooked yellowed teeth (distinctive gap-toothed undead grin)
    const tSpecs = [
      [-5.6, -0.5, 2.7], [-1.8, -0.9, 3.3], [2.4, -0.4, 2.9], [5.8, -0.8, 2.4],
    ];
    for (const [tz, ty, th] of tSpecs) {
      jaw.add(mesh(GEO.box, mBone, PX(2.2 * sk), PX(th * sk), PX(2.3 * sk), -PX(12.0 * sk), PX((ty - 4.6) * sk), PX(tz * sk)));
    }
    head.add(jaw);
    // Upper lip fold + 3 uneven yellowed upper buck teeth
    head.add(mesh(GEO.sphere, mSkinD, PX(4.2 * sk), PX(1.8 * sk), PX(9.6 * sk), -PX(13.6 * sk), PX(0.4 * sk), 0));
    head.add(mesh(GEO.box, mBone, PX(2.3 * sk), PX(3.5 * sk), PX(2.5 * sk), -PX(15.2 * sk), -PX(1.3 * sk), -PX(3.2 * sk)));
    head.add(mesh(GEO.box, mBone, PX(2.1 * sk), PX(2.7 * sk), PX(2.2 * sk), -PX(15.3 * sk), -PX(1.1 * sk), PX(0.4 * sk)));
    head.add(mesh(GEO.box, mBone, PX(2.3 * sk), PX(3.1 * sk), PX(2.4 * sk), -PX(15.1 * sk), -PX(1.4 * sk), PX(3.6 * sk)));

    // CLASSIC PvZ RECESSED HOODED EYES — warm ivory sclera nestled inside dark orbital
    // sockets with heavy drooping upper eyelids & under-eye bags (clear PvZ read, NO bulging googly balls!)
    const scleraMat = MF_('#f0ebd2');
    const mLid = mSkinD;
    for (const [s, eSc, lidDrop, pOffY] of [[1, 1.06, 0.16, 0.15], [-1, 0.92, 0.30, -0.25]]) {
      const ez = s * PX(6.3 * sk);
      const ey = PX(11.0 * sk);
      // 1. Soft dark recessed eye socket hollow
      head.add(mesh(GEO.sphereLo, mSocket, PX(4.4 * sk * eSc), PX(5.9 * sk * eSc), PX(5.6 * sk * eSc), -PX(12.2 * sk), ey, ez));
      // 2. Flattened, recessed warm-ivory eyeball seated cleanly inside the socket (never bulging out!)
      head.add(mesh(GEO.sphereHi, scleraMat, PX(3.3 * sk * eSc), PX(4.9 * sk * eSc), PX(4.7 * sk * eSc), -PX(14.0 * sk), ey, ez));
      // 3. Sleepy drooping PvZ upper eyelid resting across top ~28% of eye + crisp lash line
      const lid = mesh(GEO.sphere, mLid, PX(3.6 * sk * eSc), PX(2.5 * sk * eSc), PX(5.0 * sk * eSc),
        -PX(14.1 * sk), ey + PX((3.6 - lidDrop * 1.4) * sk * eSc), ez);
      lid.rotation.x = s * (isBrute ? 0.30 : 0.14);
      lid.rotation.z = -0.14;
      head.add(lid);
      const lash = mesh(GEO.box, mDark, PX(1.1 * sk), PX(0.85 * sk), PX(4.7 * sk * eSc),
        -PX(16.1 * sk), ey + PX((2.55 - lidDrop * 1.3) * sk * eSc), ez);
      lash.rotation.x = s * (isBrute ? 0.30 : 0.14);
      head.add(lash);
      // 4. Soft under-eye zombie bag
      head.add(mesh(GEO.sphereLo, mSkinD, PX(2.5 * sk * eSc), PX(1.4 * sk * eSc), PX(4.4 * sk * eSc),
        -PX(14.1 * sk), ey - PX(4.1 * sk * eSc), ez));
      // 5. Crisp dark PvZ pupil flush on cornea (classic vacant undead gaze)
      head.add(mesh(GEO.sphereLo, mPup, PX(1.2 * sk), PX(2.05 * sk), PX(2.05 * sk),
        -PX((14.0 + 2.8 * eSc) * sk), ey + PX(pOffY * sk), ez - s * PX(0.35 * sk)));
      head.add(mesh(GEO.sphereLo, mGlint, PX(0.55 * sk), PX(0.60 * sk), PX(0.60 * sk),
        -PX((14.2 + 3.1 * eSc) * sk), ey + PX((pOffY + 0.85) * sk), ez - s * PX(0.9 * sk)));
      if (isBrute) {
        // Football Zombie fierce furrowed brow + black eye-black streaks under recessed eyes
        const fb = mesh(GEO.box, mDark, PX(2.8), PX(2.2), PX(7.2), -PX(16.4 * sk), PX(15.6 * sk), ez);
        fb.rotation.x = s * 0.28; head.add(fb);
        head.add(mesh(GEO.box, mDark, PX(1.8), PX(1.8), PX(6.4), -PX(15.8 * sk), PX(5.6 * sk), ez));
      }
    }

    // CHARACTER-SPECIFIC HAIR & FACIAL ACCESSORIES
    let glasses = null;
    if (isNews) {
      // Newspaper Zombie: balding scalp + fluffy grey-white grandpa side hair + snug round spectacles!
      for (const s of [-1, 1]) {
        head.add(mesh(GEO.sphere, mHairGray, PX(8.6 * sk), PX(6.8 * sk), PX(6.2 * sk), PX(2.2 * sk), PX(18 * sk), s * PX(15.8 * sk)));
        head.add(mesh(GEO.sphere, mHairGray, PX(6.8 * sk), PX(5.8 * sk), PX(5.2 * sk), PX(9 * sk), PX(15 * sk), s * PX(14.0 * sk)));
      }
      head.add(mesh(GEO.sphere, mHairGray, PX(8 * sk), PX(6 * sk), PX(13.6 * sk), PX(14.5 * sk), PX(14 * sk), 0));
      glasses = new T.Group();
      glasses.position.set(-PX(17.4 * sk), PX(10.4 * sk), 0);
      for (const s of [-1, 1]) {
        const rimG = mesh(GEO.torusHi, mDark, PX(4.9 * sk), PX(4.9 * sk), PX(1.4 * sk), 0, 0, s * PX(6.3 * sk));
        rimG.rotation.y = Math.PI / 2; glasses.add(rimG);
      }
      glasses.add(mesh(GEO.box, mDark, PX(1.3), PX(1.3), PX(3.4), 0, PX(0.8), 0)); // nose bridge
      head.add(glasses);
    } else if (isRunner) {
      // Pole Vaulter: 1980s flowing chestnut-brown mullet hair (sits neatly above his red-white headband!)
      head.add(mesh(GEO.sphere, mHairBrown, PX(15 * sk), PX(8.5 * sk), PX(16 * sk), PX(4 * sk), PX(29 * sk), 0));
      for (let i = 0; i < 4; i++) {
        const lock = mesh(GEO.capsule, mHairBrown, PX(4.5 * sk), PX(16 * sk), PX(4.5 * sk),
          PX((16 + (i % 2) * 3) * sk), PX(12 * sk), (i - 1.5) * PX(6.5 * sk));
        lock.rotation.z = 0.28; head.add(lock);
      }
    } else if (isDigger) {
      // Digger Zombie: thick bushy brown miner's mustache snug across upper lip!
      for (const s of [-1, 1]) {
        const stache = mesh(GEO.capsule, mHairBrown, PX(3.0 * sk), PX(7.2 * sk), PX(3.2 * sk), -PX(16.0 * sk), PX(1.2 * sk), s * PX(5.0 * sk));
        stache.rotation.x = s * (Math.PI * 0.5 - 0.28);
        head.add(stache);
      }
    } else if (!isBrute && !t.headArmor) {
      // Iconic PvZ Browncoat: 4 short limp wispy hairs swept softly back on his bald green dome!
      for (let i = 0; i < 4; i++) {
        const strand = mesh(GEO.capsule, mDark, PX(0.95), PX(5.5 + (i % 2) * 1.5), PX(0.95),
          PX((i - 1.5) * 3.8 + 2), PX(30.5 * sk), (i - 1.5) * PX(3.0));
        strand.rotation.z = -1.05 - (i % 2) * 0.18;  // swept gently backward (+X), never sticking straight up!
        strand.rotation.x = (i - 1.5) * 0.18;
        head.add(strand);
      }
    }

    // head armour / headwear
    let headProp = null;
    for (const pid of t.props) {
      if (HEAD_PROP_IDS[pid]) headProp = ZPROP3D[pid](head, M_, MK_);
    }
    torso.add(head);
    head.scale.setScalar(1.08);

    /* ---------------- held props ---------------- */
    let held = null;
    for (const pid of ['screen', 'paper', 'pole', 'pick', 'flag']) {
      if (t.props.includes(pid)) held = ZPROP3D[pid](g, M_, MK_);
    }
    if (held) g.add(held);

    g.add(torso);
    g.scale.setScalar(t.scale * 1.07);
    g.traverse(o => {
      if (!o.isMesh) return;
      const gm = o.geometry;
      if (!gm.boundingSphere) gm.computeBoundingSphere();
      const sc = Math.max(Math.abs(o.scale.x), Math.abs(o.scale.y), Math.abs(o.scale.z));
      o.castShadow = gm.boundingSphere.radius * sc > PX(6);
    });
    g.traverse(o => { if (o.userData && o.userData.noShadow) o.castShadow = false; });

    return {
      group: g, mats, torso, head, jaw, glasses, scleraMat,
      legL, legR, kneeL: legLc.knee, kneeR: legRc.knee, footL: legLc.foot, footR: legRc.foot,
      armL, armR, elbowL: armLc.elbow, elbowR: armRc.elbow, handL: armLc.hand, handR: armRc.hand,
      thigh: PX(THIGH), shin: PX(SHIN), ankle: PX(ANKLE),
      headProp, held, baseSkin: L.skin,
      hipY, shoY, spec: t,
    };
  }

  function buildZombieBlob(z) {
    const t = z && G.ZT ? G.ZT.get(z.type) : null;
    if (t && t.boss) return makeBlob(PX(46 * (t.scale || 1)));
    return makeBlob(PX(17 * (t ? t.build.bulk : 1)));
  }

  function buildPultModel() {
    const g = new T.Group();
    const mats = [];
    const M_ = (c, cls) => { const m = toon(c, { cls }); mats.push(m); return m; };
    const MK_ = c => M_(c, 'metal');
    const mPot = M_(0xb85c2e), mPotD = M_(0x94461e), mPotL = M_(0xd2763c);
    const mWood = M_(0x8a6a3c), mWoodD = M_(0x6e522e), mWoodL = M_(0xa07c48);
    const mGreen = M_(0x3e8c38), mLeaf = M_(0x4aa440), mLeafD = M_(0x2f6f2c);
    const mSoil = M_(0x50391f), mSoilD = M_(0x3b2a15);
    const mIron = MK_(0x6b7480), mIronD = MK_(0x4b525c), mBolt = MK_(0xa8b0b8);
    const mRope = M_(0xc9a860);

    /* ---- base: a timber skid with iron brackets. The old pult sat on nothing,
       which is why it read as a floating urn rather than a machine. ---- */
    for (const s of [-1, 1]) {
      g.add(mesh(GEO.box, mWoodD, PX(54), PX(6), PX(7), 0, PX(3), s * PX(17)));
      for (let i = -1; i <= 1; i++) {
        g.add(mesh(GEO.cyl, mBolt, PX(1.6), PX(2.4), PX(1.6), i * PX(16), PX(6.6), s * PX(17)));
      }
    }
    g.add(mesh(GEO.box, mWood, PX(10), PX(5), PX(38), -PX(20), PX(6.5), 0));      // cross brace
    g.add(mesh(GEO.box, mWood, PX(10), PX(5), PX(38), PX(20), PX(6.5), 0));
    for (const s of [-1, 1]) g.add(mesh(GEO.box, mIron, PX(3), PX(9), PX(9), -PX(20), PX(6.5), s * PX(15)));  // corner straps

    /* ---- pot: urn with a rim lip and a foot ring ---- */
    const pot = mesh(GEO.sphere, mPot, PX(40), PX(30), PX(34), 0, PX(26), 0);
    g.add(pot);
    g.add(mesh(GEO.cyl, mPotD, PX(26), PX(10), PX(26), 0, PX(5), 0));            // foot
    g.add(mesh(GEO.cyl, mPot, PX(30), PX(4), PX(29), 0, PX(2), 0));              // foot flange
    const rim = mesh(GEO.torusHi, mPotL, PX(33), PX(31), PX(9), 0, PX(47), 0);   // rim lip
    rim.rotation.x = Math.PI / 2; g.add(rim);
    // terracotta highlight band + a fired crack
    const band = mesh(GEO.torusHi, mPotL, PX(37), PX(33), PX(3), 0, PX(24), 0);
    band.rotation.x = Math.PI / 2; g.add(band);
    const crack = mesh(GEO.box, mPotD, PX(1.4), PX(16), PX(1.2), PX(33), PX(22), PX(6));
    crack.rotation.z = 0.35; g.add(crack);

    /* ---- soil: mulch surface, clods and a couple of pebbles ---- */
    g.add(mesh(GEO.cyl, mSoil, PX(30), PX(6), PX(27), 0, PX(48), 0));
    for (let i = 0; i < 7; i++) {
      const a = i * 0.9, r = PX(9 + (i % 3) * 5);
      g.add(mesh(GEO.sphereLo, i % 2 ? mSoilD : mSoil, PX(4 + (i % 3)), PX(2.2), PX(4 + (i % 2)),
        Math.cos(a) * r, PX(50), Math.sin(a) * r * 0.85));
    }

    /* ---- vine leaves hugging the urn shoulders (two greens, two sizes) ---- */
    for (const [a, s, mat] of [[0.5, 1.15, mLeaf], [2.4, 1.25, mLeafD], [4.1, 1.0, mLeaf], [5.5, 0.85, mLeafD], [1.5, 0.7, mLeafD]]) {
      const leaf = mesh(GEO.sphere, mat, PX(13) * s, PX(4.5), PX(9) * s, Math.cos(a) * PX(34), PX(42), Math.sin(a) * PX(28) * 0.8 + PX(6));
      leaf.rotation.y = -a;
      g.add(leaf);
    }
    // tendril curl
    for (let i = 0; i < 4; i++) {
      g.add(mesh(GEO.sphereLo, mLeafD, PX(2.2), PX(2.2), PX(2.2), PX(28) + PX(i * 2.4), PX(54) + PX(i * 2.6), PX(16) + PX(i * 1.6)));
    }

    /* ---- face on +z (the player's side). Bigger and glossier than the old
       build: the melon-pult is the character the player stares at all game, so
       it gets a glint on each eye, an underbite and a highlight on the brow. */
    const mEye = M_(0xf8f5ea), mGlint = M_(0xffffff), mPup = M_(0x14140e);
    const mBrow = M_(0x2e5a28), mTooth = M_(0xf0ece0), mMouth = M_(0x54301a);
    for (const s of [-1, 1]) {
      g.add(mesh(GEO.sphere, mEye, PX(9), PX(10.5), PX(6.4), s * PX(14), PX(30), PX(30)));
      g.add(mesh(GEO.sphere, mPup, PX(3.8), PX(4.2), PX(2.8), s * PX(14), PX(29.6), PX(35)));
      g.add(mesh(GEO.sphereLo, mGlint, PX(1.3), PX(1.4), PX(1), s * PX(16.4), PX(33), PX(35.4)));
      const brow = mesh(GEO.box, mBrow, PX(14), PX(3.2), PX(3.6), s * PX(14), PX(39.5), PX(32));
      brow.rotation.z = s * 0.20; g.add(brow);          // determined
    }
    g.add(mesh(GEO.box, mMouth, PX(17), PX(4.6), PX(3.2), 0, PX(15), PX(33)));    // gritted mouth
    g.add(mesh(GEO.box, mTooth, PX(3), PX(2.6), PX(2.4), -PX(4), PX(16.6), PX(33.6)));
    g.add(mesh(GEO.box, mTooth, PX(3), PX(2.6), PX(2.4), PX(4), PX(16.6), PX(33.6)));
    g.add(mesh(GEO.sphere, mLeaf, PX(11), PX(5.5), PX(7), PX(6), PX(52), PX(4)));  // hair tuft

    /* ---- yoke + axle ---- */
    g.add(mesh(GEO.box, mWoodD, PX(6), PX(42), PX(4), -PX(8), PX(62), PX(13)));
    g.add(mesh(GEO.box, mWoodD, PX(6), PX(42), PX(4), -PX(8), PX(62), -PX(13)));
    g.add(mesh(GEO.box, mWood, PX(4), PX(10), PX(30), -PX(8), PX(58), 0));       // yoke cross-tie
    for (const s of [-1, 1]) g.add(mesh(GEO.cyl, mBolt, PX(1.5), PX(3), PX(1.5), -PX(8), PX(52), s * PX(13)));
    g.add(mesh(GEO.cyl, mWood, PX(3), PX(30), PX(3), -PX(8), PX(80), 0));
    g.add(mesh(GEO.cyl, mIron, PX(3.6), PX(3), PX(3.6), -PX(8), PX(80), PX(15))); // axle bearing
    g.add(mesh(GEO.cyl, mIron, PX(3.6), PX(3), PX(3.6), -PX(8), PX(80), -PX(15)));
    R3._pultAxle = new T.Vector3(-PX(8), PX(80), 0);

    /* ---- throwing arm: tapered beam, iron bands, rope lashing, scoop ---- */
    const arm = new T.Group();
    arm.position.copy(R3._pultAxle);
    const beam = mesh(GEO.taper, mWood, PX(4.6), PX(66), PX(4.6), PX(29), 0, 0);
    beam.rotation.z = Math.PI / 2; arm.add(beam);    // tapered beam, thick at the hub
    for (const dx of [PX(14), PX(30), PX(46)]) {
      const band = mesh(GEO.torusHi, mIron, PX(5.2), PX(5.2), PX(3), dx, 0, 0);
      band.rotation.y = Math.PI / 2; arm.add(band);
    }
    const pivot = mesh(GEO.cyl, mIronD, PX(7), PX(17), PX(7), 0, 0, 0);
    pivot.rotation.x = Math.PI / 2; arm.add(pivot);                             // pivot hub
    // scoop: boarded basket with a rope lashing and a leather lip
    arm.add(mesh(GEO.box, mWoodD, PX(15), PX(3.4), PX(19), PX(60), -PX(2.5), 0));
    arm.add(mesh(GEO.box, mWoodD, PX(2.6), PX(7), PX(19), PX(66.5), 0, 0));
    arm.add(mesh(GEO.box, mWoodD, PX(2.6), PX(7), PX(19), PX(53.5), 0, 0));
    arm.add(mesh(GEO.box, mWoodL, PX(13), PX(1.6), PX(17), PX(60), PX(1.2), 0));  // scoop lip
    for (const s of [-1, 1]) {
      const rope = mesh(GEO.torusHi, mRope, PX(9.5), PX(8), PX(2), PX(60), -PX(4), s * PX(17));
      rope.rotation.y = Math.PI / 2; arm.add(rope);
    }
    // stone counterweight, lashed
    arm.add(mesh(GEO.iron, mIron, PX(12), PX(11), PX(11), -PX(12), -PX(5), 0));
    const lash = mesh(GEO.torusHi, mRope, PX(6.5), PX(6), PX(2.2), -PX(12), -PX(5), 0);
    lash.rotation.y = Math.PI / 2; arm.add(lash);
    g.add(arm);

    // held melon in scoop
    const heldMelon = new T.Mesh(GEO.melon, melonMaterial());
    heldMelon.scale.setScalar(PX(15));
    heldMelon.position.set(PX(60), PX(5), 0);
    heldMelon.castShadow = true;
    arm.add(heldMelon);

    // held iron shell in scoop (shown when Iron Munition is armed)
    const heldIron = new T.Mesh(GEO.iron, toon(0x475161));
    heldIron.scale.setScalar(PX(16.5));
    heldIron.position.set(PX(60), PX(6), 0);
    heldIron.castShadow = true;
    heldIron.visible = false;
    arm.add(heldIron);

    g.traverse(o => { if (o.isMesh) o.castShadow = true; });
    return { group: g, arm, heldMelon, heldIron, mats };
  }

  function buildTombstoneModel(dmg) {
    // Proportional to the cast: a walker renders ≈16.5wu tall (Box3), so the
    // stone stands ≈9.4wu — 0.57×, the PvZ gravestone read. (The old 4.2wu
    // model made gameplay stones read as pebbles next to the zombies they
    // share a lane with.) STONE_BLOCK_H in game.js is the same height in
    // Board units, so the block ceiling sits just above the visible cap —
    // the same mesh-sits-inside-its-box convention every zombie uses.
    const g = new T.Group();
    const mStone = toon(0x9aa396), mStoneD = toon(0x7d867a);
    g.add(mesh(GEO.box, mStone, PX(46), PX(60), PX(10), 0, PX(30), 0));
    const top = mesh(GEO.cyl, mStone, PX(23), PX(9), PX(23), 0, PX(60), 0);
    top.rotation.x = Math.PI / 2;
    g.add(top);
    g.add(mesh(GEO.box, mStoneD, PX(56), PX(6), PX(15), 0, PX(3), 0));
    if (dmg > 0) g.rotation.z = 0.06 * dmg;
    g.traverse(o => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; } });
    return g;
  }

  /* ================= BOARD CALIBRATION ================= */
  function project(v3) {
    const p = v3.clone().project(R3.camera);
    return { x: (p.x * 0.5 + 0.5) * 1280, y: (-p.y * 0.5 + 0.5) * 720 };
  }
  R3.project = project;

  function calibrateBoard() {
    const B = G.Board;
    for (let r = 0; r < 4; r++) {
      const p0 = project(worldPos(4.5, r, 0));
      const p1 = project(worldPos(5.5, r, 0));
      B.laneY[r] = p0.y;
      // TRUE projected scale — no normalisation: every world-anchored overlay
      // (popups, bars, aim arc) must sit exactly on the 3D meshes.
      B.rowScale[r] = (p1.x - p0.x) / B.colW;
    }
  }

  /* ================= POINTER ================= */
  const _ray = new T.Raycaster();
  const _ndc = new T.Vector2();
  const _ground = new T.Plane(new T.Vector3(0, 1, 0), 0);
  R3.pointerToBoard = function (mx, my) {
    _ndc.set((mx / 1280) * 2 - 1, -(my / 720) * 2 + 1);
    _ray.setFromCamera(_ndc, R3.camera);
    const hit = new T.Vector3();
    if (!_ray.ray.intersectPlane(_ground, hit)) return null;
    const u = hit.x / COL_W3D + 4.5;
    const rawRow = hit.z / LANE_D3D + 1.5;
    const row = Math.max(0, Math.min(3, Math.round(rawRow)));
    const onBoard = u >= -1.15 && u <= 11.1 && rawRow >= -0.65 && rawRow <= 3.65;
    return { u, row, onBoard };
  };
  R3.pointerToU = function (mx, my) {
    const b = R3.pointerToBoard(mx, my);
    return b ? b.u : null;
  };

  /* ================= ANIM HELPERS ================= */
  const clamp01 = v => v < 0 ? 0 : (v > 1 ? 1 : v);

  /* Per-gait amplitudes, mirrored from the 2D GAITS table.
     In 3D a limb hangs along -y, so a POSITIVE z-rotation swings it
     toward +x (backwards — zombies face -x). Forward arm reach is
     therefore negative; hips are symmetric so the sign only picks
     which leg leads. `knee` is the airborne bend, straight from the
     2D table so both renderers stride at the same amplitude. */
  const GAIT3D = {
    shamble: { step: 0.55, bob: 1.6, sway: 0.050, arm: 0.55, base: -0.92, baseB: -1.30, jaw: 1.0, knee: 0.55 },
    plod: { step: 0.40, bob: 2.2, sway: 0.035, arm: 0.34, base: -1.00, baseB: -1.42, jaw: 0.7, knee: 0.40 },
    lurch: { step: 0.34, bob: 1.0, sway: 0.020, arm: 0.06, base: -1.10, baseB: -1.44, jaw: 0.5, knee: 0.30 },
    trudge: { step: 0.42, bob: 1.6, sway: 0.030, arm: 0.10, base: -1.26, baseB: -0.86, jaw: 0.4, knee: 0.45 },
    trot: { step: 0.72, bob: 2.4, sway: 0.045, arm: 0.85, base: -0.70, baseB: -1.16, jaw: 1.3, knee: 0.95 },
    stomp: { step: 0.62, bob: 2.8, sway: 0.060, arm: 0.45, base: -0.80, baseB: -1.30, jaw: 0.8, knee: 1.05 },
    march: { step: 0.60, bob: 2.0, sway: 0.038, arm: 0.50, base: -0.78, baseB: -1.34, jaw: 0.9, knee: 0.72 },
  };
  /* the pelvis slides back as the head leads forward, pivoting at mid-torso;
     a pure hip pivot would just tilt the whole body like a plank */
  const HUNCH_LEAN = { shamble: 0.26, plod: 0.34, lurch: 0.14, trudge: 0.22, trot: 0.13, stomp: 0.18, march: 0.20 };

  function poseZombie(model, z, time) {
    const { group, torso, head, legL, legR, armL, armR, mats, spec } = model;
    const s = z.seed, state = z.state;
    const gg = GAIT3D[spec.gait] || GAIT3D.shamble;
    const b = spec.build;
    let headProp = model.headProp, held = model.held;
    if (headProp && !model._hpBase) model._hpBase = headProp.rotation.clone();
    if (held && !model._heldBase) {
      model._heldBase = held.rotation.clone();
      model._heldPosBase = held.position.clone();
    }

    // base transform — a slight yaw turns the face toward the camera, so
    // we read eyes and grin instead of a pure profile (the PvZ framing)
    const wp = worldPos(z.u, z.row, 0);
    group.position.set(wp.x, 0, wp.z);
    const BASE_YAW = (R3.baseYaw === undefined ? 0.46 : R3.baseYaw);
    // The boss turns further. He is built deep in x (belly to back) and at the
    // walker's yaw that depth reads as a sideways slab — a quarter-turn brings
    // the chest, the tie and the swoop round to face the player.
    const YAW = model.isBoss ? 1.35 : BASE_YAW;

    // reset accumulative channels
    torso.rotation.set(0, 0, 0);
    torso.position.set(0, model.hipY, 0);
    torso.scale.set(1, 1, 1);
    head.rotation.set(0, 0, 0);
    legL.rotation.set(0, 0, 0); legR.rotation.set(0, 0, 0);
    armL.rotation.set(0, 0, 0); armR.rotation.set(0, 0, 0);
    if (model.kneeL) {
      model.kneeL.rotation.set(0, 0, 0); model.kneeR.rotation.set(0, 0, 0);
      model.footL.rotation.set(0, 0, 0); model.footR.rotation.set(0, 0, 0);
      model.elbowL.rotation.set(0, 0, 0); model.elbowR.rotation.set(0, 0, 0);
      model.handL.rotation.set(0, 0, 0); model.handR.rotation.set(0, 0, 0);
    }
    if (model.jaw) model.jaw.rotation.set(0, 0, 0);
    if (model.glasses) {
      if (!model._glBase) model._glBase = model.glasses.position.clone();
      model.glasses.position.copy(model._glBase);
      model.glasses.rotation.set(0, 0, 0);
    }
    if (model.scleraMat) model.scleraMat.color.setHex(0xfaf8f2);
    group.rotation.set(0, YAW, 0);
    group.position.y = 0;
    let opacity = 1;

    /* FEET ON THE LAWN — sagittal forward kinematics.
       The old rig swung the whole leg from the hip with no knee or ankle, so a
       stride drove the shoe through the grass and every shorter pose (kneel,
       idle) left the model floating in the air. Both legs are now solved in
       the z-plane and the body is dropped by however much the STRAIGHTEST leg
       over- or under-reaches, which plants the lowest sole at y=0 on every
       frame of every cycle. Bosses keep their hand-authored leg rig. */
    const plant = (extra) => {
      if (!model.kneeL) return (extra || 0);
      const drop = (hip, kn, fo) =>
        model.thigh * Math.cos(hip) + model.shin * Math.cos(hip + kn) + model.ankle * Math.cos(hip + kn + fo);
      const dL = drop(legL.rotation.z, model.kneeL.rotation.z, model.footL.rotation.z);
      const dR = drop(legR.rotation.z, model.kneeR.rotation.z, model.footR.rotation.z);
      return (Math.max(dL, dR) - model.hipY) * (model.innerS || 1) + (extra || 0);
    };

    // helper to pose the boss's articulated hands (relaxed / open / fist / thumbsup / point / ok)
    const setBossHand = (rig, mode) => {
      if (!rig) return;
      const s = rig.side;
      if (mode === 'thumbsup') {
        rig.index.rotation.set(s * 1.55, 0, 0);
        rig.fingers.rotation.set(s * 1.62, 0, 0);
        rig.thumb.rotation.set(-s * 0.15, 0, -0.58);
      } else if (mode === 'ok') {
        // Signature "tremendous / believe me" OK-pinch: thumb & index pinched, other 3 fingers fanned!
        rig.index.rotation.set(s * 0.92, 0, -0.25);
        rig.thumb.rotation.set(s * 0.62, 0, 0.25);
        rig.fingers.rotation.set(-s * 0.12, 0, 0.18);
      } else if (mode === 'fist') {
        rig.index.rotation.set(s * 1.48, 0, 0);
        rig.fingers.rotation.set(s * 1.56, 0, 0);
        rig.thumb.rotation.set(s * 0.65, 0, 0.35);
      } else if (mode === 'point') {
        rig.index.rotation.set(0, 0, -0.05);
        rig.fingers.rotation.set(s * 1.56, 0, 0);
        rig.thumb.rotation.set(s * 0.55, 0, 0.20);
      } else if (mode === 'open') {
        rig.index.rotation.set(s * 0.06, 0, 0);
        rig.fingers.rotation.set(s * 0.08, 0, 0);
        rig.thumb.rotation.set(-s * 0.25, 0, -0.25);
      } else {
        rig.index.rotation.set(s * 0.26, 0, 0);
        rig.fingers.rotation.set(s * 0.36, 0, 0);
        rig.thumb.rotation.set(s * 0.16, 0, 0.08);
      }
    };
    if (model.handRigL) {
      setBossHand(model.handRigL, 'relax');
      setBossHand(model.handRigR, 'relax');
    }
    if (model.tieGroup) model.tieGroup.rotation.set(0, 0, 0);

    /* ---- SHARED BOSS SIGNATURE MOVES (works BOTH while standing AND while walking!) ----
       Layers YMCA dance, accordion hands, OK-pinch monologue, double thumbs-up,
       rally crowd-pointing, and outrage howl cleanly onto his upper body so he
       keeps dancing and gesturing as he marches across the garden! */
    const applyBossMoves = (walking) => {
      if (!model.isBoss) return;
      if (z.gripeK > 0.02) {
        // the HOWL: both arms flung skyward & shaking in outrage
        const k = Math.min(1, z.gripeK * 1.6);
        const shake = Math.sin(time * 27) * 0.14 * k;
        armL.rotation.set((-2.45 + shake) * k + armL.rotation.x * (1 - k), -0.25 * k, -0.35 * k);
        armR.rotation.set((2.45 - shake) * k + armR.rotation.x * (1 - k), 0.25 * k, -0.35 * k);
        if (model.elbowL) { model.elbowL.rotation.z = -0.45 * k; model.elbowR.rotation.z = -0.45 * k; }
        setBossHand(model.handRigL, 'open');
        setBossHand(model.handRigR, 'open');
        head.rotation.z = (0.28 + shake * 0.5) * k;
        torso.rotation.z += 0.08 * k;
        return;
      }
      if (!z.idleKind) return;
      const t = z.idleT || 0;
      const dur = z.idleDur || 3.4;
      const env = clamp01(t / 0.20) * clamp01((dur - t) / 0.25);

      if (z.idleKind === 'accordion') {
        // Signature accordion hands: open palms facing each other in front of
        // chest/tie, pumping wide apart and back together in brisk speech rhythm!
        const pump = Math.sin(t * 7.8) + 0.18 * Math.sin(t * 23.4);
        const lx = -0.20 - pump * 0.28, ly = -0.34 + pump * 0.48, lz = -0.30;
        const rx =  0.20 + pump * 0.28, ry =  0.34 - pump * 0.48, rz = -0.30;
        armL.rotation.set(armL.rotation.x * (1 - env) + lx * env, armL.rotation.y * (1 - env) + ly * env, armL.rotation.z * (1 - env) + lz * env);
        armR.rotation.set(armR.rotation.x * (1 - env) + rx * env, armR.rotation.y * (1 - env) + ry * env, armR.rotation.z * (1 - env) + rz * env);
        if (model.elbowL) {
          model.elbowL.rotation.z = model.elbowL.rotation.z * (1 - env) + (-1.52 + pump * 0.20) * env;
          model.elbowR.rotation.z = model.elbowR.rotation.z * (1 - env) + (-1.52 + pump * 0.20) * env;
        }
        if (model.handL) { model.handL.rotation.set(0, 0, 0.14 * env); model.handR.rotation.set(0, 0, 0.14 * env); }
        setBossHand(model.handRigL, 'open');
        setBossHand(model.handRigR, 'open');
        head.rotation.z += (-0.04 + pump * 0.09) * env;
        head.rotation.y += Math.sin(t * 2.3) * 0.20 * env;
        torso.rotation.z += (0.03 + pump * 0.025) * env;
        if (model.tieGroup) model.tieGroup.rotation.z -= (0.04 + Math.abs(pump) * 0.05) * env;
      } else if (z.idleKind === 'okpinch') {
        // Famous "Tremendous / Believe Me" OK-finger pinch & alternating rally chops!
        const ch = Math.sin(t * 7.2);
        const alt = Math.sin(t * 3.6);
        const lUp = Math.max(0, ch), rUp = Math.max(0, -ch);
        armL.rotation.set(-0.24 * env, (-0.28 + alt * 0.18) * env, (-0.34 - lUp * 0.34) * env);
        armR.rotation.set( 0.24 * env, ( 0.28 + alt * 0.18) * env, (-0.34 - rUp * 0.34) * env);
        if (model.elbowL) {
          model.elbowL.rotation.z = (-1.74 - lUp * 0.22) * env;
          model.elbowR.rotation.z = (-1.74 - rUp * 0.22) * env;
        }
        if (model.handL) { model.handL.rotation.set(0, 0, (0.28 + lUp * 0.18) * env); model.handR.rotation.set(0, 0, (0.28 + rUp * 0.18) * env); }
        setBossHand(model.handRigL, 'ok');
        setBossHand(model.handRigR, 'ok');
        torso.rotation.y += -ch * 0.14 * env;
        head.rotation.y += Math.sin(t * 2.1) * 0.24 * env;
        head.rotation.z += (-0.05 - Math.abs(ch) * 0.06) * env;
        if (model.tieGroup) model.tieGroup.rotation.x += ch * 0.10 * env;
      } else if (z.idleKind === 'thumbs') {
        // Enthusiastic Double Thumbs-Up rally bounce & smug crowd scan!
        const bop = Math.abs(Math.sin(t * 6.2));
        const sway = Math.sin(t * 3.1);
        armL.rotation.set((-0.28 - bop * 0.08) * env, (-0.12 + sway * 0.14) * env, (-0.26 - bop * 0.26) * env);
        armR.rotation.set(( 0.28 + bop * 0.08) * env, ( 0.12 + sway * 0.14) * env, (-0.26 - bop * 0.26) * env);
        if (model.elbowL) {
          model.elbowL.rotation.z = (-1.92 - bop * 0.14) * env;
          model.elbowR.rotation.z = (-1.92 - bop * 0.14) * env;
        }
        if (model.handL) { model.handL.rotation.set(0, 0, 0.34 * env); model.handR.rotation.set(0, 0, 0.34 * env); }
        setBossHand(model.handRigL, 'thumbsup');
        setBossHand(model.handRigR, 'thumbsup');
        torso.rotation.y += sway * 0.18 * env;
        torso.rotation.z += (0.06 + bop * 0.04) * env;
        head.rotation.y += sway * 0.26 * env;
        head.rotation.z += (-0.06 - bop * 0.06) * env;
      } else if (z.idleKind === 'point') {
        // Classic Rally Crowd-Point & "You're Fired!" alternating finger jabs!
        const jab = Math.max(0, Math.sin(t * 8.4));
        const flip = Math.sin(t * 1.9) >= 0;
        const pArm = flip ? armR : armL, oArm = flip ? armL : armR;
        const pElb = flip ? model.elbowR : model.elbowL, oElb = flip ? model.elbowL : model.elbowR;
        const pHand = flip ? model.handR : model.handL, oHand = flip ? model.handL : model.handR;
        const pRig = flip ? model.handRigR : model.handRigL, oRig = flip ? model.handRigL : model.handRigR;
        const sP = flip ? -1 : 1;
        pArm.rotation.set((-sP * 0.24) * env, (sP * 0.12 + Math.sin(t * 2.5) * 0.18) * env, (-1.18 - jab * 0.24) * env);
        oArm.rotation.set((sP * 0.22) * env, (-sP * 0.28) * env, (-0.24 - jab * 0.18) * env);
        if (pElb) { pElb.rotation.z = (-0.26 + jab * 0.14) * env; oElb.rotation.z = (-1.72) * env; }
        if (pHand) { pHand.rotation.set(0, -sP * 0.25 * env, -0.14 * env); oHand.rotation.set(0, 0, 0.22 * env); }
        setBossHand(pRig, 'point');
        setBossHand(oRig, 'fist');
        torso.rotation.y += (-sP * 0.20) * env;
        head.rotation.y += (sP * 0.22) * env;
        head.rotation.z += (-0.04 - jab * 0.07) * env;
      } else if (z.idleKind === 'ymca') {
        /* ==============================================================
           THE ICONIC AWKWARD TRUMP YMCA RALLY DANCE (~126 BPM)
           Plays seamlessly BOTH while standing (with stubborn wide flat-
           footed knee bounces) AND while marching across the lawn!
             1) Alternating double-fist piston pump ("pulling invisible ropes")
             2) Parallel side-to-side double-fist shimmy across his chest
             3) Stiff crowd-point jab toward the audience + low fist pump
           ============================================================== */
        const beat = t * (126 / 60) * Math.PI;
        const snappy = ph => Math.sin(ph) + 0.24 * Math.sin(3 * ph);
        const pL = snappy(beat);
        const pR = -pL;
        const bounce = Math.pow(Math.abs(Math.sin(beat)), 0.75);

        const sm = (a, b, x) => { const u = clamp01((x - a) / (b - a)); return u * u * (3 - 2 * u); };
        const pf = clamp01(t / Math.max(1.0, dur));
        const wShimmy = sm(0.36, 0.42, pf) * (1 - sm(0.66, 0.72, pf));
        const wPoint  = sm(0.68, 0.74, pf) * (1 - sm(0.90, 0.96, pf));
        const wPump   = Math.max(0, 1 - wShimmy - wPoint);

        const m1 = {
          lZ: -0.26 - pL * 0.62,   rZ: -0.26 - pR * 0.62,
          lX: -0.26,               rX: 0.26,
          lY: -0.28 + pL * 0.24,   rY: 0.28 - pR * 0.24,
          elL: -1.86 + pL * 0.36,  elR: -1.86 + pR * 0.36,
          tY: -pL * 0.28,          tX: pL * 0.09,
          tZ: 0.07 + bounce * 0.04,
          hipZ: pL * PX(4.5),
          hY: Math.sin(t * 1.55) * 0.24,
          hZ: -0.06 - bounce * 0.055,
          hX: -pL * 0.09,
        };
        const sw = snappy(beat * 0.88);
        const m2 = {
          lZ: -0.48 - Math.abs(sw) * 0.16, rZ: -0.48 - Math.abs(sw) * 0.16,
          lX: -0.24 - sw * 0.20,           rX: 0.24 - sw * 0.20,
          lY: -0.14 + sw * 0.64,           rY: 0.14 + sw * 0.64,
          elL: -1.78,                      elR: -1.78,
          tY: sw * 0.32,                   tX: -sw * 0.12,
          tZ: 0.08 + bounce * 0.035,
          hipZ: -sw * PX(6.0),
          hY: -sw * 0.20,
          hZ: -0.06 - bounce * 0.05,
          hX: sw * 0.10,
        };
        const jab = Math.max(0, Math.sin(beat * 2));
        const m3 = {
          lZ: -0.26 - pL * 0.44,           rZ: -1.26 - jab * 0.20,
          lX: -0.24,                       rX: 0.28,
          lY: -0.28,                       rY: -0.10 + Math.sin(t * 3) * 0.12,
          elL: -1.84 + pL * 0.26,          elR: -0.24 + jab * 0.14,
          tY: 0.24,                        tX: -0.06,
          tZ: 0.05 + bounce * 0.03,
          hipZ: PX(2.6),
          hY: -0.22,
          hZ: -0.05 - jab * 0.08,
          hX: 0.07,
        };
        const mix = k => m1[k] * wPump + m2[k] * wShimmy + m3[k] * wPoint;

        armL.rotation.set(
          armL.rotation.x * (1 - env) + mix('lX') * env,
          armL.rotation.y * (1 - env) + mix('lY') * env,
          armL.rotation.z * (1 - env) + mix('lZ') * env
        );
        armR.rotation.set(
          armR.rotation.x * (1 - env) + mix('rX') * env,
          armR.rotation.y * (1 - env) + mix('rY') * env,
          armR.rotation.z * (1 - env) + mix('rZ') * env
        );
        if (model.elbowL) {
          model.elbowL.rotation.z = model.elbowL.rotation.z * (1 - env) + mix('elL') * env;
          model.elbowR.rotation.z = model.elbowR.rotation.z * (1 - env) + mix('elR') * env;
        }
        if (model.handL) {
          model.handL.rotation.set(0, 0, 0.18 * env);
          model.handR.rotation.set(0, wPoint > 0.45 ? 0.35 * env : 0, (wPoint > 0.45 ? -0.18 : 0.18) * env);
        }
        setBossHand(model.handRigL, 'fist');
        setBossHand(model.handRigR, wPoint > 0.45 ? 'point' : 'fist');

        // Stiff torso counter-twist & deadpan head nod (layered cleanly over walking stride too!)
        torso.rotation.y = (walking ? torso.rotation.y * 0.35 : 0) + mix('tY') * env;
        torso.rotation.x = mix('tX') * env;
        torso.rotation.z = mix('tZ') * env;
        torso.position.z = mix('hipZ') * (walking ? 0.65 : 1.0) * env;

        head.rotation.y = mix('hY') * env;
        head.rotation.z = mix('hZ') * env;
        head.rotation.x = mix('hX') * env;

        if (!walking) {
          // Stubbornly planted flat-footed wide stance + tiny stiff knee bounce while standing!
          const kb = (0.08 + 0.14 * bounce) * env;
          legL.rotation.set(-0.09 * env, 0, -kb * 0.52);
          legR.rotation.set(0.09 * env, 0, -kb * 0.48);
          if (model.kneeL) {
            model.kneeL.rotation.z = kb * 1.05;
            model.kneeR.rotation.z = kb * 0.98;
            model.footL.rotation.z = -kb * 0.52;
            model.footR.rotation.z = -kb * 0.48;
            group.position.y = plant();
          }
        }
        if (model.tieGroup) {
          model.tieGroup.rotation.x = (-mix('tY') * 0.45 + Math.sin(beat - 0.5) * 0.08) * env;
          model.tieGroup.rotation.z = -(0.04 + bounce * 0.05) * env;
        }
      }
    };

    // headwear follows the helmet flag (non-armor headwear like Pole Vaulter's headband stays visible!)
    if (headProp) {
      const alwaysWorn = !spec.headArmor;
      headProp.visible = alwaysWorn || !!z.helmet;
      headProp.rotation.copy(model._hpBase);
      const dents = headProp.userData.dents;
      if (dents) {   // bucket: dents + tint + tilt — the armour is the health bar
        const hits0 = z.spec.headArmor ? z.spec.headArmor.hits : 1;
        const frac = (z.helmetHits || 0) / hits0;
        dents[0].visible = frac <= 0.8;
        dents[1].visible = frac <= 0.6;
        dents[2].visible = frac <= 0.4;
        // the whole bucket tilts further askew with every hit
        headProp.rotation.z = model._hpBase.z + (1 - frac) * 0.28;
        // and the painted metal darkens as dents accumulate
        const tint = headProp.userData.tint;
        if (tint) tint.color.setHex(0xffffff).multiplyScalar(0.55 + 0.45 * frac);
      }
    }
    if (held) {
      const alwaysCarried = !spec.frontArmor;      // flag / pickaxe never drop
      held.visible = alwaysCarried || !!z.shield;
      held.rotation.copy(model._heldBase);
      if (model._heldPosBase) held.position.copy(model._heldPosBase);
      held.scale.set(1, 1, 1);
      if (held.userData && held.userData.cloth) {
        // PvZ Flag Zombie: crimson brain banner waving briskly in the lawn breeze!
        held.userData.cloth.rotation.y = Math.sin(time * 9.5 + s) * 0.28 + Math.sin(time * 16.2 + s) * 0.08;
      }
      if (!alwaysCarried && spec.frontArmor.kind === 'pole' && z.poleBroken) {
        held.rotation.z = model._heldBase.z + 0.45;
        held.scale.set(1, 0.48, 1);
      }
    }
    // ---- the boss's two knock-off phases. Visibility only: the geometry is
    // built once and the piece is SUBTRACTED from the model when it is gone,
    // so the silhouette changes with the fight instead of being repainted.
    if (model.rug) {
      model.rug.visible = !!z.toupeeOn;
      // the cap flattens the quiff rather than intersecting it
      if (model.rug.userData.quiff) model.rug.userData.quiff.visible = !z.magaOn;
    }
    if (model.cap) model.cap.visible = !!z.magaOn;

    const idle = Math.sin(time * 2.2 + s);
    const hunch = b.hunch + (HUNCH_LEAN[spec.gait] || 0.2);
    // pelvis slides back as the head leads forward
    const hipSetback = Math.sin(hunch) * PX(11);

    if (state === 'spawn') {
      const k = clamp01(z.spawnT / 0.55);
      group.position.y = (1 - k) * PX(60);
      opacity = k;
    } else if (state === 'hold') {
      const br = Math.sin(time * 2.2 + s) * 0.024;
      torso.scale.set(1 + br, 1 + br * 0.5, 1 + br);
      if (model.isBoss) {
        // Signature collectible-figurine idle stance: left arm relaxed by side,
        // right arm raised in his confident vinyl THUMBS-UP (just like the reference!)
        torso.rotation.z = 0.02 + Math.sin(time * 1.1 + s) * 0.015;
        torso.position.x = 0;
        torso.rotation.y = Math.sin(time * 0.65 + s) * 0.06;
        armL.rotation.set(-0.08 - Math.sin(time * 1.1 + s) * 0.02, -0.05, -0.04 + Math.sin(time * 1.3 + s) * 0.03);
        armR.rotation.set(0.24 + Math.sin(time * 1.1 + s) * 0.02, -0.10, -0.18 + Math.sin(time * 1.3 + s) * 0.04);
        if (model.elbowL) {
          model.elbowL.rotation.z = -0.14 - Math.sin(time * 1.3 + s) * 0.03;
          model.elbowR.rotation.z = -1.92 - Math.sin(time * 1.3 + s) * 0.05;
        }
        if (model.handR) model.handR.rotation.set(0, 0, 0.35);
        setBossHand(model.handRigL, 'relax');
        setBossHand(model.handRigR, 'thumbsup');
        head.position.y = model.headY + Math.sin(time * 2.2 + s) * PX(0.5);
        head.rotation.set(Math.sin(time * 1.2 + s) * 0.03, Math.sin(time * 0.7 + s) * 0.09, -0.02 + Math.sin(time * 0.9 + s) * 0.02);
        legL.rotation.set(-0.03, 0, -0.02);
        legR.rotation.set(0.03, 0, 0.02);
        if (model.kneeL) {
          model.kneeL.rotation.z = 0.03;
          model.kneeR.rotation.z = 0.04;
          model.footL.rotation.z = -0.01;
          model.footR.rotation.z = -0.02;
          group.position.y = plant();
        }
        if (model.tieGroup) model.tieGroup.rotation.x = Math.sin(time * 1.3 + s) * 0.02;
      } else {
        const zt = z.type;
        torso.rotation.z = hunch + Math.sin(time * 1.1 + s) * 0.025;
        torso.position.x = hipSetback;
        torso.rotation.y = Math.sin(time * 0.6 + s) * 0.06;
        armL.rotation.z = gg.base + Math.sin(time * 1.3 + s) * 0.09;
        armR.rotation.z = (gg.baseB || gg.base) + Math.sin(time * 1.3 + s + 1) * 0.08;
        armL.rotation.x = -0.19 - Math.sin(time * 1.1 + s) * 0.02;
        armR.rotation.x = 0.19 + Math.sin(time * 1.1 + s + 1) * 0.02;
        if (model.elbowL) {
          model.elbowL.rotation.z = -0.30 - Math.sin(time * 1.3 + s) * 0.06;
          model.elbowR.rotation.z = -0.26 - Math.sin(time * 1.3 + s + 1) * 0.06;
          model.handL.rotation.z = 0.24; model.handR.rotation.z = 0.24;
        }
        head.rotation.z = Math.sin(time * 0.9 + s) * 0.05;
        head.position.y = (model.headY === undefined ? PX(42) : model.headY)
          + Math.sin(time * 2.2 + s) * PX(0.8);
        head.rotation.x = 0.06 + Math.sin(time * 1.5 + s * 2) * 0.07;
        head.rotation.y = Math.sin(time * 0.7 + s * 1.3) * 0.10;
        if (model.jaw) model.jaw.rotation.z = 0.08 + Math.abs(Math.sin(time * 2.1 + s)) * 0.14 * (gg.jaw || 1);
        // Character-specific PvZ idle poses
        if (zt === 'newspaper' && z.shield) {
          armL.rotation.set(-0.34, -0.18, -0.92); armR.rotation.set(0.34, 0.18, -0.92);
          if (model.elbowL) { model.elbowL.rotation.z = -0.78; model.elbowR.rotation.z = -0.78; }
          head.rotation.z = 0.18 + Math.sin(time * 1.8 + s) * 0.04;
          if (held) held.rotation.z = model._heldBase.z + Math.sin(time * 2.6 + s) * 0.03;
        } else if (zt === 'shieldy' && z.shield) {
          armL.rotation.set(-0.44, -0.12, -0.82); armR.rotation.set(0.44, 0.12, -0.82);
          if (model.elbowL) { model.elbowL.rotation.z = -0.68; model.elbowR.rotation.z = -0.68; }
        } else if (zt === 'runner' && z.shield && !z.vaulted) {
          torso.rotation.z = hunch + 0.14;
          armL.rotation.set(-0.18, -0.10, -0.76); armR.rotation.set(0.26, 0.12, -0.46);
          if (model.elbowL) { model.elbowL.rotation.z = -0.82; model.elbowR.rotation.z = -0.92; }
        } else if (zt === 'flag') {
          armL.rotation.set(-0.22, 0, -1.48 + Math.sin(time * 2.2 + s) * 0.06);
          if (model.elbowL) model.elbowL.rotation.z = -0.48;
        } else if (zt === 'brute') {
          torso.rotation.z = hunch + 0.16;
          armL.rotation.set(-0.48, 0, -0.64); armR.rotation.set(0.48, 0, -0.64);
          if (model.elbowL) { model.elbowL.rotation.z = -1.05; model.elbowR.rotation.z = -1.05; }
        } else if (zt === 'digger') {
          armL.rotation.set(-0.34, 0, -0.86 + Math.sin(time * 2.2 + s) * 0.08);
          if (model.elbowL) model.elbowL.rotation.z = -0.72;
        }
        legL.rotation.z = -0.08; legR.rotation.z = 0.10;
        if (model.kneeL) {
          const wsh = Math.sin(time * 1.1 + s);
          model.kneeL.rotation.z = 0.10 + 0.03 * wsh; model.kneeR.rotation.z = 0.14 - 0.03 * wsh;
          model.footL.rotation.z = -0.04 * wsh; model.footR.rotation.z = 0.05 * wsh;
          group.position.y = plant(Math.abs(Math.sin(time * 2.2 + s)) * PX(0.9));
        } else group.position.y = idle * PX(1.2);
      }
      // ---- the boss's signature moves (YMCA, accordion, OK-pinch, thumbs-up, crowd-point, howl)
      applyBossMoves(false);
    } else if (state === 'walk') {
      const ph = z.walkPhase;
      const s1 = Math.sin(ph), c1 = Math.cos(ph);
      const kn = gg.knee === undefined ? 0.55 : gg.knee;
      const stepScale = model.isBoss ? 0.62 : 1.0;
      legL.rotation.z = s1 * gg.step * stepScale; legR.rotation.z = -s1 * gg.step * stepScale;
      if (model.kneeL) {
        const kbL = Math.max(0, -c1), kbR = Math.max(0, c1);
        model.kneeL.rotation.z = 0.12 + kbL * kn * (model.isBoss ? 0.85 : 1.5);
        model.kneeR.rotation.z = 0.12 + kbR * kn * (model.isBoss ? 0.85 : 1.5);
        model.footL.rotation.z = 0.28 * kbL - 0.28 * Math.max(0, c1);
        model.footR.rotation.z = 0.28 * kbR - 0.28 * Math.max(0, -c1);
      }
      if (model.isBoss) {
        // Confident heavy executive stride — and layers YMCA / accordion / Trump moves while walking!
        armL.rotation.set(-0.15, -0.06, -0.08 + Math.sin(ph + Math.PI) * 0.34);
        armR.rotation.set(0.15, 0.06, -0.08 + Math.sin(ph) * 0.34);
        if (model.elbowL) {
          model.elbowL.rotation.z = -0.26 - Math.max(0, Math.sin(ph + Math.PI)) * 0.24;
          model.elbowR.rotation.z = -0.26 - Math.max(0, Math.sin(ph)) * 0.24;
        }
        torso.rotation.z = 0.04 + s1 * 0.03;
        torso.position.x = 0;
        torso.rotation.y = -s1 * 0.11;
        head.position.y = model.headY;
        head.rotation.set(Math.sin(ph * 2) * 0.03, Math.sin(ph + 0.5) * 0.08, -0.03 + Math.sin(ph * 2) * 0.03);
        if (model.tieGroup) {
          model.tieGroup.rotation.x = s1 * 0.11;
          model.tieGroup.rotation.z = -(0.03 + Math.abs(s1) * 0.04);
        }
        applyBossMoves(true);
        group.position.y = plant(Math.abs(s1) * PX(gg.bob * 0.22));
      } else {
        const zt = z.type;
        // Iconic PvZ asymmetric zombie drag-step for classic Browncoats (one leg drags stiffer!)
        if (zt === 'shambler' || zt === 'conehead' || zt === 'bucket') {
          legR.rotation.z *= 0.72;
          if (model.kneeR) model.kneeR.rotation.z *= 0.55;
        }
        armL.rotation.z = gg.base + Math.sin(ph + Math.PI) * gg.arm;
        armR.rotation.z = (gg.baseB || gg.base) + Math.sin(ph) * gg.arm * 0.75;
        const splay = 0.20 + 0.05 * Math.sin(ph);
        armL.rotation.x = -splay; armR.rotation.x = splay;
        if (model.elbowL) {
          const eL = 0.24 + 0.40 * Math.max(0, Math.sin(ph + Math.PI * 1.5));
          const eR = 0.20 + 0.36 * Math.max(0, Math.sin(ph + Math.PI * 0.5));
          model.elbowL.rotation.z = -eL; model.elbowR.rotation.z = -eR;
          model.handL.rotation.z = 0.26; model.handR.rotation.z = 0.26; // classic slack drooping PvZ zombie hands
        }
        torso.rotation.z = hunch + s1 * gg.sway;
        torso.rotation.x = s1 * 0.065;                // side-to-side zombie lurch
        torso.position.x = hipSetback;
        torso.rotation.y = -s1 * 0.14;                // shoulders counter the hips
        head.rotation.z = Math.sin(ph * 2 + 0.5) * 0.055;
        head.rotation.y = Math.sin(ph + 0.7) * 0.10;  // the head LAGS the shoulders
        head.rotation.x = 0.07 + Math.sin(ph * 2 + 1.9) * 0.08;
        if (model.jaw) model.jaw.rotation.z = 0.10 + Math.abs(Math.sin(ph * 0.8 + s)) * 0.16 * (gg.jaw || 1);

        // Character-specific PvZ walk & run animations!
        if (zt === 'newspaper' && z.shield) {
          // Hunched grandpa slowly shuffling while peering OVER "THE DAILY ZOMBIE"
          armL.rotation.set(-0.34, -0.18, -0.92 + s1 * 0.05);
          armR.rotation.set(0.34, 0.18, -0.92 - s1 * 0.05);
          if (model.elbowL) { model.elbowL.rotation.z = -0.78; model.elbowR.rotation.z = -0.78; }
          head.rotation.z = 0.18 + Math.sin(ph * 2) * 0.04;
          if (held) {
            held.rotation.z = model._heldBase.z + Math.sin(time * 4.2 + s) * 0.035;
            if (model._heldPosBase) held.position.y = model._heldPosBase.y + Math.abs(s1) * PX(2.0);
          }
        } else if (zt === 'shieldy' && z.shield) {
          // Screen Door Zombie gripping both OUTER wooden rails of his screen door
          armL.rotation.set(-0.44, -0.12, -0.82 + s1 * 0.04);
          armR.rotation.set(0.44, 0.12, -0.82 - s1 * 0.04);
          if (model.elbowL) { model.elbowL.rotation.z = -0.68; model.elbowR.rotation.z = -0.68; }
          if (held && model._heldPosBase) held.position.y = model._heldPosBase.y + Math.abs(s1) * PX(2.6);
        } else if (zt === 'runner' && z.shield && !z.vaulted) {
          // Pole Vaulting Zombie: fast lean-forward athletic track sprint holding horizontal pole
          torso.rotation.z = hunch + 0.18 + s1 * 0.04;
          armL.rotation.set(-0.18, -0.10, -0.78 + s1 * 0.12);
          armR.rotation.set(0.28, 0.12, -0.46 - s1 * 0.12);
          if (model.elbowL) { model.elbowL.rotation.z = -0.84; model.elbowR.rotation.z = -0.96; }
          if (held && model._heldPosBase) {
            held.position.y = model._heldPosBase.y + Math.sin(ph * 2) * PX(3.6);
            held.rotation.z = model._heldBase.z + Math.sin(ph * 2) * 0.05;
          }
        } else if (zt === 'flag') {
          // Flag Zombie: brisk march holding his pink-brain pennant high!
          armL.rotation.set(-0.22, 0, -1.48 + s1 * 0.12);
          if (model.elbowL) model.elbowL.rotation.z = -0.48;
          if (held && model._heldPosBase) {
            held.position.y = model._heldPosBase.y + Math.abs(s1) * PX(3.2);
            held.rotation.z = model._heldBase.z + s1 * 0.07;
          }
        } else if (zt === 'brute') {
          // Football Zombie: low hunched aggressive linebacker bull-rush (arms wide so #99 & facemask pop!)
          torso.rotation.z = hunch + 0.18 + Math.abs(s1) * 0.05;
          torso.rotation.x = -s1 * 0.09;
          armL.rotation.set(-0.48, 0, -0.64 + Math.sin(ph + Math.PI) * 0.55);
          armR.rotation.set(0.48, 0, -0.64 + Math.sin(ph) * 0.55);
          if (model.elbowL) { model.elbowL.rotation.z = -1.05; model.elbowR.rotation.z = -1.05; }
          if (model.jaw) model.jaw.rotation.z = 0.16 + Math.abs(s1) * 0.12;
        } else if (zt === 'digger') {
          // Digger Zombie: heavy stocky miner's waddle swinging his pickaxe
          torso.rotation.x = s1 * 0.10;
          armL.rotation.set(-0.34, 0, -0.86 + s1 * 0.30);
          if (model.elbowL) model.elbowL.rotation.z = -0.72;
          if (held) {
            held.rotation.z = model._heldBase.z + s1 * 0.24;
            if (model._heldPosBase) held.position.y = model._heldPosBase.y + Math.abs(s1) * PX(2.8);
          }
        }
        group.position.y = plant(Math.abs(s1) * PX(gg.bob * 0.30));
      }
    } else if (state === 'kneel') {
      legL.rotation.z = 0.95; legR.rotation.z = 1.15;
      if (model.kneeL) {
        model.kneeL.rotation.z = 1.35; model.kneeR.rotation.z = 1.50;
        model.footL.rotation.z = -0.55; model.footR.rotation.z = -0.60;
      }
      torso.rotation.z = hunch + 0.42;
      torso.position.x = hipSetback;
      armL.rotation.z = -0.35; armR.rotation.z = -0.55;
      if (model.elbowL) { model.elbowL.rotation.z = -0.55; model.elbowR.rotation.z = -0.65; }
      head.rotation.z = -0.30;
      head.rotation.x = 0.25;
      group.position.y = plant();
    } else if (state === 'die') {
      const k = clamp01(z.dieT / 0.7);
      group.rotation.z = -k * 1.45;                 // tip backwards, away from -x
      group.position.y = -PX(4) * k;
      legL.rotation.z = 0.4 * k; legR.rotation.z = -0.3 * k;
      if (model.kneeL) {
        model.kneeL.rotation.z = 0.9 * k; model.kneeR.rotation.z = 0.5 * k;
        model.footL.rotation.z = -0.3 * k; model.footR.rotation.z = -0.2 * k;
        model.elbowL.rotation.z = -0.4 * k; model.elbowR.rotation.z = -0.3 * k;
      }
      armL.rotation.z = -1.4 * k; armR.rotation.z = -1.2 * k;
      head.rotation.z = -0.5 * k;
      opacity = z.dieT > 1.1 ? Math.max(0, 1 - (z.dieT - 1.1) / 0.5) : 1;
    } else if (state === 'hang') {
      // dangling from the chopper's harness — kicking, swinging, undignified
      const sw = Math.sin(time * 2.4 + s) * 0.16;
      const kick = Math.sin(time * 7.3 + s) * 0.4;
      group.rotation.z = sw;
      torso.rotation.z = hunch * 0.35;
      torso.position.x = hipSetback;
      armL.rotation.z = 0.5 + Math.sin(time * 5.1) * 0.3; armR.rotation.z = -0.4 - Math.sin(time * 4.6) * 0.3;
      if (model.elbowL) {
        model.elbowL.rotation.z = -0.5 - Math.sin(time * 5.1) * 0.25;
        model.elbowR.rotation.z = -0.5 - Math.sin(time * 4.6) * 0.25;
      }
      legL.rotation.z = 0.3 + kick; legR.rotation.z = -0.25 - kick * 0.7;
      if (model.kneeL) {
        model.kneeL.rotation.z = 0.5 + kick * 0.6; model.kneeR.rotation.z = 0.45 - kick * 0.5;
        model.footL.rotation.z = -0.25; model.footR.rotation.z = -0.2;
      }
      legL.rotation.x = 0.2; legR.rotation.x = -0.14;
      head.rotation.z = sw * 0.8;
    } else if (state === 'glorydie') {
      const k = z.dieT;
      group.rotation.y = YAW + k * 9;
      group.position.y = Math.sin(Math.min(1, k / 0.55) * Math.PI) * PX(26);
      if (k > 0.55) group.rotation.z = clamp01((k - 0.55) / 0.4) * 1.5;
      opacity = k > 1.0 ? Math.max(0, 1 - (k - 1.0) / 0.6) : 1;
    }

    // enraged newspaper zombie: classic PvZ "?" shock tremor -> bloodshot furious grandpa sprint!
    if (z.shockT > 0) {
      const sh = Math.sin(time * 42) * 0.16;
      torso.rotation.z -= 0.14;
      head.rotation.z -= 0.16 + sh * 0.4;
      head.rotation.y += sh;
      armL.rotation.set(-0.92, 0, -1.35); armR.rotation.set(0.92, 0, -1.35);
      if (model.elbowL) { model.elbowL.rotation.z = -0.85; model.elbowR.rotation.z = -0.85; }
      if (model.jaw) model.jaw.rotation.z = 0.52;
      if (model.glasses) { model.glasses.rotation.z = 0.22 + sh * 0.5; model.glasses.rotation.x = 0.18; }
      if (model.scleraMat) model.scleraMat.color.setHex(0xffc2c2);
    } else if (z.angry) {
      const rp = z.walkPhase * 1.35;
      torso.rotation.z += 0.16;
      head.rotation.z -= 0.14;
      armL.rotation.set(-0.34, 0, -1.08 + Math.sin(rp) * 0.82);
      armR.rotation.set(0.34, 0, -1.08 - Math.sin(rp) * 0.82);
      if (model.elbowL) { model.elbowL.rotation.z = -0.95; model.elbowR.rotation.z = -0.95; }
      if (model.jaw) model.jaw.rotation.z = 0.38 + Math.abs(Math.sin(time * 18)) * 0.16;
      if (model.glasses) model.glasses.rotation.x = 0.22;
      if (model.scleraMat) model.scleraMat.color.setHex(0xff9898);
    }

    // PvZ Pole Vaulting Zombie: plants his pole into the turf and vaults cleanly overhead!
    if (z.vaulting) {
      const k = clamp01(z.vaultT || 0);
      const arc = Math.sin(k * Math.PI);
      group.position.y += arc * PX(86);
      group.rotation.z += Math.sin((k - 0.35) * Math.PI) * 0.48;
      legL.rotation.z = 0.85 * arc; legR.rotation.z = -0.72 * arc;
      if (model.kneeL) {
        model.kneeL.rotation.z = 1.25 * arc;
        model.kneeR.rotation.z = 1.05 * arc;
      }
      armL.rotation.set(-0.30 * arc, 0, -1.85 * arc);
      armR.rotation.set(0.30 * arc, 0, -1.55 * arc);
      if (model.jaw) model.jaw.rotation.z = 0.34 * arc;
      if (held) {
        held.visible = true;
        // Pole swings from horizontal down into the grass as he launches off it!
        held.rotation.z = model._heldBase.z - k * 1.35;
        if (model._heldPosBase) held.position.y = model._heldPosBase.y - arc * PX(42);
      }
    }

    // PvZ Digger Zombie: underground burrowing (yellow helmet & headlamp bob above grass)
    // and brief dizzy stars wobble upon popping out!
    if (z.burrowing) {
      group.position.y = -PX(104) + Math.sin(time * 28) * PX(4.5);
      group.rotation.z += Math.sin(time * 24) * 0.14;
      group.rotation.x = Math.cos(time * 20) * 0.10;
    } else if (z.dizzyT > 0) {
      const dk = clamp01(z.dizzyT / 0.95);
      group.rotation.z += Math.sin(time * 9) * 0.18 * dk;
      head.rotation.y += Math.sin(time * 13) * 0.34 * dk;
      head.rotation.z += Math.cos(time * 11) * 0.22 * dk;
      armL.rotation.x = -0.68 * dk; armR.rotation.x = 0.68 * dk;
      if (model.jaw) model.jaw.rotation.z = 0.34 * dk;
    }

    // Donald Trump startled reaction + pronounced head flinch vs slight body flinch
    if (model.isBoss) {
      const st = clamp01((z.startledT || 0) / 0.65);
      const fk = z.flinchT > 0 ? Math.sin(clamp01(z.flinchT / Math.max(0.05, z.flinchDur || 0.3)) * Math.PI) * (z.flinchAmp || 1) : 0;
      // Restore normal squinting upper eyelid unless startled wide-eyed by a headshot!
      if (model.eyelids && !(R3.donFall3d && R3.donFall3d.blinkOn)) {
        const lidZ = st > 0.05 ? (-0.10 - 0.38 * Math.min(1, st * 1.4)) : -0.10;
        for (const l of model.eyelids) l.rotation.z = lidZ;
      }
      if (z.flinchKind === 'head' && (fk > 0.01 || st > 0.01)) {
        // PRONOUNCED HEADSHOT FLINCH + STARTLED FREEZE: head whips BACKWARD in shock,
        // eyes snap wide open, torso recoils back, and both arms jerk up defensively!
        const w = Math.max(fk, st * 0.72);
        const shiver = Math.sin(time * 46) * 0.06 * st;
        head.rotation.z -= 0.38 * fk + 0.14 * st + shiver;
        head.rotation.y += Math.sin(time * 32) * 0.14 * fk;
        torso.rotation.z -= 0.18 * fk + 0.07 * st;
        torso.position.x += PX(8) * fk;
        armL.rotation.set(-0.78 * w, -0.35 * w, -1.25 * w);
        armR.rotation.set(0.78 * w, 0.35 * w, -1.25 * w);
        if (model.elbowL) {
          model.elbowL.rotation.z = -1.65 * w;
          model.elbowR.rotation.z = -1.65 * w;
        }
        setBossHand(model.handRigL, 'open');
        setBossHand(model.handRigR, 'open');
        if (model.tieGroup) model.tieGroup.rotation.z -= 0.24 * fk;
      } else if (z.flinchKind === 'body' && fk > 0.01) {
        // SLIGHT BODY-SHOT FLINCH: subtle brief chest recoil only
        torso.rotation.z -= 0.07 * fk;
        head.rotation.z += 0.04 * fk;
        torso.position.x += PX(2.5) * fk;
      }

      // ---- VISIBLE SHIMMERING GOLDEN DANCE INVINCIBILITY AURA ----
      // Uses the single canonical z.isBossDancing() check so BOTH Stage 1 Don and
      // Final Boss Don ALWAYS display the golden aura whenever invincible!
      if (model.aura) {
        const A = model.aura;
        const dancing = typeof z.isBossDancing === 'function'
          ? z.isBossDancing()
          : !!(z.idleKind && (z.jumpT === undefined || z.jumpT >= 1) && (z.gripeK || 0) <= 0.02 &&
              state !== 'die' && state !== 'glorydie' && state !== 'spawn');
        if (dancing) {
          const tA = z.idleT || 0;
          const durA = z.idleDur || 3.4;
          const envA = Math.max(0.45, clamp01(tA / 0.14) * clamp01((durA - tA) / 0.16));
          const hitA = clamp01(z.auraHitFlash || 0);
          const pulse = 0.88 + 0.12 * Math.sin(time * 8.5);
          A.group.visible = true;
          A.uniforms.uTime.value = time;
          A.uniforms.uAlpha.value = envA * (0.94 * pulse);
          A.uniforms.uHit.value = hitA;
          A.ring1.rotation.z = 0.14 + Math.sin(time * 2.2) * 0.08;
          A.ring1.rotation.y = time * 1.5;
          A.ring2.rotation.z = -0.14 - Math.sin(time * 2.5) * 0.08;
          A.ring2.rotation.y = -time * 1.7;
          if (A.ring3) {
            A.ring3.position.y = PX(z.magaOn ? 222 : 202);
            A.ring3.rotation.z = 0.12 + Math.cos(time * 2.4) * 0.08;
            A.ring3.rotation.y = time * 1.9;
          }
          A.ringMat.opacity = clamp01(envA * (0.64 * pulse + hitA * 0.36));
          A.baseMat.opacity = clamp01(envA * (0.85 * pulse + hitA * 0.20));
          A.base.scale.setScalar(1.0 + 0.08 * Math.sin(time * 7.0) + hitA * 0.16);
          A.moteMat.opacity = clamp01(envA * (0.92 + hitA * 0.1));
          for (let i = 0; i < A.motes.length; i++) {
            const mt = A.motes[i];
            const cycle = ((time * 0.55 + i * 0.1) % 1);
            const ang = mt.phase + time * (1.1 + (i % 3) * 0.25);
            mt.mesh.position.set(
              Math.cos(ang) * mt.rad,
              PX(18 + cycle * 238),
              Math.sin(ang) * mt.rad
            );
            const sc = PX(14) * Math.sin(cycle * Math.PI) * (0.85 + 0.35 * Math.sin(time * 10 + i));
            mt.mesh.scale.set(Math.max(0.01, sc), Math.max(0.01, sc), 1);
          }
        } else {
          A.group.visible = false;
        }
      }
    }

    // hit flash
    const hf = z.hitFlash;
    for (const m of mats) {
      if (!m.emissive) continue;
      if (hf > 0) { m.emissive.setRGB(0.8 * hf, 0.05 * hf, 0.05 * hf); }
      else m.emissive.setRGB(0, 0, 0);
    }

    // wobbles
    if (headProp) {
      if (z.helmetWobble > 0.01) headProp.rotation.z = model._hpBase.z + Math.sin(time * 42) * z.helmetWobble * 0.9;
    }
    if (held) {
      if (z.shieldWobble > 0.01) held.rotation.z = model._heldBase.z + Math.sin(time * 38) * z.shieldWobble * 0.8;
    }
    if (z.lean) group.rotation.z += z.lean * 0.3;

    // boss lane jump: eased lateral arc between the lane lines, legs tucked,
    // arms out for balance, a takeoff stretch and a landing impact squash.
    // The row flips only on landing (game.js) — this arc IS the animation.
    if (z.isBoss && z.jumpT < 1) {
      const k = z.jumpT;
      const e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
      const za = worldPos(z.u, z.jumpFrom, 0).z, zb = worldPos(z.u, z.jumpTo, 0).z;
      group.position.z = za + (zb - za) * e;
      // scaled by the boss's own size — a fixed hop vanishes on a 24-wu figure
      group.position.y += Math.sin(k * Math.PI) * PX(112) * (z.spec.scale || 1);
      const tuck = Math.sin(k * Math.PI);
      legL.rotation.z += 0.55 * tuck; legR.rotation.z -= 0.45 * tuck;
      legL.rotation.x += 0.3 * tuck; legR.rotation.x += 0.3 * tuck;
      armL.rotation.z = -0.7 * tuck; armR.rotation.z = 0.7 * tuck;
      const sq = Math.sin(clamp01(k / 0.2) * Math.PI) * 0.8 - Math.sin(clamp01((k - 0.75) / 0.25) * Math.PI) * 1.0;
      torso.scale.x *= 1 + sq * 0.10; torso.scale.y *= 1 - sq * 0.12;
    }
    if (z.isBoss && z.landSquash > 0.01) {
      torso.scale.x *= 1 + z.landSquash * 0.13;
      torso.scale.y *= 1 - z.landSquash * 0.15;
      group.position.y -= z.landSquash * PX(5);
    }

    // Boss shake — the toupee/hit convulsion. The 2D painter does this with a
    // canvas translate; here the whole rig is thrown, root rotation plus a
    // vertical jolt, so the overlays and the mesh stay locked together.
    if (z.isBoss && z.shakeAmp > 0.02) {
      const k = Math.min(2.6, z.shakeAmp);
      group.rotation.z += Math.sin(time * 57) * 0.05 * k;
      group.rotation.y += Math.sin(time * 47 + 0.8) * 0.04 * k;
      group.position.y += Math.sin(time * 43 + 1.7) * PX(6) * k;
    }

    // transparency only when needed
    const wantT = opacity < 0.999;
    for (const m of mats) {
      m.transparent = wantT || !!(m.userData && m.userData.keepTransparent);
      m.opacity = opacity;
    }
  }

  function posePult(model, p, game, time) {
    const { group, arm, heldMelon } = model;
    const wp = worldPos(G.Board.pultU, p.row, 0);
    group.position.set(wp.x, p.hopY * K, wp.z);

    // lean & squash
    group.rotation.z = 0;
    const k = clamp01(p.jumpT);
    const dir = p.jumpTo > p.jumpFrom ? 1 : -1;
    let lean = p.jumpT < 1 ? Math.sin(p.jumpT * Math.PI) * 0.30 * dir : 0;
    if (p.landSquash > 0) lean += Math.sin((1 - p.landSquash) * Math.PI) * 0.10 * Math.pow(p.landSquash, 0.6) * dir;
    group.rotation.z = -lean;
    const breath = Math.sin(time * 2.2) * 0.03;
    const squash = breath + (p.charging ? -p.charge * 0.5 : 0) - p.recoil * 0.6
      + (p.jumpT < 1 ? (Math.sin(clamp01(p.jumpT / 0.20) * Math.PI) * 1.0
        - Math.sin(clamp01((p.jumpT - 0.20) / 0.55) * Math.PI) * 0.75
        + Math.sin(clamp01((p.jumpT - 0.75) / 0.25) * Math.PI) * 1.1) : 0)
      + p.landSquash * 0.9;
    group.scale.set(1 + squash * 0.12, 1 - squash * 0.14, 1);
    if (p.dead) {
      group.rotation.z = Math.min(1.4, p.deathT * 3);
    }

    // arm: the shared catapult cycle from game.armAngle — ready, wind back and
    // LOW, whip forward and HIGH, settle. No snap: the power stroke is timed.
    arm.rotation.z = game.armAngle(p);

    const ironArmed = !!(game.heavySelected && game.ammo > 0);
    const showAmmo = p.holding && !p.dead;
    heldMelon.visible = showAmmo && !ironArmed;
    if (model.heldIron) {
      model.heldIron.visible = showAmmo && ironArmed;
      if (showAmmo && ironArmed && model.heldIron.material.emissive) {
        const ip = 0.45 + 0.35 * Math.sin(time * 9);
        model.heldIron.material.emissive.setRGB(0.95 * ip, 0.42 * ip, 0.08 * ip);
        model.heldIron.scale.setScalar(PX(16.5) * (1 + ip * 0.1));
        model.heldIron.rotation.y = time * 2.2;
      }
    }
    // STRONG THROW glow — the scoop melon lights up only while the shot is
    // in the strong window (aim > 45°, charge between HIGH ARC marker and MAX)
    if (model.heldMelon.material.emissive) {
      if (!ironArmed && game.strongWindow()) {
        const gp = 0.55 + 0.35 * Math.sin(time * 12);
        model.heldMelon.material.emissive.setRGB(0.4 * gp, 1.0 * gp, 0.2 * gp);
        model.heldMelon.scale.setScalar(PX(15) * (1 + gp * 0.22));   // bloom owns the silhouette
      } else {
        model.heldMelon.material.emissive.setRGB(0, 0, 0);
        model.heldMelon.scale.setScalar(PX(15));
      }
    }
    if (p.blink > 0) {
      model.mats[4] && 0; // eyes are spheres; blink via scale below
    }
    if (model.eyeL) {
      const bl = p.blink > 0 ? 0.15 : 1;
      model.eyeL.scale.y = PX(6) * bl;
      model.eyeR.scale.y = PX(6) * bl;
    }
  }

  /* ================= THE CHOPPER (3D) =================
     A light utility helicopter, modelled the way the real thing reads from
     ABOVE and from the side: a teardrop cabin with a glazed nose, the engine
     deck stepped up behind it, a tapering tail boom carrying a swept fin, a
     stabiliser and its own little rotor, a mast with a four-blade head — plus
     the blur disc those blades leave — and two skids on splayed struts.
     Nose = −x, the convention every other rig here uses, so ONE yaw aims it. */
  function buildHeli3D() {
    const g = new T.Group();
    const mats = [];
    const M_ = c => { const m = toon(c); mats.push(m); return m; };
    const mBody = M_(0x33405a), mBodyD = M_(0x1d2534), mBelly = M_(0xd7dce2);
    const mGlass = M_(0x86bcdd), mTrim = M_(0xc0272d), mMetal = M_(0x9aa2ac);
    const mDark = M_(0x23282e), mRotor = M_(0x2b3140);

    // a tube lying along x — a boom, an exhaust or a mast that is not a post
    const tube = (mat, r0, r1, len, x, y, z) => {
      const m = new T.Mesh(new T.CylinderGeometry(r0, r1, len, 16), mat);
      m.rotation.z = Math.PI / 2; m.position.set(x, y, z); m.castShadow = true;
      return m;
    };

    /* ---- fuselage ---- */
    g.add(mesh(GEO.sphere, mBody, PX(46), PX(36), PX(32), PX(6), 0, 0));          // cabin
    g.add(mesh(GEO.sphere, mBelly, PX(38), PX(15), PX(27), PX(2), -PX(24), 0));   // pale underside
    g.add(mesh(GEO.sphere, mBody, PX(30), PX(23), PX(25), -PX(40), -PX(4), 0));   // nose
    g.add(mesh(GEO.sphere, mGlass, PX(25), PX(16), PX(22), -PX(34), PX(8), 0));   // canopy
    g.add(mesh(GEO.sphere, mGlass, PX(13), PX(11), PX(17), -PX(8), PX(7), 0));    // side window
    g.add(mesh(GEO.box, mTrim, PX(56), PX(5), PX(33), PX(2), -PX(9), 0));         // livery stripe

    /* ---- engine deck, stepped up behind the cabin ---- */
    g.add(mesh(GEO.box, mBodyD, PX(48), PX(15), PX(27), PX(24), PX(26), 0));
    g.add(mesh(GEO.sphere, mMetal, PX(18), PX(7), PX(19), PX(22), PX(34), 0));    // gearbox fairing
    g.add(tube(mDark, PX(4.5), PX(4.5), PX(16), PX(50), PX(26), PX(7)));          // exhausts
    g.add(tube(mDark, PX(4.5), PX(4.5), PX(16), PX(50), PX(26), -PX(7)));

    /* ---- tail: boom, swept fin, stabiliser ---- */
    g.add(tube(mBody, PX(9), PX(4.5), PX(74), PX(78), PX(6), 0));
    const fin = mesh(GEO.box, mBodyD, PX(12), PX(34), PX(4), PX(110), PX(22), 0);
    fin.rotation.z = 0.22; g.add(fin);
    g.add(mesh(GEO.box, mTrim, PX(10), PX(9), PX(4.6), PX(108), PX(38), 0));      // fin flash
    g.add(mesh(GEO.box, mBodyD, PX(9), PX(3), PX(34), PX(96), PX(4), 0));         // stabiliser

    /* ---- tail rotor: two teetering blades, spinning in the y/z plane ---- */
    const tailRotor = new T.Group();
    tailRotor.position.set(PX(114), PX(24), PX(7));
    for (let i = 0; i < 2; i++) {
      const arm = new T.Group(); arm.rotation.x = (i / 2) * Math.PI;
      arm.add(mesh(GEO.box, mRotor, PX(3), PX(30), PX(1.8), 0, PX(15), 0));
      arm.add(mesh(GEO.box, mRotor, PX(3), PX(30), PX(1.8), 0, -PX(15), 0));
      tailRotor.add(arm);
    }
    g.add(tailRotor);

    /* ---- main rotor head ---- */
    g.add(mesh(GEO.cyl, mMetal, PX(6), PX(18), PX(6), 0, PX(38), 0));            // mast
    const rotor = new T.Group();
    rotor.position.set(0, PX(48), 0);
    for (let i = 0; i < 4; i++) {
      const arm = new T.Group(); arm.rotation.y = (i / 4) * Math.PI * 2;
      const bl = mesh(GEO.box, mRotor, PX(104), PX(3), PX(12), PX(56), 0, 0);
      bl.rotation.x = -0.05;              // a little coning, like the real head
      arm.add(bl); rotor.add(arm);
    }
    rotor.add(mesh(GEO.cyl, mMetal, PX(9), PX(5), PX(9), 0, PX(3), 0));           // hub
    g.add(rotor);
    // the disc the blades leave behind — reads as RPM, not as a second rotor
    const blur = new T.Mesh(GEO.circle, new T.MeshBasicMaterial({
      color: 0x7c8fa6, transparent: true, opacity: 0, side: T.DoubleSide, depthWrite: false,
    }));
    blur.rotation.x = -Math.PI / 2; blur.position.y = PX(48); blur.scale.setScalar(PX(112));
    g.add(blur);

    /* ---- skids ---- */
    for (const s of [-1, 1]) {
      g.add(mesh(GEO.box, mMetal, PX(88), PX(4.5), PX(4.5), PX(2), -PX(46), s * PX(21)));
      g.add(mesh(GEO.box, mMetal, PX(4.5), PX(26), PX(3.5), -PX(22), -PX(32), s * PX(17)));
      g.add(mesh(GEO.box, mMetal, PX(4.5), PX(26), PX(3.5), PX(26), -PX(32), s * PX(17)));
      const sk = mesh(GEO.box, mMetal, PX(12), PX(4), PX(4), PX(46), -PX(44), s * PX(21));
      sk.rotation.z = 0.5; g.add(sk);     // tail skid, kicked up
    }

    /* ---- lights: red port, green starboard, white tail ---- */
    const lamp = (col, x, y, z) => {
      const m = new T.Mesh(GEO.sphereLo, new T.MeshBasicMaterial({ color: col }));
      m.position.set(x, y, z); m.scale.setScalar(PX(3.4)); g.add(m);
    };
    lamp(0xff3b30, PX(2), -PX(14), -PX(30));
    lamp(0x39d353, PX(2), -PX(14), PX(30));
    lamp(0xfff4d0, PX(118), PX(36), 0);

    g.userData.rotor = rotor;
    g.userData.tailRotor = tailRotor;
    g.userData.blur = blur;
    g.traverse(o => { if (o.isMesh) o.castShadow = true; });
    g.traverse(o => { if (o.material && o.material.transparent) o.castShadow = false; });
    return g;
  }

  /* ================= DON FALL (3D) =================
     THE LAST FLIGHT. The chopper comes in, hooks him, hauls him out of the
     frame, flies off, comes back as a speck on the horizon, DROPS him — and
     he falls all the way from the distance onto his own lawn — and then the
     chopper follows him down and piles itself into the dirt beside him.

     game.js owns the timeline; the channels (inK / hookK / liftK / carryK /
     backK / dropK / followK) are pure functions of exit-t, so both render
     paths and every probe read the SAME beats. This file owns the meshes.

     Everything below is expressed in the Don's own frame:
       col  columns of lateral offset from his spot (+ = right of screen)
       y    sprite px above the lawn
       z    world wu of DEPTH (− = away, into the distance)
     The Don's position is DERIVED from the hook while the rope is on him, so
     the rope cannot detach from either end of it. */
  /* The flight plan. y is in SPRITE PX above the lawn (the same currency the
     hanging-chain constants below use, and the same one the 2D painter wants)
     — only z is in world units, because depth is the one thing the 2D path
     cannot have. */
  const HELI_KEY = [
    //  u    col   y(px)  z(wu)   (the flight plan, in beat order)
    [0.00, 9.0, 110, 90],          // in     — off to the right, low and close
    [1.00, 0.0, 364, 0],           //        — hover: his feet still on the grass
    [1.30, 0.0, 364, 0],           // hook   — station-keeping while the rope runs out
    [2.00, 0.6, 560, 0],           // lift   — up, and he swings horizontal
    [3.00, 14.0, 820, -170],       // away   — up and out of the frame, way out
    [4.00, 2.9, 96, -150],         // back   — a speck on the horizon, right of him
    [5.00, 0.2, 370, -120],        // return — over the LAWN at TWICE the old drop
    [6.00, 0.2, 385, -120],        // drop   — the buckle lets go (and it climbs)
    [7.00, 2.6, 6, -122],          // follow — the chopper comes down after him
    [8.00, 2.6, 4, -120],          // rest   — in the dirt, burning
  ];
  /* The crash is staged UP THE LAWN — out past the far fence, DOUBLE the old
     depth (-60): the wreck now burns almost at the meadow's far edge, a small
     bright tragedy in the middle distance. The miniature shrinks with it
     (FAR_S 0.62 → 0.34, game.js: FAR_DS / FAR_LIFT doubled to match), so both
     paths tell the same story: the same beats, only much farther away. */
  /* THE HANGING CHAIN, in sprite px — the three numbers that decide whether
     this gag even fits in the shot. The clear air above his lawn is only
     ~387px at his lane (the frame's top ray lands at 44wu there) and the Don
     is 292px of it: a man hanging VERTICALLY under a visible chopper always
     ends up with his feet back on the grass. So he does not hang vertically.
     The harness takes him round the chest and the rope hauls him HORIZONTAL —
     feet first, belly down, deeply undignified — which costs the shot his 55px
     half-THICKNESS instead of his 292px height, and THAT is what buys the
     drop 143px of clear air with the skids still in frame.       44 (hook under the hull) + 138 (rope) + 182 (his chest → his ankles)
       = 364 = the tallest hover at which he is still standing on the grass. */
  const HELI_HOOK_PX = 44;        // the hook rides this far under the hull centre
  const HELI_ROPE_PX = 138;       // paid out to the harness on his chest
  const DON_CHEST_PX = 182;       // harness → his ankles, for the boss figure
  const HELI_REL = HELI_KEY[6];   // the hover he is let go from
  /* THE STAGED DISTANCE. At the depth of the crash the frame only has a thin
     band of air (≈270px there against 385px at his own lane), so a full-size
     man standing on that lawn pokes out of the top of the frame. The whole far
     sequence is therefore played as a MINIATURE — rig, hull and chain shrink
     by the same factor — which is exactly what the 2D painter does with the
     same two numbers (game.js: FAR_DS / FAR_LIFT). */
  const FAR_S = 0.34;
  const farK = z => { const a = Math.abs(z); return a < 8 ? 0 : a > 112 ? 1 : (a - 8) / 104; };
  const apS = z => 1 - (1 - FAR_S) * farK(z);

  function heliPath(d) {
    const ease = k => k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
    const c01 = v => (v === undefined || v < 0 ? 0 : v > 1 ? 1 : v);
    const inK = c01(d.inK), hk = c01(d.hookK), liftK = c01(d.liftK);
    const carryK = c01(d.carryK), backK = c01(d.backK), dropK = c01(d.dropK);
    const flwK = c01(d.followK), smokeK = c01(d.smokeK);
    // the last two legs are rewritten onto the WRECK's own column, so the hull,
    // the crater and the firelight all end on the same square of lawn
    const wreckCol = d.heliCol === undefined ? 1.7 : d.heliCol;
    const K3 = HELI_KEY.map((k, i) => (i >= 7 ? [k[0], wreckCol, k[2], k[3]] : k));
    /* one parameter, stepped through the beats — the keys above are read
       through it, so the chopper's path and the Don's place on the rope are
       the same statement instead of two sets of numbers that can disagree */
    const u = inK < 1 ? inK
      : hk < 1 ? 1 + 0.3 * ease(hk)
      : liftK < 1 ? 1.3 + 0.7 * ease(liftK)
      : carryK < 1 ? 2 + ease(carryK)
      : backK < 1 ? 3 + 2 * ease(backK)
      : dropK < 1 ? 5 + ease(dropK)
      : 6 + ease(flwK) + smokeK * 0.001;
    let a = K3[0], b = K3[K3.length - 1];
    for (let i = 0; i < K3.length - 1; i++) {
      if (u >= K3[i][0] && u <= K3[i + 1][0]) { a = K3[i]; b = K3[i + 1]; break; }
    }
    const k = (u - a[0]) / Math.max(1e-4, b[0] - a[0]);
    const heli = {
      col: a[1] + (b[1] - a[1]) * k,
      y: a[2] + (b[2] - a[2]) * k,
      z: a[3] + (b[3] - a[3]) * k,
      bob: d.bob || 0,
    };
    // the miniature factor for each actor at its own depth
    const aH = apS(heli.z), HOOK = HELI_HOOK_PX * aH, ROPE = HELI_ROPE_PX * aH;
    heli.y *= aH;
    /* HIS DEPTH, HIS SIZE. He stands on his OWN square (z 0) until the rope
       takes him — sharing the chopper's approach depth (z +90) is what shrank
       him to half size through the whole ramble, then popped him back to full
       the instant the hook caught. The PICKUP SHRINK is the deliberate staging
       instead: full size through the words, then COLLAPSED to half on the
       floor (d.pickK — the thought happens at that size), so the chopper
       lifts a half-size man. The inK term below is the same ease kept for
       states that never collapsed; max() means once small, always small. */
    const onRope = hk >= 1;
    const donZf = dropK <= 0 ? (onRope ? heli.z : 0) : HELI_REL[3];
    const PICK_S = 0.5;
    const pickK = Math.max(d.pickK || 0, ease(c01((inK - 0.55) / 0.45)));

    const depthOwn = farK(donZf);
    const aD = apS(donZf) * (1 - (1 - PICK_S) * pickK * (1 - depthOwn));
    const CHEST = DON_CHEST_PX * aD;
    /* THE PIVOT IS THE HARNESS — the point the rope actually holds: a chest up
       his body while he is upright, the centre of it once he is horizontal.
       Until the rope has finished running down to him, that point is simply
       where his chest already is: he has not moved, the rope is still coming. */
    const harnessY = heli.y - HOOK - ROPE * hk;
    const pivotY = hk < 1 ? CHEST : harnessY;
    /* ON THE ROPE he swings round to HORIZONTAL (see the chain note above):
       the half-thickness of a man is all this frame has to hold, not his
       height. */
    const hangK = dropK > 0 ? 1 : clamp01(liftK * 1.8);
    /* Released: a BODY FALLING TOWARD THE CAMERA. His depth collapses while
       he falls, so the drop reads as "from way out there" rather than "from
       just above the lawn" — and it is what lets the chopper be SEEN letting
       go of him, with 133px of clear air already under his body. */
    const relY = HELI_REL[2] * aH - HOOK - ROPE;
    /* Until the harness is actually ON him he has not moved an inch: the rope
       is still paying out, so he stands at his own spot with his chest exactly
       where the harness will land. Everywhere below, `y` is THE HARNESS — the
       point the rope holds — and the renderers hang the body one chest-height
       under it. That keeps his feet on the lawn when he is standing AND when
       the fall has finished, with no second set of numbers to keep in sync. */
    const don = dropK <= 0
      ? (onRope
        ? {
          col: heli.col, z: heli.z, hangK,
          hanging: hangK > 0.02, flying: false, y: pivotY,
        }
        : {
          col: 0, z: 0, hangK, hanging: false, flying: false,
          y: CHEST,   // scaled chest height — his feet stay on the lawn while
        })            // the pickup shrink eases him down before the rope lands
      : {
        col: HELI_REL[1] * (1 - dropK),
        y: CHEST + (relY - CHEST) * (1 - dropK * dropK),
        // he does NOT close the distance as he falls: the whole gag happens
        // out where he was let go, so the wreck stays in the middle distance
        z: HELI_REL[3],
        hangK: 1, hanging: false, flying: true,
      };
    return {
      u, heli, don, harnessY, pivotY, dropK, flwK,
      hookPx: HOOK, ropePx: ROPE, chestPx: CHEST, apH: aH, apD: aD,
      airborne: don.hanging || don.flying,
    };
  }

  R3.donFallInit = function (d) {
    R3.donFallClear();
    const m = buildZombieModel({ type: d.type, seed: d.seed, spec: G.ZT.get(d.type) });
    // A WRAPPER owns the placement, the model keeps the pose. Rotating the
    // model itself would spin it about its own feet — the wrong end once the
    // rope has hold of his harness — and the swing round to horizontal is a
    // placement, not a pose.
    const rig = new T.Group();
    rig.add(m.group);
    R3.scene.add(rig);
    // his own blob, with its OWN material: R3.blobMat is shared by every
    // actor in the scene, so fading "his" shadow would fade the horde's too
    const blob = new T.Mesh(GEO.blobGeo, R3.blobMat.clone());
    blob.rotation.x = -Math.PI / 2; blob.position.y = 0.05; blob.renderOrder = 2;
    R3.scene.add(blob);
    const heli = buildHeli3D();
    R3.scene.add(heli);
    const rope = new T.Mesh(new T.CylinderGeometry(PX(1.7), PX(1.7), 1, 8),
      new T.MeshBasicMaterial({ color: 0x2a241c }));
    rope.visible = false; R3.scene.add(rope);
    // the wreck: a firelight on the lawn, and one pool of glow under the hull
    const light = new T.PointLight(0xff8a2a, 0, 260);
    R3.scene.add(light);
    const glow = new T.Mesh(GEO.circle, new T.MeshBasicMaterial({
      color: 0xff9a3c, transparent: true, opacity: 0, depthWrite: false, blending: T.AdditiveBlending,
    }));
    glow.rotation.x = -Math.PI / 2; glow.position.y = 0.09; glow.scale.setScalar(PX(150));
    R3.scene.add(glow);
    /* THE DIZZY HALO: six cartoon stars + one soft glow orbiting his head.
       Camera-facing sprites parented to his BODY group (feet at the origin),
       so the orbit rides every sway and roll the rig takes and shrinks with
       his staging. donFallSync drives it per-frame; G.DONDIZZY owns the orbit
       math, so the 2D painter and this rig agree star for star. */
    const halo = new T.Group();
    halo.visible = false;
    const starCv = document.createElement('canvas'); starCv.width = 64; starCv.height = 64;
    {
      const c = starCv.getContext('2d');
      c.translate(32, 32);
      c.beginPath();
      for (let i = 0; i < 10; i++) {
        const a = (i / 10) * TAU_ - Math.PI / 2, r = i % 2 ? 13 : 29;
        const x = Math.cos(a) * r, y = Math.sin(a) * r;
        if (i) c.lineTo(x, y); else c.moveTo(x, y);
      }
      c.closePath();
      c.fillStyle = '#ffd23f'; c.fill();
      c.lineWidth = 3; c.lineJoin = 'round'; c.strokeStyle = '#7c4c06'; c.stroke();
      c.fillStyle = '#fff3b8'; c.beginPath(); c.arc(0, 0, 8, 0, TAU_); c.fill();
    }
    const glowCv = document.createElement('canvas'); glowCv.width = 64; glowCv.height = 64;
    {
      const c = glowCv.getContext('2d');
      const gr = c.createRadialGradient(32, 32, 2, 32, 32, 32);
      gr.addColorStop(0, 'rgba(255,214,90,0.55)');
      gr.addColorStop(1, 'rgba(255,214,90,0)');
      c.fillStyle = gr; c.fillRect(0, 0, 64, 64);
    }
    const haloGlow = new T.Sprite(new T.SpriteMaterial({
      map: new T.CanvasTexture(glowCv), transparent: true, opacity: 0, depthWrite: false,
    }));
    haloGlow.position.set(0, PX(196), 0);
    haloGlow.scale.setScalar(PX(130));
    halo.add(haloGlow);
    const haloStars = [];
    for (let i = 0; i < 6; i++) {
      const tex = new T.CanvasTexture(starCv);
      tex.encoding = T.sRGBEncoding;
      const sp = new T.Sprite(new T.SpriteMaterial({ map: tex, transparent: true, opacity: 0, depthWrite: false }));
      haloStars.push(sp); halo.add(sp);
    }
    m.group.add(halo);          // feet-anchored: rides every sway and roll
    const rr = (a, b) => a + Math.random() * (b - a);
    const F = { m, rig, blob, heli, rope, light, glow, fx: [], yaw: Math.PI, boom: false, washT: 0, roll: 0, flwK: 0,
      halo, haloStars, haloGlow, faceTex: m.faceTex, blinkOn: false };
    /* fire and smoke, thrown off the airframe when it goes in — 3D-only FX
       (the lawn dust and debris ride the shared 2D particle pass instead, so
       they look the same in both render paths) */
    F.spawn = (x, yW, z, n, smoke) => {
      for (let i = 0; i < n; i++) {
        const r = smoke ? PX(rr(13, 26)) : PX(rr(9, 20));
        const mat = new T.MeshBasicMaterial({
          color: smoke ? [0x4c4a48, 0x5c5751, 0x3a3836][i % 3] : [0xffe9a0, 0xff9a2a, 0xff5a1e][i % 3],
          transparent: true, opacity: 0.95, depthWrite: false,
        });
        const mm = new T.Mesh(smoke ? GEO.sphereLo : GEO.sphere, mat);
        mm.position.set(x + rr(-PX(16), PX(16)), yW + rr(0, PX(10)), z + rr(-PX(12), PX(12)));
        mm.scale.setScalar(r);
        R3.scene.add(mm);
        F.fx.push({
          m: mm, r, smoke: !!smoke, t: 0,
          vx: rr(-PX(24), PX(24)),
          // fire LINGERS on the wreck (no gravity — thrown chunks fell through
          // the lawn within half a second and the crash read as a fizzle);
          // smoke only ever climbs
          vy: smoke ? rr(PX(28), PX(64)) : rr(PX(6), PX(40)),
          vz: rr(-PX(20), PX(20)),
          g: 0,
          life: smoke ? rr(1.6, 3.0) : rr(0.35, 0.8),
        });
      }
    };
    R3.donFall3d = F;
  };

  R3.donFallSync = function (d, time, dt) {
    const F = R3.donFall3d;
    if (!F) return;
    const wp = worldPos(d.u, d.row, 0);
    const px2w = PX;                       // sprite px → world units, same K
    /* THE DIZZY STATE — shared by both exits. From the beat he drops until
       the chopper takes him (or the ground opens) he sways on his feet, his
       head shakes in erratic gusts, he blinks in one long exaggerated shut
       every few seconds, and the wobbly halo of stars turns over his head. */
    const dizK = G.DONDIZZY ? G.DONDIZZY.amount(d) : 0;
    const dizzyBits = () => {
      if (dizK <= 0.02 || !F.m.head) {
        if (F.halo) F.halo.visible = false;
        if (F.faceTex && F.blinkOn) {          // faded out mid-blink: reopen
          F.blinkOn = false;
          drawBossFace(F.faceTex.image.getContext('2d'), F.faceTex.image.width, F.faceTex.image.height, 0);
          F.faceTex.needsUpdate = true;
          if (F.m.eyelids) F.m.eyelids.forEach(l => { l.rotation.z = -0.10; });
        }
        return;
      }
      // the head: fast little shakes in GUSTS, on top of the pose's own tilt
      F.m.head.rotation.y += G.DONDIZZY.head(time) * 0.34 * dizK;
      F.m.head.rotation.z += G.DONDIZZY.head(time * 0.63 + 4.2) * 0.14 * dizK;
      // the blink: repaint the face texture & squeeze 3D eyelids shut on flip
      if (F.faceTex) {
        const shut = G.DONDIZZY.blink(time) > 0.5;
        if (!!F.blinkOn !== shut) {
          F.blinkOn = shut;
          drawBossFace(F.faceTex.image.getContext('2d'), F.faceTex.image.width, F.faceTex.image.height, shut ? 1 : 0);
          F.faceTex.needsUpdate = true;
          if (F.m.eyelids) F.m.eyelids.forEach(l => { l.rotation.z = shut ? 0.42 : -0.10; });
        }
      }
      // the halo: a wobbling, tilted ellipse of stars circling ABOVE his
      // crown. The model's group is yawed (the boss presents his -x face),
      // which would turn the orbit edge-on and swallow the stars in the
      // skull — so the halo counters the yaw and adds its own drift. The
      // centre sits at the CROWN (S · 252px, measured: S·PX(170) is the head
      // CENTRE and put the stars through his face), everything scaled by the
      // model's normalisation factor.
      const HSC = F.m.innerS || 1;
      if (F.halo) {
        F.halo.visible = F.rig.visible;
        F.halo.rotation.y = -(F.m.group.rotation.y || 0) + Math.sin(time * 0.9) * 0.4;
        F.halo.rotation.z = Math.sin(time * 1.31) * 0.16;
        F.halo.rotation.x = Math.sin(time * 0.77 + 1.4) * 0.12;
        F.haloGlow.material.opacity = 0.5 * dizK * (0.8 + 0.2 * Math.sin(time * 3.7));
        F.haloGlow.position.set(0, PX(196) * HSC, 0);
        F.haloGlow.scale.setScalar(PX(120) * HSC);
        for (let i = 0; i < F.haloStars.length; i++) {
          const sp = F.haloStars[i];
          const st = G.DONDIZZY.star(i, F.haloStars.length, time);
          sp.position.set(PX(st.x) * HSC,
            PX(252) * HSC + st.y * PX(0.9) * HSC + Math.sin(time * 3.3 + i * 1.7) * PX(5) * HSC,
            (PX(st.y) * 1.35 + PX(9)) * HSC);
          const pu = 0.8 + 0.25 * Math.sin(time * 5 + i * 2.4);
          const w = PX(24) * pu * HSC * (0.65 + 0.5 * dizK);
          sp.scale.set(w, w, 1);
          sp.material.rotation = st.th * 1.6 + time * 3.1 + i;
          sp.material.opacity = 0.35 + 0.65 * dizK;
        }
      }
    };
    /* ---------------- THE SWALLOW (final boss) ----------------
       No chopper: the lawn opens under him and takes him. The plane of the
       lawn is OPAQUE, so sinking the rig below y=0 does the clipping for us
       — the hole the overlay paints just covers the seam. All the fire, the
       rocks and the lava are thrown by game.js and drawn on the shared 2D
       overlay, so both render paths get the identical show. */
    if (d.mode === 'swallow') {
      const sinkK = d.sinkK || 0;
      poseZombie(F.m, {
        id: -999, u: d.u, row: d.row, type: d.type, seed: d.seed, spec: F.m.spec,
        state: 'die', dieT: 0.9 * clamp01((sinkK - 0.35) / 0.55),
        walkPhase: 0, spawnT: 1, magaOn: !!d.magaOn, toupeeOn: !!d.toupeeOn,
        helmet: false, shield: false, hitFlash: 0, helmetWobble: 0,
        shieldWobble: 0, angry: false, isBoss: true, lean: 0, shakeAmp: 0.34,
      }, time);
      F.m.group.position.set(0, 0, 0);
      // DIZZY: he sways on his feet right up until the lawn has him
      F.rig.rotation.set(0, 0, G.DONDIZZY.sway(time) * 0.07 * dizK);
      F.rig.position.set(
        wp.x + G.DONDIZZY.sway(time * 0.77 + 1.2) * PX(8) * dizK,
        -PX(sinkK * 292), wp.z);
      F.rig.visible = true;
      F.blob.position.set(wp.x, 0.05, wp.z);
      F.blob.scale.setScalar(PX(55 * (1 - sinkK * 0.9)) + 0.01);
      F.blob.material.opacity = 0.5 * (1 - sinkK);
      F.heli.visible = false; F.rope.visible = false;
      // the firelight on the grass: it flickers with the burps, and burns
      // brighter the more furious the temper (game.js rolls the moods)
      const rk = d.ringK || 0;
      const flick = d.spew ? 1 : 0;
      const fury = d.furyK || 0;
      F.light.position.set(wp.x, PX(20), wp.z);
      // a FIRELIGHT, not a floodlight: the wreck's own lamp runs at ~1.9 and
      // thirty washed the entire lawn yellow
      F.light.intensity = flick * (1.5 + 1.5 * fury + Math.sin(time * 23) * 0.7 + Math.sin(time * 7.3) * 0.4);
      F.glow.position.set(wp.x, 0.09, wp.z);
      F.glow.scale.setScalar(PX(130) * (0.35 + rk * 0.65));
      F.glow.material.opacity = flick * (0.22 + 0.12 * fury + Math.sin(time * 17) * 0.09) * (0.5 + rk * 0.5);
      for (const p of F.fx) { p.t += dt; p.m.position.x += p.vx * dt; p.m.position.z += p.vz * dt;
        p.m.position.y += (p.vy + (p.g || 0) * p.t) * dt;
        const k = p.t / p.life; if (k >= 1) { p.dead = true; continue; }
        p.m.material.opacity = 0.95 * (1 - k * k); p.m.scale.setScalar(p.r * (1 - k * 0.5)); }
      F.fx = F.fx.filter(p => !p.dead);
      dizzyBits();
      return;
    }
    const P = heliPath(d);
    const donDown = d.phase === 'fall' && (d.dropK || 0) >= 1;
    /* THE COLLAPSE (the first Don): from the moment the words run out he is
       a FLAT man. The die pose owns him on the turf — through the thought,
       and while the rope pays out — until the harness finally lifts him. */
    const flatK = !donDown && !P.airborne ? (d.colK || 0) : 0;

    /* ---------------- the Don ---------------- */
    poseZombie(F.m, {
      id: -999, u: d.u + P.don.col, row: d.row, type: d.type, seed: d.seed, spec: F.m.spec,
      state: donDown ? 'die' : P.airborne ? 'hang' : (flatK > 0.02 ? 'die' : 'hold'),
      // dieT ramps over the `landK` beat: the fall is horizontal, so the flop
      // onto his back has to be SEEN rather than snapped to — and over colK
      // for the collapse, which is the same fold taken slowly
      dieT: donDown ? 0.9 * (d.landK === undefined ? 1 : d.landK) : 0.9 * clamp01(flatK), walkPhase: 0, spawnT: 1,
      magaOn: !!d.magaOn, toupeeOn: !!d.toupeeOn,
      helmet: false, shield: false, hitFlash: 0, helmetWobble: 0,
      shieldWobble: 0, angry: false, isBoss: true,
      lean: (d.phase !== 'fall' ? Math.sin(time * 1.9) * 0.16 : 0) * (1 - dizK * 0.5)
        + G.DONDIZZY.sway(time) * 0.2 * dizK,
      shakeAmp: 0.28,
    }, time);
    const donG = F.m.group;
    /* past the horizon he is simply not in the shot any more — the far lawn
       is opaque and his rope hangs below its edge, which is the honest way to
       stage "they are miles away": only the chopper reads at that size. The
       gate sits between the 'back' beat (-150) and the new release depth
       (-120), so he is hidden on the far legs and SEEN letting go. */
    const pastHorizon = Math.abs(P.don.z) > 140;
    F.rig.visible = !pastHorizon;
    /* the rig: where he is, and how far round the rope has taken him.
       hangK 0 = on his feet, 1 = horizontal and furious. */
    const hangK = P.don.hangK || 0;
    F.rig.position.set(
      worldPos(d.u + P.don.col, d.row, 0).x,
      px2w(P.don.y),
      wp.z + P.don.z
    );
    if (P.don.flying) {
      F.rig.position.x += Math.sin((d.dropK || 0) * 11) * PX(8);   // a body in the air
    }
    // DIZZY: a slow erratic drift on his feet while he still owns them — a
    // flat man does not drift, the pose already owns him
    if (dizK > 0.02 && !P.airborne && !flatK) {
      F.rig.position.x += G.DONDIZZY.sway(time * 0.77 + 1.2) * PX(8) * dizK;
      F.rig.position.y += Math.sin(time * 1.47) * PX(3.5) * dizK;
    }
    const wantRoll = donDown ? 0
      : hangK * 1.5
      + (P.don.flying ? (d.dropK || 0) * 6.6 : Math.sin(time * 1.5) * 0.05)
      + G.DONDIZZY.sway(time * 1.13 + 2.4) * 0.05 * dizK;
    F.roll = F.roll + (wantRoll - F.roll) * Math.min(1, dt * 8);
    F.rig.rotation.set(0, 0, F.roll);
    // the far staging is played as a MINIATURE: the wrapper carries the scale,
    // so the body's own offset has to be divided back out of it to keep the
    // world distance from the harness to his feet exactly one chest
    F.rig.scale.setScalar(P.apD);
    donG.position.set(0, -PX(P.chestPx) / P.apD, 0);
    // his shadow: on the lawn the whole time, spreading as he comes down
    const shadowK = P.don.flying ? Math.max(0, 1 - (P.don.y - P.chestPx) / 140) : 0;
    F.blob.position.set(worldPos(d.u + P.don.col, d.row, 0).x, 0.05, wp.z + P.don.z * 0.5);
    F.blob.scale.setScalar(PX(55 * P.apD * (P.don.flying ? 0.45 + shadowK * 0.75 : 1)) + 0.01);
    F.blob.material.opacity = 0.55 * (P.don.flying ? 0.25 + shadowK * 0.75 : 1);

    dizzyBits();

    /* ---------------- the chopper ---------------- */
    const hp = new T.Vector3(
      worldPos(d.u + P.heli.col, d.row, 0).x,
      px2w(P.heli.y + P.heli.bob),
      wp.z + P.heli.z
    );
    F.heli.position.copy(hp);
    F.heli.scale.setScalar(P.apH);         // the hull shrinks with the rig
    F.heli.visible = (d.phase === 'fall'); // hidden until rotors arrive; wreck stays on stage too
    // nose into the wind: yaw from the frame's own displacement, smoothed, so
    // the chopper always leads with its canopy instead of sliding sideways
    if (F.last) {
      const vx = hp.x - F.last.x, vz = hp.z - F.last.z;
      if (Math.abs(vx) + Math.abs(vz) > 1e-3) {
        const want = Math.atan2(vz, -vx);
        let dth = want - F.yaw;
        while (dth > Math.PI) dth -= Math.PI * 2;
        while (dth < -Math.PI) dth += Math.PI * 2;
        F.yaw += dth * Math.min(1, dt * 5);
      }
    }
    F.last = { x: hp.x, z: hp.z };
    F.heli.rotation.y = F.yaw;
    // the airframe leans into whatever it is doing — and then SETTLES once it
    // is in the dirt instead of holding the 52° dive it came down in
    const climb = P.heli.y > PX(300) ? 0.16 : 0;
    const crashTilt = d.heliDown ? -0.22
      : (P.flwK > 0 ? -0.9 * Math.min(1, P.flwK * 2) : 0);
    F.heli.rotation.z = climb + crashTilt + Math.sin(time * 3.1) * 0.035;
    // rotors: always turning, faster while it is working
    const spin = dt * (d.phase === 'fall' ? 34 : 22);
    F.heli.userData.rotor.rotation.y += spin;
    F.heli.userData.tailRotor.rotation.x += dt * 46;
    F.heli.userData.blur.material.opacity = Math.min(0.22, 0.06 + Math.abs(spin) * 0.02);

    /* the rope: from the hook under the belly down to the harness */
    const hookY = px2w(P.heli.y - P.hookPx);
    const ropeLen = px2w(P.ropePx * (d.hookK || 0));
    F.rope.visible = !pastHorizon && d.phase === 'fall' && (d.hookK || 0) > 0.02 && (d.dropK || 0) <= 0.6;
    if (F.rope.visible) {
      F.rope.position.set(worldPos(d.u + P.heli.col, d.row, 0).x, hookY - ropeLen / 2, wp.z + P.heli.z + 0.02);
      F.rope.scale.y = Math.max(0.001, ropeLen);
    }

    /* ---------------- the wreck ---------------- */
    const crashX = worldPos(d.u + (d.heliCol || 1.7), d.row, 0).x;
    // the wreck's own square of lawn — it used to be `wp.z - 8`, which parked
    // the firelight on the near lane while the hull burned 50wu up the lawn
    const crashZ = wp.z + P.heli.z + 2;
    if (F.flwK < P.flwK || F.flwK === undefined) F.flwK = P.flwK;   // no rewinding on a skip
    if (F.flwK >= 1 && !F.boom) {
      F.boom = true;
      // the airframe goes in: fireball, then it burns on the lawn
      F.spawn(crashX, PX(24), crashZ, 22, false);
      F.spawn(crashX, PX(30), crashZ, 10, true);
    }
    if (F.boom) {
      // burning: a fireball every frame or two, smoke off the top of it
      F.washT += dt;
      if (F.washT > 0.03) {
        F.washT = 0;
        F.spawn(crashX, PX(10), crashZ, 3, false);
        if (Math.random() < 0.5) F.spawn(crashX, PX(20), crashZ, 1, true);
      }
      F.light.position.set(crashX, PX(30), crashZ);
      F.light.intensity = 1.9 + Math.sin(time * 31) * 0.6 + Math.random() * 0.5;
      F.glow.position.set(crashX, 0.09, crashZ);
      F.glow.material.opacity = 0.42;
      F.glow.scale.setScalar(PX(150) * (0.9 + Math.sin(time * 23) * 0.1));
    }
    for (const p of F.fx) {
      p.t += dt;
      p.m.position.x += p.vx * dt;
      p.m.position.y += p.vy * dt;
      p.m.position.z += p.vz * dt;
      p.vy -= p.g * dt;
      const k = p.t / p.life;
      if (k >= 1) { R3.scene.remove(p.m); p.dead = true; continue; }
      if (p.smoke) {
        p.m.scale.setScalar(p.r * (1 + k * 2.2));
        p.m.material.opacity = 0.34 * (1 - k);
      } else {
        p.m.scale.setScalar(p.r * (1 - k * 0.45));
        p.m.material.opacity = 0.95 * (1 - k * k);
      }
    }
    F.fx = F.fx.filter(p => !p.dead);
  };

  R3.donFallAnchor = function (u, row) {
    return project(worldPos(u, row, 5.2));
  };
  // where the ground at a given depth lands on screen: the overlay needs it to
  // place the crash dust and scorch up the lawn in 3D, where the projection —
  // not a hand-tuned constant — decides how far up that is
  R3.groundAt = function (u, row, dz) {
    const wp = worldPos(u, row, 0);
    return project(new T.Vector3(wp.x, 0, wp.z + (dz || 0)));
  };
  // the 2D path reads the SAME choreography — one flight plan, two renderers
  R3.donFallPath = heliPath;
  // where an airborne Don/JetRanger actually is, in screen px — the 2D overlay
  // uses this to pin his speech bubble to him while he dangles
  R3.donFallAirAnchor = function (d) {
    const P = heliPath(d);
    const wp = worldPos(d.u + P.don.col, d.row, 0);
    return project(new T.Vector3(wp.x, PX(P.don.y), wp.z + P.don.z));
  };
  R3.donFallClear = function () {
    if (R3.donFall3d) {
      const F = R3.donFall3d;
      R3.scene.remove(F.rig); R3.scene.remove(F.blob);
      R3.scene.remove(F.heli); R3.scene.remove(F.rope);
      R3.scene.remove(F.light); R3.scene.remove(F.glow);
      for (const p of F.fx) R3.scene.remove(p.m);
      R3.donFall3d = null;
    }
  };

  /* ================= FINALE PARADE (3D) =================
     The chase plays on the LIVING lawn: standalone zombie rigs (the same
     builders as the gameplay pool, never entered into it) march across the
     front lanes with a SECOND pult rig doing the chasing or the fleeing.
     The BOARD pult stands down for the whole parade — the only pult on
     screen is the one in the chase. game.js drives positions each frame;
     these functions own the models, the poses and the visibility swap. */
  R3.paradeInit = function (cast) {
    R3.paradeClear();
    const pult = buildPultModel();
    R3.scene.add(pult.group);
    const pultBlob = makeBlob(PX(30));
    R3.scene.add(pultBlob);
    const zombies = cast.map(c => {
      const m = buildZombieModel({ type: c.type, seed: c.seed });
      m.blob = buildZombieBlob({ type: c.type });
      R3.scene.add(m.group); R3.scene.add(m.blob);
      return m;
    });
    // the BOARD pult stands down — the chase pult is the only one on stage
    R3.pultModel.group.visible = false;
    if (R3.pultBlob) R3.pultBlob.visible = false;
    R3.parade3d = { zombies, pult, pultBlob };
    return R3.parade3d;
  };
  /* zItems: [{ type, seed, phase, helmet, dir, u, row }] · pult: { u, row, dir, hidden } */
  R3.paradeSync = function (zItems, pultItem, time) {
    const P3 = R3.parade3d;
    if (!P3) return;
    const vis = !pultItem.hidden;
    zItems.forEach((it, i) => {
      const m = P3.zombies[i];
      if (!m) return;
      m.group.visible = vis;
      m.blob.visible = vis;
      if (!vis) return;
      poseZombie(m, {
        id: -100 - i, u: it.u, row: it.row, type: it.type, seed: it.seed,
        spec: m.spec,                 // poseZombie reads z.spec.headArmor etc.
        state: 'walk', walkPhase: it.phase, spawnT: 1, dieT: 0,
        helmet: it.helmet, shield: false, hitFlash: 0, helmetWobble: 0,
        shieldWobble: 0, lean: 0, angry: false, isBoss: false,
      }, time);
      // poseZombie's base yaw presents the face toward the camera (-x lean);
      // flip a half-turn when the cast marches +x so nobody moonwalks
      const BASE_YAW = (R3.baseYaw === undefined ? 0.46 : R3.baseYaw);
      m.group.rotation.y = BASE_YAW + (it.dir > 0 ? Math.PI : 0);
      m.blob.position.set(m.group.position.x, 0.05, m.group.position.z);
      m.blob.scale.setScalar(PX(17 * m.spec.build.bulk));
    });
    const { pult, pultBlob } = P3;
    pult.group.visible = vis;
    pultBlob.visible = vis;
    if (!vis) return;
    const wp = worldPos(pultItem.u, pultItem.row, 0);
    pult.group.position.set(wp.x, Math.abs(Math.sin(time * 13.5)) * PX(7), wp.z);
    // the pot's face stays toward the camera; the body leans into travel
    pult.group.rotation.set(0, pultItem.dir > 0 ? 0.45 : -0.45, 0);
    const k = clamp01(1 - pult.group.position.y / PX(7));
    pultBlob.position.set(wp.x, 0.05, wp.z);
    pultBlob.scale.setScalar(PX(30) * (0.5 + 0.5 * k));
    // sprinting scoop: whipping arm (1.5× pace), melon still aboard for the drama
    pult.arm.rotation.z = -1.15 + Math.sin(time * 12) * 0.4;
    pult.heldMelon.visible = true;
  };
  R3.paradeClear = function () {
    if (R3.parade3d) {
      R3.scene.remove(R3.parade3d.pult.group);
      R3.scene.remove(R3.parade3d.pultBlob);
      for (const m of R3.parade3d.zombies) { R3.scene.remove(m.group); R3.scene.remove(m.blob); }
      R3.parade3d = null;
    }
    // the board pult returns to its rail
    if (R3.pultModel) R3.pultModel.group.visible = true;
    if (R3.pultBlob) R3.pultBlob.visible = true;
  };
  /* screen anchor above the chase pult — the "!" thought bubble hangs here */
  R3.paradeAnchor = function (u, row) {
    return project(worldPos(u, row, 0));
  };

  /* ================= INIT ================= */
  R3.init = function (canvas) {
    buildSharedGeo();
    const q = new URLSearchParams(location.search);
    // Camera framing — NUMERICALLY CALIBRATED (grid search on laneY targets
    // + sky-band): fov 30, cam (0,66,116) → lookAt (0,6,-2), pitch ≈ 27°.
    // Projects the 4x10 lawn to laneY≈[270,372,486,608] (rowScale fan
    // 0.8..1.2 — PvZ-style depth cue) with a ≈100px sunset horizon band.
    const fov = parseFloat(q.get('fov')) || 30;
    R3.baseYaw = parseFloat(q.get('yaw') || '0.46');
    const cy = parseFloat(q.get('cy')) || 66;
    const cz = parseFloat(q.get('cz')) || 116;
    const ty = parseFloat(q.get('ty')) || 6;
    const tz = parseFloat(q.get('tz')) || -2;

    R3.renderer = new T.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
    R3.renderer.setSize(1280, 720, false);
    R3.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    R3.renderer.shadowMap.enabled = true;
    R3.renderer.shadowMap.type = T.PCFSoftShadowMap;
    R3.renderer.outputEncoding = T.sRGBEncoding;

    R3.scene = new T.Scene();
    R3.camera = new T.PerspectiveCamera(fov, 1280 / 720, 1, 2600);
    R3.camera.position.set(0, cy, cz);
    R3.camera.lookAt(0, ty, tz);
    R3.camera.updateMatrixWorld(true);
    R3.camBase = R3.camera.position.clone();

    // lights — dusk toon look. The KEY light is anchored to the painted sun:
    // the disc reads TOP-CENTRE (slightly left, SUN_WX = −14) just above the
    // horizon, so the light comes from straight beyond the board, a hair from
    // the left — shadows fall TOWARD the camera (down-screen) with that same
    // tiny right slant, agreeing with the on-screen sun. Elevation is cheated
    // to ~31°: low enough that the faint shadows stretch into long visible
    // streaks (length reads better than darkness for "subtle but present"),
    // high enough to stay tame on the board.
    // VERY subtle (~18% dip in the cast core — half of what it was).
    /* THREE-POINT RIG. The old build leaned on a 1.15 hemisphere light with a
       0.18 key: the camera-facing side of every actor received AMBIENT ONLY,
       which is exactly why the cast read flat, pale and unstuck from the lawn.
       The rig is now: a cool ambient dome (0.46), a warm FRONT key from the
       camera's side (0.78) that models the faces we actually look at, and the
       low sunset backlight (1.05) that rims the tops and casts the long
       toward-camera shadows. Total luminance is held near the old level so the
     dusk mood and the 2D overlay art still agree. With colour management on,
     unity irradiance on a camera-facing surface is the target, so the numbers
     are small by design: hemi 0.22 + fill 0.57 + rim 0.26 ≈ 1.0. */
    const hemi = new T.HemisphereLight(0xe6eeff, 0x6f7a52, 0.22);
    R3.scene.add(hemi);
    R3.hemi = hemi;
    const fill = new T.DirectionalLight(0xfff2e0, 0.57);
    fill.position.set(-90, 120, 260);
    R3.scene.add(fill);
    R3.fill = fill;
    const rimL = new T.DirectionalLight(0xffe8c8, 0.26);
    rimL.position.set(150, 60, 120);
    R3.scene.add(rimL);
    R3.rimLight = rimL;
    const sun = new T.DirectionalLight(0xffc48a, 0.92);
    sun.position.set(-14, 143, -235);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    /* The board is 100 wu wide and the fence line runs past it, so a ±120 box
       left the outer half of the scene with NO shadow at all — the critic read
       that as "the fence casts no shadow". */
    sun.shadow.camera.left = -175; sun.shadow.camera.right = 175;
    sun.shadow.camera.top = 150; sun.shadow.camera.bottom = -150;
    sun.shadow.camera.near = 20; sun.shadow.camera.far = 900;
    sun.shadow.bias = -0.0006;
    sun.shadow.radius = 4;      // PCFSoft + radius: soft, low-contrast edges
    R3.scene.add(sun);
    R3.sun = sun;

    buildSky(); buildLawn(); buildFence(); buildCottage(); buildGraveyard();
    buildHedge(); buildHills(); buildClouds(); buildWindmill(); buildDressing();
    buildNearFence();

    // pult model
    R3.pultModel = buildPultModel();
    // tag eyes for blink
    R3.pultModel.group.traverse(o => {
      if (o.isMesh && o.material && o.material.color && o.material.color.getHex() === 0xf8f5ea) {
        if (!R3.pultModel.eyeL) R3.pultModel.eyeL = o;
        else if (!R3.pultModel.eyeR) R3.pultModel.eyeR = o;
      }
    });
    R3.scene.add(R3.pultModel.group);

    // menu showcase zombie
    R3.menuZombie = buildZombieModel({ type: 'shambler', seed: 3 });
    R3.menuZombie.blob = buildZombieBlob({ type: 'shambler' });
    R3.menuZombie.group.visible = false;
    R3.scene.add(R3.menuZombie.group);

    calibrateBoard();
    R3.ready = true;
  };

  /* ================= SYNC ================= */
  R3.pultTip3D = function (p) {
    // Melon-release point: the arm's scoop at the LAUNCH pose, in world space.
    // Same convention and same constants as the drawn arm (G.PULT_ARM), so the
    // melon leaves the scoop instead of a point somewhere else entirely — the
    // old version read the angle as canvas-space (tip DOWN) while the rig drew
    // it as three.js-space (tip UP), so the melon spawned below the axle.
    const a = G.PULT_ARM.launch;
    const wp = worldPos(G.Board.pultU, p.row, 0);
    // arm-local scoop (60, 5) rotated by a, then the axle at model (-8, 80)
    const rx = 60 * Math.cos(a) - 5 * Math.sin(a);
    const ry = 60 * Math.sin(a) + 5 * Math.cos(a);
    return new T.Vector3(wp.x + PX(-8 + rx), wp.y + PX(80 + ry), wp.z);
  };
  R3.pultTipScreen = function (p) {
    const v = R3.pultTip3D(p);
    return project(v);
  };

  R3.sync = function (game, time) {
    if (!R3.ready) return;
    const inMenu = game.state === 'menu';

    // ---- zombies ----
    const seen = new Set();
    for (const z of game.zombies) {
      seen.add(z.id);
      let m = R3.zombiePool.get(z.id);
      if (!m) { m = buildZombieModel(z); m.blob = buildZombieBlob(z); R3.zombiePool.set(z.id, m); R3.scene.add(m.group); }
      poseZombie(m, z, time);
      // blob shadow: feet contact + air-time shrink (spawn hop / glory launch)
      m.blob.position.set(m.group.position.x, 0.05, m.group.position.z);
      const airK = clamp01(1 - m.group.position.y / PX(60));
      const blobR = z.spec.boss ? 38 * z.spec.scale : 17 * z.spec.build.bulk;
      m.blob.scale.setScalar(PX(blobR) * (0.55 + 0.45 * airK));
    }
    for (const [id, m] of R3.zombiePool) {
      if (!seen.has(id)) { R3.scene.remove(m.group); R3.scene.remove(m.blob); R3.zombiePool.delete(id); }
    }

    // menu showcase zombie
    if (inMenu) {
      R3.menuZombie.group.visible = true;
      poseZombie(R3.menuZombie, {
        id: -1, row: 2, u: 6.2, type: 'shambler', seed: 3, state: 'hold',
        walkPhase: 0, spawnT: 1, dieT: 0, helmet: false, shield: false,
        hitFlash: 0, helmetWobble: 0, shieldWobble: 0, lean: 0,
      }, time);
    } else R3.menuZombie.group.visible = false;

    // ---- pult ----
    if (game.pult) {
      posePult(R3.pultModel, game.pult, game, time);
      // blob shadow under the pult, shrinking with hop height
      if (!R3.pultBlob) R3.pultBlob = makeBlob(PX(30));
      const wp2 = worldPos(G.Board.pultU, game.pult.row, 0);
      R3.pultBlob.position.set(wp2.x, 0.05, wp2.z);
      const pAirK = clamp01(1 - game.pult.hopY / 46);
      R3.pultBlob.scale.setScalar(PX(30) * (0.5 + 0.5 * pAirK));
    }

    // ---- projectiles ----
    const pseen = new Set();
    for (const pr of game.projectiles) {
      pseen.add(pr);
      let rec = R3.projPool.get(pr);
      if (!rec) {
        let mm;
        if (pr.heavy) {
          mm = new T.Mesh(GEO.iron, toon(0x3d434d));
          mm.scale.setScalar(PX(17));
        } else {
          mm = new T.Mesh(GEO.melon, melonMaterial());
          mm.scale.setScalar(PX(15));
        }
        mm.castShadow = true;
        // 3D bead trail: 16 fading spheres, additive-free toon glow colors
        const beads = [];
        for (let i = 0; i < 16; i++) {
          const b = new T.Mesh(GEO.sphere, new T.MeshBasicMaterial({
            color: pr.heavy ? 0xffb040 : 0xbfe84a, transparent: true, opacity: 0, depthWrite: false,
          }));
          b.visible = false;
          R3.scene.add(b);
          beads.push(b);
        }
        rec = { mesh: mm, beads };
        R3.projPool.set(pr, rec); R3.scene.add(mm);
      }
      const mm = rec.mesh;
      let wp;
      if (pr.launchSx != null && pr.launchT < pr.launchDur && pr._tip3D) {
        // visual bridge: 3D quadratic bezier tip -> physics point
        const k = pr.projK(), i = 1 - k;
        const ph = worldPos(pr.u, pr.row, Math.max(0, pr.h));
        const c = pr._ctrl3D;
        wp = new T.Vector3()
          .addScaledVector(pr._tip3D, i * i)
          .addScaledVector(c, 2 * i * k)
          .addScaledVector(ph, k * k);
      } else {
        wp = worldPos(pr.u, pr.row, Math.max(0, pr.h));
      }
      mm.position.copy(wp);
      mm.rotation.z = -pr.spin;
      if (pr.glowing) {
        // STRONG THROW in flight: pulse + emissive (matches the 2D halo)
        const pulse = 0.5 + 0.3 * Math.sin(pr.launchT * 20);
        mm.scale.setScalar(PX(pr.heavy ? 17 : 15) * (1 + pulse * 0.3));
        if (mm.material.emissive) mm.material.emissive.setRGB(0.25 * pulse, 0.85 * pulse, 0.12 * pulse);
      } else if (mm.material.emissive) {
        mm.material.emissive.setRGB(0, 0, 0);
      }
      // bead trail — chunky and bright, but the YOUNGEST bead is suppressed:
      // a bright bead hugging the melon washed it out to a white blob
      const n = pr.trail3d.length;
      rec.beads.forEach((b, i) => {
        const p = pr.trail3d[i];
        if (!p || i >= n - 1) { b.visible = false; return; }
        b.visible = true;
        b.position.set(p.x, p.y, p.z);
        const f = i / Math.max(1, n - 2);
        b.scale.setScalar(PX(5 + 14 * f));
        b.material.opacity = 0.28 + 0.6 * f * f;
      });
      // flight blob: shadow tracks the ground point, shrinking with height
      if (!rec.blob) rec.blob = makeBlob(PX(12));
      rec.blob.position.set(wp.x, 0.06, wp.z);
      const hK = clamp01(1 - wp.y / (G.Board.maxApexH * R3.H3D));
      rec.blob.scale.setScalar(PX(12) * (0.45 + 0.55 * hK));
    }
    for (const [pr, rec] of R3.projPool) {
      if (!pseen.has(pr)) {
        R3.scene.remove(rec.mesh);
        rec.beads.forEach(b => R3.scene.remove(b));
        if (rec.blob) R3.scene.remove(rec.blob);
        R3.projPool.delete(pr);
      }
    }

    // ---- obstacles ----
    const oseen = new Set();
    for (const ob of game.obstacles) {
      oseen.add(ob);
      let m = R3.obstPool.get(ob);
      if (!m) { m = buildTombstoneModel(2 - ob.hp); R3.obstPool.set(ob, m); R3.scene.add(m); }
      const wp = worldPos(ob.u, ob.row, 0);
      m.position.set(wp.x + (ob.shake > 0 ? (Math.random() - 0.5) * PX(6) * ob.shake : 0), 0, wp.z);
    }
    for (const [ob, m] of R3.obstPool) {
      if (!oseen.has(ob)) { R3.scene.remove(m); R3.obstPool.delete(ob); }
    }

    // ---- craters (flat decals) ----
    const cseen = new Set();
    let ci = 0;
    for (const cr of game.craters) {
      // craters staged UP THE LAWN have no mesh: they are drawn on the 2D
      // overlay in both paths (a mesh here would sit on the near lane)
      if (cr.far) continue;
      cseen.add(cr);
      let m = R3.craterPool.get(cr);
      if (!m) {
        const u = (cr.u != null) ? cr.u : G.Board.toU(cr.row, cr.x);
        const wp = worldPos(u, cr.row, 0);
        m = new T.Mesh(GEO.circle, new T.MeshBasicMaterial({
          color: cr.heavy ? 0x2a221a : 0x3d3226, transparent: true, opacity: 0.75, depthWrite: false,
        }));
        m.rotation.x = -Math.PI / 2;
        m.scale.setScalar(PX(cr.heavy ? 46 : 30));
        m.position.set(wp.x, 0.06 + (ci++) * 0.004, wp.z);
        R3.craterPool.set(cr, m); R3.scene.add(m);
      }
      const ttl = cr.dieAt || (cr.heavy ? 20 : 10);
      m.material.opacity = 0.75 * clamp01(1 - cr.t / ttl);
    }
    for (const [cr, m] of R3.craterPool) {
      if (!cseen.has(cr)) { R3.scene.remove(m); R3.craterPool.delete(cr); }
    }

    // ---- 3D fiery headshot explosions on The Don ----
    if (R3._explosions && R3._explosions.length) {
      const dt = 0.016;
      for (const ex of R3._explosions) {
        ex.t += dt;
        const k = clamp01(ex.t / ex.life);
        if (ex.light) {
          ex.light.intensity = ex.maxInt * Math.pow(1 - k, 1.8) * (0.85 + 0.15 * Math.sin(time * 60));
        }
        if (ex.ring) {
          const rs = ex.ringR * (0.25 + k * 2.1);
          ex.ring.scale.set(rs, rs, rs);
          ex.ring.material.opacity = 0.85 * Math.pow(1 - k, 1.5);
        }
        for (const p of ex.parts) {
          p.m.position.x += p.vx * dt;
          p.m.position.y += p.vy * dt;
          p.m.position.z += p.vz * dt;
          p.vy -= p.g * dt;
          const pk = clamp01(ex.t / p.life);
          if (pk >= 1) { p.m.visible = false; continue; }
          if (p.smoke) {
            p.m.scale.setScalar(p.r * (0.8 + pk * 1.9));
            p.m.material.opacity = 0.55 * (1 - pk);
          } else {
            p.m.scale.setScalar(p.r * (1.25 - pk * 0.85));
            p.m.material.opacity = 0.96 * (1 - pk * pk);
          }
        }
        if (ex.t >= ex.life) {
          ex.dead = true;
          if (ex.light) R3.scene.remove(ex.light);
          if (ex.ring) R3.scene.remove(ex.ring);
          for (const p of ex.parts) R3.scene.remove(p.m);
        }
      }
      R3._explosions = R3._explosions.filter(e => !e.dead);
    }

    // ---- ambience ----
    if (R3.windmill) R3.windmill.rotation.z += 0.01;
    for (const c of R3.clouds) {
      c.position.x += c.userData.speed * 0.016;
      if (c.position.x > 320) c.position.x = -320;
    }

    // ---- camera shake (from game's 2D camera; px→world keeps the 2D
    // overlay and the 3D world shaking in screen-lockstep) ----
    const cam = game.camera;
    R3.camera.position.set(
      R3.camBase.x + cam.x * K,
      R3.camBase.y + cam.y * K,
      R3.camBase.z
    );
  };

  /* ---- 3D fiery explosive burst for headshots on Donald ---- */
  R3._explosions = [];
  R3.clearExplosions = function () {
    if (!R3._explosions || !R3._explosions.length) return;
    for (const ex of R3._explosions) {
      if (ex.light && R3.scene) R3.scene.remove(ex.light);
      if (ex.ring && R3.scene) R3.scene.remove(ex.ring);
      if (ex.parts && R3.scene) for (const p of ex.parts) R3.scene.remove(p.m);
    }
    R3._explosions.length = 0;
  };
  R3.spawnBossExplosion = function (z, heavy) {
    if (!R3.ready || !R3.scene) return;
    // Anchor directly at the upper half of the 3D figurine's head (forehead / hair / cap)
    const m = R3.zombiePool.get(z.id);
    const scaleS = (m && m.innerS) ? m.innerS : (z.spec.scale || 1.45);
    const wp = worldPos(z.u, z.row, 0);
    wp.y = PX(z.magaOn ? 222 : 210) * scaleS;
    wp.z += PX(14);   // burst dramatically in front of his head toward the camera!
    const k = heavy ? 1.42 : 1.10;
    const rr = (a, b) => a + Math.random() * (b - a);
    const parts = [];

    // 1. Bright incandescent fireball core + flame billows
    const fireCols = [0xfff8c0, 0xffe048, 0xff8c18, 0xff4510, 0xff6218];
    const nFire = Math.round(22 * k);
    for (let i = 0; i < nFire; i++) {
      const r = PX(rr(10, 22) * k);
      const mat = new T.MeshBasicMaterial({
        color: fireCols[i % fireCols.length],
        transparent: true, opacity: 0.96, depthWrite: false,
      });
      const msh = new T.Mesh(GEO.sphere, mat);
      msh.position.set(wp.x + rr(-PX(14), PX(14)), wp.y + rr(-PX(10), PX(14)), wp.z + rr(-PX(10), PX(10)));
      msh.scale.setScalar(r);
      R3.scene.add(msh);
      parts.push({
        m: msh, r, smoke: false, life: rr(0.30, 0.58),
        vx: rr(-PX(125), PX(125)) * k,
        vy: rr(PX(15), PX(150)) * k,
        vz: rr(-PX(95), PX(95)) * k,
        g: PX(110),
      });
    }
    // 2. Billowing dark smoke plumes rising off the blast
    for (let i = 0; i < Math.round(8 * k); i++) {
      const r = PX(rr(12, 22) * k);
      const mat = new T.MeshBasicMaterial({
        color: i % 2 ? 0x3f3632 : 0x584942,
        transparent: true, opacity: 0.55, depthWrite: false,
      });
      const m = new T.Mesh(GEO.sphereLo, mat);
      m.position.set(wp.x + rr(-PX(14), PX(14)), wp.y + rr(0, PX(14)), wp.z + rr(-PX(14), PX(14)));
      m.scale.setScalar(r);
      R3.scene.add(m);
      parts.push({
        m, r, smoke: true, life: rr(0.55, 0.95),
        vx: rr(-PX(45), PX(45)),
        vy: rr(PX(45), PX(110)),
        vz: rr(-PX(45), PX(45)),
        g: 0,
      });
    }
    // 3. Expanding glowing shockwave torus facing the camera
    const ring = new T.Mesh(GEO.torusHi, new T.MeshBasicMaterial({
      color: 0xffc840, transparent: true, opacity: 0.9, depthWrite: false,
    }));
    ring.position.copy(wp);
    ring.scale.setScalar(PX(12));
    R3.scene.add(ring);

    // 4. Intense brief fiery PointLight illuminating Donald's face & the lawn!
    const light = new T.PointLight(0xff7a1e, heavy ? 5.5 : 3.8, 190);
    light.position.set(wp.x, wp.y + PX(8), wp.z + PX(18));
    R3.scene.add(light);

    R3._explosions.push({
      t: 0, life: heavy ? 0.95 : 0.78, parts, ring, ringR: PX(28 * k), light, maxInt: heavy ? 5.5 : 3.8,
    });
  };

  R3.render = function () {
    if (R3.ready) R3.renderer.render(R3.scene, R3.camera);
  };
})();
