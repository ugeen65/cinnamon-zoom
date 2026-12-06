// Cinnamon-zoom: un dock in stile Plank/macOS dentro il pannello di Cinnamon.
// Effetti: zoom delle icone al passaggio del mouse, rimbalzo all'avvio e
// quando un'app chiede attenzione, indicatori (punti) delle finestre aperte.

const Applet = imports.ui.applet;
const Main = imports.ui.main;
const PopupMenu = imports.ui.popupMenu;
const Settings = imports.ui.settings;
const Tooltips = imports.ui.tooltips;
const { St, Clutter, Cinnamon, GLib } = imports.gi;

const FRAME_MS = 16;
const MAX_DOTS = 3;

// Curva "a campana" usata per lo zoom: 1 al centro, 0 a distanza >= 1.
function bell(t) {
    t = Math.abs(t);
    if (t >= 1) return 0;
    return (Math.cos(Math.PI * t) + 1) / 2;
}

function easeOutQuad(t) {
    return t * (2 - t);
}

// Piccolo gestore dei segnali, per scollegare tutto alla rimozione.
class Signals {
    constructor() { this._list = []; }
    connect(obj, name, cb) { this._list.push([obj, obj.connect(name, cb)]); }
    disconnectAll() {
        for (const [obj, id] of this._list) {
            try { obj.disconnect(id); } catch (e) { /* oggetto già distrutto */ }
        }
        this._list = [];
    }
}

class DockItem {
    constructor(dock, app) {
        this.dock = dock;
        this.app = app;
        this.id = app.get_id();
        this.pinned = false;
        this.menu = null;
        this._bouncing = false;
        this._destroyed = false;
        this._signals = new Signals();

        this.actor = new St.BoxLayout({
            style_class: 'cinnamon-zoom-item',
            reactive: true,
            track_hover: true,
        });
        this.actor._delegate = this;
        this.iconBin = new St.Bin();
        this.dots = new St.BoxLayout({ style_class: 'cinnamon-zoom-dots' });

        this.tooltip = new Tooltips.Tooltip(this.actor, app.get_name());

        this._signals.connect(this.actor, 'button-press-event', (a, e) => this._onPress(e));
        this._signals.connect(this.actor, 'button-release-event', (a, e) => this._onRelease(e));
        this._signals.connect(this.app, 'windows-changed', () => {
            this.updateDots();
            this.dock.queueRefresh();
        });

        this.setOrientation(dock.orientation);
        this.updateIcon();
        this.updateDots();
    }

    windows() {
        return this.app.get_windows()
            .filter(w => !w.is_skip_taskbar())
            .sort((a, b) => b.get_user_time() - a.get_user_time());
    }

    setOrientation(side) {
        this.actor.remove_all_children();
        this.dots.remove_all_children();
        const vertical = side === St.Side.LEFT || side === St.Side.RIGHT;
        // Le icone si allineano in colonna nei pannelli verticali: i punti stanno di lato.
        this.actor.vertical = !vertical;
        this.dots.vertical = vertical;
        this.dots.x_align = Clutter.ActorAlign.CENTER;
        this.dots.y_align = Clutter.ActorAlign.CENTER;

        // I punti stanno sempre dal lato del bordo dello schermo, come in Plank.
        const dotsFirst = side === St.Side.TOP || side === St.Side.LEFT;
        if (dotsFirst) {
            this.actor.add_child(this.dots);
            this.actor.add_child(this.iconBin);
        } else {
            this.actor.add_child(this.iconBin);
            this.actor.add_child(this.dots);
        }

        // Punto fisso dello zoom: il bordo appoggiato al pannello.
        switch (side) {
        case St.Side.TOP: this.actor.set_pivot_point(0.5, 0); break;
        case St.Side.LEFT: this.actor.set_pivot_point(0, 0.5); break;
        case St.Side.RIGHT: this.actor.set_pivot_point(1, 0.5); break;
        default: this.actor.set_pivot_point(0.5, 1); break;
        }
        this.actor.translation_x = 0;
        this.actor.translation_y = 0;
        if (this.menu) this.menu.setArrowSide(side);
        this.updateDots();
    }

    updateIcon() {
        const icon = this.app.create_icon_texture(this.dock.iconSize);
        this.iconBin.set_child(icon);
    }

    updateDots() {
        if (this._destroyed) return;
        this.dots.visible = this.dock.showIndicators;
        this.dots.destroy_all_children();
        const count = Math.min(this.windows().length, MAX_DOTS);
        const focused = this.dock.tracker.focus_app === this.app;
        // Un punto trasparente tiene lo spazio, così le icone non saltano.
        const n = Math.max(count, 1);
        for (let i = 0; i < n; i++) {
            let cls = 'cinnamon-zoom-dot';
            if (count === 0) cls += ' cinnamon-zoom-dot-hidden';
            else if (focused) cls += ' cinnamon-zoom-dot-active';
            this.dots.add_child(new St.Widget({ style_class: cls }));
        }
    }

    _editMode() {
        return global.settings.get_boolean('panel-edit-mode');
    }

    _onPress(event) {
        if (this._editMode()) return Clutter.EVENT_PROPAGATE;
        // Ferma l'evento: il menu del pannello non deve aprirsi sopra un'icona.
        return Clutter.EVENT_STOP;
    }

    _onRelease(event) {
        if (this._editMode()) return Clutter.EVENT_PROPAGATE;
        this.tooltip.hide();
        const button = event.get_button();
        if (button === 1) this._onLeftClick();
        else if (button === 2) this.launch();
        else if (button === 3) this._toggleMenu();
        return Clutter.EVENT_STOP;
    }

    _onLeftClick() {
        const wins = this.windows();
        if (wins.length === 0) {
            this.launch();
            return;
        }
        const isFocused = this.dock.tracker.focus_app === this.app &&
            wins.some(w => w.has_focus());
        if (isFocused && this.dock.clickMinimize) {
            wins.forEach(w => w.minimize());
        } else {
            Main.activateWindow(wins[0], global.get_current_time());
        }
    }

    launch() {
        this.app.open_new_window(-1);
        if (this.dock.bounceLaunch)
            this.bounce(6, () => this.windows().length > 0);
    }

    // Rimbalzo: `count` salti, interrotti prima se stopWhen() diventa vero.
    bounce(count, stopWhen) {
        if (this._bouncing || this._destroyed) return;
        this._bouncing = true;
        const side = this.dock.orientation;
        const vertical = side === St.Side.LEFT || side === St.Side.RIGHT;
        const prop = vertical ? 'translation_x' : 'translation_y';
        const sign = (side === St.Side.BOTTOM || side === St.Side.RIGHT) ? -1 : 1;
        const height = sign * this.dock.iconSize * global.ui_scale * this.dock.bounceHeight;

        const step = (left, first) => {
            if (this._destroyed) return;
            if (left <= 0 || (!first && stopWhen && stopWhen())) {
                this._bouncing = false;
                return;
            }
            this.actor.ease({
                [prop]: height,
                duration: 230,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => {
                    if (this._destroyed) return;
                    this.actor.ease({
                        [prop]: 0,
                        duration: 270,
                        mode: Clutter.AnimationMode.EASE_IN_QUAD,
                        onComplete: () => step(left - 1, false),
                    });
                },
            });
        };
        step(count, true);
    }

    _toggleMenu() {
        if (!this.menu) {
            this.menu = new PopupMenu.PopupMenu(this.actor, this.dock.orientation);
            Main.uiGroup.add_actor(this.menu.actor);
            this.menu.actor.hide();
            this.dock._menuManager.addMenu(this.menu);
        }
        if (this.menu.isOpen) {
            this.menu.close();
            return;
        }
        this._buildMenu();
        this.menu.open(true);
    }

    _buildMenu() {
        const menu = this.menu;
        menu.removeAll();

        const wins = this.windows();
        for (const w of wins) {
            const item = new PopupMenu.PopupMenuItem(w.get_title() || this.app.get_name());
            item.connect('activate', () => Main.activateWindow(w, global.get_current_time()));
            menu.addMenuItem(item);
        }
        if (wins.length) menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const newWin = new PopupMenu.PopupIconMenuItem('Nuova finestra', 'list-add', St.IconType.SYMBOLIC);
        newWin.connect('activate', () => this.launch());
        menu.addMenuItem(newWin);

        if (this.app.get_app_info && this.app.get_app_info()) {
            const pin = new PopupMenu.PopupIconMenuItem(
                this.pinned ? 'Togli dal dock' : 'Mantieni nel dock',
                this.pinned ? 'starred' : 'non-starred',
                St.IconType.SYMBOLIC);
            pin.connect('activate', () => this.dock.togglePinned(this.id));
            menu.addMenuItem(pin);
        }

        if (wins.length) {
            const close = new PopupMenu.PopupIconMenuItem(
                wins.length > 1 ? 'Chiudi tutte le finestre' : 'Chiudi',
                'window-close', St.IconType.SYMBOLIC);
            close.connect('activate', () => {
                const t = global.get_current_time();
                this.windows().forEach(w => w.delete(t));
            });
            menu.addMenuItem(close);
        }

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const conf = new PopupMenu.PopupIconMenuItem('Impostazioni del dock…', 'preferences-system', St.IconType.SYMBOLIC);
        conf.connect('activate', () => this.dock.configureApplet());
        menu.addMenuItem(conf);
    }

    destroy() {
        this._destroyed = true;
        this._signals.disconnectAll();
        if (this.menu) {
            this.dock._menuManager.removeMenu(this.menu);
            this.menu.destroy();
            this.menu = null;
        }
        this.tooltip.destroy();
        this.actor.remove_all_transitions();
        this.actor.destroy();
    }
}

class PlankDockApplet extends Applet.Applet {
    constructor(metadata, orientation, panelHeight, instanceId) {
        super(orientation, panelHeight, instanceId);
        this.setAllowedLayout(Applet.AllowedLayout.BOTH);
        this.actor.set_track_hover(false);
        this.actor.add_style_class_name('cinnamon-zoom-applet');

        this.orientation = orientation;
        this.tracker = Cinnamon.WindowTracker.get_default();
        this.appSys = Cinnamon.AppSystem.get_default();
        this._items = new Map();
        this._runningOrder = [];
        this._signals = new Signals();
        this._refreshId = 0;
        this._zoomTimerId = 0;
        this._zoomProgress = 0;
        this._pointer = [0, 0];

        this.settings = new Settings.AppletSettings(this, metadata.uuid, instanceId);
        const relayout = () => this._relayout();
        const refresh = () => this.queueRefresh();
        const dots = () => this._items.forEach(i => i.updateDots());
        this.settings.bind('pinned-apps', 'pinnedApps', refresh);
        this.settings.bind('icon-size', 'iconSizeSetting', relayout);
        this.settings.bind('spacing', 'spacing', relayout);
        this.settings.bind('zoom-enabled', 'zoomEnabled', () => this._applyZoom());
        this.settings.bind('zoom-factor', 'zoomFactor');
        this.settings.bind('zoom-range', 'zoomRange');
        this.settings.bind('zoom-spread', 'zoomSpread', () => this._applyZoom());
        this.settings.bind('zoom-duration', 'zoomDuration');
        this.settings.bind('bounce-launch', 'bounceLaunch');
        this.settings.bind('bounce-urgent', 'bounceUrgent');
        this.settings.bind('bounce-height', 'bounceHeight');
        this.settings.bind('show-indicators', 'showIndicators', dots);
        this.settings.bind('dock-background', 'dockBackground', relayout);
        this.settings.bind('click-minimize', 'clickMinimize');

        this.box = new St.BoxLayout({
            style_class: 'cinnamon-zoom-box',
            reactive: true,
            track_hover: true,
        });
        this.actor.add_child(this.box);

        this._signals.connect(this.box, 'motion-event', (a, e) => {
            this._pointer = e.get_coords();
            this._applyZoom();
            return Clutter.EVENT_PROPAGATE;
        });
        this._signals.connect(this.box, 'notify::hover', () => {
            this._animateZoom(this.box.hover ? 1 : 0);
        });

        this._signals.connect(this.appSys, 'app-state-changed', refresh);
        this._signals.connect(this.appSys, 'installed-changed', refresh);
        this._signals.connect(this.tracker, 'notify::focus-app', dots);
        this._signals.connect(global.display, 'window-created', refresh);
        this._signals.connect(global.display, 'window-skip-taskbar-changed', refresh);
        this._signals.connect(global.display, 'window-demands-attention', (d, w) => this._onAttention(w));
        this._signals.connect(global.display, 'window-marked-urgent', (d, w) => this._onAttention(w));

        this._relayout();
    }

    get iconSize() {
        if (this.iconSizeSetting > 0) return this.iconSizeSetting;
        const panel = this._panelHeight / global.ui_scale;
        return Math.max(16, Math.floor(panel * 0.72));
    }

    _isVertical() {
        return this.orientation === St.Side.LEFT || this.orientation === St.Side.RIGHT;
    }

    _pinnedList() {
        return (this.pinnedApps || '').split(',').map(s => s.trim()).filter(s => s.length);
    }

    togglePinned(id) {
        const list = this._pinnedList();
        const i = list.indexOf(id);
        if (i >= 0) list.splice(i, 1);
        else list.push(id);
        this.settings.setValue('pinned-apps', list.join(','));
        this.pinnedApps = list.join(',');
        this.queueRefresh();
    }

    _relayout() {
        const vertical = this._isVertical();
        this.box.vertical = vertical;
        const pad = vertical ? '8px 2px' : '2px 8px';
        this.box.set_style(`spacing: ${this.spacing}px; padding: ${pad};`);
        if (this.dockBackground) this.box.add_style_class_name('cinnamon-zoom-bg');
        else this.box.remove_style_class_name('cinnamon-zoom-bg');
        this._items.forEach(item => {
            item.setOrientation(this.orientation);
            item.updateIcon();
        });
        this.queueRefresh();
    }

    queueRefresh() {
        if (this._refreshId) return;
        this._refreshId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._refreshId = 0;
            this._refresh();
            return GLib.SOURCE_REMOVE;
        });
    }

    _hasTaskbarWindows(app) {
        return app.get_windows().some(w => !w.is_skip_taskbar());
    }

    _refresh() {
        const pinned = this._pinnedList();
        const ids = [];
        const apps = new Map();

        for (const id of pinned) {
            const app = this.appSys.lookup_app(id);
            if (app && !apps.has(id)) {
                ids.push(id);
                apps.set(id, app);
            }
        }

        // Le app aperte ma non fissate vanno in coda, nell'ordine in cui sono comparse.
        const running = this.appSys.get_running().filter(a => this._hasTaskbarWindows(a));
        const runningIds = new Set(running.map(a => a.get_id()));
        this._runningOrder = this._runningOrder.filter(id => runningIds.has(id));
        for (const app of running) {
            const id = app.get_id();
            if (!this._runningOrder.includes(id)) this._runningOrder.push(id);
        }
        for (const id of this._runningOrder) {
            if (apps.has(id)) continue;
            ids.push(id);
            apps.set(id, running.find(a => a.get_id() === id));
        }

        for (const [id, item] of this._items) {
            if (!apps.has(id)) {
                item.destroy();
                this._items.delete(id);
            }
        }

        ids.forEach((id, index) => {
            let item = this._items.get(id);
            if (!item) {
                item = new DockItem(this, apps.get(id));
                this._items.set(id, item);
                this.box.add_child(item.actor);
            }
            item.pinned = pinned.includes(id);
            this.box.set_child_at_index(item.actor, index);
            item.updateDots();
        });

        this._applyZoom();
    }

    _orderedItems() {
        return this.box.get_children().map(a => a._delegate).filter(d => d);
    }

    // Anima l'intensità dello zoom (0 = spento, 1 = pieno) per entrare/uscire morbidamente.
    _animateZoom(target) {
        if (this._zoomTimerId) {
            GLib.source_remove(this._zoomTimerId);
            this._zoomTimerId = 0;
        }
        const from = this._zoomProgress;
        const duration = Math.max(0, this.zoomDuration || 0);
        if (duration === 0 || from === target) {
            this._zoomProgress = target;
            this._applyZoom();
            return;
        }
        const start = GLib.get_monotonic_time() / 1000;
        this._zoomTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, FRAME_MS, () => {
            const t = Math.min(1, (GLib.get_monotonic_time() / 1000 - start) / duration);
            this._zoomProgress = from + (target - from) * easeOutQuad(t);
            this._applyZoom();
            if (t >= 1) {
                this._zoomTimerId = 0;
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _applyZoom() {
        const items = this._orderedItems();
        if (!items.length) return;
        const vertical = this._isVertical();
        const zoom = this.zoomEnabled ? this.zoomFactor : 1;
        const progress = this.zoomEnabled ? this._zoomProgress : 0;

        const [bx, by] = this.box.get_transformed_position();
        const pointer = vertical ? this._pointer[1] : this._pointer[0];
        const slot = this.iconSize * global.ui_scale + this.spacing * global.ui_scale;
        const range = Math.max(1, this.zoomRange) * slot;

        const scales = [];
        const extras = [];
        for (const item of items) {
            const box = item.actor.get_allocation_box();
            const size = vertical ? box.y2 - box.y1 : box.x2 - box.x1;
            const center = vertical ? by + (box.y1 + box.y2) / 2 : bx + (box.x1 + box.x2) / 2;
            const s = 1 + (zoom - 1) * progress * bell((pointer - center) / range);
            scales.push(s);
            extras.push(this.zoomSpread ? (s - 1) * size : 0);
        }

        // Sposta le icone per fare spazio a quelle ingrandite, restando centrati.
        const total = extras.reduce((a, b) => a + b, 0);
        let before = 0;
        items.forEach((item, i) => {
            const shift = before + extras[i] / 2 - total / 2;
            before += extras[i];
            item.actor.set_scale(scales[i], scales[i]);
            if (vertical) item.actor.translation_y = shift;
            else item.actor.translation_x = shift;
        });
    }

    _onAttention(win) {
        if (!this.bounceUrgent || !win || win.has_focus()) return;
        const app = this.tracker.get_window_app(win);
        if (!app) return;
        const item = this._items.get(app.get_id());
        if (item) item.bounce(3, () => win.has_focus());
    }

    on_orientation_changed(orientation) {
        this.orientation = orientation;
        if (this.box) this._relayout();
    }

    on_panel_height_changed() {
        if (this.box) this._relayout();
    }

    on_applet_removed_from_panel() {
        this._signals.disconnectAll();
        if (this._refreshId) GLib.source_remove(this._refreshId);
        if (this._zoomTimerId) GLib.source_remove(this._zoomTimerId);
        this._refreshId = this._zoomTimerId = 0;
        this._items.forEach(item => item.destroy());
        this._items.clear();
        this.settings.finalize();
    }
}

function main(metadata, orientation, panelHeight, instanceId) {
    return new PlankDockApplet(metadata, orientation, panelHeight, instanceId);
}
