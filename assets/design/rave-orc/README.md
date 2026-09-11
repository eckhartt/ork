# Rave orc prototype

Open the app’s standalone `/rave.html` development entry to inspect all twelve
moves, four palettes, tempo and energy controls, and 48/80/112 px previews.

- `poses.png`: a sample pose from each exported loop.
- `sidebars.png`: the integrated expanded and collapsed sidebar layouts.
- `../../mascot/preview.webp`: animated sampler.
- `../../mascot/README.md`: component integration and sprite layout.

Validation: app TypeScript/production build; browser playback and pause/resume;
all loop endpoints match; all 576 transparent frames fit their canvases; desktop
and 390 px mobile layouts inspected. Reduced motion shows a static pose.

Sidebar integration: 87 existing rail tests and the production build pass.
Browser checks cover playback, pause/resume across collapse and expand, and
the slot shrinking or hiding without adding height pressure to the controls.
