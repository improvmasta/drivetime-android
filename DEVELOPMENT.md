# Developing Drivetime

Drivetime is one Android project at `/home/lindsay/drivetime-android`. Edit the Svelte UI
in `web/` and the native code in `app/src/main/`. The old FastAPI server and public website
are retired. The phone stores its own drives and can back up to a selected folder or the
user's own Google Drive.

## Fast UI loop

```bash
cd /home/lindsay/drivetime-android
npm --prefix web run dev -- --host 0.0.0.0
./dev.sh --dev
```

Edit `web/src/` and Vite reloads the emulator. See `EMULATOR.md` for ADB setup. A normal
bundled install is necessary to verify offline data and native bridge behavior.

## Bundled app loop

```bash
cd /home/lindsay/drivetime-android
./sync-web.sh
./dev.sh
```

`sync-web.sh` builds `web/` with the Android asset base path and replaces
`app/src/main/assets/web/`. The bundled assets are generated and committed with the source.
Do not edit them directly.

`ship.sh` pushes to `main`, which starts the Play internal testing release workflow. Only run
it when a release is explicitly requested. The retired server source is available in the
history of the former `improvmasta/drivetime` repository. The archived server database is
stored outside this repo at `/home/lindsay/archive/drivetime/`.
