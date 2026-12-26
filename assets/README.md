# AI Usage Hub artwork

Final branded artwork is locked and integrated: the approved AU mark ships with the D5 build.

Expected local files:

- `app-icon.ico` — Windows multi-resolution application/installer icon.
- `app-icon.png` — runtime icon for window/tray surfaces.

The approved visual should follow the existing desktop product language:
- blue/slate system;
- light accent currently `#2f5fd0`;
- dark accent currently `#7aa2ff`;
- simple silhouette that remains legible at 16×16 and 20×20;
- no decorative gradient requirement;
- no third-party/provider marks.

Recommended `.ico` sizes: 16, 20, 24, 32, 40, 48, 64, 128 and 256 px where the conversion tool supports them. Keep a clean 256×256 or larger PNG master.

The final D5 build carries both approved files. The fallback path remains tested only as a development fail-safe if artwork is ever missing from a local checkout.

The final-build artwork contract:

- no random, third-party/provider or Electron default icon is used — the same approved AU artwork in both files is what ships;
- `app-icon.ico` carries the multi-resolution Windows icon for the packaged executable and the Squirrel setup;
- `app-icon.png` is the runtime icon for the window and the tray, shipped as an extra resource next to `app.asar`;
- the executable-icon fallback remains only as a fail-safe and is not the intended branded release path.
