imports.gi.versions.Soup = "3.0";

const Applet = imports.ui.applet;
const PopupMenu = imports.ui.popupMenu;
const Settings = imports.ui.settings;
const St = imports.gi.St;
const Clutter = imports.gi.Clutter;
const Pango = imports.gi.Pango;
const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const Soup = imports.gi.Soup;
const Util = imports.misc.util;

const UUID = "opendeck-applet@baile";
const OPENDECK_PLUGIN_UUID = "com.cinnamon.opendeck-applet";

// ---------------------------------------------------------------------------
// OpenDeck WebSocket Client
// ---------------------------------------------------------------------------

class OpenDeckClient {

    constructor(applet) {
        this._applet = applet;
        this._session = null;
        this._ws = null;
        this._connected = false;
        this._reconnectId = 0;
        this._deviceId = null;
        this._destroyed = false;
    }

    connect(host, port) {
        if (this._destroyed) return;
        this.disconnect(false);

        try {
            this._session = new Soup.Session();
            let url = "http://" + host + ":" + port;
            global.log(UUID + ": connecting to " + url);
            let message = Soup.Message.new("GET", url);

            if (!message) {
                global.logError(UUID + ": failed to create message for " + url);
                this._scheduleReconnect();
                return;
            }

            this._session.websocket_connect_async(
                message, null, null, GLib.PRIORITY_DEFAULT, null,
                (session, result) => {
                    try {
                        this._ws = session.websocket_connect_finish(result);
                        this._connected = true;
                        this._setupSignals();
                        this._register();
                        global.log(UUID + ": connected to OpenDeck at " + host + ":" + port);
                        this._applet._onOpenDeckConnected();
                    } catch (e) {
                        global.logError(UUID + ": WebSocket connect failed: " + e.message);
                        this._scheduleReconnect();
                    }
                }
            );
        } catch (e) {
            global.logError(UUID + ": connect error: " + e.message);
            this._scheduleReconnect();
        }
    }

    _setupSignals() {
        this._ws.connect("message", (conn, type, data) => {
            if (type !== Soup.WebsocketDataType.TEXT) return;
            try {
                let text = new TextDecoder().decode(data.get_data());
                this._onMessage(JSON.parse(text));
            } catch (e) {
                global.logError(UUID + ": bad message from OpenDeck: " + e.message);
            }
        });

        this._ws.connect("closed", () => {
            this._connected = false;
            this._ws = null;
            this._applet._onOpenDeckDisconnected();
            this._scheduleReconnect();
        });

        this._ws.connect("error", (conn, error) => {
            global.logError(UUID + ": WebSocket error: " + error.message);
        });
    }

    _register() {
        this._deviceId = "cinnamon-opendeck-" + GLib.get_host_name();
        let name = this._applet.opendeckDeviceName || "OpenDeck Applet";
        let rows = this._applet.gridRows;
        let cols = this._applet.gridColumns;

        this._send({
            event: "registerPlugin",
            uuid: OPENDECK_PLUGIN_UUID
        });

        this._send({
            event: "registerDevice",
            payload: {
                id: this._deviceId,
                name: name,
                rows: rows,
                columns: cols,
                encoders: 0,
                type: 0
            }
        });

        global.log(UUID + ": registered device '" + name + "' (" + cols + "x" + rows + ") as " + this._deviceId);
    }

    sendKeyDown(position) {
        this._send({
            event: "keyDown",
            payload: { device: this._deviceId, position: position }
        });
    }

    sendKeyUp(position) {
        this._send({
            event: "keyUp",
            payload: { device: this._deviceId, position: position }
        });
    }

    _send(obj) {
        if (this._ws && this._connected) {
            try {
                this._ws.send_text(JSON.stringify(obj));
            } catch (e) {
                global.logError(UUID + ": send failed: " + e.message);
            }
        }
    }

    _onMessage(msg) {
        if (!msg || !msg.event) return;

        switch (msg.event) {
            case "profileState":
                this._applet._onODProfileState(msg);
                break;
            case "bridgeReady":
                global.log(UUID + ": bridge ready, device=" + (msg.payload && msg.payload.deviceId));
                break;
            case "setTitle":
                this._applet._onODSetTitle(msg);
                break;
            case "setImage":
                this._applet._onODSetImage(msg);
                break;
        }
    }

    requestState() {
        this._send({ event: "requestState" });
    }

    _scheduleReconnect() {
        if (this._destroyed || this._reconnectId) return;
        global.log(UUID + ": will retry connection in 5s");
        this._reconnectId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 5, () => {
            this._reconnectId = 0;
            if (!this._destroyed && !this._connected && this._applet.opendeckEnabled) {
                global.log(UUID + ": retrying connection...");
                this.connect(this._applet.opendeckHost, this._applet.opendeckPort);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    disconnect(unregister = true) {
        if (this._reconnectId) {
            GLib.source_remove(this._reconnectId);
            this._reconnectId = 0;
        }
        if (this._ws) {
            if (unregister && this._connected && this._deviceId) {
                this._send({
                    event: "unregisterDevice",
                    payload: { device: this._deviceId }
                });
            }
            try { this._ws.close(Soup.WebsocketCloseCode.NORMAL, null); } catch (_) {}
            this._ws = null;
        }
        this._connected = false;
        this._session = null;
    }

    destroy() {
        this._destroyed = true;
        this.disconnect(true);
    }

    get connected() { return this._connected; }
    get deviceId() { return this._deviceId; }
}

// ---------------------------------------------------------------------------
// OpenDeck Applet
// ---------------------------------------------------------------------------

class OpenDeckApplet extends Applet.IconApplet {

    constructor(metadata, orientation, panelHeight, instanceId) {
        super(orientation, panelHeight, instanceId);

        this.metadata = metadata;
        this.orientation = orientation;
        this._gridContainer = null;
        this._odClient = null;
        this._odButtonState = {};
        this._tmpDir = null;

        this.settings = new Settings.AppletSettings(this, metadata.uuid, instanceId);
        this.settings.bind("grid-columns", "gridColumns", () => this._onGridSettingChanged());
        this.settings.bind("grid-rows", "gridRows", () => this._onGridSettingChanged());
        this.settings.bind("button-size", "buttonSize", () => this._rebuildGrid());
        this.settings.bind("icon-size", "iconSize", () => this._rebuildGrid());
        this.settings.bind("panel-icon", "panelIcon", () => this._updatePanelIcon());
        this.settings.bind("buttons", "buttons", () => this._rebuildGrid());

        this.settings.bind("opendeck-enabled", "opendeckEnabled", () => this._onOpenDeckToggled());
        this.settings.bind("opendeck-host", "opendeckHost", () => this._onOpenDeckSettingChanged());
        this.settings.bind("opendeck-port", "opendeckPort", () => this._onOpenDeckSettingChanged());
        this.settings.bind("opendeck-device-name", "opendeckDeviceName");

        this._updatePanelIcon();
        this.set_applet_tooltip("OpenDeck Applet");

        this.menuManager = new PopupMenu.PopupMenuManager(this);
        this.menu = new Applet.AppletPopupMenu(this, orientation);
        this.menuManager.addMenu(this.menu);

        this._buildGrid();

        if (this.opendeckEnabled) {
            this._startOpenDeck();
        }
    }

    _updatePanelIcon() {
        let icon = this.panelIcon || "view-grid-symbolic";
        if (icon.endsWith("-symbolic")) {
            this.set_applet_icon_symbolic_name(icon);
        } else {
            this.set_applet_icon_name(icon);
        }
    }

    _buildGrid() {
        if (this._gridContainer) {
            this._gridContainer.destroy();
            this._gridContainer = null;
        }

        let gridLayout = new Clutter.GridLayout();
        gridLayout.set_column_spacing(16);
        gridLayout.set_row_spacing(16);
        gridLayout.set_column_homogeneous(true);
        gridLayout.set_row_homogeneous(true);

        let grid = new Clutter.Actor({ layout_manager: gridLayout });

        this._gridContainer = new St.Bin({
            child: grid,
            x_align: St.Align.MIDDLE,
            style_class: "opendeck-container"
        });

        let maxButtons = this.gridColumns * this.gridRows;
        let isOD = this.opendeckEnabled && this._odClient && this._odClient.connected;

        for (let i = 0; i < maxButtons; i++) {
            let row = Math.floor(i / this.gridColumns);
            let col = i % this.gridColumns;
            let btn;

            if (isOD) {
                btn = this._createOpenDeckButton(i);
            } else {
                let data = (this.buttons || [])[i] || null;
                btn = this._createStandaloneButton(data);
            }

            gridLayout.attach(btn, col, row, 1, 1);
        }

        this.menu.addActor(this._gridContainer);
    }

    _rebuildGrid() {
        this._buildGrid();
    }

    _createStandaloneButton(data) {
        let size = this.buttonSize || 160;
        let iconSize = this.iconSize || 64;

        if (!data || !data.command) {
            return new St.Bin({
                style_class: "opendeck-button-empty",
                width: size,
                height: size
            });
        }

        let button = new St.Button({
            style_class: "opendeck-button",
            width: size,
            height: size,
            reactive: true,
            can_focus: true,
            track_hover: true
        });

        let box = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER
        });
        button.set_child(box);

        if (data.icon) {
            box.add_child(new St.Icon({
                icon_name: data.icon,
                icon_size: iconSize,
                icon_type: St.IconType.FULLCOLOR,
                style_class: "opendeck-icon"
            }));
        }

        if (data.label) {
            let label = new St.Label({ text: data.label, style_class: "opendeck-label" });
            label.clutter_text.set_line_wrap(false);
            label.clutter_text.set_ellipsize(Pango.EllipsizeMode.END);
            box.add_child(label);
        }

        button.connect("clicked", () => {
            this._executeStandaloneAction(data);
            this.menu.close();
        });

        return button;
    }

    _executeStandaloneAction(data) {
        if (!data || !data.command) return;
        try {
            if ((data.type || 0) === 2) {
                Util.spawnCommandLine("xdotool key --clearmodifiers " + data.command);
            } else {
                Util.spawnCommandLine(data.command);
            }
        } catch (e) {
            global.logError(UUID + ": execute failed: " + e.message);
        }
    }

    _createOpenDeckButton(position) {
        let size = this.buttonSize || 160;
        let iconSize = this.iconSize || 64;
        let state = this._odButtonState[position];
        let hasAction = state && (state.name || state.imagePath);

        let button = new St.Button({
            style_class: hasAction ? "opendeck-button" : "opendeck-button-empty",
            width: size,
            height: size,
            reactive: true,
            can_focus: true,
            track_hover: true
        });

        let box = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER
        });
        button.set_child(box);

        let iconLoaded = false;
        if (state && state.imagePath) {
            try {
                let iconPath = state.imagePath;
                let file = Gio.File.new_for_path(iconPath);
                if (!file.query_exists(null)) {
                    let svgPath = iconPath.replace(/\.png$/, ".svg");
                    let svgFile = Gio.File.new_for_path(svgPath);
                    if (svgFile.query_exists(null)) {
                        file = svgFile;
                    }
                }
                if (file.query_exists(null)) {
                    let gicon = Gio.FileIcon.new(file);
                    box.add_child(new St.Icon({
                        gicon: gicon,
                        icon_size: iconSize,
                        style_class: "opendeck-icon"
                    }));
                    iconLoaded = true;
                }
            } catch (e) {
                global.logError(UUID + ": icon load error pos=" + position + ": " + e.message);
            }
        }

        if (!iconLoaded) {
            let iconName = hasAction ? "application-x-executable-symbolic" : "input-dialpad-symbolic";
            box.add_child(new St.Icon({
                icon_name: iconName,
                icon_size: iconSize,
                icon_type: St.IconType.SYMBOLIC,
                style_class: "opendeck-icon",
                opacity: hasAction ? 180 : 80
            }));
        }

        let title = "";
        if (state && state.title) title = state.title;
        else if (state && state.name) title = state.name;
        else if (!hasAction) title = String(position + 1);

        let label = new St.Label({ text: title, style_class: "opendeck-label" });
        label.clutter_text.set_line_wrap(false);
        label.clutter_text.set_ellipsize(Pango.EllipsizeMode.END);
        box.add_child(label);

        button.connect("button-press-event", () => {
            if (this._odClient) this._odClient.sendKeyDown(position);
            return Clutter.EVENT_PROPAGATE;
        });

        button.connect("button-release-event", () => {
            if (this._odClient) this._odClient.sendKeyUp(position);
            this.menu.close();
            return Clutter.EVENT_PROPAGATE;
        });

        return button;
    }

    _startOpenDeck() {
        try {
            global.log(UUID + ": starting OpenDeck client (host=" + this.opendeckHost + " port=" + this.opendeckPort + ")");
            if (this._odClient) this._odClient.destroy();
            this._odButtonState = {};
            this._ensureTmpDir();
            this._odClient = new OpenDeckClient(this);
            this._odClient.connect(this.opendeckHost, this.opendeckPort);
            this._updateTooltip();
        } catch (e) {
            global.logError(UUID + ": _startOpenDeck failed: " + e.message);
        }
    }

    _stopOpenDeck() {
        if (this._odClient) {
            this._odClient.destroy();
            this._odClient = null;
        }
        this._odButtonState = {};
        this._updateTooltip();
        this._rebuildGrid();
    }

    _onOpenDeckToggled() {
        if (this.opendeckEnabled) {
            this._startOpenDeck();
        } else {
            this._stopOpenDeck();
        }
        this._rebuildGrid();
    }

    _onOpenDeckSettingChanged() {
        if (this.opendeckEnabled) {
            this._startOpenDeck();
        }
    }

    _onGridSettingChanged() {
        if (this.opendeckEnabled && this._odClient && this._odClient.connected) {
            this._startOpenDeck();
        }
        this._rebuildGrid();
    }

    _onOpenDeckConnected() {
        this._updateTooltip();
        this._rebuildGrid();
        if (this._odClient) this._odClient.requestState();
    }

    _onOpenDeckDisconnected() {
        this._updateTooltip();
        this._rebuildGrid();
    }

    _updateTooltip() {
        if (this.opendeckEnabled) {
            let status = (this._odClient && this._odClient.connected) ? "Connected" : "Connecting…";
            this.set_applet_tooltip("OpenDeck Applet [" + status + "]");
        } else {
            this.set_applet_tooltip("OpenDeck Applet");
        }
    }

    _onODProfileState(msg) {
        let buttons = msg.payload && msg.payload.buttons;
        if (!buttons || !Array.isArray(buttons)) return;

        this._odButtonState = {};
        for (let btn of buttons) {
            let pos = btn.position;
            if (btn.name || btn.iconPath || btn.title) {
                this._odButtonState[pos] = {
                    title: btn.title || btn.name || "",
                    name: btn.name || "",
                    imagePath: btn.iconPath || ""
                };
            }
        }

        global.log(UUID + ": received profile state (" + buttons.length + " slots)");
        this._rebuildGrid();
    }

    _onODSetTitle(msg) {
        let pos = this._positionFromContext(msg);
        if (pos === null) return;
        if (!this._odButtonState[pos]) this._odButtonState[pos] = {};
        this._odButtonState[pos].title = (msg.payload && msg.payload.title) || "";
        this._rebuildGrid();
    }

    _onODSetImage(msg) {
        let pos = this._positionFromContext(msg);
        if (pos === null) return;
        let imageData = msg.payload && msg.payload.image;
        if (imageData) this._saveButtonImage(pos, imageData);
    }

    _positionFromContext(msg) {
        if (msg.payload && msg.payload.position != null) return msg.payload.position;
        if (msg.payload && msg.payload.coordinates) {
            let c = msg.payload.coordinates;
            return c.row * this.gridColumns + c.column;
        }
        if (msg.context && typeof msg.context === "string") {
            let parts = msg.context.split(".");
            if (parts.length >= 4) {
                let pos = parseInt(parts[parts.length - 2], 10);
                if (!isNaN(pos)) return pos;
            }
        }
        return null;
    }

    _saveButtonImage(position, dataUri) {
        try {
            let base64 = dataUri.replace(/^data:image\/[a-z+]+;base64,/, "");
            let decoded = GLib.base64_decode(base64);
            this._ensureTmpDir();
            let path = this._tmpDir + "/btn-" + position + ".png";
            GLib.file_set_contents(path, decoded);

            if (!this._odButtonState[position]) this._odButtonState[position] = {};
            this._odButtonState[position].imagePath = path;
            this._rebuildGrid();
        } catch (e) {
            global.logError(UUID + ": failed to save button image: " + e.message);
        }
    }

    _ensureTmpDir() {
        if (!this._tmpDir) {
            this._tmpDir = GLib.Dir.make_tmp("opendeck-applet-XXXXXX");
        }
    }

    on_applet_clicked(event) {
        this.menu.toggle();
    }

    on_applet_removed_from_panel() {
        if (this._odClient) {
            this._odClient.destroy();
            this._odClient = null;
        }
        if (this._gridContainer) {
            this._gridContainer.destroy();
            this._gridContainer = null;
        }
        this.settings.finalize();
    }
}

function main(metadata, orientation, panelHeight, instanceId) {
    return new OpenDeckApplet(metadata, orientation, panelHeight, instanceId);
}
