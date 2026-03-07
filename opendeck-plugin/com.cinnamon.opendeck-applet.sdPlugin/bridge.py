#!/usr/bin/env python3
"""
OpenDeck Bridge Plugin for the Cinnamon OpenDeck Applet.

Launched by OpenDeck as a plugin process. Connects to OpenDeck's WebSocket,
registers a virtual device, and starts a local WebSocket server on port 57200
that the Cinnamon panel applet connects to for bidirectional communication.

Since OpenDeck doesn't push display updates to virtual device plugins via
WebSocket, this bridge reads the profile JSON files on disk and sends button
state (action names, icon paths) to the Cinnamon applet. A file watcher
detects profile changes and pushes updates automatically.
"""

import argparse
import asyncio
import json
import logging
import os
import signal
import sys

import websockets
from websockets.server import serve

logging.basicConfig(
    level=logging.INFO,
    format="[CinnamonBridge] %(levelname)s: %(message)s",
    stream=sys.stderr,
)
log = logging.getLogger("bridge")

BRIDGE_PORT = 57200
DEVICE_ID = "cinnamon-opendeck-applet"
DEFAULT_DEVICE_NAME = "OpenDeck Applet"
DEFAULT_ROWS = 3
DEFAULT_COLS = 3

CONFIG_DIR = os.path.expanduser("~/.config/opendeck")
PROFILE_POLL_INTERVAL = 2  # seconds

od_ws = None
applet_ws = None
device_registered = False
_last_profile_mtime = 0
_last_profile_state = None


def resolve_icon_path(image_rel, context, profile_name):
    """Resolve an image path from the profile to an absolute filesystem path.

    Paths starting with 'plugins/' are relative to CONFIG_DIR.
    Short filenames (e.g. '0.svg') are custom rendered images stored in
    CONFIG_DIR/images/<device_id>/<profile>/<context>/.
    """
    if not image_rel:
        return ""

    if "/" in image_rel:
        candidate = os.path.join(CONFIG_DIR, image_rel)
        if os.path.exists(candidate):
            return candidate
        svg = candidate.rsplit(".", 1)[0] + ".svg" if "." in candidate else ""
        if svg and os.path.exists(svg):
            return svg
        return candidate

    images_dir = os.path.join(CONFIG_DIR, "images", DEVICE_ID, profile_name, context)
    candidate = os.path.join(images_dir, image_rel)
    if os.path.exists(candidate):
        return candidate
    stem = image_rel.rsplit(".", 1)[0] if "." in image_rel else image_rel
    for ext in (".svg", ".png", "@2x.png"):
        alt = os.path.join(images_dir, stem + ext)
        if os.path.exists(alt):
            return alt
    return candidate


def read_profile_state():
    """Read the device profile from disk and return button state."""
    device_meta = os.path.join(CONFIG_DIR, "profiles", DEVICE_ID + ".json")
    profile_name = "Default"

    if os.path.exists(device_meta):
        try:
            with open(device_meta) as f:
                profile_name = json.load(f).get("selected_profile", "Default")
        except Exception:
            pass

    profile_file = os.path.join(CONFIG_DIR, "profiles", DEVICE_ID, profile_name + ".json")
    if not os.path.exists(profile_file):
        return [], 0

    mtime = os.path.getmtime(profile_file)

    try:
        with open(profile_file) as f:
            profile = json.load(f)
    except Exception as e:
        log.error("Failed to read profile: %s", e)
        return [], mtime

    buttons = []
    for i, key in enumerate(profile.get("keys", [])):
        if key and key.get("action"):
            action = key["action"]
            states = key.get("states", [])
            current = key.get("current_state", 0)
            state = states[current] if current < len(states) else (states[0] if states else {})
            context = key.get("context", f"Keypad.{i}.0")

            icon_rel = state.get("image") or action.get("icon", "")
            icon_abs = resolve_icon_path(icon_rel, context, profile_name)

            buttons.append({
                "position": i,
                "name": action.get("name", ""),
                "title": state.get("text", "") or action.get("name", ""),
                "iconPath": icon_abs,
            })
        else:
            buttons.append({
                "position": i,
                "name": "",
                "title": "",
                "iconPath": "",
            })

    return buttons, mtime


async def send_profile_state():
    """Send current profile button state to the applet."""
    global _last_profile_mtime, _last_profile_state

    if not applet_ws:
        return

    buttons, mtime = read_profile_state()
    _last_profile_mtime = mtime
    _last_profile_state = buttons

    await applet_ws.send(json.dumps({
        "event": "profileState",
        "payload": {"buttons": buttons}
    }))
    log.info("Sent profile state to applet (%d buttons)", len(buttons))


def _get_watch_mtime():
    """Get the latest mtime across profile and images directories."""
    mtimes = []
    try:
        device_meta = os.path.join(CONFIG_DIR, "profiles", DEVICE_ID + ".json")
        profile_name = "Default"
        if os.path.exists(device_meta):
            with open(device_meta) as f:
                profile_name = json.load(f).get("selected_profile", "Default")

        profile_file = os.path.join(CONFIG_DIR, "profiles", DEVICE_ID, profile_name + ".json")
        if os.path.exists(profile_file):
            mtimes.append(os.path.getmtime(profile_file))

        images_dir = os.path.join(CONFIG_DIR, "images", DEVICE_ID, profile_name)
        if os.path.isdir(images_dir):
            for root, _dirs, files in os.walk(images_dir):
                for f in files:
                    mtimes.append(os.path.getmtime(os.path.join(root, f)))
    except Exception:
        pass
    return max(mtimes) if mtimes else 0


async def watch_profile():
    """Periodically check profile and image files for changes and push updates."""
    global _last_profile_mtime

    while True:
        await asyncio.sleep(PROFILE_POLL_INTERVAL)
        if not applet_ws or not device_registered:
            continue

        try:
            mtime = _get_watch_mtime()
            if mtime != _last_profile_mtime:
                log.info("Profile/images changed, sending update to applet")
                await send_profile_state()
        except Exception as e:
            log.error("Profile watcher error: %s", e)


async def connect_to_opendeck(port, plugin_uuid, register_event):
    """Connect to OpenDeck's WebSocket and register as a plugin."""
    global od_ws, device_registered

    uri = f"ws://127.0.0.1:{port}"
    log.info("Connecting to OpenDeck at %s", uri)

    od_ws = await websockets.connect(uri)
    log.info("Connected to OpenDeck")

    await od_ws.send(json.dumps({
        "event": register_event,
        "uuid": plugin_uuid,
    }))
    log.info("Registered plugin: %s", plugin_uuid)

    await register_device()

    try:
        async for message in od_ws:
            await handle_opendeck_message(message)
    except websockets.ConnectionClosed:
        log.warning("OpenDeck connection closed")
    finally:
        od_ws = None
        device_registered = False


async def register_device(name=DEFAULT_DEVICE_NAME, rows=DEFAULT_ROWS, cols=DEFAULT_COLS):
    """Register the virtual device with OpenDeck."""
    global device_registered

    if not od_ws:
        return

    await od_ws.send(json.dumps({
        "event": "registerDevice",
        "payload": {
            "id": DEVICE_ID,
            "name": name,
            "rows": rows,
            "columns": cols,
            "encoders": 0,
            "type": 0,
        }
    }))
    device_registered = True
    log.info("Registered device: %s (%dx%d)", name, cols, rows)


async def handle_opendeck_message(raw):
    """Forward relevant messages from OpenDeck to the applet."""
    if not applet_ws:
        return

    try:
        msg = json.loads(raw)
        event = msg.get("event", "")

        if event in ("willAppear", "willDisappear",
                      "didReceiveSettings", "deviceDidConnect"):
            await applet_ws.send(raw)

            if event in ("willAppear", "willDisappear"):
                await asyncio.sleep(0.5)
                await send_profile_state()
    except Exception as e:
        log.error("Error handling OpenDeck message: %s", e)


async def handle_applet_connection(websocket):
    """Handle a connection from the Cinnamon applet."""
    global applet_ws

    log.info("Applet connected")
    applet_ws = websocket

    await websocket.send(json.dumps({
        "event": "bridgeReady",
        "payload": {
            "deviceId": DEVICE_ID,
            "connected": od_ws is not None and device_registered,
        }
    }))

    await send_profile_state()

    try:
        async for message in websocket:
            await handle_applet_message(message)
    except websockets.ConnectionClosed:
        log.info("Applet disconnected")
    finally:
        applet_ws = None


async def handle_applet_message(raw):
    """Forward button events from the applet to OpenDeck."""
    if not od_ws:
        return

    try:
        msg = json.loads(raw)
        event = msg.get("event", "")

        if event == "keyDown":
            pos = msg.get("payload", {}).get("position", 0)
            await od_ws.send(json.dumps({
                "event": "keyDown",
                "payload": {"device": DEVICE_ID, "position": pos}
            }))
        elif event == "keyUp":
            pos = msg.get("payload", {}).get("position", 0)
            await od_ws.send(json.dumps({
                "event": "keyUp",
                "payload": {"device": DEVICE_ID, "position": pos}
            }))
        elif event == "configureDevice":
            p = msg.get("payload", {})
            await register_device(
                name=p.get("name", DEFAULT_DEVICE_NAME),
                rows=p.get("rows", DEFAULT_ROWS),
                cols=p.get("columns", DEFAULT_COLS),
            )
        elif event == "requestState":
            await send_profile_state()
    except Exception as e:
        log.error("Error handling applet message: %s", e)


async def run_bridge_server():
    """Start the local WebSocket server for the applet."""
    log.info("Bridge server starting on port %d", BRIDGE_PORT)
    async with serve(handle_applet_connection, "127.0.0.1", BRIDGE_PORT):
        await asyncio.Future()


async def main(port, plugin_uuid, register_event):
    """Run the OpenDeck client, bridge server, and profile watcher."""
    server_task = asyncio.create_task(run_bridge_server())
    od_task = asyncio.create_task(connect_to_opendeck(port, plugin_uuid, register_event))
    watcher_task = asyncio.create_task(watch_profile())

    done, pending = await asyncio.wait(
        [server_task, od_task, watcher_task],
        return_when=asyncio.FIRST_COMPLETED,
    )

    for task in pending:
        task.cancel()

    for task in done:
        if task.exception():
            log.error("Task failed: %s", task.exception())


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("-port", type=int, required=True)
    parser.add_argument("-pluginUUID", type=str, required=True)
    parser.add_argument("-registerEvent", type=str, required=True)
    parser.add_argument("-info", type=str, required=True)
    args = parser.parse_args()

    log.info("Started with port=%d uuid=%s", args.port, args.pluginUUID)

    loop = asyncio.new_event_loop()

    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, loop.stop)

    try:
        loop.run_until_complete(main(args.port, args.pluginUUID, args.registerEvent))
    except Exception as e:
        log.error("Fatal: %s", e)
    finally:
        loop.close()
