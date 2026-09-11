# Rave orc

An articulated adaptation of `assets/logo.svg`: the same face, armour, and boots,
with headphones and a glow stick. Twelve dance loops, four colour palettes,
adjustable tempo and energy, and automatic variation without consecutive repeats.

## Preview

From the repository root:

```sh
bun run --cwd app dev --host 127.0.0.1 --port 1423
```

Open `http://127.0.0.1:1423/rave.html`. This development entry is separate from
the app’s main screen and is not included in its default production build.
`preview.webp` is a transparent animated sampler of four of the moves.

## React integration

Both `FilterRail` layouts now mount `RailOrc` above their bottom filter controls.
The expanded dancer has a 118 px canvas height; the collapsed one has a 40 px
canvas height. The slot shrinks with available space and hides below 24 px.
Clicking the mascot pauses or resumes it; that state survives rail shape changes
for the current mounted sidebar and resets on a new mount. With reduced motion
enabled, it starts still and its tooltip explains why. Clicking explicitly opts
into dancing without changing the system setting.

```tsx
import { RaveOrc } from './mascot/RaveOrc';

<RaveOrc mode="auto" size={80} bpm={128} playing={partyEnabled} />
```

The component is decorative and silent. Supply an accessible toggle outside it
using the `playing` prop. It respects `prefers-reduced-motion` by default; set
`respectReducedMotion={false}` after an explicit user request to animate, as the
rail does. It stops scheduling
frames when hidden or offscreen, and does not use application state, transport,
audio, or persistent storage. Its pointer events are disabled so it cannot block
canvas interaction. Only the SVG rig and runtime need to ship; the PNG sprite
sheets and preview are optional design assets.

Props: `mode` (`auto` or an ID below), `playing`, `respectReducedMotion`, `bpm` (clamped to 60–180),
`energy` (0–1.25), `palette` (0–3), `size` (pixel width or CSS width string), `lights`,
`className`, and `onMoveChange`. The SVG canvas is 410 × 460 units. Choose
placement and whether it celebrates particular work events when integrating it.

## Sprite sheets

`sprites/manifest.json` describes twelve transparent PNG sheets. Each sheet:

- 2048 × 1728 pixels, 8 columns × 6 rows, 48 frames in row-major order.
- A frame is 256 × 288 pixels, with a consistent origin and room for every pose.
- One loop is 8 beats: 3750 ms at 128 BPM, or 12.8 frames per second.
- Frame `i`: source x = `(i % 8) * 256`, source y = `floor(i / 8) * 288`.
- For another tempo: loop duration in milliseconds = `480000 / bpm`.

IDs: `groove`, `shuffle`, `stomp`, `pump`, `headbang`, `step`, `wave`, `glow`,
`heels`, `reach`, `jump`, `sway`.

The sheets use the Acid meadow palette and energy 1. Preview export selects the
current move and palette, with the same fixed 48 frames and energy 1; tempo sets
playback timing, not pixels. For continuously adjustable energy and smooth
transitions, use the SVG component. The runtime renders at up to 30 fps and
blends between moves over one beat.

The static `preview.webp` sampler uses 80 ms frames (approximately 125 BPM).
The preview page can export any move and palette via `app/src/mascot/export.ts`.

## Editing

`build-rig.py` extracts the original paths into anatomical groups, supplies a
separate neck and torso, and adds the rave accessories. Rebuild the SVG with
`python3 assets/mascot/build-rig.py`. Animation poses and pivots live in
`app/src/mascot/moves.ts`. Re-export sheets after changing either file.

Original artwork: “orc warrior” by tzunghaor, Openclipart; public domain, as
recorded in the source logo and repository `NOTICE`.
