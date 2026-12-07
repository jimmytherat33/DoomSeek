/**
 * Minimap: a small, draggable and resizable plan of the level drawn over the
 * game. Unlike the automap panel it is always on screen: the whole level's
 * geometry in the automap's colours, the player with its look vector, the
 * living monsters, the map pickups (keycards in their key's colour), the
 * monsters' drops and the other players.
 *
 * The source of the monsters is a provider handed by the game: the simulating
 * device gives the live monster records (a dead one is a corpse), a follower
 * falls back to the body views, whose corpses it cannot tell apart.
 */
class HudMinimap extends AbstractHud {
    constructor(engine) {
        super(engine);
        this._profile        = null;
        this._itemCatalog    = null;
        this._automap        = null;
        this._built          = null;
        this._bodies         = null;
        this._slotColors     = [];
        this._rules          = null;
        this._source         = null;
        this._pathSource     = null;
        this._colors         = null;
        this._keyColors      = {};
        this._monsterKinds   = new Set();
        this._levelCode      = null;
        this._root           = null;
        this._title          = null;
        this._label          = null;
        this._zoomLabel      = null;
        this._canvas         = null;
        this._ctx            = null;
        this._pan            = null;
        this._press          = null;
        this._navigate       = null;
        this._pointerListening = false;
        this._width          = 0;
        this._height         = 0;
        this._scale          = 1;
        this._fitScale       = 1;
        this._lineWidth      = 1;
        this._zoom           = 1;
        this._centerX        = 0;
        this._centerY        = 0;
        this._allWeapons     = true;
        this._allWeaponsCheckbox = null;
        this._smoothPathing  = true;   // background pathing: no periodic recalc => no hiccups
        this._viewX          = null;
        this._viewY          = null;
        this._mapX           = [1, 0, 0];
        this._mapY           = [0, -1, 0];
        this._onPointerMove  = this._handlePointerMove.bind(this);
        this._onPointerUp    = this._handlePointerUp.bind(this);
        this._onPanelResizeMove = this._handlePanelResizeMove.bind(this);
        this._onPanelResizeUp   = this._handlePanelResizeUp.bind(this);
        this._panelResize    = null;
    }

    bindInputs(inputs) {
        this._inputs = inputs;

        return this;
    }

    bindNavigate(handler) {
        this._navigate = handler;

        return this;
    }

    destroy() {
        this._setSuspended(false);
        this._stopPointer();
        if (this._root !== null) {
            if (this._root.parentNode !== null) {
                this._root.parentNode.removeChild(this._root);
            }
            this._root = null;
        }
        this._title      = null;
        this._canvas     = null;
        this._ctx        = null;
        this._zoomLabel  = null;
        this._label      = null;
        this._debugEl    = null;
        document.documentElement.style.removeProperty(HudMinimap.PANEL_WIDTH_VAR);
    }

    setLevelInfo(levelCode) {
        this._levelCode = levelCode;
        if (this._label !== null) {
            this._label.innerText = this._titleText();
        }

        return this;
    }

    bindProfile(profile) {
        this._profile   = profile;
        this._keyColors = profile.hudKeyColors();
        this._colors    = profile.automapColors();
        this._applyBackground();

        return this;
    }

    bindItemCatalog(itemCatalog) {
        this._itemCatalog = itemCatalog;

        return this;
    }

    bindRules(rules) {
        this._rules = rules;

        return this;
    }

    bindPlayerBodies(bodies, slotColors) {
        this._bodies     = bodies;
        this._slotColors = slotColors;

        return this;
    }

    bindAutomap(automap) {
        this._automap = automap;
        if (this._colors === null) {
            this._colors = this._profile.automapColors();
        }
        this._width = 0;
        this._applyBackground();

        return this;
    }

    bindLevel(built) {
        this._built = built;
        this._monsterKinds = new Set();
        for (const placement of built.getMonsterPlacements()) {
            this._monsterKinds.add(placement.def.getCode());
        }
        for (const code of Object.keys(built.getMonsterSpawnables())) {
            this._monsterKinds.add(code);
        }

        return this;
    }

    bindMinimapSource(source) {
        this._source = source;

        return this;
    }

    _loadSetting(key, fallback) {
        try {
            const v = localStorage.getItem(key);
            if (v === null) return fallback;
            if (v === 'true') return true;
            if (v === 'false') return false;
            const n = Number(v);
            return Number.isFinite(n) ? n : fallback;
        } catch (e) {
            return fallback;
        }
    }

    _saveSetting(key, value) {
        try { localStorage.setItem(key, String(value)); } catch (e) { /* ignore */ }
    }

    bindPathSource(source) {
        this._pathSource = source;
        const sync = (prop, def, setter) => {
            const v = this._loadSetting(prop, def);
            if (typeof setter === 'function') setter(v);
            if ((source !== null) && (typeof source[prop] === 'function')) source[prop](v);
        };
        // apply stored settings to checkboxes and source
        if (this._killCheckbox) { this._killEnemies = !!this._loadSetting('nav.kill', false); this._killCheckbox.checked = this._killEnemies; }
        if (this._exitCheckbox) { this._exitEnabled = !!this._loadSetting('nav.exit', false); this._exitCheckbox.checked = this._exitEnabled; }
        if (this._godCheckbox) { this._godMode = !!this._loadSetting('nav.god', true); this._godCheckbox.checked = this._godMode; }
        if (this._allWeaponsCheckbox) { this._allWeapons = !!this._loadSetting('nav.allWeapons', true); this._allWeaponsCheckbox.checked = this._allWeapons; }
        this._smoothPathing = this._loadSetting('nav.smoothPathing', true) !== false;
        // When smooth/background pathing is ON, never recalc on a timer (no hiccups); the
        // slider only matters when smooth pathing is OFF.
        const sliderRaw = this._repathSlider ? Math.round(Number(this._repathSlider.value || 0)) : 0;
        const effectiveInterval = this._smoothPathing ? 0 : Math.max(0, Math.min(10, sliderRaw));
        this._repathSecs = effectiveInterval;
        if (this._repathSlider) { this._repathSlider.value = String(effectiveInterval); if (this._repathLabel) this._repathLabel.textContent = (effectiveInterval === 0 ? 'off' : String(effectiveInterval) + 's'); }
        if ((source !== null) && (typeof source.setKillEnemies === 'function')) source.setKillEnemies(!!this._killEnemies);
        if ((source !== null) && (typeof source.setExitEnabled === 'function')) source.setExitEnabled(!!this._exitEnabled);
        if ((source !== null) && (typeof source.setGodMode === 'function')) source.setGodMode(this._godMode !== false);
        if ((source !== null) && (typeof source.setAllWeapons === 'function')) source.setAllWeapons(this._allWeapons !== false);
        if ((source !== null) && (typeof source.setRepathMs === 'function')) source.setRepathMs(effectiveInterval * 1000);
        if ((source !== null) && (typeof source.setSmoothPathing === 'function')) source.setSmoothPathing(this._smoothPathing);

        return this;
    }

    _applyBackground() {
        if ((this._root === null) || (this._colors === null)) {
            return;
        }
        this._root.style.backgroundColor = AbstractHud.rgba(this._colors.background, HudMinimap.BACKGROUND_ALPHA);
    }

    init(container) {
        super.init(container);

        this._root = document.createElement('div');
        Object.assign(this._root.style, {
            position: 'fixed',
            top:    '0',
            right:  '0',
            left:   'auto',
            width:  'var(' + HudMinimap.PANEL_WIDTH_VAR + ')',
            height: '100vh',
            display: 'none',
            overflow: 'hidden',
            border: 'none',
            borderLeft: '1px solid rgba(255, 255, 255, 0.22)',
            fontFamily: 'system-ui, sans-serif',
            pointerEvents: 'auto',
            touchAction: 'none',
            cursor: 'crosshair',
            zIndex: '10000'
        });
        document.body.appendChild(this._root);

        this._title = document.createElement('div');
        Object.assign(this._title.style, {
            position: 'absolute',
            top: '0',
            left: '0',
            width: '100%',
            height: HudMinimap.TITLE_HEIGHT + 'px',
            display: 'flex',
            alignItems: 'center',
            padding: '0 6px',
            boxSizing: 'border-box',
            color: '#fff',
            fontFamily: 'system-ui, sans-serif',
            fontSize: '11px',
            fontWeight: '700',
            letterSpacing: '0.04em',
            textShadow: '0 0 0.3em #000',
            backgroundColor: 'rgba(0, 0, 0, 0.35)',
            cursor: 'default',
            userSelect: 'none'
        });
        this._root.appendChild(this._title);

        this._label = document.createElement('span');
        this._label.style.flex = '1';
        this._label.innerText  = this._titleText();
        this._title.appendChild(this._label);

        const controls = document.createElement('span');
        Object.assign(controls.style, {
            display: 'flex',
            alignItems: 'center',
            gap: '3px',
            flex: '0 0 auto'
        });
        this._title.appendChild(controls);

        controls.appendChild(this._createZoomButton('-', 1 / HudMinimap.ZOOM_STEP, 'Zoom out'));
        this._zoomLabel = document.createElement('span');
        Object.assign(this._zoomLabel.style, {
            minWidth: '32px',
            textAlign: 'center',
            cursor: 'pointer',
            opacity: '0.85'
        });
        this._zoomLabel.title = 'Reset zoom';
        this._zoomLabel.innerText = '100%';
        this._zoomLabel.addEventListener('pointerdown', (event) => {
            event.preventDefault();
            event.stopPropagation();
        });
        this._zoomLabel.addEventListener('click', (event) => {
            event.stopPropagation();
            this._resetZoom();
        });
        controls.appendChild(this._zoomLabel);
        controls.appendChild(this._createZoomButton('+', HudMinimap.ZOOM_STEP, 'Zoom in'));

        const killLabel = document.createElement('label');
        Object.assign(killLabel.style, {display: 'flex', alignItems: 'center', gap: '2px', marginLeft: '4px', cursor: 'pointer', userSelect: 'none', color: '#fff', fontSize: '10px'});
        killLabel.title = 'Prioritize killing enemies while navigating';
        const killCheckbox = document.createElement('input');
        killCheckbox.type = 'checkbox';
        killCheckbox.checked = !!this._loadSetting('nav.kill', false);
        this._killEnemies = killCheckbox.checked;
        killCheckbox.addEventListener('pointerdown', (event) => { event.stopPropagation(); });
        killCheckbox.addEventListener('click', (event) => { event.stopPropagation(); });
        killCheckbox.addEventListener('change', (event) => {
            event.stopPropagation();
            this._killEnemies = killCheckbox.checked;
            this._saveSetting('nav.kill', this._killEnemies);
            if ((this._pathSource !== null) && (typeof this._pathSource.setKillEnemies === 'function')) {
                this._pathSource.setKillEnemies(this._killEnemies);
            }
        });
        killLabel.appendChild(killCheckbox);
        killLabel.appendChild(document.createTextNode('kill'));
        killLabel.addEventListener('pointerdown', (event) => { event.stopPropagation(); });
        controls.appendChild(killLabel);
        this._killCheckbox = killCheckbox;

        // God mode checkbox: makes the player invulnerable while navigating.
        const godLabel = document.createElement('label');
        Object.assign(godLabel.style, {display: 'flex', alignItems: 'center', gap: '2px', marginLeft: '4px', cursor: 'pointer', userSelect: 'none', color: '#fff', fontSize: '10px'});
        godLabel.title = 'God mode: player takes no damage while navigating';
        const godCheckbox = document.createElement('input');
        godCheckbox.type = 'checkbox';
        godCheckbox.checked = this._loadSetting('nav.god', true) !== false;
        this._godMode = godCheckbox.checked;
        godCheckbox.addEventListener('pointerdown', (event) => { event.stopPropagation(); });
        godCheckbox.addEventListener('click', (event) => { event.stopPropagation(); });
        godCheckbox.addEventListener('change', (event) => {
            event.stopPropagation();
            this._godMode = godCheckbox.checked;
            this._saveSetting('nav.god', this._godMode);
            if ((this._pathSource !== null) && (typeof this._pathSource.setGodMode === 'function')) {
                this._pathSource.setGodMode(this._godMode);
            }
        });
        godLabel.appendChild(godCheckbox);
        godLabel.appendChild(document.createTextNode('god'));
        godLabel.addEventListener('pointerdown', (event) => { event.stopPropagation(); });
        controls.appendChild(godLabel);
        this._godCheckbox = godCheckbox;

        // Exit checkbox (priority right after kill): reach the exit and press the lever.
        const exitLabel = document.createElement('label');
        Object.assign(exitLabel.style, {display: 'flex', alignItems: 'center', gap: '2px', marginLeft: '4px', cursor: 'pointer', userSelect: 'none', color: '#fff', fontSize: '10px'});
        exitLabel.title = 'Reach the exit and press the lever (after killing)';
        const exitCheckbox = document.createElement('input');
        exitCheckbox.type = 'checkbox';
        exitCheckbox.checked = !!this._loadSetting('nav.exit', false);
        this._exitEnabled = exitCheckbox.checked;
        exitCheckbox.addEventListener('pointerdown', (event) => { event.stopPropagation(); });
        exitCheckbox.addEventListener('click', (event) => { event.stopPropagation(); });
        exitCheckbox.addEventListener('change', (event) => {
            event.stopPropagation();
            this._exitEnabled = exitCheckbox.checked;
            this._saveSetting('nav.exit', this._exitEnabled);
            if ((this._pathSource !== null) && (typeof this._pathSource.setExitEnabled === 'function')) {
                this._pathSource.setExitEnabled(this._exitEnabled);
            }
        });
        exitLabel.appendChild(exitCheckbox);
        exitLabel.appendChild(document.createTextNode('exit'));
        exitLabel.addEventListener('pointerdown', (event) => { event.stopPropagation(); });
        controls.appendChild(exitLabel);
        this._exitCheckbox = exitCheckbox;

        // All weapons + infinite ammo (BFG preselected) for easier testing.
        const allWLabel = document.createElement('label');
        Object.assign(allWLabel.style, {display: 'flex', alignItems: 'center', gap: '2px', marginLeft: '4px', cursor: 'pointer', userSelect: 'none', color: '#fff', fontSize: '10px'});
        allWLabel.title = 'Give all weapons and infinite ammo (BFG preselected)';
        const allWCheckbox = document.createElement('input');
        allWCheckbox.type = 'checkbox';
        allWCheckbox.checked = !!this._loadSetting('nav.allWeapons', true);
        this._allWeapons = allWCheckbox.checked;
        allWCheckbox.addEventListener('pointerdown', (event) => { event.stopPropagation(); });
        allWCheckbox.addEventListener('click', (event) => { event.stopPropagation(); });
        allWCheckbox.addEventListener('change', (event) => {
            event.stopPropagation();
            this._allWeapons = allWCheckbox.checked;
            this._saveSetting('nav.allWeapons', this._allWeapons);
            if ((this._pathSource !== null) && (typeof this._pathSource.setAllWeapons === 'function')) {
                this._pathSource.setAllWeapons(this._allWeapons);
            }
        });
        allWLabel.appendChild(allWCheckbox);
        allWLabel.appendChild(document.createTextNode('weps+BFG'));
        allWLabel.addEventListener('pointerdown', (event) => { event.stopPropagation(); });
        controls.appendChild(allWLabel);
        this._allWeaponsCheckbox = allWCheckbox;

        // Background pathing (no hiccups): when ON, path is only recomputed on explicit
        // events (click, stage completion, stuck recovery) instead of a repeating timer,
        // so pathing never freezes the frame. Default ON.
        const smoothLabel = document.createElement('label');
        Object.assign(smoothLabel.style, {display:'flex', alignItems:'center', gap:'2px', marginLeft:'4px', cursor:'pointer', userSelect:'none', color:'#fff', fontSize:'10px'});
        smoothLabel.title = 'Compute path in the background so pathing never stops/hitches the game';
        const smoothCheckbox = document.createElement('input');
        smoothCheckbox.type = 'checkbox';
        smoothCheckbox.checked = this._smoothPathing;
        smoothCheckbox.addEventListener('pointerdown', (event) => { event.stopPropagation(); });
        smoothCheckbox.addEventListener('click', (event) => { event.stopPropagation(); });
        smoothCheckbox.addEventListener('change', (event) => {
            event.stopPropagation();
            this._smoothPathing = smoothCheckbox.checked;
            this._saveSetting('nav.smoothPathing', this._smoothPathing);
            const sliderRaw = this._repathSlider ? Math.round(Number(this._repathSlider.value || 0)) : 0;
            const effective = this._smoothPathing ? 0 : Math.max(0, Math.min(10, sliderRaw));
            this._repathSecs = effective;
            if ((this._pathSource !== null) && (typeof this._pathSource.setRepathMs === 'function')) {
                this._pathSource.setRepathMs(effective * 1000);
            }
            if ((this._pathSource !== null) && (typeof this._pathSource.setSmoothPathing === 'function')) {
                this._pathSource.setSmoothPathing(this._smoothPathing);
            }
            if (this._repathSlider) this._repathSlider.value = String(effective);
            if (this._repathLabel) this._repathLabel.textContent = (effective === 0 ? 'off' : String(effective) + 's');
        });
        smoothLabel.appendChild(smoothCheckbox);
        smoothLabel.appendChild(document.createTextNode('smooth path'));
        smoothLabel.addEventListener('pointerdown', (event) => { event.stopPropagation(); });
        controls.appendChild(smoothLabel);
        this._smoothCheckbox = smoothCheckbox;

        // Path calc interval slider (seconds). 0 = never recalculate automatically (no hiccup).
        const repathWrap = document.createElement('label');
        Object.assign(repathWrap.style, {display:'flex', alignItems:'center', gap:'3px', marginLeft:'6px', color:'#fff', fontSize:'10px', userSelect:'none'});
        repathWrap.title = 'How often to recalculate path (seconds). 0 = never (smooth/no hiccup). Higher = less frequent.';
        repathWrap.appendChild(document.createTextNode('path s'));
        const repathSlider = document.createElement('input');
        repathSlider.type = 'range';
        repathSlider.min = '0';
        repathSlider.max = '10';
        repathSlider.step = '1';
        repathSlider.value = String(this._loadSetting('nav.repathMs', 0));
        Object.assign(repathSlider.style, {width:'72px', cursor:'pointer'});
        const repathLabel = document.createElement('span');
        repathLabel.style.minWidth = '30px';
        repathLabel.style.opacity = '0.85';
        repathLabel.textContent = (repathSlider.value === '0' ? 'off' : String(repathSlider.value) + 's');
        this._repathMs = Number(repathSlider.value) || 0;
        repathSlider.addEventListener('pointerdown', (event) => { event.stopPropagation(); });
        repathSlider.addEventListener('click', (event) => { event.stopPropagation(); });
        repathSlider.addEventListener('input', (event) => {
            event.stopPropagation();
            const v = Math.max(0, Math.min(10, Math.round(Number(repathSlider.value) || 0)));
            this._repathSecs = v;
            const effective = this._smoothPathing ? 0 : v;
            repathLabel.textContent = (effective === 0 ? 'off' : String(effective) + 's');
            this._saveSetting('nav.repathMs', effective);
            if ((this._pathSource !== null) && (typeof this._pathSource.setRepathMs === 'function')) {
                this._pathSource.setRepathMs(effective * 1000);
            }
        });
        repathWrap.appendChild(repathSlider);
        repathWrap.appendChild(repathLabel);
        repathWrap.addEventListener('pointerdown', (event) => { event.stopPropagation(); });
        controls.appendChild(repathWrap);
        this._repathSlider = repathSlider;
        this._repathLabel = repathLabel;

        const grip = document.createElement('div');
        Object.assign(grip.style, {
            position: 'absolute',
            left: '0',
            top: '0',
            width: '6px',
            height: '100%',
            cursor: 'ew-resize',
            zIndex: '5',
            background: 'transparent'
        });
        grip.addEventListener('pointerdown', (e) => this._startPanelResize(e));
        this._root.appendChild(grip);
        this._resizeGrip = grip;

        this._canvas = document.createElement('canvas');
        Object.assign(this._canvas.style, {
            position: 'absolute',
            top:    HudMinimap.TITLE_HEIGHT + 'px',
            left:   '6px',
            width:  'calc(100% - 6px)',
            height: 'calc(100% - ' + HudMinimap.TITLE_HEIGHT + 'px)',
            pointerEvents: 'none'
        });
        this._root.appendChild(this._canvas);
        this._ctx = this._canvas.getContext('2d');

        this._debugEl = document.createElement('div');
        Object.assign(this._debugEl.style, {
            position: 'absolute',
            left: '0',
            right: '0',
            bottom: '0',
            padding: '4px 6px',
            fontSize: '10px',
            lineHeight: '1.3',
            color: '#bfffbf',
            background: 'rgba(0,0,0,0.6)',
            fontFamily: 'monospace',
            wordBreak: 'break-all',
            maxHeight: '64px',
            overflow: 'hidden',
            pointerEvents: 'none',
            userSelect: 'none'
        });
        this._debugEl.textContent = 'click minimap';
        this._root.appendChild(this._debugEl);

        this._root.addEventListener('pointerdown', (event) => this._startPan(event));
        this._root.addEventListener('wheel', (event) => this._handleWheel(event), {passive: false});
        this._root.addEventListener('dblclick', (event) => {
            event.preventDefault();
            event.stopPropagation();
            this._resetZoom();
        });
        this._root.addEventListener('contextmenu', (event) => event.preventDefault());

        this._applyBackground();
        this._applyVisibility();
    }

    _createZoomButton(text, factor, title) {
        const button = document.createElement('button');
        Object.assign(button.style, {
            width: '16px',
            height: '14px',
            padding: '0',
            border: '1px solid rgba(255, 255, 255, 0.3)',
            borderRadius: '2px',
            backgroundColor: 'rgba(0, 0, 0, 0.35)',
            color: '#fff',
            fontFamily: 'system-ui, sans-serif',
            fontSize: '11px',
            lineHeight: '10px',
            cursor: 'pointer'
        });
        button.type = 'button';
        button.title = title;
        button.innerText = text;
        button.addEventListener('pointerdown', (event) => {
            event.preventDefault();
            event.stopPropagation();
        });
        button.addEventListener('click', (event) => {
            event.stopPropagation();
            this._zoomBy(factor);
        });

        return button;
    }

    _titleText() {
        return ((this._levelCode !== null) ? ('MINIMAP ' + this._levelCode) : 'MINIMAP');
    }

    setVisible(visible) {
        if (this._root !== null) {
            const shown = (visible === true);
            this._root.style.display = (shown ? 'block' : 'none');
            this._setPanelSpace(shown);
        }
    }

    _applyVisibility() {
        if (this._root !== null) {
            const shown = (this._automap !== null);
            this._root.style.display = (shown ? 'block' : 'none');
            this._setPanelSpace(shown);
        }
    }

    _setPanelSpace(reserved) {
        document.documentElement.style.setProperty(
            HudMinimap.PANEL_WIDTH_VAR,
            (reserved ? HudMinimap.PANEL_WIDTH_CSS : '0px')
        );
        this._width = 0;
    }

    update() {
        if ((this._root === null) || (this._automap === null) || (this._user === null)) {
            return;
        }
        if (!this._syncSize()) {
            return;
        }
        this._ctx.clearRect(0, 0, this._width, this._height);
        this._drawGeometry();
        this._drawCurrentSector();
        this._drawSectorNumbers();
        this._drawPickups();
        this._drawDrops();
        this._drawPath();
        this._drawMonsters();
        this._drawPlayers();
        if (this._debugEl) {
            const st = (this._pathSource && typeof this._pathSource.getStatus === 'function')
                ? this._pathSource.getStatus()
                : 'idle';
            const pd = (this._pathSource && typeof this._pathSource.getPathDraw === 'function')
                ? this._pathSource.getPathDraw()
                : null;
            const pathInfo = (pd && pd.active) ? (' (' + (pd.points ? pd.points.length : 0) + ' pts)') : '';
            const t = window.__navClick ? (' click:' + Math.round(window.__navClick.dx) + ',' + Math.round(window.__navClick.dy)) : '';
            const playerInfo = this._playerReadout();
            const destInfo = this._destinationReadout(pd);
            this._debugEl.textContent = 'nav: ' + st + pathInfo + t + playerInfo + destInfo;
        }
    }

    // Player readout (bottom, like the debug HUD): map x,y + current sector.
    _playerReadout() {
        const user = this._user;
        if ((user === null) || (user === undefined)) return '';
        const ux = (typeof user.getCameraX === 'function') ? user.getCameraX() : user.x;
        const uz = (typeof user.getCameraZ === 'function') ? user.getCameraZ() : user.z;
        const doomX = ux / WadConstants.SCALE;
        const doomY = uz / WadConstants.SCALE;
        // Convert to minimap-Doom coordinate convention (same as _drawPlayers) for display consistency.
        let si = null;
        const levelData = ((this._built !== null) && (typeof this._built.getMonsterLevelData === 'function'))
            ? this._built.getMonsterLevelData() : null;
        const heights = (levelData !== null) ? levelData.heights : null;
        if ((heights !== null) && (heights !== undefined) && (typeof heights.sectorIndexAt === 'function')) {
            try { si = heights.sectorIndexAt(ux, uz); } catch (e) { si = null; }
        }
        const xy = Math.round(doomX) + ',' + Math.round(doomY);
        return ' | pos ' + xy + ' | sector ' + (si === null ? '?' : si);
    }

    // Destination readout: numeric Doom-unit position of the navigation target.
    _destinationReadout(pd) {
        if ((pd === null) || (pd === undefined) || (!pd.active)) return '';
        const dest = pd.destination ?? pd.target ?? null;
        if ((dest === null) || (dest === undefined)) return '';
        return ' | dst ' + Math.round(dest[0]) + ',' + Math.round(dest[1]);
    }

    _syncSize() {
        const width  = this._canvas.clientWidth;
        const height = this._canvas.clientHeight;
        if ((width === 0) || (height === 0)) {
            return false;
        }
        if ((width === this._width) && (height === this._height)) {
            return true;
        }
        this._width         = width;
        this._height        = height;
        this._canvas.width  = width;
        this._canvas.height = height;
        this._layout();

        return true;
    }

    _layout() {
        const bounds = this._automap.getBounds();
        if ((bounds === null) || (bounds.length < 4)) {
            return;
        }
        const spanX = Math.max(bounds[2] - bounds[0], 1);
        const spanY = Math.max(bounds[3] - bounds[1], 1);
        const pad   = Math.max(3, Math.min(this._width, this._height) * HudMinimap.PADDING_RATIO);
        const boxW  = this._width - 2 * pad;
        const boxH  = this._height - 2 * pad;
        this._fitScale = Math.min(boxW / spanX, boxH / spanY);
        this._lineWidth = Math.max(1, Math.min(this._width, this._height) * HudMinimap.LINE_WIDTH_RATIO);
        this._centerX = (bounds[0] + bounds[2]) / 2;
        this._centerY = (bounds[1] + bounds[3]) / 2;
        if ((this._viewX === null) || (this._viewY === null)) {
            this._viewX = this._centerX;
            this._viewY = this._centerY;
        }
        this._scale = this._fitScale * this._zoom;
        this._clampView(bounds);
        this._updateMapping();
    }

    _clampView(bounds) {
        const scale = this._fitScale * this._zoom;
        if (scale <= 0) {
            return;
        }
        const halfW = this._width / (2 * scale);
        const halfH = this._height / (2 * scale);
        this._viewX = (((bounds[2] - bounds[0]) <= 2 * halfW)
            ? this._centerX
            : Math.max(bounds[0] + halfW, Math.min(bounds[2] - halfW, this._viewX)));
        this._viewY = (((bounds[3] - bounds[1]) <= 2 * halfH)
            ? this._centerY
            : Math.max(bounds[1] + halfH, Math.min(bounds[3] - halfH, this._viewY)));
    }

    _updateMapping() {
        this._mapX = [this._scale, 0, (this._width / 2) - this._viewX * this._scale];
        this._mapY = [0, -this._scale, (this._height / 2) + this._viewY * this._scale];
        this._updateZoomLabel();
    }

    _updateZoomLabel() {
        if (this._zoomLabel !== null) {
            this._zoomLabel.innerText = (Math.round(this._zoom * 100) + '%');
        }
    }

    _zoomAt(factor, screenX, screenY) {
        if ((this._fitScale <= 0) || (this._width === 0) || (this._height === 0)) {
            return;
        }
        const oldScale = this._fitScale * this._zoom;
        const zoom     = Math.max(HudMinimap.MIN_ZOOM, Math.min(HudMinimap.MAX_ZOOM, this._zoom * factor));
        if (Math.abs(zoom - this._zoom) < 1e-6) {
            return;
        }
        const x = Math.max(0, Math.min(this._width, screenX));
        const y = Math.max(0, Math.min(this._height, screenY));
        const worldX = this._viewX + ((x - (this._width / 2)) / oldScale);
        const worldY = this._viewY - ((y - (this._height / 2)) / oldScale);
        this._zoom = zoom;
        if (zoom <= (HudMinimap.MIN_ZOOM + 1e-6)) {
            this._zoom = HudMinimap.MIN_ZOOM;
            this._viewX = this._centerX;
            this._viewY = this._centerY;
        } else {
            const scale = this._fitScale * this._zoom;
            this._viewX = worldX - ((x - (this._width / 2)) / scale);
            this._viewY = worldY + ((y - (this._height / 2)) / scale);
        }
        this._layout();
    }

    _zoomBy(factor) {
        this._zoomAt(factor, this._width / 2, this._height / 2);
    }

    _resetZoom() {
        this._zoom = HudMinimap.MIN_ZOOM;
        this._viewX = this._centerX;
        this._viewY = this._centerY;
        this._layout();
    }

    _screenX(doomX, doomY) {
        return ((this._mapX[0] * doomX) + (this._mapX[1] * doomY) + this._mapX[2]);
    }

    _screenY(doomX, doomY) {
        return ((this._mapY[0] * doomX) + (this._mapY[1] * doomY) + this._mapY[2]);
    }

    _screenDir(angle) {
        const cos = Math.cos(angle), sin = Math.sin(angle);
        return [(((this._mapX[0] * cos) + (this._mapX[1] * sin)) / this._scale),
            (((this._mapY[0] * cos) + (this._mapY[1] * sin)) / this._scale)];
    }

    _drawGeometry() {
        const buckets = {notSeen: [], floorStep: [], ceilStep: [], wall: []};
        const locked  = [];
        for (const line of this._automap.getLines()) {
            const role = this._automap.roleOf(line, true);
            if (role === null) {
                continue;
            }
            if (role === 'locked') {
                locked.push(line);
            } else {
                buckets[role].push(line);
            }
        }

        this._ctx.lineWidth = this._lineWidth;
        for (const role of HudMinimap.STROKE_ROLES) {
            const lines = buckets[role];
            if (lines.length === 0) {
                continue;
            }
            this._ctx.strokeStyle = this._roleColor(role);
            this._ctx.beginPath();
            for (const line of lines) {
                this._ctx.moveTo(this._screenX(line.x1, line.y1), this._screenY(line.x1, line.y1));
                this._ctx.lineTo(this._screenX(line.x2, line.y2), this._screenY(line.x2, line.y2));
            }
            this._ctx.stroke();
        }

        this._ctx.lineWidth = (this._lineWidth * HudMinimap.LOCKED_WIDTH_FACTOR);
        for (const line of locked) {
            this._ctx.strokeStyle = (this._keyColors[line.keyCode] ?? this._roleColor('locked'));
            this._ctx.beginPath();
            this._ctx.moveTo(this._screenX(line.x1, line.y1), this._screenY(line.x1, line.y1));
            this._ctx.lineTo(this._screenX(line.x2, line.y2), this._screenY(line.x2, line.y2));
            this._ctx.stroke();
        }
    }

    _drawCurrentSector() {
        if ((this._automap === null) || (this._user === null)) {
            return;
        }
        const levelData = ((this._built !== null) && (typeof this._built.getMonsterLevelData === 'function'))
            ? this._built.getMonsterLevelData() : null;
        const heights = (levelData !== null) ? levelData.heights : null;
        if ((heights === null) || (heights === undefined) || (typeof heights.sectorIndexAt !== 'function')) {
            return;
        }
        const user = this._user;
        const ux = (typeof user.getCameraX === 'function') ? user.getCameraX() : user.x;
        const uz = (typeof user.getCameraZ === 'function') ? user.getCameraZ() : user.z;
        let si = null;
        try {
            si = heights.sectorIndexAt(ux, uz);
        } catch (e) {
            return;
        }
        if (si === null) {
            return;
        }
        const ctx = this._ctx;
        ctx.save();
        ctx.strokeStyle = HudMinimap.SECTOR_COLOR;
        ctx.lineWidth = (this._lineWidth * HudMinimap.SECTOR_WIDTH_FACTOR);
        ctx.beginPath();
        for (const line of this._automap.getLines()) {
            if (line.dontDraw) {
                continue;
            }
            if ((line.siFront !== si) && (line.siBack !== si)) {
                continue;
            }
            ctx.moveTo(this._screenX(line.x1, line.y1), this._screenY(line.x1, line.y1));
            ctx.lineTo(this._screenX(line.x2, line.y2), this._screenY(line.x2, line.y2));
        }
        ctx.stroke();
        ctx.restore();
    }

    _drawSectorNumbers() {
        if ((this._automap === null) || (this._built === null)) {
            return;
        }
        const levelData = (typeof this._built.getMonsterLevelData === 'function') ? this._built.getMonsterLevelData() : null;
        const sg = (levelData !== null) ? levelData.sectorGraph : null;
        if ((sg === null) || (sg === undefined) || (sg.bySector === undefined) || (sg.lines === undefined)) {
            return;
        }
        const ctx = this._ctx;
        ctx.save();
        ctx.fillStyle = HudMinimap.SECTOR_LABEL_COLOR;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.font = HudMinimap.SECTOR_LABEL_FONT + 'px monospace';
        const n = sg.bySector.length;
        for (let si = 0; si < n; si++) {
            const linesIdx = sg.bySector[si] || [];
            if (linesIdx.length === 0) continue;
            let sx = 0, sz = 0, count = 0;
            for (const li of linesIdx) {
                const ln = sg.lines[li];
                if ((ln === null) || (ln === undefined)) continue;
                sx += (ln.x1 + ln.x2) / 2;
                sz += (ln.y1 + ln.y2) / 2;
                count++;
            }
            if (count === 0) continue;
            const cx = sx / count, cy = sz / count;
            ctx.fillText(String(si), this._screenX(cx, cy), this._screenY(cx, cy));
        }
        ctx.restore();
    }

    _roleColor(role) {
        const colors = this._colors;
        if ((colors === null) || (colors[role] === undefined)) {
            return 'rgba(255, 255, 255, 0.8)';
        }

        return AbstractHud.rgba(colors[role], ((role === 'notSeen') ? HudMinimap.UNSEEN_ALPHA : 1));
    }

    _drawPickups() {
        if ((this._built === null) || (this._itemCatalog === null)) {
            return;
        }
        for (const pickup of this._built.getPickups()) {
            const id = loader.instances().idByCode(pickup.code);
            if (id === null) {
                continue;
            }
            const instance = loader.instances().get(id);
            if (instance === undefined) {
                continue;
            }
            const position = instance.getTransform().position;
            const itemCode = ((pickup.effect !== null) ? (pickup.effect.item ?? null) : null);
            const item     = ((itemCode !== null) ? this._itemCatalog.getItem(itemCode) : null);
            if ((item !== null) && (item.getType() === 'key')) {
                this._drawKey(position, itemCode);
                continue;
            }
            const size = Math.max(1.5, Math.min(this._width, this._height) * HudMinimap.ITEM_SIZE_RATIO);
            this._dot(position[0] / WadConstants.SCALE, position[2] / WadConstants.SCALE,
                size, this._pickupColor(pickup.effect));
        }
    }

    _pickupColor(effect) {
        if (effect === null) {
            return HudMinimap.ITEM_COLOR;
        }
        if (effect.weapon !== undefined) {
            return HudMinimap.WEAPON_COLOR;
        }
        if (effect.ammo !== undefined) {
            return HudMinimap.AMMO_COLOR;
        }
        if (effect.health !== undefined) {
            return HudMinimap.HEALTH_COLOR;
        }
        if (effect.armor !== undefined) {
            return HudMinimap.ARMOR_COLOR;
        }
        if (effect.mega !== undefined) {
            return HudMinimap.MEGA_COLOR;
        }
        if (effect.item !== undefined) {
            return HudMinimap.POWERUP_COLOR;
        }

        return HudMinimap.ITEM_COLOR;
    }

    _drawKey(position, itemCode) {
        const x    = this._screenX(position[0] / WadConstants.SCALE, position[2] / WadConstants.SCALE);
        const y    = this._screenY(position[0] / WadConstants.SCALE, position[2] / WadConstants.SCALE);
        const size = Math.max(4, Math.min(this._width, this._height) * HudMinimap.KEY_SIZE_RATIO);
        const color = (this._keyColors[itemCode] ?? HudMinimap.ITEM_COLOR);

        this._ctx.fillStyle   = color;
        this._ctx.strokeStyle = 'rgba(0, 0, 0, 0.85)';
        this._ctx.lineWidth   = 1;
        this._ctx.beginPath();
        this._ctx.moveTo(x, y - size);
        this._ctx.lineTo(x + size * 0.78, y);
        this._ctx.lineTo(x, y + size);
        this._ctx.lineTo(x - size * 0.78, y);
        this._ctx.closePath();
        this._ctx.fill();
        this._ctx.stroke();

        this._ctx.fillStyle    = '#000';
        this._ctx.font         = ('700 ' + Math.round(size * 1.3) + 'px system-ui, sans-serif');
        this._ctx.textAlign    = 'center';
        this._ctx.textBaseline = 'middle';
        this._ctx.fillText(itemCode.charAt(0).toUpperCase(), x, y + 0.5);
    }

    _drawDrops() {
        if (this._bodies === null) {
            return;
        }
        const size = Math.max(1.5, Math.min(this._width, this._height) * HudMinimap.ITEM_SIZE_RATIO);
        for (const view of this._bodies) {
            if (!view.isDrop()) {
                continue;
            }
            const position = view.getInstance().getTransform().position;
            this._dot(position[0] / WadConstants.SCALE, position[2] / WadConstants.SCALE,
                size, HudMinimap.DROP_COLOR);
        }
    }

    _drawMonsters() {
        const monsters = this._monsterList();
        for (const monster of monsters) {
            if ((monster.inst === null) || (monster.inst === undefined)) {
                continue;
            }
            const position = monster.inst.getTransform().position;
            const x = this._screenX(position[0] / WadConstants.SCALE, position[2] / WadConstants.SCALE);
            const y = this._screenY(position[0] / WadConstants.SCALE, position[2] / WadConstants.SCALE);
            if (monster.dead === true) {
                this._cross(x, y, Math.max(2, Math.min(this._width, this._height) * HudMinimap.CORPSE_SIZE_RATIO));
                continue;
            }
            const size = Math.max(2.5, Math.min(this._width, this._height) * HudMinimap.MONSTER_SIZE_RATIO);
            this._triangle(x, y, (monster.facing ?? 0) * DEG_TO_RAD, size, HudMinimap.MONSTER_COLOR);
        }
    }

    _monsterList() {
        if ((this._source !== null) && (typeof this._source.monsters === 'function')) {
            return (this._source.monsters() ?? []);
        }
        if ((this._bodies === null) || (this._monsterKinds.size === 0)) {
            return [];
        }
        const monsters = [];
        for (const view of this._bodies) {
            if ((view.getPlayerId() !== null) || view.isDrop()) {
                continue;
            }
            if (!this._monsterKinds.has(view.getKind())) {
                continue;
            }
            monsters.push({inst: view.getInstance(), facing: view.getFacing(), dead: false});
        }

        return monsters;
    }

    _drawPath() {
        if ((this._pathSource === null) || (typeof this._pathSource.getPathDraw !== 'function')) {
            return;
        }
        const path = this._pathSource.getPathDraw();
        if (!path.active) {
            return;
        }
        const ctx = this._ctx;
        ctx.save();
        if ((path.points) && (path.points.length > 0)) {
            ctx.strokeStyle = 'rgba(255, 240, 80, 0.95)';
            ctx.lineWidth = Math.max(2, this._lineWidth * 2.2);
            ctx.setLineDash([6, 4]);
            ctx.beginPath();
            ctx.moveTo(this._screenX(path.points[0].x, path.points[0].z), this._screenY(path.points[0].x, path.points[0].z));
            for (let i = 1; i < path.points.length; i++) {
                ctx.lineTo(this._screenX(path.points[i].x, path.points[i].z), this._screenY(path.points[i].x, path.points[i].z));
            }
            ctx.stroke();
            ctx.setLineDash([]);
            // Dots at each waypoint for clarity
            ctx.fillStyle = 'rgba(255, 240, 80, 0.95)';
            for (let i = 1; i < path.points.length; i++) {
                const px = this._screenX(path.points[i].x, path.points[i].z);
                const py = this._screenY(path.points[i].x, path.points[i].z);
                ctx.beginPath();
                ctx.arc(px, py, Math.max(2, this._lineWidth * 1.2), 0, Math.PI * 2);
                ctx.fill();
            }
        }
        const evs = path.events || path.doors || [];
        if (evs.length > 0) {
            const colors = {key:'#ffd700', door:'#00ccff', switch:'#ff6b6b', platform:'#4ecdc4', exit:'#ff00ff', target:'#ff5555', secret:'#ffa500'};
            for (const e of evs) {
                const dx = this._screenX(e.x, e.z);
                const dy = this._screenY(e.x, e.z);
                const color = colors[e.kind] || (e.kind ? '#ffffff' : 'rgba(80, 220, 255, 0.95)');
                const r = Math.max(4, this._lineWidth * 2.4);
                ctx.fillStyle = color;
                ctx.strokeStyle = 'rgba(0,0,0,0.85)';
                ctx.lineWidth = 1;
                ctx.beginPath();
                ctx.arc(dx, dy, r, 0, Math.PI * 2);
                ctx.fill();
                ctx.stroke();
                if (e.label) {
                    const fontPx = Math.max(7, Math.round(this._lineWidth * 5));
                    ctx.font = '700 ' + fontPx + 'px monospace';
                    ctx.textAlign = 'left';
                    ctx.textBaseline = 'bottom';
                    ctx.fillStyle = 'rgba(0,0,0,0.8)';
                    ctx.fillText(String(e.label), dx + r + 2, dy - r - 1 + 1);
                    ctx.fillStyle = color;
                    ctx.fillText(String(e.label), dx + r + 2, dy - r - 1);
                }
            }
        }
        this._drawDestinationMarker(path.destination ?? path.target ?? null);
        ctx.restore();
    }

    // Destination marker: red ring + white pin at the chosen target, plus a
    // small numeric readout of its Doom-unit position.
    _drawDestinationMarker(dest) {
        if ((dest === null) || (dest === undefined)) {
            return;
        }
        const ctx = this._ctx;
        const tx = this._screenX(dest[0], dest[1]);
        const ty = this._screenY(dest[0], dest[1]);
        const tr = Math.max(4, this._lineWidth * 3);
        ctx.fillStyle = 'rgba(255, 80, 80, 0.95)';
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(tx, ty, tr, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        // crosshair ticks
        ctx.beginPath();
        ctx.moveTo(tx - tr * 1.8, ty); ctx.lineTo(tx - tr * 0.6, ty);
        ctx.moveTo(tx + tr * 0.6, ty); ctx.lineTo(tx + tr * 1.8, ty);
        ctx.moveTo(tx, ty - tr * 1.8); ctx.lineTo(tx, ty - tr * 0.6);
        ctx.moveTo(tx, ty + tr * 0.6); ctx.lineTo(tx, ty + tr * 1.8);
        ctx.stroke();
        // numeric position readout
        const label = Math.round(dest[0]) + ',' + Math.round(dest[1]);
        const fontPx = Math.max(8, Math.round(this._lineWidth * 6));
        ctx.font = '700 ' + fontPx + 'px monospace';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'bottom';
        ctx.fillStyle = 'rgba(0, 0, 0, 0.85)';
        ctx.fillText(label, tx + tr + 3, ty - tr - 1 + 1);
        ctx.fillStyle = 'rgba(255, 220, 120, 0.98)';
        ctx.fillText(label, tx + tr + 2, ty - tr - 1);
    }

    _drawPlayers() {
        const ownId      = this._user.getPlayerId();
        const showOthers = ((this._rules === null) || this._rules.showsOtherPlayersOnMap());
        let together     = false;
        for (const view of (this._bodies ?? [])) {
            const id = view.getPlayerId();
            if (id === null) {
                continue;
            }
            together = true;
            if ((id !== ownId) && showOthers) {
                const position = view.getInstance().getTransform().position;
                this._drawArrow(position[0] / WadConstants.SCALE, position[2] / WadConstants.SCALE,
                    view.getFacing() * DEG_TO_RAD, this._slotColor(id), false);
            }
        }
        const color = ((together && (this._slotColors.length > 0)) ? this._slotColor(ownId) : HudMinimap._aloneColor());
        this._drawArrow(this._user.getCameraX() / WadConstants.SCALE, this._user.getCameraZ() / WadConstants.SCALE,
            WadGeometry.doomAngleYaw(this._user.yaw) * DEG_TO_RAD, color, true);
    }

    _slotColor(playerId) {
        return (this._slotColors[playerId - 1] ?? HudMinimap._aloneColor());
    }

    static _aloneColor() {
        return AbstractHud.rgba(HudMinimap.PLAYER_RGB, 1);
    }

    _dot(doomX, doomY, size, color) {
        this._ctx.fillStyle = color;
        this._ctx.beginPath();
        this._ctx.arc(this._screenX(doomX, doomY), this._screenY(doomX, doomY), size, 0, (2 * Math.PI));
        this._ctx.fill();
    }

    _triangle(x, y, angle, size, color) {
        const [dirX, dirY]   = this._screenDir(angle);
        const [sideX, sideY] = this._screenDir(angle + (Math.PI / 2));
        this._ctx.fillStyle = color;
        this._ctx.beginPath();
        this._ctx.moveTo(x + dirX * size, y + dirY * size);
        this._ctx.lineTo(x - dirX * size * 0.7 + sideX * size * 0.7, y - dirY * size * 0.7 + sideY * size * 0.7);
        this._ctx.lineTo(x - dirX * size * 0.7 - sideX * size * 0.7, y - dirY * size * 0.7 - sideY * size * 0.7);
        this._ctx.closePath();
        this._ctx.fill();
    }

    _cross(x, y, size) {
        this._ctx.strokeStyle = 'rgba(160, 160, 160, 0.65)';
        this._ctx.lineWidth   = 1;
        this._ctx.beginPath();
        this._ctx.moveTo(x - size, y - size);
        this._ctx.lineTo(x + size, y + size);
        this._ctx.moveTo(x + size, y - size);
        this._ctx.lineTo(x - size, y + size);
        this._ctx.stroke();
    }

    _drawArrow(doomX, doomY, angle, color, withLook) {
        const x    = this._screenX(doomX, doomY);
        const y    = this._screenY(doomX, doomY);
        const size = Math.max(HudMinimap.PLAYER_MIN_PX, Math.min(this._width, this._height) * HudMinimap.PLAYER_SIZE_RATIO);

        if (withLook) {
            const [dirX, dirY] = this._screenDir(angle);
            this._ctx.strokeStyle = color;
            this._ctx.lineWidth   = Math.max(1, this._lineWidth);
            this._ctx.globalAlpha = 0.55;
            this._ctx.beginPath();
            this._ctx.moveTo(x, y);
            this._ctx.lineTo(x + dirX * size * 3.2, y + dirY * size * 3.2);
            this._ctx.stroke();
            this._ctx.globalAlpha = 1;
        }

        this._ctx.fillStyle = color;
        this._ctx.beginPath();
        for (const [distance, offset] of HudMinimap.PLAYER_SHAPE) {
            const [dirX, dirY] = this._screenDir(angle + offset);
            this._ctx.lineTo(x + dirX * size * distance, y + dirY * size * distance);
        }
        this._ctx.closePath();
        this._ctx.fill();
    }

    _startPan(event) {
        if ((event.button !== undefined) && (event.button !== 0) && (event.pointerType === 'mouse')) {
            return;
        }
        if ((this._title !== null) && this._title.contains(event.target)) {
            return;
        }
        if (this._resizeGrip && this._resizeGrip.contains(event.target)) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        const rect = this._canvas.getBoundingClientRect();
        this._press = {
            pointerId: event.pointerId,
            startX:    event.clientX,
            startY:    event.clientY,
            canvasX:   event.clientX - rect.left,
            canvasY:   event.clientY - rect.top,
            moved:     false
        };
        this._pan = null;
        this._listenPointer();
    }

    _handleWheel(event) {
        event.preventDefault();
        event.stopPropagation();
        const rect = this._canvas.getBoundingClientRect();
        const x    = event.clientX - rect.left;
        const y    = event.clientY - rect.top;
        const factor = ((event.deltaY < 0) ? HudMinimap.ZOOM_STEP : (1 / HudMinimap.ZOOM_STEP));
        this._zoomAt(factor, x, y);
    }

    _screenToDoom(screenX, screenY) {
        return [
            ((screenX - this._mapX[2]) / this._mapX[0]),
            ((screenY - this._mapY[2]) / this._mapY[1])
        ];
    }

    _setSuspended(suspended) {
        if ((this._inputs !== null) && (typeof this._inputs.setGameplaySuspended === 'function')) {
            this._inputs.setGameplaySuspended(suspended);
        }
    }

    _listenPointer() {
        if (this._pointerListening) {
            return;
        }
        this._pointerListening = true;
        window.addEventListener('pointermove', this._onPointerMove);
        window.addEventListener('pointerup', this._onPointerUp);
        window.addEventListener('pointercancel', this._onPointerUp);
    }

    _handlePointerMove(event) {
        if (this._press === null) {
            return;
        }
        event.preventDefault();
        const dx = event.clientX - this._press.startX;
        const dy = event.clientY - this._press.startY;
        if (!this._press.moved && ((Math.abs(dx) > HudMinimap.DRAG_THRESHOLD_PX) || (Math.abs(dy) > HudMinimap.DRAG_THRESHOLD_PX))) {
            this._press.moved = true;
            if (this._zoom > (HudMinimap.MIN_ZOOM + 1e-6)) {
                this._pan = {
                    startX: this._press.startX,
                    startY: this._press.startY,
                    viewX:  this._viewX,
                    viewY:  this._viewY
                };
                if (this._root !== null) {
                    this._root.style.cursor = 'grabbing';
                }
            }
        }
        if (this._pan !== null) {
            const scale = this._fitScale * this._zoom;
            this._viewX = this._pan.viewX - (dx / scale);
            this._viewY = this._pan.viewY + (dy / scale);
            this._layout();
        }
    }

    _handlePointerUp(event) {
        const press = this._press;
        this._press  = null;
        this._pan    = null;
        if (this._root !== null) {
            this._root.style.cursor = 'crosshair';
        }
        this._stopPointer();
        if ((press === null) || (event === undefined) || (event.type === 'pointercancel')) {
            return;
        }
        if (press.moved || (event.button !== 0) || ((event.detail ?? 1) > 1)) {
            return;
        }
        if ((this._navigate === null) || (this._automap === null) || (this._mapX[0] === 0) || (this._mapY[1] === 0)) {
            return;
        }
        if ((press.canvasX < 0) || (press.canvasY < 0) || (press.canvasX > this._width) || (press.canvasY > this._height)) {
            return;
        }
        const [doomX, doomY] = this._screenToDoom(press.canvasX, press.canvasY);
        this._navigate(doomX, doomY);
    }

    _startPanelResize(event) {
        event.preventDefault();
        event.stopPropagation();
        const startX = event.clientX;
        const cur = parseFloat(getComputedStyle(document.documentElement).getPropertyValue(HudMinimap.PANEL_WIDTH_VAR)) || (window.innerWidth / 2) || 380;
        this._panelResize = { startX, startW: cur };
        window.addEventListener('pointermove', this._onPanelResizeMove);
        window.addEventListener('pointerup', this._onPanelResizeUp);
    }

    _handlePanelResizeMove(event) {
        if (this._panelResize === null) return;
        const dx = this._panelResize.startX - event.clientX;
        const w = Math.max(220, Math.min(720, this._panelResize.startW + dx));
        document.documentElement.style.setProperty(HudMinimap.PANEL_WIDTH_VAR, w + 'px');
        this._width = 0;
    }

    _handlePanelResizeUp() {
        this._panelResize = null;
        window.removeEventListener('pointermove', this._onPanelResizeMove);
        window.removeEventListener('pointerup', this._onPanelResizeUp);
    }

    _stopPointer() {
        this._pointerListening = false;
        window.removeEventListener('pointermove', this._onPointerMove);
        window.removeEventListener('pointerup', this._onPointerUp);
        window.removeEventListener('pointercancel', this._onPointerUp);
    }
}

HudMinimap.PANEL_WIDTH_VAR         = '--hud-side-panel-width';
HudMinimap.PANEL_WIDTH_CSS         = '50vw';
HudMinimap.BACKGROUND_ALPHA        = 0.92;
HudMinimap.TITLE_HEIGHT            = 18;
HudMinimap.MIN_ZOOM                = 1;
HudMinimap.MAX_ZOOM                = 8;
HudMinimap.ZOOM_STEP               = 1.25;
HudMinimap.DRAG_THRESHOLD_PX       = 5;
HudMinimap.PADDING_RATIO           = 0.035;
HudMinimap.LINE_WIDTH_RATIO        = 0.003;
HudMinimap.LOCKED_WIDTH_FACTOR     = 2;
HudMinimap.SECTOR_COLOR            = 'rgba(120, 220, 255, 0.95)';
HudMinimap.SECTOR_WIDTH_FACTOR     = 2.5;
HudMinimap.SECTOR_LABEL_COLOR      = 'rgba(255, 240, 120, 0.95)';
HudMinimap.SECTOR_LABEL_FONT       = 9;
HudMinimap.UNSEEN_ALPHA            = 0.45;
HudMinimap.PLAYER_MIN_PX           = 6;
HudMinimap.PLAYER_SIZE_RATIO       = 0.026;
HudMinimap.MONSTER_SIZE_RATIO      = 0.013;
HudMinimap.MONSTER_COLOR           = 'rgba(255, 64, 48, 1)';
HudMinimap.CORPSE_SIZE_RATIO       = 0.008;
HudMinimap.ITEM_SIZE_RATIO         = 0.008;
HudMinimap.KEY_SIZE_RATIO          = 0.017;
HudMinimap.ITEM_COLOR              = 'rgba(235, 235, 235, 1)';
HudMinimap.WEAPON_COLOR            = 'rgba(255, 157, 46, 1)';
HudMinimap.AMMO_COLOR              = 'rgba(255, 225, 77, 1)';
HudMinimap.HEALTH_COLOR            = 'rgba(84, 224, 108, 1)';
HudMinimap.ARMOR_COLOR             = 'rgba(90, 169, 255, 1)';
HudMinimap.MEGA_COLOR              = 'rgba(199, 125, 255, 1)';
HudMinimap.POWERUP_COLOR           = 'rgba(255, 110, 199, 1)';
HudMinimap.DROP_COLOR              = 'rgba(255, 184, 77, 1)';
HudMinimap.PLAYER_RGB              = [0x74, 0xfc, 0x6c];
HudMinimap.PLAYER_SHAPE = [
    [1, 0],
    [0.8, (140 * Math.PI / 180)],
    [0.8, (-140 * Math.PI / 180)]
];
HudMinimap.STROKE_ROLES = ['notSeen', 'floorStep', 'ceilStep', 'wall'];
