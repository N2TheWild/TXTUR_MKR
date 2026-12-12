# TXTUR_MKR

A desktop surface texturing tool for 3D-print models. Import an STL, pick one or
more surfaces, import a texture image (or use a built-in pattern), and the
texture is applied as real geometry (displacement) that you can export back to STL.

## Features

- **STL import** (binary or ASCII), drag & drop or `Ctrl+O`. Models are centred on the build plate.
- **STEP import** (`.step` / `.stp`): meshed in the browser from the true CAD surfaces by OpenCascade ([occt-import-js](https://github.com/kovacsv/occt-import-js), LGPL-2.1, loaded only when a STEP file is opened; licences in `public/licenses/`). The Model panel sets the surface tolerance (mm) and angle tolerance (°) and can re-mesh the file finer at any time. With *Surfaces = CAD faces* each B-rep face is one selectable surface.
- **Viewport** with orbit camera, directional key light (azimuth / elevation / intensity, optional "follow camera"), ambient light, shadows and a grid.
- **Gumball** (move `W`, rotate `E`, scale `R`) to place the model. Export applies the transform.
- **Selection tools** (left panel, keys `1` `2` `3`):
  - **Surface**: click a face; a surface ends where facets turn more than the *edge break angle*.
  - **Smart fill**: click a point; the area grows until the surface turns more than the *cutoff angle* from the clicked point, and never crosses an edge sharper than the edge break angle.
  - **Brush**: paint any area (radius in mm, `[` / `]` to resize, Alt+drag erases), optionally limited to the cutoff angle and stopped at sharp edges.
  - **Marquee**: drag a rectangle or ellipse on screen (Ctrl = square/circle); selects visible faces only, or everything under it with *Select through*. Shift adds, Alt removes. A triangle is taken when at least half of it is inside the shape (slivers thinner than a pixel are judged by their centre), and one-triangle spikes are cleaned off the border.
  - **Line marquee**: click control points on the model (they stay on the surface while you orbit), drag them to adjust, Alt+click to delete, Backspace removes the last. Close with a click on the first point, a double-click or Enter (Shift adds, Alt removes). *Smooth curve through points* runs a closed spline through them.
  - **Selection falloff**: width (mm), position *Inside* / *Centered* / *Outside* the selection edge, curve, and *Stop falloff at sharp edges*. Applies to every selection type.
  - **Edge smoothing**: the falloff is measured from an averaged version of the selection border (a Gaussian area average of the selection, sized in multiples of the selection detail), so stepped or spiky borders from faceted STEP/STL triangles fade smoothly. Real part edges keep their exact distance. 0 turns it off.
  - Shift+click adds, Alt+click removes, plus All / Invert / Clear / Grow / Shrink. *Selection detail* sets how finely the model is split for area selection.
- **Texture panel**
  - Import any image (PNG/JPG/…), or use presets: knurl, hex, leather, noise, ribs, dots. Images are read at native resolution (sample size up to 8192 px), PNG height maps keep their full 16-bit precision, and no colour management or alpha premultiplication is applied.
  - **Size tile from image ppi**: tile size = image pixels / ppi (read from the file's DPI when present), so a 300 ppi scan maps 1:1.
  - **Sampling**: bicubic interpolation, plus anti-aliasing that averages image detail finer than the mesh spacing. Auto resolution targets one mesh vertex per image pixel (down to 0.05 mm, within a 4M triangle budget). The analysis shows image density (px/mm, ppi) against mesh sampling.
  - **Analysis**: histogram, range, contrast, detail level, tileable-edge check, detected repeat period and feature size (in px and in mm at the current scale), and a suggested mesh resolution.
  - Processing: channel, black/white point, gamma, smoothing, invert, *Auto levels*.
  - **Mapping**: triplanar, planar, cylindrical or spherical projection; tile size (mm), aspect, rotation, offset.
  - **Tiling**: row (brick) or column (half-drop) tile offset, tile overlap with feathered blending between neighbouring tiles, random per-tile shift to hide repetition, mirror alternate tiles, presets (Grid, Brick ½, ⅓ + blend, Organic) and a live 3×3 tiling preview with tile borders.
  - **Displacement**: bump height (mm, negative = engrave), mid level, edge falloff distance (mm) and curve, mesh resolution.
- **Texture creator** (toolbar *Texture creator*, the Texture panel's *Create texture…*, or `C`; `Esc` returns to the model). The TXTUR Graphic Lab pattern maker, built in:
  - **Generate**: seamless procedural patterns (glyph grids of dots, plus/X, stars, hexes, 3-face cubes and more on square, brick or hex layouts; radial rings, ribs and waves, ogee cushions, scales, flower petals, pebble cells, organic worms) with size modulation by gradient, radial, ring, spiral, noise or sine fields, rotation, warps (noise, wave, bulge, swirl), edge profile, bevel and engrave. 16 presets, Randomize and undo.
  - **Prep image**: crop, auto-trim, fill (crop, stretch, extend, mirror) and seamless-blend any image into a full square tile.
  - **Use on model** sends the result straight to the Texture panel: generated patterns go as a 16-bit height map (white = raised) at 512–4096 px, so they displace the selected surfaces right away with all the usual mapping, tiling and displacement controls.
  - **My patterns**: name a pattern and press *Save pattern* (or `Ctrl+S`) to keep its generator settings with a thumbnail. Click a saved pattern to bring it back, double-click its name to rename it, and hover then click ✕ twice to delete it. Saved in this browser.
  - Export PNG images, height maps and normal maps (OpenGL convention) up to 4096 px, and copy / load generator settings as JSON.
- **Real-time preview**: all sliders update the displaced mesh live. The viewport builds a lighter **Preview** mesh (up to 800k triangles) so applying and adjusting a texture stays responsive; the toolbar **Preview / Full detail** button switches the viewport to the full export mesh (up to 4M triangles, slower). Export always builds at full detail, whichever the viewport shows.
- **Watertight output**: the selected area is refined with conforming longest-edge subdivision (no T-junctions or cracks), and vertices on the selection border never move, so the exported STL is as closed as the input.
- **Export tool** (`Ctrl+S`): file name, binary or ASCII STL, units (mm / cm / in / m), whole part or textured area only, apply the gumball transform, place on the build plate, and (in the web version) a settings .json alongside. A mesh check shows final size, triangle count, file size, watertightness (and whether the imported STL already had open edges) and degenerate triangles before saving. In the web version the STL is delivered inside a .zip.
- **My patterns** (Texture panel): name and *Save* the current texture. It keeps the height map and every height-map, tiling, mapping, displacement and falloff setting. Click a saved pattern to apply it to the current selection. Hover a pattern to rename it, export it as a `.txtur-pattern.zip` (to back up or share), or delete it (click twice). *Import…* adds an exported pattern. Patterns are stored in this browser (IndexedDB); height maps are kept at up to 2048 px, 16-bit.
- **View**: *Persp/Ortho* switches between perspective and orthographic projection (O); *Views* snaps to Top (T), Bottom, Front, Back, Left, Right or Isometric. Every selection tool works in both projections.

## Install as a Chrome / Edge app (no setup)

Open **https://n2thewild.github.io/TXTUR_MKR/** in Chrome or Edge and click **Install app** in the top-right corner of the app (or the install icon in the address bar). TXTUR_MKR then opens in its own window and can be pinned to the taskbar / dock and found in `chrome://apps`. It works offline after the first visit, updates itself when a new version is pushed, and can open `.stl` files from the desktop.

The site is deployed automatically by `.github/workflows/pages.yml` on every push to `main` (one-time setup: repository **Settings → Pages → Source: GitHub Actions**).

## Install and run

Requires [Node.js](https://nodejs.org) 18 or newer and Git.

```bash
git clone https://github.com/N2TheWild/TXTUR_MKR.git
cd TXTUR_MKR
npm run setup      # installs dependencies, builds the app, creates a desktop shortcut
```

After that, double-click **TXTUR_MKR** on your desktop. Other commands:

| Command | What it does |
| --- | --- |
| `npm run app` | Build and launch the desktop app |
| `npm start` | Launch the desktop app (uses the last build) |
| `npm run dev` | Browser dev server with hot reload (http://localhost:5173) |
| `npm run shortcut` | (Re)create the desktop shortcut |
| `npm test` | Unit tests for meshing, texture analysis and displacement |

The shortcut is a `.lnk` on Windows, a small `TXTUR_MKR.app` launcher on macOS and a `.desktop` file on Linux.

## Tips

- Mesh resolution is the longest edge allowed in the textured area. Use *Suggest resolution* after setting the scale; smaller values give crisper texture and bigger files.
- Use **Cylindrical** projection for round walls (no seams from triplanar blending), **Planar** for a single flat or gently curved face.
- Edge falloff fades the texture to zero near the selection border, so textured and plain areas meet smoothly.

## Project layout

```
electron/main.cjs        Electron window
src/main.js              UI, viewport, selection, gumball, lighting
src/mesh.js              welding, surface detection, subdivision, boundary distances
src/texture.js           height-map processing, analysis, presets
src/displace.js          projection and displacement
src/creator.js           texture creator (pattern generator and image prep), in a shadow root
scripts/create-shortcut.cjs  desktop shortcut for Windows / macOS / Linux
tests/                   node:test unit tests
```
