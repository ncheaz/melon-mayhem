# Melon Mayhem 🍈💥

**▶ [PLAY IT NOW — no install, runs in your browser](https://ncheaz.github.io/melon-mayhem/)**

**Garden artillery versus the zombie horde.** A Plants-vs-Zombies-inspired
tower defense where your melon-pult lobs real-physics projectiles across a
4×10 garden — true arcs, apex-height skill shots, an armor-shredding economy,
glory kills, and a boss called **The Don**.

Fully playable in the browser. No build step, no external assets — every
sprite is drawn procedurally and every sound is synthesized in Web Audio.

## Screenshots

| ![](screenshots/gameplay-stage1.png) | ![](screenshots/high-arc-flight.png) |
|:---:|:---:|
| *Stage 1 — charge the meter, read the arc, lob* | *High arcs count double — apex is a skill lever* |
| ![](screenshots/glory-kill.png) | ![](screenshots/boss-the-don.png) |
| *Glory kill — headshot a bare head, walk up, finish it* | **THE DON** — *high arcs rip the rug, then he folds* |
| ![](screenshots/campaign-clear.png) | |
| *Campaign clear — THE END, after The Don's last words* | |

## Running

Open `index.html` in any modern browser — that's it. (Or serve the folder if
you prefer: `python3 -m http.server`.)

- Default mode is **3D** (Three.js perspective scene) and **short campaign**
  (two stages, a Don in each).
- `index.html?short=0` — the full five-stage campaign.
- `index.html?flat` — the original 2D canvas renderer. Both render paths read
  the same simulation and the same zombie roster table, so gameplay is
  identical.
- `progress.html` — the development status page: architecture notes and a
  log of every gameplay piece and how it was verified.

## How to play

Melon Mayhem seamlessly supports **Touch**, **Mouse / Keyboard**, and **Gamepad** — prompts and HUD indicators adapt automatically to whichever input you use.

| Action | Touch | Mouse / Keyboard | Gamepad |
|---|---|---|---|
| **Hop lanes** | Tap any lane *(left rail preserves angle)* | Click a lane · Mouse Wheel · `W`/`S` or `↑`/`↓` | D-Pad / Left Stick Up–Down · `LB` / `RB` |
| **Aim angle (10°–80°)** | Slide finger horizontally across the field | Move Mouse X *(or `A`/`D` / `←`/`→`)* | Left or Right Stick X |
| **Charge & lob** | Press & hold on a lane → release to lob *(quick tap hops without firing)* | Hold `LMB` or `Space` → release to lob | Hold `A` (Cross) or `RT` → release to lob |
| **Cancel shot** | Tap with a 2nd finger or tap `✕ CANCEL` | `C` / `X` or click `✕ CANCEL` | `B` (Circle) |
| **Iron shell** | Tap bottom-left `IRON` panel to arm with blast preview, then release to fire | `RMB` instant fire · click `IRON` or press `E`/`Shift` to arm | `LT` / `X` instant fire · `Y` to arm/disarm |
| **High arc / Strong** | Steep apex (`H ≥ 4.0`) scores **×2**; `>45°` between `HIGH ARC` and `MAX` triggers **STRONG STUN** | Same — shown live on the trajectory & power gauge | Same — with subtle controller rumble |
| **Pause / Mute / Menu** | Top-right Pause & Mute icons · tappable overlays | Same + `P` / `Esc`, `M`, `R`, `1`/`2`/`3` | `Start` pause · `A` confirm · `B` back |

### The armor economy

Zombies march in from the right, hold each grid square, then advance. Armor is
per-tier — every shield and helmet has its own hit count (a cone pops in one,
a steel bucket soaks five, a screen door five, and so on), and armor is
knocked off with exaggerated animations rather than slowly ground down:

- **Front armor** (screen door, paper shield, pole, pads) absorbs frontal hits
  until it tears away
- **Head armor** (cone, bucket, helmet, hard hat) is knocked loose by head
  hits — one glowing high-arc lob rips it clean off
- **Headshot a helmetless zombie** and it drops to its knees for 3 seconds —
  walk-up and finish it for a **glory kill**, which refunds heavy munitions
- **Body:** body and head hits drain a visible health bar (5 hits take down a
  basic shambler)

Even The Don plays by it: twenty-seven body hits — or eight high arcs — end him.

Lose if a zombie reaches the left edge and eats your brain — or touches the
pult.

### The campaign

Stage 1 (*the garden wakes*) → Stage 2 (**THE DON** — high arcs rip his rug,
then he folds) → *masterless horde* → *the shadow grows* → **THE FINAL**, where
the cap comes off, the rug comes off, and The Don gets his last words.

## Project layout

```
index.html          entry point (3D by default, ?flat for 2D)
progress.html       dev status page
screenshots/        README imagery — captured from the current build
css/style.css
js/engine.js        math, input, camera shake, timing, projection
js/audio.js         fully synthesized sound (Web Audio)
js/zombie_types.js  the roster: stats, palettes, gait — single source of truth
js/sprites.js       procedural 2D vector art
js/zombie_art2d.js  roster-driven 2D zombie painter (skeletal rig)
js/boss_art2d.js    The Don: 2D caricature painter
js/render3d.js      Three.js perspective scene mirroring the 2D sim
js/game.js          state, physics, waves/stages, FX, HUD, win/lose
js/main.js          boot, fixed-timestep 60 FPS loop, letterbox
js/lib/three.min.js vendored Three.js (MIT)
```

The simulation runs untouched in board space (`u` = column units, lanes, height
units) with the same physics in both renderers; `render3d.js` mirrors that
state into the 3D scene.

## License

Copyright © 2026 Nixon Cheaz.

This program is free software: you can redistribute it and/or modify it under
the terms of the **GNU General Public License** as published by the Free
Software Foundation, either version 3 of the License, or (at your option) any
later version. See [LICENSE](LICENSE).

`js/lib/three.min.js` is vendored Three.js, licensed under the
[MIT license](https://github.com/mrdoob/three.js/blob/dev/LICENSE).
