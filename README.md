# OpenDeck Applet — Cinnamon Panel

![OpenDeck Applet for Cinnamon: quick-launch buttons in the panel, or a virtual Stream Deck for OpenDeck](docs/media/cover.png)

A customizable grid of quick-launch buttons for the Linux Mint Cinnamon desktop, with optional integration with [OpenDeck](https://github.com/nekename/OpenDeck) to act as a virtual Stream Deck device.

## Modes

### Standalone Mode (default)

Works without any extra software. Click the panel icon to open a grid of configurable buttons that launch apps, run commands, or trigger keyboard shortcuts. Fully configured through Cinnamon's built-in settings UI.

### OpenDeck Mode

Connects to a running [OpenDeck](https://github.com/nekename/OpenDeck) instance and registers as a **virtual device**. In this mode:

- Button actions are controlled by OpenDeck (configure them in OpenDeck's UI)
- Button presses in the applet are forwarded to OpenDeck as `keyDown`/`keyUp` events
- Action icons and names from OpenDeck are displayed on each button
- All plugins that work with OpenDeck work with this applet
- The Standalone button list is ignored while OpenDeck mode is active

This gives you the full plugin ecosystem — app launchers, input simulation, URL openers, Home Assistant, OBS control, and more — without needing physical hardware.

## Features

- **Dual mode** — Standalone quick-launcher or full OpenDeck virtual device
- **Configurable grid** — 1x1 up to 8x8 (default 3x3)
- **Touch-optimized** — Button size adjustable from 40px to 300px (default 160px)
- **Icon support** — Themed icons in standalone mode; plugin icons and custom rendered images in OpenDeck mode
- **Auto-reconnect** — Reconnects automatically if the connection drops
- **Live updates** — Profile changes in OpenDeck's UI are reflected in the applet within seconds
- **No-code configuration** — Everything through Cinnamon's built-in settings UI

## Prerequisites

- Linux Mint with Cinnamon desktop (Cinnamon 6.x)
- `xdotool` for keyboard shortcut buttons in standalone mode:

```bash
sudo apt install xdotool
```

For OpenDeck mode you also need:

- [OpenDeck](https://github.com/nekename/OpenDeck) installed and running
- Python 3 with the `websockets` library:

```bash
pip install websockets
```

## Installation

### 1. Install the Cinnamon applet

```bash
mkdir -p ~/.local/share/cinnamon/applets/opendeck-applet@baile

cp applet.js metadata.json settings-schema.json stylesheet.css \
   ~/.local/share/cinnamon/applets/opendeck-applet@baile/
```

Then: right-click panel → **Applets** → enable **OpenDeck Applet**.

If it doesn't appear, restart Cinnamon with `Ctrl+Alt+Escape`.

### 2. Install the OpenDeck bridge plugin (for OpenDeck mode)

```bash
cp -r opendeck-plugin/com.cinnamon.opendeck-applet.sdPlugin \
   ~/.config/opendeck/plugins/
```

Then restart OpenDeck so it discovers the new plugin.

## Configuration

Right-click the panel icon → **Configure**.

### General tab

| Setting | Default | Description |
|---|---|---|
| Columns | 3 | Grid columns (1–8) |
| Rows | 3 | Grid rows (1–8) |
| Button size | 160 px | Button width and height |
| Icon size | 64 px | Icon size inside buttons |
| Panel icon | `view-grid-symbolic` | Panel icon |

### Buttons (Standalone) tab

Table editor for standalone mode buttons. Each row defines a button with Label, Icon, Command, and Type (Application / Command / Keyboard Shortcut).

### OpenDeck tab

| Setting | Default | Description |
|---|---|---|
| Enable OpenDeck integration | Off | Toggle OpenDeck mode |
| Host | `127.0.0.1` | Bridge WebSocket host |
| Port | `57200` | Bridge plugin WebSocket port |
| Device name | `OpenDeck Applet` | Name shown in OpenDeck's device dropdown |

When enabled, the applet connects to the bridge plugin's local WebSocket, which relays events to OpenDeck. Configure what each button does in **OpenDeck's UI**.

## How It Works (OpenDeck Integration)

OpenDeck only accepts device registrations from plugins it launches itself, so a **bridge plugin** acts as the intermediary:

```
┌─────────────┐     WebSocket      ┌─────────────┐     WebSocket      ┌──────────┐
│  Cinnamon   │  ←─ port 57200 ──→ │   Bridge    │  ←─ port 57116 ──→ │ OpenDeck │
│   Applet    │     (local)        │  (bridge.py) │    (launched by    │          │
│  (GJS/St)   │                    │             │     OpenDeck)       │  (Tauri)  │
└─────────────┘                    └─────────────┘                    └──────────┘
```

1. **OpenDeck launches `bridge.py`** as a plugin process with connection details
2. **Bridge registers** with OpenDeck as plugin `com.cinnamon.opendeck-applet.sdPlugin` and registers a virtual device in the `ci` namespace
3. **Bridge starts a local WebSocket server** on port 57200 for the Cinnamon applet
4. **Applet connects** to the bridge and receives the current profile state (action names, icon paths read from OpenDeck's profile files on disk)
5. **Button presses** in the applet are relayed through the bridge to OpenDeck as `keyDown`/`keyUp` events
6. **Profile changes** in OpenDeck's UI are detected by the bridge (via file polling) and pushed to the applet

## File Structure

```
opendeck-applet/
├── applet.js              # Dual-mode applet with WebSocket client
├── metadata.json          # Cinnamon applet identity
├── settings-schema.json   # Settings UI (standalone + OpenDeck)
├── stylesheet.css         # Button styling
├── README.md
└── opendeck-plugin/
    └── com.cinnamon.opendeck-applet.sdPlugin/
        ├── bridge.py      # Python bridge between OpenDeck and applet
        └── manifest.json  # OpenDeck plugin manifest (DeviceNamespace: "ci")
```

## Uninstall

```bash
# Remove the Cinnamon applet
rm -rf ~/.local/share/cinnamon/applets/opendeck-applet@baile

# Remove the OpenDeck bridge plugin (optional)
rm -rf ~/.config/opendeck/plugins/com.cinnamon.opendeck-applet.sdPlugin
```

## Troubleshooting

**Applet doesn't appear after adding to panel:**
Restart Cinnamon with `Ctrl+Alt+Escape`.

**OpenDeck shows "No devices detected":**
Make sure the bridge plugin is installed in `~/.config/opendeck/plugins/` and restart OpenDeck. Check logs with:
```bash
cat ~/.local/share/opendeck/logs/*.log | tail -20
```

**Icons don't show in the applet:**
Restart both OpenDeck and Cinnamon. The bridge needs to be running before the applet connects. Check applet logs:
```bash
cat ~/.xsession-errors | grep "opendeck-applet" | tail -10
```

**"not registered for device namespace" error in OpenDeck logs:**
The bridge plugin's `manifest.json` must include `"DeviceNamespace": "ci"`. Re-copy the plugin from this repo.

## Credits

- [OpenDeck](https://github.com/nekename/OpenDeck) by nekename (GPL-3.0) — the host software this integrates with
- [OpenAction API](https://openaction.amankhanna.me/) — the plugin communication protocol

## License

MIT
