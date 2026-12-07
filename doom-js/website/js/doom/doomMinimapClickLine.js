/**
 * Minimap click-to-navigate autopilot with 2D spatial A* pathfinding,
 * obstacle avoidance (walls, ML_BLOCKING lines, barrels, solid decorations,
 * live enemies, enemy projectiles), door/switch/walk-trigger handling, and
 * un-enabled platform detection and activation.
 *
 * Internal navigation coordinates are world units (metres; 64 Doom units = 1 m).
 * Public click() / getTargetDoom() / getPathDraw() coordinates are Doom map units.
 */
class DoomMinimapClickLine {
    constructor(getSimulation, getLevelData, getNavData = null) {
        this._getSimulation = getSimulation;
        this._getLevelData  = (getLevelData !== null && getLevelData !== undefined) ? getLevelData : (() => null);
        this._getNavData    = (getNavData !== null && getNavData !== undefined) ? getNavData : (() => null);

        this._targetDoom    = null;
        this._targetWorld   = null;
        this._targetSi      = null;
        this._startSi       = null;
        this._sectorPath    = [];
        this._reachable     = false;
        this._walking       = false;
        this._waypoints     = [];
        this._waypointIndex = 0;

        this._repathMs      = 0;
        this._repathIntervalMs = 800;
        this._actionTimerMs = 0;
        this._actionDown    = false;
        this._waitMs        = 0;
        this._stuckMs       = 0;
        this._lastPos       = null;
        this._dodgeDir      = null;
        this._lastPlanSig   = null;
        this._pathDrawCache = null;
        this._pathDrawCacheKey = '';
        this._killEnemies   = false;

        // Kill-seek (auto path-to-kill): nearest living enemy chosen while kill mode is on.
        this._seekingKill   = false;
        this._killTargetWorld = null;
        this._killTargetInst  = null;
        this._exitEnabled    = false;
        this._exitTargetWorld = null;
        this._godModeEnabled  = true;   // on by default
        this._allWeaponsEnabled = true;  // give all weapons + infinite ammo; preselect BFG
        this._smoothPathing   = true;   // background pathing: no periodic recalc => no hiccups
        this._chain          = null;   // full trigger chain for staged path
        this._chainIndex     = 0;      // next chain stage to execute
        this._taskPlan       = [];     // decomposed task list for UI/log
        this._taskIndex      = 0;

        this._cachedLevel   = null;
        this._grid          = null;
        this._triggers      = null;
        this._doorsBySector = null;
        this._linesBySector = null;
        this._stairChains   = null;
        this._doorStuckMs   = 0;   // timer at a door/switch/platform that won't budge
        this._lookLocked    = false;  // aim look must not be overwritten by steering this frame
    }

    // --- Public API --------------------------------------------------------

    click(doomX, doomY) {
        this._targetDoom    = [doomX, doomY];
        this._repathMs      = 0;
        this._actionTimerMs = 0;
        this._actionDown    = false;
        this._waitMs        = 0;
        this._stuckMs       = 0;
        this._lastPos       = null;
        this._dodgeDir      = null;
        this._recompute(true);
        this._walking = (this._reachable && this._waypoints.length > 0);
        this._pathDrawCache = null; this._pathDrawCacheKey = '';
    }

    clear() {
        this._targetDoom    = null;
        this._targetWorld   = null;
        this._targetSi      = null;
        this._startSi       = null;
        this._sectorPath    = [];
        this._reachable     = false;
        this._walking       = false;
        this._waypoints     = [];
        this._waypointIndex = 0;
        this._repathMs      = 0;
        this._killEnemies   = false;
        this._seekingKill   = false;
        this._killTargetWorld = null;
        this._killTargetInst  = null;
        this._exitTargetWorld = null;
        this._chain          = null;
        this._chainIndex     = 0;
        this._taskPlan       = [];
        this._taskIndex      = 0;
        this._actionTimerMs = 0;
        this._actionDown    = false;
        this._waitMs        = 0;
        this._stuckMs       = 0;
        this._lastPos       = null;
        this._dodgeDir      = null;
    }

    stop() {
        this._walking = false;
        this._dodgeDir = null;
    }

    isActive() {
        return this._targetDoom !== null;
    }

    isWalking() {
        return this._walking;
    }

    isReachable() {
        return this._reachable;
    }

    getTargetDoom() {
        return this._targetDoom;
    }

    getStartSector() {
        return this._startSi;
    }

    getTargetSector() {
        return this._targetSi;
    }

    getSectorPath() {
        return this._sectorPath;
    }

    getWaypoints() {
        return this._waypoints;
    }

    getStatus() {
        if ((this._targetDoom === null) &&
            (this._killTargetWorld === null || this._killTargetWorld === undefined) &&
            (this._exitTargetWorld === null || this._exitTargetWorld === undefined)) return 'idle';
        if (!this._reachable) return 'unreachable';
        return (this._walking ? 'walking' : 'click line');
    }

    getPathDraw() {
        if ((this._targetDoom === null) &&
            (this._killTargetWorld === null || this._killTargetWorld === undefined) &&
            (this._exitTargetWorld === null || this._exitTargetWorld === undefined)) {
            return {active: false, points: [], target: null, destination: null, doors: [], events: [], tasks: []};
        }
        const SCALE = WadConstants.SCALE;
        const ctx = this._ctx();
        const {sim, user, collision, heights, levelData} = ctx;
        const cacheKey = [
            this._waypointIndex, this._waypoints.length, this._chain ? this._chain.length : 0, this._chainIndex,
            this._reachable ? 1 : 0, this._exitEnabled ? 1 : 0, this._stageHasMore ? 1 : 0,
            this._targetDoom ? this._targetDoom[0] : 0, this._targetDoom ? this._targetDoom[1] : 0,
            this._exitTargetWorld ? Math.round((this._exitTargetWorld.x||0)*10) : 0,
            this._exitTargetWorld ? Math.round((this._exitTargetWorld.z||0)*10) : 0
        ].join('|');
        if (this._pathDrawCache && this._pathDrawCacheKey === cacheKey) {
            // keep first point fresh (player position) without rebuilding
            if (this._pathDrawCache.points && this._pathDrawCache.points.length > 0 && user) {
                this._pathDrawCache.points[0] = {x: user.x / SCALE, z: user.z / SCALE};
            }
            return this._pathDrawCache;
        }
        const points = [];
        const events = [];
        const tasks = Array.isArray(this._taskPlan) ? this._taskPlan.slice() : [];
        if ((user !== null) && (user !== undefined)) {
            points.push({x: user.x / SCALE, z: user.z / SCALE});
        }

        const pushWp = (wp) => {
            if (!wp) return;
            points.push({x: wp.x / SCALE, z: wp.z / SCALE});
            const kind = wp.walkTrig ? (wp.walkTrig.isExit ? 'exit' : 'platform')
                : (wp.switchTrig ? (wp.switchTrig.isExit ? 'exit' : 'switch')
                : ((wp.doorSi !== null && wp.doorSi !== undefined) ? 'door' : null));
            if (kind) events.push({x: wp.x / SCALE, z: wp.z / SCALE, kind});
        };

        // Current stage remaining waypoints.
        for (let i = this._waypointIndex; i < this._waypoints.length; i++) {
            pushWp(this._waypoints[i]);
        }

        // Future stages: show full route as milestones (cheap; no A* per frame).
        if (this._chain && this._chain.length > 0) {
            for (let s = this._chainIndex; s < this._chain.length; s++) {
                const entry = this._chain[s];
                if (!entry) continue;
                if (entry.wps && entry.wps.length > 0) {
                    for (const w of entry.wps) pushWp(w);
                } else if (entry.chain && entry.chain.length > 0) {
                    for (const trig of entry.chain) {
                        if (!trig || trig.midX === undefined) continue;
                        points.push({x: trig.midX / SCALE, z: trig.midZ / SCALE});
                        events.push({x: trig.midX / SCALE, z: trig.midZ / SCALE, kind: this._triggerKind(trig), label: this._triggerKind(trig)});
                    }
                } else if (entry.midX !== undefined) {
                    points.push({x: entry.midX / SCALE, z: entry.midZ / SCALE});
                    events.push({x: entry.midX / SCALE, z: entry.midZ / SCALE, kind: this._triggerKind(entry), label: this._triggerKind(entry)});
                }
            }
        }

        // Keycard pickup markers only when key-seek is relevant (avoid extra scans).

        const destination = this.getDestinationDoom();
        const hasFutureChain = this._chain && this._chain.length > this._chainIndex;
        if (!hasFutureChain && this._reachable && (this._waypoints.length > 0 || points.length === 0) && (destination !== null) &&
            (points.length === 0 ||
             Math.hypot(points[points.length - 1].x - destination[0],
                         points[points.length - 1].z - destination[1]) > 1e-3)) {
            points.push({x: destination[0], z: destination[1]});
        }
        if (destination && this._exitEnabled && this._exitTargetWorld && this._exitTargetWorld.trig) {
            events.push({x: destination[0], z: destination[1], kind: 'exit', label: 'exit'});
        } else if (destination && this._reachable) {
            events.push({x: destination[0], z: destination[1], kind: 'target', label: 'target'});
        }
        const out = {active: true, points, target: this._targetDoom, destination, doors: events, events, tasks};
        this._pathDrawCache = out;
        this._pathDrawCacheKey = cacheKey;
        return out;
    }

    // Destination in Doom map units: the resolved target (where the planner
    // actually routes to, after snapping) when known, else the raw clicked point.
    getDestinationDoom() {
        const SCALE = WadConstants.SCALE;
        if (this._targetWorld !== null) {
            return [this._targetWorld.x / SCALE, this._targetWorld.z / SCALE];
        }
        return this._targetDoom;
    }

    // --- Per-frame execution -----------------------------------------------

    apply(dt, baseCommand) {
        const killActive  = (this._killEnemies === true);
        const haveClicked = (this._targetDoom !== null);
        // Exit mode is itself a goal: it must run without a prior map click.
        if (!haveClicked && !killActive && !this._exitEnabled) return null;
        if (this._hasManualInput(baseCommand)) {
            this._walking = false;
            this._dodgeDir = null;
            return baseCommand;
        }
        const ctx = this._ctx();
        const {sim, user, collision, levelData} = ctx;
        if ((user === null) || (user === undefined) || (user.isDead && user.isDead())) {
            this._walking = false;
            return null;
        }
        if (this._godModeEnabled && typeof user.setGodMode === 'function') {
            user.setGodMode(true);
        }
        if (this._allWeaponsEnabled) this._maintainAllWeapons();
        if ((collision === null) || (levelData === null) || (levelData.heights === null)) {
            return null;
        }
        this._ensureLevelCaches(levelData, ctx.navData);

        const heights = levelData.heights;
        const playerR = this._playerRadius(user);
        const playerH = this._playerHeight(user);
        const stepH   = this._stepHeight(user);

        // Kill-seek (auto path-to-kill): pick nearest living enemy, re-path to it,
        // re-path as it moves, restore original clicked goal once no enemy remains.
        // Does NOT mutate _targetDoom. Original clicked goal preserved.
        let seekingKill = false;
        if (killActive) {
            seekingKill = this._updateKillSeek(sim, user, collision, heights, levelData, playerR, playerH, stepH);
        }
        // Exit mode (after kill): route to the exit lever and press it. Kill takes precedence.
        let seekingExit = false;
        if (this._exitEnabled && !seekingKill && (this._killTargetWorld === null)) {
            seekingExit = this._updateExitSeek(sim, user, collision, heights, levelData, ctx.navData, playerR, playerH, stepH);
        }
        const haveGoal = haveClicked || seekingKill || (this._killTargetWorld !== null) || seekingExit || (this._exitTargetWorld !== null);
        this._debugPostState();
        if (!haveGoal) return null;
        // Exit checkbox alone should also drive movement (user asked).
        if (!this._walking && this._exitEnabled && (this._exitTargetWorld !== null) && this._reachable && (this._waypoints.length > 0)) {
            this._walking = true;
        }
        if (!this._walking) return null;

        // Track stuck timer when expecting to move.
        const movedNow = (this._lastPos !== null)
            ? Math.hypot(user.x - this._lastPos[0], user.z - this._lastPos[1])
            : 1;
        this._lastPos = [user.x, user.z];

        // Reactive projectile dodge check (evaluated every frame; off with fist).
        const dodge = this._computeProjectileDodge(user, collision, sim, heights, playerR, playerH, stepH);
        this._dodgeDir = dodge;

        // Periodic / event-driven replanning.
        this._repathMs += dt;
        const curWp = this._waypoints[this._waypointIndex];
        const holdingForMover = (curWp !== undefined) && (
            ((curWp.doorSi !== null && curWp.doorSi !== undefined) && this._waypointReached(curWp, user)) ||
            (curWp.switchTrig && this._waypointReached(curWp, user)) ||
            this._isWaitingForPlatform(curWp, user, heights, levelData, stepH)
        );
        if (!holdingForMover) {
            this._doorStuckMs = 0;
            if (movedNow < 0.005 * (dt / 16.67)) {
                this._stuckMs += dt;
            } else {
                this._stuckMs = Math.max(0, this._stuckMs - dt * 2);
            }
            // Smooth/background pathing: when interval is 0 (default), never recalc on a
            // timer, so pathing never freezes/hitches the frame. Recalc only happens on
            // explicit events (click, stage completion, stuck recovery).
            const autoRecalc = (this._repathIntervalMs > 0);
            const baseRepath = (autoRecalc ? this._repathIntervalMs : DoomMinimapClickLine.REPATH_MS);
            const repathMs = (this._exitEnabled && (!this._reachable || this._waypoints.length === 0))
                ? Math.max(baseRepath, 3000)
                : baseRepath;
            const needRepath = (autoRecalc && this._repathMs >= repathMs) ||
                (this._stuckMs >= DoomMinimapClickLine.STUCK_REPATH_MS);
            if (needRepath) {
                this._repathMs = 0;
                this._recompute(true, true);
                if (!this._reachable || (this._waypoints.length === 0)) {
                    // While kill-seeking, keep trying (enemy moved / transiently blocked);
                    // only stop for a genuinely dead goal in normal click mode.
                    if (!seekingKill && !this._seekingKill) {
                        this._walking = false;
                        return null;
                    }
                }
            }
        } else {
            this._stuckMs = 0;
            // Door / switch / platform waypoint reached but nothing happens:
            // the mover won't open / the switch won't fire / the lift won't rise.
            // After a threshold, abandon the staged chain and replan the whole
            // path from here to the exit (doors/keys/platforms may now be in a
            // different state).
            this._doorStuckMs += dt;
            if (this._doorStuckMs >= DoomMinimapClickLine.STUCK_ABORT_MS) {
                this._doorStuckMs = 0;
                this._chain = null; this._chainIndex = 0; this._stageHasMore = false;
                this._taskPlan = []; this._taskIndex = 0;
                this._repathMs = 0;
                this._recompute(true);
                if (!this._reachable || this._waypoints.length === 0) {
                    this._walking = false;
                    return null;
                }
            }
        }

        if (this._stuckMs >= DoomMinimapClickLine.STUCK_ABORT_MS) {
            if (seekingKill || this._seekingKill) {
                this._stuckMs = 0;
                this._repathMs = 0;
                this._recompute(true, true);
            } else {
                // Re-plan once instead of hard-stopping; avoids getting stuck forever.
                this._stuckMs = 0;
                this._repathMs = 0;
                this._recompute(true, true);
                if (!this._reachable || this._waypoints.length === 0) {
                    this._walking = false;
                    return null;
                }
            }
        }

        // Advance already-reached normal waypoints.
        let wp = this._waypoints[this._waypointIndex];
        while ((wp !== undefined) && this._shouldAdvanceWaypoint(wp, user, heights, levelData)) {
            this._waitMs = 0;
            this._actionDown = false;
            this._waypointIndex++;
            wp = this._waypoints[this._waypointIndex];
        }
        if (wp === undefined) {
            if (this._stageHasMore) {
                // Milestone reached (key picked up, door opened, platform raised,
                // etc.): replan the whole path from here to the exit. Doors now
                // open / key now held may make the goal directly reachable.
                this._chain = null; this._chainIndex = 0; this._stageHasMore = false;
                this._repathMs = 0;
                this._recompute(true);
                wp = this._waypoints[this._waypointIndex];
                if (!this._reachable || (wp === undefined)) {
                    this._walking = false;
                    return null;
                }
            } else {
                // Reached end of current path. While kill-seeking, re-path to the
                // (moving) enemy instead of stopping; else finish.
                if ((seekingKill || this._seekingKill) && (this._killTargetWorld !== null)) {
                    this._repathMs = 0;
                    this._recompute();
                    wp = this._waypoints[this._waypointIndex];
                    if (wp === undefined) {
                        // No path right now, but target may still be shootable; emit a no-op steer.
                        const cmd = new UserCommand();
                        this._killFire(cmd, user, sim, collision, heights, playerR, playerH, stepH, dt);
                        return cmd;
                    }
                } else {
                    this._walking = false;
                    return null;
                }
            }
        }

        this._lookLocked = false;
        const cmd = new UserCommand();

        // 1. Switch activation waypoint.
        if (wp.switchTrig && (this._waypointReached(wp, user) || this._nearSwitch(wp, user))) {
            return this._handleSwitchStep(cmd, wp, user, dt, levelData);
        }
        // 1b. If standing on an openable door sector, press USE to open it.
        if (this._tryOpenDoorAtPlayer(cmd, user, heights, levelData, dt)) {
            return cmd;
        }
        // 1c. If facing a closed door line ahead, press USE (helps on way back).
        if (this._tryOpenDoorAhead(cmd, user, heights, levelData, collision, dt)) {
            return cmd;
        }

        // 2. Door opening waypoint.
        if ((wp.doorSi !== null && wp.doorSi !== undefined) && !this._doorClear(wp.doorSi, heights, playerH)) {
            if (this._waypointReached(wp, user)) {
                return this._handleDoorStep(cmd, wp, user, dt, heights, playerH);
            }
        }

        // 3. Platform waiting / riding check.
        const waitPlatform = this._handlePlatformWait(cmd, wp, user, dt, heights, levelData, stepH);
        if (waitPlatform !== null) {
            return waitPlatform;
        }

        // 4. Steer toward waypoint (with projectile dodge overlay if threatened).
        this._steerToWaypoint(cmd, wp, user, dt, dodge);

        // 4b. Auto-defend: when navigation grinds to a halt (typically a monster
        // pack blocking a corridor), shoot the nearest clear-shot enemy so the
        // path clears instead of the bot shoving against bodies forever.
        if (!(killActive || this._killEnemies) && (this._stuckMs > 150)) {
            const threat = this._findKillTarget(user, sim, collision, heights, playerR, playerH, stepH);
            if (threat !== null) {
                const td = Math.hypot(threat.x - user.x, threat.z - user.z);
                if (td < 4.0) {
                    this._aimAt(cmd, user, threat, dt);
                    cmd.press(DoomSimulation.BUTTON_FIRE);
                }
            }
        }

        // 5. Kill-enemies mode: aim + fire at a clear-shot living enemy; keep moving + dodging.
        if (killActive || this._killEnemies) {
            this._killFire(cmd, user, sim, collision, heights, playerR, playerH, stepH, dt);
        }
        return cmd;
    }

    // Aim + press FIRE at the nearest living enemy with a clear line of sight.
    // Only _aimAt + press(FIRE) when _hasLineOfSight; 3D pitch-delta aim. No-op otherwise.
    _killFire(cmd, user, sim, collision, heights, playerR, playerH, stepH, dt) {
        const enemy = this._findKillTarget(user, sim, collision, heights, playerR, playerH, stepH);
        if (enemy !== null) {
            this._aimAt(cmd, user, enemy, dt);
            cmd.press(DoomSimulation.BUTTON_FIRE);
        }
        return cmd;
    }

    _shouldAdvanceWaypoint(wp, user, heights, levelData) {
        if (!this._waypointReached(wp, user)) return false;
        const playerH = this._playerHeight(user);
        if ((wp.doorSi !== null && wp.doorSi !== undefined) && !this._doorClear(wp.doorSi, heights, playerH)) {
            return false;
        }
        if (wp.switchTrig && !this._isTriggerActivated(wp.switchTrig, levelData)) {
            return false;
        }
        if (wp.waitPlatformSi !== null && wp.waitPlatformSi !== undefined) {
            const pfY = heights.floorOf(wp.waitPlatformSi) * WadConstants.SCALE;
            if ((pfY - user.y) > this._stepHeight(user)) return false;
        }
        return true;
    }

    _handleDoorStep(cmd, wp, user, dt, heights, playerH) {
        this._waitMs += dt;
        if (this._doorClear(wp.doorSi, heights, playerH)) {
            this._waitMs = 0;
            this._actionDown = false;
            this._waypointIndex++;
            return cmd;
        }
        if (wp.doorTrigger === 'proximity') {
            // Walk-open door: keep moving gently toward/across the door.
            this._turnToward(cmd, user, wp.lookX ?? wp.x, wp.lookZ ?? wp.z, dt);
            cmd.setMove(0, 0.7);
            return cmd;
        }
        // Manual door: face door line and pulse ACTION on front side.
        const lx = wp.lookX ?? wp.x;
        const lz = wp.lookZ ?? wp.z;
        const deltaYaw = this._turnToward(cmd, user, lx, lz, dt);
        const distToWp = Math.hypot(wp.x - user.x, wp.z - user.z);
        if (distToWp > 0.2 && Math.abs(deltaYaw) < 45) {
            cmd.setMove(0, 0.45);
        }
        if (Math.abs(deltaYaw) < 35) {
            this._pulseAction(cmd, dt);
        }
        if (this._waitMs > 4500) {
            this._waitMs = 0;
            this._recompute();
        }
        return cmd;
    }

    _tryOpenDoorAhead(cmd, user, heights, levelData, collision, dt) {
        try {
            const yaw = (user.yaw ?? 0) * Math.PI / 180;
            const fx = Math.sin(yaw), fz = Math.cos(yaw);
            const px = user.x, pz = user.z;
            const maxD = 0.9;
            let best = null;
            for (const [siStr, faces] of Object.entries(this._doorsBySector || {})) {
                const si = Number(siStr);
                if (!Number.isFinite(si)) continue;
                if (this._doorClear(si, heights, this._playerHeight(user))) continue;
                if (!this._isOpenableDoor(si, user, levelData)) continue;
                for (const f of (faces || [])) {
                    const ln = f && f.ln; if (!ln) continue;
                    const x1 = ln.x1 * WadConstants.SCALE, z1 = ln.y1 * WadConstants.SCALE;
                    const x2 = ln.x2 * WadConstants.SCALE, z2 = ln.y2 * WadConstants.SCALE;
                    const mx = (x1+x2)/2, mz = (z1+z2)/2;
                    const dx = mx - px, dz = mz - pz;
                    const dist = Math.hypot(dx,dz);
                    if (dist > maxD || dist < 1e-4) continue;
                    const dot = (dx/dist)*fx + (dz/dist)*fz;
                    if (dot < 0.55) continue;
                    // ensure roughly facing this line
                    if (!best || dist < best.dist) best = {x:mx,z:mz,dist,dot,si};
                }
            }
            if (!best) return false;
            this._turnToward(cmd, user, best.x, best.z, dt);
            this._pulseAction(cmd, dt);
            return true;
        } catch (e) { return false; }
    }

    _tryOpenDoorAtPlayer(cmd, user, heights, levelData, dt) {
        try {
            const si = heights.sectorIndexAt(user.x, user.z);
            if (si === null) return false;
            const moverCodes = levelData.moverCodes || {};
            if (!(moverCodes[si] && moverCodes[si].door)) return false;
            if (this._doorClear(si, heights, this._playerHeight(user))) return false;
            if (!this._isOpenableDoor(si, user, levelData)) return false;
            // Face nearest door line and press action.
            const faces = (this._doorsBySector && this._doorsBySector[si]) ? this._doorsBySector[si] : [];
            let best = null, bestD = Infinity;
            for (const f of faces) {
                if (!f || !f.ln) continue;
                const mx = ((f.ln.x1 + f.ln.x2) * 0.5) * WadConstants.SCALE;
                const mz = ((f.ln.y1 + f.ln.y2) * 0.5) * WadConstants.SCALE;
                const d = Math.hypot(mx - user.x, mz - user.z);
                if (d < bestD) { bestD = d; best = {x: mx, z: mz}; }
            }
            if (best) this._turnToward(cmd, user, best.x, best.z, dt);
            this._pulseAction(cmd, dt);
            return true;
        } catch (e) {
            return false;
        }
    }

    _handleSwitchStep(cmd, wp, user, dt, levelData) {
        this._waitMs += dt;
        if (this._isTriggerActivated(wp.switchTrig, levelData)) {
            // Wait briefly if a target mover is still starting / lowering.
            const targetsReady = this._areTriggerTargetsReady(wp.switchTrig, levelData, user);
            if (targetsReady || (this._waitMs > 2800)) {
                this._waitMs = 0;
                this._actionDown = false;
                this._recompute();
                return cmd;
            }
            return cmd;
        }
        const lx = wp.lookX ?? wp.x;
        const lz = wp.lookZ ?? wp.z;
        const deltaYaw = this._turnToward(cmd, user, lx, lz, dt);
        if (Math.abs(deltaYaw) < 12) {
            this._pulseAction(cmd, dt);
        }
        if (this._waitMs > 3000) {
            this._waitMs = 0;
            this._recompute();
        }
        return cmd;
    }

    _handlePlatformWait(cmd, wp, user, dt, heights, levelData, stepH) {
        const moverCodes = levelData.moverCodes || {};
        // A) About to step onto a higher platform sector: wait if it's actively lowering, else replan.
        const nextSi = heights.sectorIndexAt(wp.x, wp.z);
        if ((nextSi !== null) && moverCodes[nextSi] && moverCodes[nextSi].floor) {
            const nextFloorY = heights.floorOf(nextSi) * WadConstants.SCALE;
            if ((nextFloorY - user.y) > (stepH + 0.01)) {
                const inst = this._getInstance(moverCodes[nextSi].floor);
                if (inst && inst._animPlaying) {
                    this._waitMs += dt;
                    this._turnToward(cmd, user, wp.x, wp.z, dt);
                    if (this._waitMs > 4000) {
                        this._waitMs = 0;
                        this._recompute();
                    }
                    return cmd;
                }
                // Platform stopped high / never lowered: re-plan to trigger or abort.
                this._recompute();
                return cmd;
            }
        }
        // B) Currently standing ON a mover platform, waiting for it to carry us up to wp's height.
        const curSi = heights.sectorIndexAt(user.x, user.z);
        if ((curSi !== null) && (curSi !== nextSi) && moverCodes[curSi] && moverCodes[curSi].floor) {
            const wpFloorY = this._floorYAt(wp.x, wp.z, heights, user.y);
            if ((wpFloorY !== -Infinity) && ((wpFloorY - user.y) > (stepH + 0.01))) {
                const inst = this._getInstance(moverCodes[curSi].floor);
                if (inst && (inst._animPlaying || !inst._animDone)) {
                    this._waitMs += dt;
                    this._turnToward(cmd, user, wp.x, wp.z, dt);
                    if (this._waitMs <= 5000) {
                        return cmd;
                    }
                }
            }
        }
        return null;
    }

    _isWaitingForPlatform(wp, user, heights, levelData, stepH) {
        const moverCodes = levelData.moverCodes || {};
        const curSi = heights.sectorIndexAt(user.x, user.z);
        const nextSi = heights.sectorIndexAt(wp.x, wp.z);
        if ((nextSi !== null) && moverCodes[nextSi]?.floor) {
            const nextFloorY = heights.floorOf(nextSi) * WadConstants.SCALE;
            if ((nextFloorY - user.y) > (stepH + 0.01)) return true;
        }
        if ((curSi !== null) && (curSi !== nextSi) && moverCodes[curSi]?.floor) {
            const wpFloorY = this._floorYAt(wp.x, wp.z, heights, user.y);
            if ((wpFloorY !== -Infinity) && ((wpFloorY - user.y) > (stepH + 0.01))) return true;
        }
        return false;
    }

    _steerToWaypoint(cmd, wp, user, dt, dodge) {
        const dx = wp.x - user.x;
        const dz = wp.z - user.z;
        const dist = Math.hypot(dx, dz);
        let deltaYaw = 0;
        if (this._lookLocked) {
            // Keep the aim look; only track the yaw delta for dodge alignment.
            const ty = Math.atan2(dx, dz) * (180 / Math.PI);
            deltaYaw = DoomMinimapClickLine._normAngle(ty - user.yaw);
        } else {
            deltaYaw = this._turnToward(cmd, user, wp.x, wp.z, dt);
        }

        if (dodge !== null) {
            // Convert world dodge vector (plus small forward bias if aligned) into local moveX/moveY.
            const s = Math.sin(user.yaw * DEG_TO_RAD);
            const c = Math.cos(user.yaw * DEG_TO_RAD);
            let wx = dodge.x;
            let wz = dodge.z;
            if (dist > 0.25) {
                const ux = dx / dist;
                const uz = dz / dist;
                wx = wx * 0.85 + ux * 0.25;
                wz = wz * 0.85 + uz * 0.25;
                const len = Math.hypot(wx, wz) || 1;
                wx /= len;
                wz /= len;
            }
            const moveY = Math.max(-1, Math.min(1, wx * s + wz * c));
            const moveX = Math.max(-1, Math.min(1, wx * c - wz * s));
            cmd.setMove(moveX, moveY);
            cmd.press(UserCommand.RUN);
            return cmd;
        }

        if (Math.abs(deltaYaw) < 22) {
            cmd.setMove(0, 1);
            cmd.press(UserCommand.RUN);
        } else if (Math.abs(deltaYaw) < 75) {
            cmd.setMove(0, 0.55);
            cmd.press(UserCommand.RUN);
        } else {
            // Sharp turn: sidestep slightly toward target if facing almost sideways, else turn in place.
            cmd.setMove(0, 0);
        }
        return cmd;
    }

    setKillEnemies(on) {
        this._killEnemies = (on === true);
        if (!this._killEnemies) {
            this._seekingKill = false;
            this._killTargetWorld = null;
            this._killTargetInst = null;
            // Return to the original clicked goal if kill mode is switched off mid-chase.
            if (this._targetDoom !== null && this._walking) {
                this._repathMs = 0;
                this._recompute(true);
            }
        }
        return this;
    }

    isKillEnemies() {
        return this._killEnemies;
    }

    setGodMode(on) {
        this._godModeEnabled = (on === true);
        return this;
    }

    isGodMode() {
        return this._godModeEnabled;
    }

    setAllWeapons(on) {
        this._allWeaponsEnabled = (on === true);
        if (this._allWeaponsEnabled) this._applyAllWeapons();
        return this;
    }

    isAllWeapons() {
        return this._allWeaponsEnabled;
    }

    _applyAllWeapons() {
        try {
            const ctx = this._ctx();
            const sim = ctx ? ctx.sim : null;
            const user = ctx ? ctx.user : null;
            if (!sim || !user) return;
            const rules = sim._itemRules ?? null;
            const catalog = sim._itemCatalog ?? null;
            if (rules && typeof rules.applyCheatFullKit === 'function') {
                rules.applyCheatFullKit(user);
            } else if (catalog) {
                for (const code of (catalog.getWeaponCodes ? catalog.getWeaponCodes() : [])) {
                    if (!catalog.isWeaponAvailable || catalog.isWeaponAvailable(code)) user.giveWeapon(code);
                }
                for (const code of (catalog.getAmmoCodes ? catalog.getAmmoCodes() : [])) {
                    const max = (typeof user.getAmmoMax === 'function') ? user.getAmmoMax(code) : 999;
                    if (typeof user.giveAmmo === 'function') user.giveAmmo(code, max);
                }
            }
            // Preselect BFG (or strongest available).
            let bfg = null;
            const codes = (catalog && catalog.getWeaponCodes) ? catalog.getWeaponCodes() : (user.getOwnedWeaponCodes ? user.getOwnedWeaponCodes() : []);
            for (const code of codes) {
                if (typeof code === 'string' && code.toLowerCase().includes('bfg')) { bfg = code; break; }
            }
            if (!bfg && codes.length > 0) bfg = codes[codes.length - 1];
            if (bfg && typeof user.setActiveWeapon === 'function') user.setActiveWeapon(bfg);
        } catch (e) {}
    }

    _maintainAllWeapons() {
        if (!this._allWeaponsEnabled) return;
        try {
            const ctx = this._ctx();
            const sim = ctx ? ctx.sim : null;
            const user = ctx ? ctx.user : null;
            if (!sim || !user) return;
            const catalog = sim._itemCatalog ?? null;
            if (!catalog) { this._applyAllWeapons(); return; }
            // Infinite ammo: keep topped up.
            for (const code of (catalog.getAmmoCodes ? catalog.getAmmoCodes() : [])) {
                const max = (typeof user.getAmmoMax === 'function') ? user.getAmmoMax(code) : 0;
                const cur = (typeof user.getAmmo === 'function') ? user.getAmmo(code) : max;
                if (max > 0 && cur < max && typeof user.giveAmmo === 'function') user.giveAmmo(code, max - cur);
            }
            // Ensure weapons stay owned.
            for (const code of (catalog.getWeaponCodes ? catalog.getWeaponCodes() : [])) {
                if (catalog.isWeaponAvailable && !catalog.isWeaponAvailable(code)) continue;
                if (typeof user.hasWeapon === 'function' && !user.hasWeapon(code) && typeof user.giveWeapon === 'function') user.giveWeapon(code);
            }
        } catch (e) {}
    }

    setRepathMs(ms) {
        const v = Number(ms);
        if (Number.isFinite(v)) this._repathIntervalMs = Math.max(0, Math.min(5000, Math.round(v)));
    }

    setSmoothPathing(on) {
        this._smoothPathing = (on === true);
    }

    isSmoothPathing() {
        return this._smoothPathing;
    }

    setExitEnabled(on) {
        this._exitEnabled = (on === true);
        if (!this._exitEnabled) {
            this._exitTargetWorld = null;
            this._chain = null; this._chainIndex = 0; this._taskPlan = [];
            if (this._walking && !this._seekingKill) { this._repathMs = 0; this._recompute(true); }
        } else {
            // Compute path immediately so exit checkbox works alone (no click required).
            this._exitTargetWorld = null;
            this._repathMs = 0;
            this._recompute(true);
        }
        return this;
    }

    isExitEnabled() {
        return this._exitEnabled;
    }

    _findKillTarget(user, sim, collision, heights, playerR, playerH, stepH) {
        if ((sim === null) || (sim === undefined) || (typeof sim.getMonsters !== 'function')) return null;
        const monsters = sim.getMonsters() || [];
        let best = null, bestD = Infinity;
        const eyeY = user.y + playerH * 0.5;
        for (const m of monsters) {
            if ((m === null) || (m === undefined)) continue;
            if (m.dead === true) continue;
            if (this._isBarrelMonster(m)) continue;
            const inst = m.inst;
            if ((inst === null) || (inst === undefined) || (typeof inst.getTransform !== 'function')) continue;
            const pos = inst.getTransform().position;
            if ((pos === null) || (pos === undefined)) continue;
            const dx = pos[0] - user.x, dz = pos[2] - user.z;
            const dist = Math.hypot(dx, dz);
            if (dist < 1e-3 || dist >= bestD) continue;
            if (!this._hasLineOfSight(collision, user.x, eyeY, user.z, pos[0], pos[1] + 0.3, pos[2], dist)) continue;
            bestD = dist;
            best = {x: pos[0], z: pos[2], y: pos[1]};
        }
        return best;
    }

    // Nearest living enemy for kill-seek (NO line-of-sight requirement).
    // Excludes dead monsters and barrels. Returns world {x,z,y,inst} or null.
    _findAnyEnemy(user, sim) {
        if ((sim === null) || (sim === undefined) || (typeof sim.getMonsters !== 'function')) return null;
        const monsters = sim.getMonsters() || [];
        let best = null, bestD = Infinity;
        for (const m of monsters) {
            if ((m === null) || (m === undefined)) continue;
            if (m.dead === true) continue;
            if (this._isBarrelMonster(m)) continue;
            const inst = m.inst;
            if ((inst === null) || (inst === undefined) || (typeof inst.getTransform !== 'function')) continue;
            const pos = inst.getTransform().position;
            if ((pos === null) || (pos === undefined)) continue;
            const dx = pos[0] - user.x, dz = pos[2] - user.z;
            const dist = Math.hypot(dx, dz);
            if (dist < 1e-3) { /* point-blank still counts; fall through */ }
            if (dist < bestD) {
                bestD = dist;
                best = {x: pos[0], z: pos[2], y: pos[1], inst, monster: m};
            }
        }
        return best;
    }

    _isBarrelMonster(m) {
        try {
            return !!(m && m.def && typeof m.def.getCode === 'function' && m.def.getCode() === 'barrel');
        } catch (e) { return false; }
    }

    // Auto path-to-kill update. Finds nearest living enemy, sets kill goal,
    // re-paths when started / enemy moved / path empty, restores original
    // clicked _targetDoom when no living enemy remains. _targetDoom NOT mutated.
    _updateKillSeek(sim, user, collision, heights, levelData, playerR, playerH, stepH) {
        const enemy = this._findAnyEnemy(user, sim);
        const prev = this._killTargetWorld;

        if (enemy === null) {
            if (this._seekingKill || (this._killTargetWorld !== null)) {
                this._seekingKill = false;
                this._killTargetWorld = null;
                this._killTargetInst = null;
                if (this._targetDoom !== null) {
                    this._repathMs = 0;
                    this._recompute(true);
                    if (this._reachable && (this._waypoints.length > 0)) {
                        this._walking = true;
                    }
                } else {
                    this._walking = false;
                }
            }
            return false;
        }

        const moved = (prev === null || prev === undefined)
            ? Infinity
            : Math.hypot(enemy.x - prev.x, enemy.z - prev.z);
        const started = !this._seekingKill;

        this._seekingKill = true;
        this._killTargetWorld = {x: enemy.x, z: enemy.z, y: enemy.y};
        this._killTargetInst = enemy.inst;

        if (started || (moved > DoomMinimapClickLine.KILL_REPATH_DIST) || (this._waypoints.length === 0) || (!this._reachable)) {
            this._repathMs = 0;
            this._recompute(true);
        }
        if (this._reachable && (this._waypoints.length > 0)) this._walking = true;
        return true;
    }

    // Current effective weapon code === 'fist' (reads DoomPlayerWeapon).
    // Checks _targetWeapon() then _readyWeapon then user.getActiveWeapon(); strict 'fist'.
    // Exit mode (after kill): find exit lever, stand point, re-path, press it.
    _updateExitSeek(sim, user, collision, heights, levelData, navData, playerR, playerH, stepH) {
        this._ensureLevelCaches(levelData, navData);
        const exits = this._exitTriggersByDistance(user);
        if (exits.length === 0) {
            if (this._exitTargetWorld !== null) { this._exitTargetWorld = null; this._recompute(true); }
            return false;
        }
        const makeTarget = (trig) => {
            const stand = this._switchStandPoint(trig, collision, heights, playerR, playerH, stepH, user);
            return (stand !== null)
                ? {x: stand.x, z: stand.z, trig, lookX: stand.lookX, lookZ: stand.lookZ}
                : {x: trig.midX, z: trig.midZ, trig, lookX: trig.midX, lookZ: trig.midZ};
        };
        // Do not replan every frame while no exit is reachable (that used to
        // hammer the planner): throttle no-path retries. Use a longer backoff
        // while waiting for movers/stairs to rise so we don't hitch the game.
        const now = Date.now();
        const started = (this._exitTargetWorld === null || this._exitTargetWorld === undefined);
        const noPath = (this._waypoints.length === 0) || !this._reachable;
        const waitMs = (this._stageHasMore ? 5000 : 4000);
        const needRepath = started || (noPath && (now - (this._exitRepathAt ?? 0) >= waitMs));
        if (needRepath) {
            this._exitRepathAt = now;
            // A map can have several exit switches; pick one we can actually
            // reach from the player's current position instead of just the
            // nearest (the nearest is often behind an unopened lift/door).
            let chosen = null;
            for (const trig of exits) {
                const target = makeTarget(trig);
                this._exitTargetWorld = target;
                this._recompute(true, false);
                if (this._reachable && (this._waypoints.length > 0)) { chosen = target; break; }
            }
            if (chosen === null) {
                // None reachable right now: keep the nearest as the nominal target.
                this._exitTargetWorld = makeTarget(exits[0]);
                this._recompute(true, false);
            }
        }
        // Exit mode can drive movement once a valid path exists.
        if (this._exitEnabled && this._reachable && (this._waypoints.length > 0)) this._walking = true;
        return true;
    }

    // Exit triggers sorted nearest-first (keyed exits skipped if the user lacks the key).
    _exitTriggersByDistance(user) {
        const trigs = this._triggers || [];
        const list = [];
        for (const t of trigs) {
            if (t.isExit !== true) continue;
            if (t.key && (!user || !user.hasItem(t.key))) continue;
            list.push(t);
        }
        list.sort((a, b) => {
            const da = Math.hypot(a.midX - user.x, a.midZ - user.z);
            const db = Math.hypot(b.midX - user.x, b.midZ - user.z);
            return da - db;
        });
        return list;
    }

    // Find a reachable exit trigger (SWITCH_EXIT_SPECIALS / WALK_EXIT_SPECIALS / EXIT_SECRET_SPECIALS).
    _findExitTrigger(user, collision, heights, levelData, playerR, playerH, stepH) {
        const trigs = this._triggers || [];
        let startSi = null;
        try { startSi = heights.sectorIndexAt(user.x, user.z); } catch (e) { startSi = null; }
        let reachable = null;
        if (startSi !== null) {
            try { reachable = this._findReachableSectors(startSi, new Set(), heights, levelData, user, playerH, stepH).reachable; } catch (e) { reachable = null; }
        }
        let best = null, bestD = Infinity;
        for (const t of trigs) {
            if (t.isExit !== true) continue;
            if (t.key && (!user || !user.hasItem(t.key))) continue;
            // reachable sector check
            if (reachable !== null && !this._isTriggerSectorReachable(t, reachable)) {
                // still consider if currently on/near it
            }
            const dx = t.midX - user.x, dz = t.midZ - user.z;
            const d = Math.hypot(dx, dz);
            if (d < bestD) { bestD = d; best = t; }
        }
        return best;
    }

    _fistOn(user) {
        try {
            let code = null;
            const sim = (typeof this._getSimulation === 'function') ? this._getSimulation() : null;
            const roster = sim ? (sim._roster ?? null) : null;
            let player = null;
            if (roster && (typeof roster.getByUser === 'function') && (user !== null) && (user !== undefined)) {
                player = roster.getByUser(user);
            }
            if ((player === null || player === undefined) && roster && (typeof roster.getLocal === 'function')) {
                const local = roster.getLocal();
                if (local && (typeof local.getUser === 'function') && (local.getUser() === user)) player = local;
            }
            const weapon = (player && (typeof player.getWeapon === 'function')) ? player.getWeapon() : null;
            if ((weapon !== null) && (weapon !== undefined)) {
                if (typeof weapon._targetWeapon === 'function') {
                    const t = weapon._targetWeapon();
                    if ((t !== null) && (t !== undefined) && (t !== '')) code = t;
                }
                if ((code === null || code === '') && (weapon._readyWeapon !== null) && (weapon._readyWeapon !== undefined) && (weapon._readyWeapon !== '')) {
                    code = weapon._readyWeapon;
                }
            }
            if ((code === null || code === '') && user && (typeof user.getActiveWeapon === 'function')) {
                const a = user.getActiveWeapon();
                if ((a !== null) && (a !== undefined) && (a !== '')) code = a;
            }
            return (code === 'fist');
        } catch (e) { return false; }
    }

    // Is this collision box a living (non-barrel, non-dead) enemy?
    _isLivingEnemyBox(box) {
        if ((box === null) || (box === undefined) || !box.instance) return false;
        const sim = (typeof this._getSimulation === 'function') ? this._getSimulation() : null;
        if (!sim || (typeof sim.getMonsters !== 'function')) return false;
        const monsters = sim.getMonsters() || [];
        for (const m of monsters) {
            if (m && (m.inst === box.instance)) {
                return (m.dead !== true) && !this._isBarrelMonster(m);
            }
        }
        return false;
    }

    _hasLineOfSight(collision, ax, ay, az, bx, by, bz, dist) {
        try {
            const dx = bx - ax, dy = by - ay, dz = bz - az;
            const len = Math.hypot(dx, dy, dz) || 1;
            const hit = collision.raycast(ax, ay, az, dx / len, dy / len, dz / len, Math.max(0, len - 0.1), {dynamic: true});
            return (hit === null);
        } catch (e) { return true; }
    }

    _aimAt(cmd, user, enemy, dt) {
        const dx = enemy.x - user.x, dz = enemy.z - user.z;
        if ((dx * dx + dz * dz) < 1e-6) return;
        const targetYaw = Math.atan2(dx, dz) * (180 / Math.PI);
        const deltaYaw = DoomMinimapClickLine._normAngle(targetYaw - user.yaw);
        const maxTurn = Math.max(6, 420 * (dt / 1000));
        const turn = Math.max(-maxTurn, Math.min(maxTurn, deltaYaw));
        const eyeY = user.y + this._playerHeight(user) * 0.5;
        const horiz = Math.hypot(dx, dz) || 1;
        const targetPitch = -Math.atan2((enemy.y + 0.3) - eyeY, horiz) * (180 / Math.PI);
        const clampedTarget = Math.max(-DoomMinimapClickLine.MAX_PITCH, Math.min(DoomMinimapClickLine.MAX_PITCH, targetPitch));
        const curPitch = (typeof user.pitch === 'number') ? user.pitch : 0;
        const maxPitchTurn = Math.max(4, 420 * (dt / 1000));
        let pitchDelta = clampedTarget - curPitch;
        pitchDelta = Math.max(-maxPitchTurn, Math.min(maxPitchTurn, pitchDelta));
        cmd.setLook(turn, pitchDelta);
        this._lookLocked = true;   // steer must not overwrite the aim this frame
    }

    _turnToward(cmd, user, tx, tz, dt) {
        const dx = tx - user.x;
        const dz = tz - user.z;
        if ((dx * dx + dz * dz) < 1e-6) return 0;
        const targetYaw = Math.atan2(dx, dz) * (180 / Math.PI);
        const deltaYaw = DoomMinimapClickLine._normAngle(targetYaw - user.yaw);
        const maxTurn = Math.max(6, 420 * (dt / 1000));
        const turn = Math.max(-maxTurn, Math.min(maxTurn, deltaYaw));
        cmd.setLook(turn, 0);
        return deltaYaw;
    }

    _pulseAction(cmd, dt) {
        this._actionTimerMs -= dt;
        if (this._actionTimerMs <= 0) {
            this._actionDown = !this._actionDown;
            this._actionTimerMs = 120;
        }
        if (this._actionDown) {
            cmd.press(UserCommand.ACTION);
        }
    }

    // --- Context & level cache ---------------------------------------------

    _ctx() {
        const sim = (this._getSimulation !== null) ? this._getSimulation() : null;
        const world = ((sim !== null) && (typeof sim.getWorld === 'function')) ? sim.getWorld() : null;
        const user = ((world !== null) && (typeof world.getUser === 'function')) ? world.getUser() : null;
        const collision = ((world !== null) && (typeof world.getCollision === 'function')) ? world.getCollision() : null;
        const levelData = this._getLevelData ? this._getLevelData() : null;
        const navData = this._getNavData ? this._getNavData() : null;
        return {sim, world, user, collision, levelData, navData};
    }

    _playerRadius(user) {
        return (user && typeof user.getRadius === 'function') ? user.getRadius() : DoomMinimapClickLine.PLAYER_RADIUS;
    }

    _playerHeight(user) {
        return (user && typeof user.getCurrentHeight === 'function') ? user.getCurrentHeight() : WadConstants.PLAYER_HEIGHT;
    }

    _stepHeight(user) {
        return (user && typeof user.getStepHeight === 'function') ? user.getStepHeight() : WadConstants.ACTOR_STEP_HEIGHT;
    }

    _getInstance(code) {
        if (!code || typeof loader === 'undefined') return null;
        try {
            return loader.instances().getByCode(code);
        } catch (e) {
            return null;
        }
    }

    _getInteraction(code) {
        if (!code || typeof loader === 'undefined') return null;
        try {
            return loader.interactions().getByCode(code);
        } catch (e) {
            return null;
        }
    }

    _ensureLevelCaches(levelData, navData) {
        if (this._cachedLevel === levelData && this._grid !== null) return;
        this._cachedLevel = levelData;
        this._buildGrid(levelData, navData);
        this._buildLineAndTriggerIndex(levelData, navData);
    }

    _buildGrid(levelData, navData) {
        const SCALE = WadConstants.SCALE;
        let minDx = Infinity, minDy = Infinity, maxDx = -Infinity, maxDy = -Infinity;
        if (navData && Array.isArray(navData.bounds) && navData.bounds.length >= 4) {
            [minDx, minDy, maxDx, maxDy] = navData.bounds;
        } else if (levelData?.sectorGraph?.lines) {
            for (const ln of levelData.sectorGraph.lines) {
                minDx = Math.min(minDx, ln.x1, ln.x2);
                minDy = Math.min(minDy, ln.y1, ln.y2);
                maxDx = Math.max(maxDx, ln.x1, ln.x2);
                maxDy = Math.max(maxDy, ln.y1, ln.y2);
            }
        }
        if (!isFinite(minDx)) {
            minDx = -4096; minDy = -4096; maxDx = 4096; maxDy = 4096;
        }
        const pad = 1.0;
        const minX = minDx * SCALE - pad;
        const minZ = minDy * SCALE - pad;
        const maxX = maxDx * SCALE + pad;
        const maxZ = maxDy * SCALE + pad;
        const spanX = Math.max(2, maxX - minX);
        const spanZ = Math.max(2, maxZ - minZ);
        const cell = Math.max(DoomMinimapClickLine.GRID_CELL, Math.max(spanX, spanZ) / 512);
        const cols = Math.max(4, Math.ceil(spanX / cell));
        const rows = Math.max(4, Math.ceil(spanZ / cell));
        const total = cols * rows;

        const sectorId = new Int32Array(total);
        sectorId.fill(-2);

        this._grid = {
            minX, minZ, maxX, maxZ, cell, cols, rows, total,
            staticState: new Uint8Array(total),   // 0=unknown, 1=clear, 2=blocked
            staticFloor: new Float32Array(total),
            staticCeil:  new Float32Array(total),
            sectorId,
            searchId: 0,
            astarId: 0,
            dynBoxStamp:  new Uint32Array(total),
            penaltyStamp: new Uint32Array(total),
            penaltyVal:   new Float32Array(total),
            closedStamp:  new Uint32Array(total),
            gStamp:       new Uint32Array(total),
            gScore:       new Float32Array(total),
            parent:       new Int32Array(total),
            dynBoxes:     []
        };
    }

    _buildLineAndTriggerIndex(levelData, navData) {
        const SCALE = WadConstants.SCALE;
        const sectors = levelData.sectors || [];
        const moverCodes = levelData.moverCodes || {};
        const sg = levelData.sectorGraph;
        const rawLines = (navData && Array.isArray(navData.linedefs))
            ? navData.linedefs
            : ((sg && Array.isArray(sg.lines)) ? sg.lines.map((l) => ({...l, blocking: false})) : []);

        const linesBySector = sectors.map(() => []);
        const doorsBySector = {};
        const triggers = [];

        // Build stair chains so a stair trigger maps to all stair_* sectors it raises.
        const stairChains = new Map(); // baseSi -> [{si, stepIndex}]
        const twoSidedBySector = sectors.map(() => []);
        for (const ln of rawLines) {
            if ((ln.siR >= 0) && (ln.siL >= 0) && (ln.siR !== ln.siL)) {
                twoSidedBySector[ln.siR].push(ln);
                twoSidedBySector[ln.siL].push(ln);
            }
            if (ln.siR >= 0 && ln.siR < linesBySector.length) linesBySector[ln.siR].push(ln);
            if (ln.siL >= 0 && ln.siL < linesBySector.length && ln.siL !== ln.siR) linesBySector[ln.siL].push(ln);
        }

        const collectStairChain = (baseSi) => {
            if (stairChains.has(baseSi)) return stairChains.get(baseSi);
            const chain = [];
            if (!(moverCodes[baseSi]?.floor || '').startsWith('stair_')) {
                stairChains.set(baseSi, chain);
                return chain;
            }
            const visited = new Set([baseSi]);
            const queue = [{si: baseSi, idx: 1}];
            while (queue.length > 0) {
                const cur = queue.shift();
                chain.push(cur);
                for (const ln of (twoSidedBySector[cur.si] || [])) {
                    const other = (ln.siR === cur.si) ? ln.siL : ln.siR;
                    if (other < 0 || visited.has(other)) continue;
                    if ((moverCodes[other]?.floor || '').startsWith('stair_')) {
                        visited.add(other);
                        queue.push({si: other, idx: cur.idx + 1});
                    }
                }
            }
            stairChains.set(baseSi, chain);
            return chain;
        };

        // Door faces per door sector.
        for (const ln of rawLines) {
            const doorSpec = WadConstants.DOOR_BY_SPECIAL[ln.special];
            if (doorSpec !== undefined) {
                const doorSi = (ln.siL >= 0 && moverCodes[ln.siL]?.door) ? ln.siL
                    : ((ln.siR >= 0 && moverCodes[ln.siR]?.door) ? ln.siR : -1);
                if (doorSi >= 0) {
                    if (!doorsBySector[doorSi]) doorsBySector[doorSi] = [];
                    doorsBySector[doorSi].push({
                        ln,
                        trigger: doorSpec.trigger,
                        key: doorSpec.key ?? null,
                        kind: doorSpec.kind
                    });
                }
            }
        }

        // Triggers (switches and walk-over triggers).
        for (const ln of rawLines) {
            const isExit = WadConstants.SWITCH_EXIT_SPECIALS.has(ln.special) ||
                WadConstants.WALK_EXIT_SPECIALS.has(ln.special) ||
                WadConstants.EXIT_SECRET_SPECIALS.has(ln.special);
            const isSwitch = WadConstants.isSwitchSpecial(ln.special);
            const isWalk = WadConstants.WALK_TRIGGER_SPECIALS.has(ln.special) ||
                WadConstants.STAIR_WALK_SPECIALS.has(ln.special) ||
                (WadConstants.DOOR_BY_SPECIAL[ln.special]?.trigger === 'proximity');
            // Exit levers/walk-exits carry no affected-sector tag; register regardless of tag.
            if (isExit) {
                triggers.push({
                    kind: isSwitch ? 'switch' : 'walk',
                    code: (isSwitch ? 'switch_' : 'walk_') + ln.li,
                    li: ln.li, special: ln.special, tag: ln.tag ?? 0,
                    x1: ln.x1 * SCALE, z1: ln.y1 * SCALE, x2: ln.x2 * SCALE, z2: ln.y2 * SCALE,
                    midX: ((ln.x1 + ln.x2) / 2) * SCALE, midZ: ((ln.y1 + ln.y2) / 2) * SCALE,
                    siR: ln.siR, siL: ln.siL, key: null,
                    doorRule: null, downRule: null, upRule: null, stairRule: null,
                    isExit: true, affectedSectors: []
                });
                continue;
            }
            if (ln.tag === 0) continue;
            if (!isSwitch && !isWalk) continue;
            if (WadConstants.WALK_STOP_SPECIALS?.has(ln.special)) continue;

            const doorRule  = WadConstants.DOOR_BY_SPECIAL[ln.special] ?? null;
            const downRule  = WadConstants.FLOOR_DOWN_BY_SPECIAL[ln.special] ?? null;
            const upRule    = WadConstants.FLOOR_UP_BY_SPECIAL[ln.special] ?? null;
            const stairRule = WadConstants.STAIR_BY_SPECIAL[ln.special] ?? null;
            if (!doorRule && !downRule && !upRule && !stairRule) continue;

            const affectedSectors = [];
            for (let si = 0; si < sectors.length; si++) {
                if (sectors[si].tag !== ln.tag) continue;
                if (stairRule && (moverCodes[si]?.floor || '').startsWith('stair_')) {
                    for (const entry of collectStairChain(si)) {
                        affectedSectors.push({si: entry.si, stairIdx: entry.idx});
                    }
                } else {
                    affectedSectors.push({si, stairIdx: 0});
                }
            }
            if (affectedSectors.length === 0) continue;

            triggers.push({
                kind: isSwitch ? 'switch' : 'walk',
                code: (isSwitch ? 'switch_' : 'walk_') + ln.li,
                li: ln.li,
                special: ln.special,
                tag: ln.tag,
                x1: ln.x1 * SCALE, z1: ln.y1 * SCALE,
                x2: ln.x2 * SCALE, z2: ln.y2 * SCALE,
                midX: ((ln.x1 + ln.x2) / 2) * SCALE,
                midZ: ((ln.y1 + ln.y2) / 2) * SCALE,
                siR: ln.siR,
                siL: ln.siL,
                key: doorRule?.key ?? null,
                doorRule, downRule, upRule, stairRule,
                affectedSectors
            });
        }

        this._linesBySector = linesBySector;
        this._doorsBySector = doorsBySector;
        this._triggers = triggers;
        this._stairChains = stairChains;
        this._switchPlanner = this._buildSwitchPlanner(triggers, moverCodes, null, levelData);
    }

    // --- Switch planner ----------------------------------------------------
    // Registry of every switch/walk trigger: WHAT it does, HOW LONG the effect
    // lasts, and whether in that span it satisfies a path. Built from `_triggers`
    // + mover keyframes. `_canSatisfyPath` answers temporal reachability.
    _buildSwitchPlanner(triggers, moverCodes, heights, levelData) {
        const registry = [];
        for (const t of (triggers || [])) {
            registry.push(this._analyzeSwitch(t, moverCodes, heights, levelData));
        }
        const planner = {
            registry,
            list: () => registry,
            get: (code) => registry.find((s) => s.code === code) || null,
            byTag: (tag) => registry.filter((s) => s.tag === tag),
            bySector: (si) => registry.filter((s) => s.siR === si || s.siL === si),
            byAffectedSector: (si) => registry.filter((s) => s.movers.some((m) => m.si === si)),
            isActive: (sw) => this._isTriggerActivated(this._triggers.find((t) => t.code === sw.code) || sw, (levelData && levelData) || {}),
            // temporal reachability: is target reachable WHILE this switch's effect holds?
            canSatisfyPath: (sw, startSi, targetSi, h, ld, user, playerH, stepH) =>
                this._canSatisfyPath(sw, startSi, targetSi, h || heights, ld || levelData, user, playerH, stepH)
        };
        return planner;
    }

    _analyzeSwitch(t, moverCodes, heights, levelData) {
        const SCALE = WadConstants.SCALE;
        const effect =
            t.doorRule ? 'door' :
                t.stairRule ? 'stair' :
                    t.upRule ? 'raise' :
                        t.downRule ? 'lower' : 'mover';
        const rule = t.doorRule || t.upRule || t.downRule || t.stairRule || null;
        const movers = [];
        for (const a of (t.affectedSectors || [])) {
            const si = a.si;
            const entry = moverCodes[si] || {};
            const code = entry.floor || entry.door || null;
            const inst = (code !== null) ? this._getInstance(code) : null;
            const keyframes = (inst && Array.isArray(inst._animKeyframes)) ? inst._animKeyframes : [];
            const timing = this._keyframeTiming(keyframes, SCALE);
            movers.push({
                si, code, kind: (entry.door ? 'door' : 'floor'),
                stairIdx: a.stairIdx ?? 0,
                effect,
                target: (rule && rule.target !== undefined) ? rule.target : null,
                speed: (rule && rule.speed !== undefined) ? rule.speed : null,
                anim: (rule && rule.anim !== undefined) ? rule.anim : null,
                loop: (rule && rule.loop !== undefined) ? rule.loop : (inst ? (inst._loop === true) : false),
                onlyOnce: (rule && rule.onlyOnce !== undefined) ? rule.onlyOnce : (inst ? (inst._onlyOnce === true) : false),
                currentFh: (heights ? heights.floorOf(si) : null),
                keyframes,
                ...timing
            });
        }
        // overall timing across movers
        const durationMs = movers.reduce((m, x) => Math.max(m, x.durationMs || 0), 0);
        const roundTrip = movers.some((x) => (x.anim === 'round-trip') || (x.anim === 'roundTrip') ||
            (!x.onlyOnce && (x.anim !== 'one-way')));
        return {
            code: t.code, kind: t.kind, special: t.special, tag: t.tag, key: t.key ?? null,
            siR: t.siR, siL: t.siL,
            effect, rule,
            movers, durationMs,
            effectWindowMs: movers.length > 0 ? [movers[0].effectWindowMs[0], Math.max(...movers.map((m) => m.effectWindowMs[1]))] : [0, 0],
            roundTrip,
            restoresMs: movers.reduce((m, x) => Math.max(m, x.restoresMs || 0), 0),
            affectedSectors: t.affectedSectors || [],
            // when re-pressing is allowed / currently usable handled at runtime
            _trigger: t
        };
    }

    // Derive timing from mover keyframes: total `t` (seconds→ms), the window
    // during which the effect holds, and when it returns to rest.
    _keyframeTiming(keyframes, SCALE) {
        if ((!keyframes) || (keyframes.length === 0)) {
            return {durationMs: 0, effectWindowMs: [0, 0], restoresMs: 0};
        }
        const last = keyframes[keyframes.length - 1];
        const durationMs = ((last.t ?? 0) * 1000);
        // metric used: total Y translation (mover vertical) or max spread; find extreme hold window
        const ys = keyframes.map((kf) => ((kf.translate && typeof kf.translate[1] === 'number') ? kf.translate[1] : 0));
        const minY = Math.min(...ys), maxY = Math.max(...ys);
        // window between first reaching extreme and starting to return
        let reachIdx = 0, returnIdx = keyframes.length - 1;
        if (maxY - minY > 1e-6) {
            const extreme = (Math.abs(maxY) >= Math.abs(minY)) ? maxY : minY;
            reachIdx = keyframes.findIndex((kf) => ((kf.translate ? kf.translate[1] : 0) === extreme));
            for (let i = reachIdx + 1; i < keyframes.length; i++) {
                const ty = (keyframes[i].translate ? keyframes[i].translate[1] : 0);
                if (ty !== extreme) { returnIdx = i; break; }
                returnIdx = i;
            }
        }
        const effectWindowMs = [((keyframes[reachIdx].t ?? 0) * 1000), ((keyframes[returnIdx].t ?? 0) * 1000)];
        const restoresMs = (Math.abs(maxY - minY) > 1e-6 && Math.abs(ys[ys.length - 1] - ys[0]) < 1e-6) ? durationMs : 0;
        return {durationMs, effectWindowMs, restoresMs};
    }

    // Temporal reachability: with `sw` triggered (its tag unlocked + its effect
    // assumed to hold), is `targetSi` reachable from `startSi` in that span?
    _canSatisfyPath(sw, startSi, targetSi, heights, levelData, user, playerH, stepH) {
        if (startSi === null || targetSi === null || !heights || !levelData) return false;
        const trig = sw._trigger || sw;
        const tags = new Set();
        if (trig.tag !== undefined && trig.tag !== null) tags.add(trig.tag);
        try {
            const info = this._findReachableSectors(startSi, tags, heights, levelData, user,
                playerH ?? 0.866, stepH ?? WadConstants.ACTOR_STEP_HEIGHT);
            return info.reachable.has(targetSi);
        } catch (e) { return false; }
    }

    getSwitchPlanner() {
        return this._switchPlanner;
    }

    // --- Main Planning Pipeline --------------------------------------------

    // keepOnFail: on a transient re-path, snapshot the current route and restore
    // it if the fresh plan comes back invalid, instead of dropping to an empty
    // straight line. _recomputeInner always rebuilds; the public wrapper restores.

    // Build a human-readable task plan and log it to console.
    // ---- Debug helpers ----------------------------------------------------

    // Snapshot of everything needed to diagnose pathing, sent to the dev
    // server (/__navstate) when the page is opened with ?navdebug=1.
    debugSnapshot() {
        const SCALE = WadConstants.SCALE;
        const out = {
            t: Date.now(),
            target: this._targetDoom,
            targetWorld: this._targetWorld ? {x: this._targetWorld.x / SCALE, z: this._targetWorld.z / SCALE} : null,
            exitEnabled: this._exitEnabled,
            exitTarget: this._exitTargetWorld ? {x: this._exitTargetWorld.x / SCALE, z: this._exitTargetWorld.z / SCALE} : null,
            walking: this._walking,
            reachable: this._reachable,
            stageHasMore: this._stageHasMore,
            waypoints: this._waypoints.length,
            waypointIndex: this._waypointIndex,
            currentWp: this._waypoints[this._waypointIndex]
                ? {x: this._waypoints[this._waypointIndex].x / SCALE, z: this._waypoints[this._waypointIndex].z / SCALE,
                   door: this._waypoints[this._waypointIndex].doorSi ?? null,
                   switch: !!this._waypoints[this._waypointIndex].switchTrig,
                   walk: !!this._waypoints[this._waypointIndex].walkTrig}
                : null,
            chain: this._chain ? this._chain.length : 0,
            chainIndex: this._chainIndex,
            stuckMs: Math.round(this._stuckMs),
            waitMs: Math.round(this._waitMs),
            repathMs: Math.round(this._repathMs),
            tasks: (this._taskPlan || []).map(t => t.kind + ':' + t.label),
        };
        try {
            const ctx = this._ctx();
            if (ctx.user) out.player = {x: ctx.user.x / SCALE, z: ctx.user.z / SCALE, y: ctx.user.y};
        } catch (e) {}
        return out;
    }

    _debugPostState() {
        try {
            if (typeof location === 'undefined' || (location.search.indexOf('navdebug=1') === -1)) return;
            const now = Date.now();
            if (this._debugLastPost && (now - this._debugLastPost) < 400) return;
            this._debugLastPost = now;
            const body = JSON.stringify(this.debugSnapshot());
            if (typeof fetch === 'function') {
                fetch('/__navstate', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: body, keepalive: true})
                    .catch(() => {});
            }
        } catch (e) {}
    }

    _buildAndLogTaskPlan(user, heights, levelData, sim, collision, playerR, playerH, stepH, mode) {
        const SCALE = WadConstants.SCALE;
        const tasks = [];
        const push = (kind, label, x, z, extra) => {
            tasks.push({kind, label, x: (x !== null && x !== undefined) ? Math.round(x / SCALE) : null, z: (z !== null && z !== undefined) ? Math.round(z / SCALE) : null, ...(extra||{})});
        };

        const lastWp = this._waypoints.length > 0 ? this._waypoints[this._waypoints.length - 1] : null;
        const dest = this.getDestinationDoom ? this.getDestinationDoom() : (this._targetDoom || null);

        if (mode === 'direct') {
            if (this._exitEnabled && this._exitTargetWorld && this._exitTargetWorld.trig) {
                push('exit', 'Activate exit switch', this._exitTargetWorld.x, this._exitTargetWorld.z, {special: this._exitTargetWorld.trig.special});
            } else if (dest) {
                push('target', 'Walk to target', dest[0]*SCALE, dest[1]*SCALE);
            }
        } else if (mode === 'key-seek') {
            const keyName = (this._chain && this._chain[0] && this._chain[0].keyName) ? this._chain[0].keyName : 'key';
            const keyPos = (this._chain && this._chain[0] && this._chain[0].keyX !== undefined) ? {x:this._chain[0].keyX, z:this._chain[0].keyZ} : (lastWp ? {x:lastWp.x, z:lastWp.z} : null);
            push('key', 'Pick up ' + keyName, keyPos ? keyPos.x : null, keyPos ? keyPos.z : null, {key: keyName});
            if (this._chain && this._chain[0]) {
                const e = this._chain[0];
                if (e.wps && e.wps.length > 0) {
                    const end = e.wps[e.wps.length - 1];
                    if (end.switchTrig && end.switchTrig.isExit) {
                        push('exit', 'Activate exit switch', end.x, end.z);
                    } else if (dest) {
                        push('target', 'Go to destination (after key)', dest[0]*SCALE, dest[1]*SCALE);
                    }
                } else if (e.chain && e.chain.length > 0) {
                    for (const t of e.chain) {
                        push(this._triggerKind(t), this._triggerLabel(t), t.midX, t.midZ, {special: t.special, tag: t.tag});
                    }
                    if (dest) push('target', 'Reach destination', dest[0]*SCALE, dest[1]*SCALE);
                } else if (dest) {
                    push('target', 'Go to destination (after key)', dest[0]*SCALE, dest[1]*SCALE);
                }
            }
        } else if (mode === 'chain') {
            if (this._chain && this._chain.length > 0) {
                for (let i = 0; i < this._chain.length; i++) {
                    const t = this._chain[i];
                    if (t && t.wps) {
                        const end = t.wps[t.wps.length - 1];
                        if (t.keyName) push('key', 'Pick up ' + t.keyName, t.keyX, t.keyZ, {key: t.keyName});
                        if (end) push('target', 'Continue to destination', end.x, end.z);
                        continue;
                    }
                    push(this._triggerKind(t), this._triggerLabel(t), t.midX, t.midZ, {special: t.special, tag: t.tag, li: t.li});
                }
            }
            if (!(this._exitEnabled && this._exitTargetWorld && this._exitTargetWorld.trig) && dest) {
                push('target', 'Reach destination', dest[0]*SCALE, dest[1]*SCALE);
            }
        }

        this._taskPlan = tasks;
        this._taskIndex = 0;
        // Log only when plan signature changes (prevents FPS stutter from console spam).
        const sig = mode + '|' + tasks.map(t => t.kind + ':' + t.x + ',' + t.z + ':' + (t.label||'')).join('|');
        if (sig !== this._lastPlanSig) {
            this._lastPlanSig = sig;
            try {
                console.log('[NAV] Path plan (' + mode + ') - ' + tasks.length + ' task(s): ' +
                    tasks.map((t, i) => (i+1) + '.[' + t.kind + '] ' + t.label +
                        (t.x !== null ? ' @(' + t.x + ',' + t.z + ')' : '')).join(' | '));
                console.log('[NAV] state: chain=' + ((this._chain) ? this._chain.length : 0) +
                    ' chainIndex=' + this._chainIndex + ' waypoints=' + this._waypoints.length +
                    ' wpIndex=' + this._waypointIndex + ' reachable=' + this._reachable +
                    ' stageHasMore=' + this._stageHasMore + ' walking=' + this._walking);
            } catch (e) {}
        }
    }

    _triggerKind(t) {
        if (!t) return 'trigger';
        if (t.isExit) return 'exit';
        if (t.kind === 'walk') return 'platform';
        if (t.kind === 'switch') return 'switch';
        return 'trigger';
    }

    _triggerLabel(t) {
        if (!t) return 'Trigger';
        if (t.isExit) return (t.kind === 'walk') ? 'Exit line (cross)' : 'Exit switch (press)';
        if (t.kind === 'walk') return 'Cross trigger line (platform/lift) tag ' + (t.tag ?? 0);
        if (t.kind === 'switch') return 'Press switch tag ' + (t.tag ?? 0);
        return 'Trigger';
    }

    _recompute(resetIndex = false, keepOnFail = false) {
        if (!keepOnFail) { this._recomputeInner(resetIndex); return; }
        const snap = {
            waypoints: this._waypoints, reachable: this._reachable, waypointIndex: this._waypointIndex,
            sectorPath: this._sectorPath, stageHasMore: this._stageHasMore, targetSi: this._targetSi, startSi: this._startSi,
            targetWorld: this._targetWorld
        };
        const hadValid = (snap.reachable === true) && (snap.waypoints.length > 0);
        this._recomputeInner(resetIndex);
        if (hadValid && ((this._reachable !== true) || (this._waypoints.length === 0))) {
            this._waypoints     = snap.waypoints;
            this._reachable     = snap.reachable;
            this._waypointIndex = snap.waypointIndex;
            this._sectorPath    = snap.sectorPath;
            this._stageHasMore  = snap.stageHasMore;
            this._targetSi      = snap.targetSi;
            this._startSi       = snap.startSi;
            this._targetWorld   = snap.targetWorld;
        }
    }

    _recomputeInner(resetIndex = true) {
        const SCALE = WadConstants.SCALE;
        const {sim, user, collision, levelData, navData} = this._ctx();
        const heights = (levelData !== null) ? levelData.heights : null;

        this._waypoints = [];
        if (resetIndex) this._waypointIndex = 0;
        // Freshly rebuilt path: don't immediately re-trip stuck re-pathing on the new route.
        this._stuckMs = 0;
        this._repathMs = 0;
        this._sectorPath = [];
        this._reachable = false;
        this._targetSi = null;
        this._startSi = null;
        this._stageHasMore = false;

        const clicked = this._targetDoom;                       // original clicked goal (NOT mutated)
        const kill = this._killTargetWorld;                     // living-enemy goal (kill-seek)
        const killGoal = (kill !== null && kill !== undefined);
        const exit = this._exitTargetWorld;                     // exit-lever goal (exit mode)
        const exitGoal = !killGoal && (exit !== null && exit !== undefined);

        // Effective goal priority: kill-seek → exit → original clicked _targetDoom.
        let clickWX, clickWZ;
        if (killGoal) {
            clickWX = kill.x;
            clickWZ = kill.z;
        } else if (exitGoal) {
            clickWX = exit.x;
            clickWZ = exit.z;
        } else if (clicked !== null && clicked !== undefined) {
            clickWX = clicked[0] * SCALE;
            clickWZ = clicked[1] * SCALE;
        } else {
            return; // no goal at all
        }

        if ((user === null) || (user === undefined)) {
            this._targetWorld = {x: clickWX, z: clickWZ};
            return;
        }
        if ((heights === null) || (heights === undefined) || (collision === null)) {
            this._targetWorld = {x: clickWX, z: clickWZ};
            this._waypoints = [{x: clickWX, z: clickWZ, radius: 0.4}];
            this._reachable = true;
            return;
        }

        this._ensureLevelCaches(levelData, navData);

        const playerR = this._playerRadius(user);
        const playerH = this._playerHeight(user);
        const stepH   = this._stepHeight(user);

        let startSi = null;
        try { startSi = heights.sectorIndexAt(user.x, user.z); } catch (e) { startSi = null; }
        // Spawn / edge positions can sit on a sector boundary where
        // sectorIndexAt returns null. Probe small offsets so pathfinding still
        // starts instead of aborting and forcing a replan every frame.
        if (startSi === null) {
            const probes = [
                [0.15, 0], [-0.15, 0], [0, 0.15], [0, -0.15],
                [0.3, 0], [-0.3, 0], [0, 0.3], [0, -0.3],
                [0.45, 0.45], [-0.45, -0.45], [0.45, -0.45], [-0.45, 0.45]
            ];
            for (const p of probes) {
                try { const s = heights.sectorIndexAt(user.x + p[0], user.z + p[1]); if (s !== null) { startSi = s; break; } } catch (e) {}
            }
        }
        this._startSi = startSi;

        let resolved = this._resolveTarget(collision, heights, clickWX, clickWZ, user, levelData, playerR, playerH, stepH);
        if (resolved === null && killGoal) {
            // Kill targets are snap-targets; fall back to raw enemy position so we can chase + shoot.
            let si = null;
            try { si = heights.sectorIndexAt(clickWX, clickWZ); } catch (e) { si = null; }
            if (si !== null) {
                let floorY = clickWZ; // harmless default; refined below
                try { floorY = heights.floorOf(si) * SCALE; } catch (e) {}
                resolved = {x: clickWX, z: clickWZ, si, floorY};
            }
        }
        if (resolved === null) {
            this._targetWorld = {x: clickWX, z: clickWZ};
            this._reachable = false;
            return;
        }

        const targetWX = resolved.x;
        const targetWZ = resolved.z;
        const targetSi = resolved.si;
        this._targetSi = targetSi;
        this._targetWorld = {x: targetWX, z: targetWZ};

        if (startSi === null) return;

        // Stamp dynamic obstacles (barrels, decorations, monsters, players, projectiles) once for this planning tick.
        this._stampDynamicObstacles(sim, user, collision, heights, playerR, playerH);

        // Pass 1: Directly reachable (using live heights + openable manual/walk doors).
        const directInfo = this._findReachableSectors(startSi, new Set(), heights, levelData, user, playerH, stepH);
        // Exit goals also attempt a direct grid path even when the coarse sector
        // graph says "unreachable": the cell grid is finer and can sometimes
        // thread a route the sector graph misses (and exit selection relies on
        // this to pick whichever exit is actually reachable).
        if (directInfo.reachable.has(targetSi) || exitGoal) {
            const path2d = this._plan2DPath(
                user.x, user.z, user.y,
                targetWX, targetWZ,
                directInfo.allowedDoors,
                sim, user, collision, heights, levelData, playerR, playerH, stepH
            );
            if (path2d !== null) {
                this._sectorPath = this._buildSectorSeq(directInfo.prev, startSi, targetSi);
                this._waypoints = path2d;
                // Exit mode: append a switch-activation waypoint at the exit lever.
                if (exitGoal && this._exitTargetWorld && this._exitTargetWorld.trig) {
                    const t = this._exitTargetWorld.trig;
                    const stand = this._exitTargetWorld;
                    this._waypoints.push({
                        x: stand.x, z: stand.z, radius: 0.35, doorSi: null,
                        switchTrig: t,
                        lookX: stand.lookX ?? t.midX, lookZ: stand.lookZ ?? t.midZ
                    });
                }
                this._reachable = true;
                this._stageHasMore = false;
                this._chain = null;
                this._chainIndex = 0;
                this._buildAndLogTaskPlan(user, heights, levelData, sim, collision, playerR, playerH, stepH, 'direct');
                return;
            }
        }

        // Pass 1.5: Key-seek — target sits behind a keyed locked door. Find a
        // reachable key pickup, stage to it; once collected the door opens and
        // re-pathing proceeds to the goal.
        const keyStage = this._planKeySeek(startSi, targetSi, directInfo, user, collision, heights, levelData, sim, playerR, playerH, stepH);
        if (keyStage !== null && keyStage.length > 0) {
            this._waypoints = keyStage;
            this._reachable = true;
            this._stageHasMore = true;
            this._buildAndLogTaskPlan(user, heights, levelData, sim, collision, playerR, playerH, stepH, 'key-seek');
            return;
        }

        // Pass 2: Macro trigger-chain search (for un-enabled platforms / lifts / rising bridges / remote doors).
        const chain = this._planTriggerChain(startSi, targetSi, directInfo, user, collision, heights, levelData, sim, playerR, playerH, stepH);
        if (chain !== null && chain.length > 0) {
            const first = chain[0];
            const stageWps = this._buildTriggerStageWaypoints(
                first, directInfo.allowedDoors, sim, user, collision, heights, levelData, playerR, playerH, stepH
            );
            if (stageWps !== null) {
                this._waypoints = stageWps;
                this._reachable = true;
                this._stageHasMore = true;
                this._chain = chain;
                this._chainIndex = 1;
                this._buildAndLogTaskPlan(user, heights, levelData, sim, collision, playerR, playerH, stepH, 'chain');
                return;
            }
        }

        // Unreachable (e.g. behind locked key door, un-enabled platform with no reachable trigger, or sealed wall).
        this._reachable = false;
        this._chain = null;
        this._chainIndex = 0;
        this._taskPlan = [];
        this._taskIndex = 0;
        console.warn('[NAV] No path found to target', {
            from: startSi, to: targetSi,
            x: Math.round(targetWX / WadConstants.SCALE), z: Math.round(targetWZ / WadConstants.SCALE)
        });
    }

    // --- Target Snapping ---------------------------------------------------

    _resolveTarget(collision, heights, wx, wz, user, levelData, playerR, playerH, stepH) {
        const SCALE = WadConstants.SCALE;
        const moverCodes = levelData.moverCodes || {};

        const tryPoint = (x, z) => {
            let si = null;
            try { si = heights.sectorIndexAt(x, z); } catch (e) { si = null; }
            if (si === null) return null;

            const isDoor = !!(moverCodes[si] && moverCodes[si].door);
            const fh = heights.floorOf(si) * SCALE;
            const ch = heights.ceilingOf(si) * SCALE;

            if (isDoor) {
                const openCh = this._doorOpenCeilDu(si, levelData) * SCALE;
                if (isFinite(openCh) && (openCh - fh) < playerH) return null;
                if (!this._isOpenableDoor(si, user, levelData) && (ch - fh) < playerH) {
                    // Closed remote door: still allow resolving if a remote switch might open it!
                    if (!this._hasAnyTriggerForSector(si)) return null;
                }
            } else {
                if (isFinite(ch) && (ch - fh) < playerH) return null;
            }

            const floorY = collision.getFloor(x, z, playerR, fh + stepH);
            if (floorY === -Infinity) return null;

            if (!isDoor) {
                if (!this._pointClearStaticAndBoxes(collision, x, z, floorY, playerR, playerH, stepH, user)) {
                    return null;
                }
            } else {
                if (!this._pointClearStaticOnly(collision, x, z, floorY, playerR, playerH, stepH)) {
                    return null;
                }
            }
            return {x, z, si, floorY};
        };

        const direct = tryPoint(wx, wz);
        if (direct !== null) return direct;

        for (let r = 8; r <= 160; r += 8) {
            const steps = Math.max(8, Math.floor(r / 3));
            let best = null, bestD = Infinity;
            for (let i = 0; i < steps; i++) {
                const a = (i * Math.PI * 2) / steps;
                const cand = tryPoint(wx + Math.cos(a) * r * SCALE, wz + Math.sin(a) * r * SCALE);
                if (cand !== null) {
                    const d = (cand.x - wx) * (cand.x - wx) + (cand.z - wz) * (cand.z - wz);
                    if (d < bestD) { bestD = d; best = cand; }
                }
            }
            if (best !== null) return best;
        }
        return null;
    }

    // --- Macro Sector & Trigger Reachability -------------------------------

    _findReachableSectors(startSi, unlockedTags, heights, levelData, user, playerH, stepH) {
        const SCALE = WadConstants.SCALE;
        const stepDu = this._traverseStepDu(stepH);
        const minClearDu = playerH / SCALE;
        const moverCodes = levelData.moverCodes || {};
        const sectors = levelData.sectors || [];
        const restFh = levelData.restFh || {};

        // Precompute effective sector height bounds given unlockedTags.
        const effFloorMin = (si) => {
            const live = heights.floorOf(si);
            if (!moverCodes[si]?.floor) return live;
            const tag = sectors[si]?.tag ?? 0;
            if (tag === 0 || !unlockedTags.has(tag)) {
                // Check if stair sector in an unlocked stair chain.
                if ((moverCodes[si].floor || '').startsWith('stair_') && this._isStairUnlocked(si, unlockedTags, sectors)) {
                    return Math.min(live, this._estimateStairTargetFh(si, unlockedTags, heights, levelData));
                }
                return live;
            }
            if (moverCodes[si].floor.startsWith('lift_')) {
                // A lift lowers to its animation target (e.g. sector 137 248→0),
                // not to its resting sector height. Consider the lowered height.
                return Math.min(live, sectors[si].fh, this._estimateLiftTargetFh(si, heights, levelData));
            }
            return live;
        };

        const effFloorMax = (si) => {
            const live = heights.floorOf(si);
            if (!moverCodes[si]?.floor) return live;
            const tag = sectors[si]?.tag ?? 0;
            if (moverCodes[si].floor.startsWith('lift_')) {
                if (unlockedTags.has(tag) || (restFh[si] !== undefined && live < restFh[si])) {
                    return Math.max(live, restFh[si] ?? live);
                }
                return live;
            }
            if ((moverCodes[si].floor || '').startsWith('stair_') && this._isStairUnlocked(si, unlockedTags, sectors)) {
                return Math.max(live, this._estimateStairTargetFh(si, unlockedTags, heights, levelData));
            }
            if (tag !== 0 && unlockedTags.has(tag)) {
                return Math.max(live, this._estimateFloorUpTargetFh(si, unlockedTags, heights, levelData));
            }
            return live;
        };

        const reachable = new Set([startSi]);
        const allowedDoors = new Set();
        const prev = new Map();
        const queue = [startSi];

        while (queue.length > 0) {
            const si = queue.shift();
            const fhFromMax = effFloorMax(si);
            const fhFromMin = effFloorMin(si);
            const chFrom = heights.ceilingOf(si);

            for (const ln of (this._linesBySector[si] || [])) {
                if (ln.blocking) continue;
                const next = (ln.siR === si) ? ln.siL : ln.siR;
                if (next < 0) continue;

                const segLen = Math.hypot(ln.x2 - ln.x1, ln.y2 - ln.y1);
                if (segLen < 16) continue; // Too narrow for player (~35u wide) unless combined; 16u rejects sliver cracks.

                const isNextDoor = !!(moverCodes[next] && moverCodes[next].door);
                const isCurDoor  = !!(moverCodes[si] && moverCodes[si].door);

                const fhToMin = effFloorMin(next);
                const fhToMax = effFloorMax(next);
                const chTo = heights.ceilingOf(next);

                // Can we step up from si onto next?
                // (Allow if current or unlocked height of si can step onto current or unlocked height of next)
                if ((fhToMin - fhFromMax) > stepDu) continue;
                // Symmetric drop limit: a drop bigger than a step cannot be climbed
                // back, so it must not be treated as a traversable corridor edge.
                // This is how the autopilot used to walk into unclimbable pits
                // (e.g. E1M3 sector 65: a 64-unit one-way drop with no way out).
                if ((fhFromMin - fhToMax) > stepDu) continue;
                if (!this._canTraverse(si, next, heights, levelData, stepH, fhToMin, fhFromMax, stepDu)) continue;

                // Check door / ceiling clearance.
                let nextDoorOpenable = false;
                if (isNextDoor) {
                    const liveGap = Math.min(chFrom, chTo) - Math.max(heights.floorOf(si), fhToMin);
                    if (liveGap >= minClearDu) {
                        nextDoorOpenable = true;
                    } else if (this._canOpenDoorFrom(next, si, ln, user, levelData, unlockedTags)) {
                        const openCh = this._doorOpenCeilDu(next, levelData);
                        if ((openCh - fhToMin) >= minClearDu) {
                            nextDoorOpenable = true;
                            allowedDoors.add(next);
                        }
                    }
                    if (!nextDoorOpenable) continue;
                } else {
                    const effChTo = chTo;
                    const effChFrom = isCurDoor ? Math.max(chFrom, this._doorOpenCeilDu(si, levelData)) : chFrom;
                    const openGap = Math.min(effChFrom, effChTo) - Math.max(fhFromMin, fhToMin);
                    if (openGap < minClearDu) continue;
                    if ((effChTo - fhToMin) < minClearDu) continue;
                }

                if (!reachable.has(next)) {
                    reachable.add(next);
                    prev.set(next, {from: si, line: ln});
                    queue.push(next);
                }
            }
        }
        return {reachable, allowedDoors, prev};
    }

    _canOpenDoorFrom(doorSi, fromSi, crossingLine, user, levelData, unlockedTags) {
        const sectors = levelData.sectors || [];
        const tag = sectors[doorSi]?.tag ?? 0;
        const navData = this._getNavData ? this._getNavData() : null;
        const props = navData?.doorProps?.[doorSi] ?? null;

        // If unlocked by a remote trigger in unlockedTags:
        if (tag !== 0 && unlockedTags.has(tag)) return true;

        // Crushers or close-stay doors are not opened by pressing E on them unless pressVariant.
        if (props && props.anim === 'crusher') return false;

        const faces = this._doorsBySector?.[doorSi] || [];
        for (const f of faces) {
            if (f.trigger === 'action') {
                // Must be on the front (siR) side or able to reach a front-side face from fromSi.
                if (f.ln.siR === fromSi || f.ln.siR === doorSi || f.ln.siL === fromSi) {
                    if (f.key === null || (user && user.hasItem(f.key))) {
                        return true;
                    }
                }
            } else if (f.trigger === 'proximity') {
                if (f.ln.siR === fromSi || f.ln.siL === fromSi) {
                    const inst = this._getInstance('door_' + doorSi);
                    if (!inst || !inst._animDone) return true;
                }
            }
        }
        // Fallback if navData wasn't supplied: check crossingLine.special.
        if (faces.length === 0 && crossingLine) {
            const spec = WadConstants.DOOR_BY_SPECIAL[crossingLine.special];
            if (spec && (spec.trigger === 'action' || spec.trigger === 'proximity')) {
                return (spec.key === null || (user && user.hasItem(spec.key)));
            }
        }
        return false;
    }

    _isOpenableDoor(doorSi, user, levelData) {
        const faces = this._doorsBySector?.[doorSi] || [];
        for (const f of faces) {
            if (f.trigger === 'action' || f.trigger === 'proximity') {
                if (f.key === null || (user && user.hasItem(f.key))) return true;
            }
        }
        return false;
    }

    _hasAnyTriggerForSector(si) {
        for (const t of (this._triggers || [])) {
            if (t.affectedSectors.some((a) => a.si === si)) return true;
        }
        return false;
    }

    _isStairUnlocked(si, unlockedTags, sectors) {
        for (const t of (this._triggers || [])) {
            if (!t.stairRule || !unlockedTags.has(t.tag)) continue;
            if (t.affectedSectors.some((a) => a.si === si)) return true;
        }
        return false;
    }

    // Lowest floor height a lift reaches: resting fh + min keyframe Y (Doom units).
    _estimateLiftTargetFh(si, heights, levelData) {
        const SCALE = WadConstants.SCALE;
        const restFh = levelData.restFh || {};
        const live = heights.floorOf(si);
        const base = restFh[si] ?? live;
        const code = (levelData.moverCodes && levelData.moverCodes[si] && levelData.moverCodes[si].floor) || ('lift_' + si);
        const inst = this._getInstance(code);
        let lowest = base;
        if (inst && Array.isArray(inst._animKeyframes)) {
            let minDy = 0;
            for (const kf of inst._animKeyframes) {
                const ty = (kf.translate && typeof kf.translate[1] === 'number') ? kf.translate[1] : 0;
                if (ty < minDy) minDy = ty;
            }
            lowest = base + (minDy / SCALE);
        }
        return Math.min(live, lowest);
    }

    _estimateStairTargetFh(si, unlockedTags, heights, levelData) {
        const live = heights.floorOf(si);
        for (const t of (this._triggers || [])) {
            if (!t.stairRule || !unlockedTags.has(t.tag)) continue;
            const entry = t.affectedSectors.find((a) => a.si === si);
            if (entry) {
                const baseSi = t.affectedSectors[0].si;
                const baseFh = heights.floorOf(baseSi);
                return baseFh + entry.stairIdx * t.stairRule.step;
            }
        }
        return live;
    }

    _estimateFloorUpTargetFh(si, unlockedTags, heights, levelData) {
        let best = heights.floorOf(si);
        for (const t of (this._triggers || [])) {
            if (!t.upRule || !unlockedTags.has(t.tag)) continue;
            if (!t.affectedSectors.some((a) => a.si === si)) continue;
            const rule = t.upRule;
            if (typeof rule.target === 'number') {
                best = Math.max(best, best + rule.target);
            } else if (rule.target === 'nextHigher') {
                let nextH = Infinity;
                for (const ln of (this._linesBySector[si] || [])) {
                    const other = (ln.siR === si) ? ln.siL : ln.siR;
                    if (other < 0) continue;
                    const ofh = heights.floorOf(other);
                    if (ofh > best + 0.5 && ofh < nextH) nextH = ofh;
                }
                if (isFinite(nextH)) best = Math.max(best, nextH);
            } else if (rule.target === 'lowestCeiling' || rule.target === 'lowestCeilingCrush') {
                let minC = heights.ceilingOf(si);
                for (const ln of (this._linesBySector[si] || [])) {
                    const other = (ln.siR === si) ? ln.siL : ln.siR;
                    if (other >= 0) minC = Math.min(minC, heights.ceilingOf(other));
                }
                if (rule.target === 'lowestCeilingCrush') minC -= 8;
                best = Math.max(best, minC);
            }
        }
        return best;
    }

    _planTriggerChain(startSi, targetSi, initialInfo, user, collision, heights, levelData, sim, playerR, playerH, stepH) {
        if (!this._triggers || this._triggers.length === 0) return null;

        const queue = [{
            unlockedTags: new Set(),
            info: initialInfo,
            chain: []
        }];
        const visitedKeys = new Set(['']);
        const MAX_DEPTH = 3;
        const MAX_STATES = 48;
        let expanded = 0;

        while (queue.length > 0 && expanded < MAX_STATES) {
            const state = queue.shift();
            expanded++;

            // Collect usable triggers reachable from state.info.reachable.
            for (const trig of this._triggers) {
                if (state.unlockedTags.has(trig.tag)) continue;
                if (!this._isTriggerUsable(trig, user, levelData)) continue;
                if (!this._isTriggerSectorReachable(trig, state.info.reachable)) continue;

                // For the very first trigger in the chain, verify we actually have a 2D path to it!
                if (state.chain.length === 0) {
                    const wps = this._buildTriggerStageWaypoints(
                        trig, state.info.allowedDoors, sim, user, collision, heights, levelData, playerR, playerH, stepH
                    );
                    if (wps === null) continue;
                }

                const nextTags = new Set(state.unlockedTags);
                nextTags.add(trig.tag);
                const key = [...nextTags].sort((a, b) => a - b).join(',');
                if (visitedKeys.has(key)) continue;
                visitedKeys.add(key);

                const nextInfo = this._findReachableSectors(startSi, nextTags, heights, levelData, user, playerH, stepH);
                const nextChain = [...state.chain, trig];
                if (nextInfo.reachable.has(targetSi)) {
                    return nextChain;
                }
                if (nextChain.length < MAX_DEPTH) {
                    queue.push({unlockedTags: nextTags, info: nextInfo, chain: nextChain});
                }
            }
        }
        return null;
    }

    // Key-seek: if the goal is behind keyed locked door(s), find a key pickup
    // for a needed key that is itself reachable now, and return waypoints to it.
    // `_stageHasMore` re-paths after the key is collected. (Staged key-finding.)
    _planKeySeek(startSi, targetSi, directInfo, user, collision, heights, levelData, sim, playerR, playerH, stepH) {
        // keys required by keyed doors not currently held
        const neededKeys = new Set();
        for (const faces of Object.values(this._doorsBySector || {})) {
            for (const f of faces) {
                if (f.key && (!user || !user.hasItem(f.key))) neededKeys.add(f.key);
            }
        }
        if (neededKeys.size === 0) return null;
        const reachableNow = directInfo.reachable;
        const keyPickups = this._keyPickups(sim, heights);
        if (keyPickups.length === 0) return null;

        for (const keyName of neededKeys) {
            for (const kp of keyPickups) {
                if (kp.key !== keyName) continue;
                if (user && user.hasItem(keyName)) continue;
                if (kp.si === null || !reachableNow.has(kp.si)) continue;   // key itself must be reachable now
                const path = this._plan2DPath(
                    user.x, user.z, user.y, kp.x, kp.z,
                    directInfo.allowedDoors, sim, user, collision, heights, levelData, playerR, playerH, stepH
                );
                if (path === null) continue;

                // Stage 1: path to key. Stage 2: path from key to goal assuming key is held.
                const mockUser = Object.create(user);
                mockUser.hasItem = (item) => item === keyName || user.hasItem(item);
                const keyInfo = this._findReachableSectors(kp.si, new Set(), heights, levelData, mockUser, playerH, stepH);
                let stage2 = null;
                if (keyInfo.reachable.has(targetSi)) {
                    stage2 = this._plan2DPath(
                        kp.x, kp.z, user.y,
                        this._targetWorld.x, this._targetWorld.z,
                        keyInfo.allowedDoors, sim, mockUser, collision, heights, levelData, playerR, playerH, stepH
                    );
                }
                // Only commit to this key if holding it actually opens a route
                // to the goal: either a direct path, or a trigger chain (e.g.
                // stairs/lift) that reaches it from the key. Otherwise the key
                // is a dead end for this target — try the next key/pickup.
                if (stage2 && stage2.length > 0) {
                    this._chain = [{wps: stage2, keyName, fromKey: true, keyX: kp.x, keyZ: kp.z}];
                    this._chainIndex = 0;
                    return path;
                }
                if (!keyInfo.reachable.has(targetSi)) {
                    const chain2 = this._planTriggerChain(kp.si, targetSi, keyInfo, mockUser, collision, heights, levelData, sim, playerR, playerH, stepH);
                    if (chain2 && chain2.length > 0) {
                        // Store chain as future stages (starting from key position).
                        this._chain = [{wps: null, keyName, fromKey: true, keyX: kp.x, keyZ: kp.z, chain: chain2, keyInfo}];
                        this._chainIndex = 0;
                        return path;
                    }
                }
                continue;
            }
        }
        return null;
    }

    // Key pickups currently in the level: {key, x, z, si}. Positions world units.
    _keyPickups(sim, heights) {
        const out = [];
        try {
            const level = (sim !== null && sim !== undefined) ? (sim._level ?? null) : null;
            const pickups = (level && typeof level.getPickups === 'function') ? (level.getPickups() || []) : [];
            const instances = (typeof loader !== 'undefined') ? loader.instances() : null;
            for (const pickup of pickups) {
                if ((pickup === null) || (pickup === undefined)) continue;
                const itemCode = ((pickup.effect !== null && pickup.effect !== undefined) ? (pickup.effect.item ?? null) : null);
                if ((itemCode === null) || (itemCode === '')) continue;
                const keyName = this._keyNameFor(itemCode);
                if (keyName === null) continue;
                if (!instances || typeof instances.idByCode !== 'function') continue;
                const id = instances.idByCode(pickup.code);
                if (id === null || id === undefined) continue;
                const inst = instances.get(id);
                if (!inst || typeof inst.getTransform !== 'function') continue;
                const pos = inst.getTransform().position;
                if ((pos === null) || (pos === undefined)) continue;
                let si = null;
                try { si = ((heights && typeof heights.sectorIndexAt === 'function') ? heights.sectorIndexAt(pos[0], pos[2]) : null); } catch (e) { si = null; }
                out.push({key: keyName, x: pos[0], z: pos[2], si});
            }
        } catch (e) { return []; }
        return out;
    }

    // Map a pickup item code to a door key name (blueKey/yellowKey/redKey).
    _keyNameFor(itemCode) {
        if ((itemCode === null) || (itemCode === undefined)) return null;
        const c = String(itemCode);
        if (c === 'blueKey' || c === 'key_blue' || c === 'bluekeycard' || c === 'blue_key') return 'blueKey';
        if (c === 'yellowKey' || c === 'key_yellow' || c === 'yellowkeycard' || c === 'yellow_key') return 'yellowKey';
        if (c === 'redKey' || c === 'key_red' || c === 'redkeycard' || c === 'red_key') return 'redKey';
        // match door key names case-insensitively as fallback
        for (const k of ['blueKey', 'yellowKey', 'redKey']) {
            if (c.toLowerCase() === k.toLowerCase()) return k;
        }
        return null;
    }

    _isTriggerUsable(trig, user, levelData) {
        if (trig.key && (!user || !user.hasItem(trig.key))) return false;
        if (trig.kind === 'switch') {
            const inter = this._getInteraction(trig.code);
            if (inter && inter._done) return false;
            return true;
        }
        const inst = this._getInstance(trig.code);
        if (inst && inst._animDone) return false;
        return true;
    }

    _isTriggerSectorReachable(trig, reachableSet) {
        if (trig.kind === 'switch') {
            return (trig.siR >= 0 && reachableSet.has(trig.siR));
        }
        return ((trig.siR >= 0 && reachableSet.has(trig.siR)) || (trig.siL >= 0 && reachableSet.has(trig.siL)));
    }

    _isTriggerActivated(trig, levelData) {
        if (trig.kind === 'switch') {
            const inter = this._getInteraction(trig.code);
            if (inter && (inter._state === true || inter._done === true)) return true;
        } else {
            const inst = this._getInstance(trig.code);
            if (inst && inst._animDone) return true;
        }
        // Also check if any affected mover is currently playing.
        const moverCodes = levelData.moverCodes || {};
        for (const a of trig.affectedSectors) {
            const entry = moverCodes[a.si];
            if (!entry) continue;
            const inst = this._getInstance(entry.floor || entry.door);
            if (inst && (inst._animPlaying || inst._animDone)) return true;
        }
        return false;
    }

    _areTriggerTargetsReady(trig, levelData, user) {
        const heights = levelData.heights;
        const moverCodes = levelData.moverCodes || {};
        const playerH = this._playerHeight(user);
        for (const a of trig.affectedSectors) {
            const entry = moverCodes[a.si];
            if (!entry) continue;
            if (entry.door) {
                const inst = this._getInstance(entry.door);
                if (!this._doorClear(a.si, heights, playerH) && inst && inst._animPlaying) return false;
            }
            if (entry.floor) {
                const inst = this._getInstance(entry.floor);
                if (inst && inst._animPlaying) {
                    // For lifts lowering to us, wait until within step height; for rising floors, wait until done rising.
                    if (entry.floor.startsWith('lift_')) {
                        const fy = heights.floorOf(a.si) * WadConstants.SCALE;
                        if ((fy - user.y) > this._stepHeight(user)) return false;
                    } else {
                        return false;
                    }
                }
            }
        }
        return true;
    }

    _buildTriggerStageWaypoints(trig, allowedDoors, sim, user, collision, heights, levelData, playerR, playerH, stepH) {
        if (!trig || !heights || !collision || !levelData || !user) return null;
        if (trig.kind === 'switch') {
            const stand = this._switchStandPoint(trig, collision, heights, playerR, playerH, stepH, user);
            if (stand === null) return null;
            const path = this._plan2DPath(
                user.x, user.z, user.y,
                stand.x, stand.z,
                allowedDoors, sim, user, collision, heights, levelData, playerR, playerH, stepH
            );
            if (path === null) return null;
            if (path.length > 0) {
                const last = path[path.length - 1];
                last.switchTrig = trig;
                last.lookX = stand.lookX;
                last.lookZ = stand.lookZ;
                last.radius = 0.35;
            }
            return path;
        }

        // Walk trigger: find approach point on near side and cross point on far side.
        const pair = this._walkCrossPoints(trig, collision, heights, playerR, playerH, stepH, user);
        if (pair === null) return null;
        const path = this._plan2DPath(
            user.x, user.z, user.y,
            pair.before.x, pair.before.z,
            allowedDoors, sim, user, collision, heights, levelData, playerR, playerH, stepH
        );
        if (path === null) return null;
        path.push({
            x: pair.after.x,
            z: pair.after.z,
            radius: 0.25,
            doorSi: null,
            walkTrig: trig
        });
        return path;
    }

    _switchStandPoint(trig, collision, heights, playerR, playerH, stepH, user) {
        const dx = trig.x2 - trig.x1;
        const dz = trig.z2 - trig.z1;
        const len = Math.hypot(dx, dz);
        if (len < 1e-4) return null;
        // Front (right) side normal: cross2d(v1, v2, p) <= 0.
        const nx = dz / len;
        const nz = -dx / len;
        // Try standing closest to the line first so angled/small switches are within reach.
        const dists = [playerR + 0.10, playerR + 0.18, playerR + 0.28, playerR + 0.45];
        const ts = [0.5, 0.35, 0.65, 0.2, 0.8];

        if (!heights || typeof heights.sectorIndexAt !== 'function') return null;
        for (const d of dists) {
            for (const t of ts) {
                const lx = trig.x1 + dx * t;
                const lz = trig.z1 + dz * t;
                const sx = lx + nx * d;
                const sz = lz + nz * d;
                const si = heights.sectorIndexAt(sx, sz);
                if (si === null) continue;
                const fy = collision.getFloor(sx, sz, playerR, heights.floorOf(si) * WadConstants.SCALE + stepH);
                if (fy === -Infinity) continue;
                if (this._pointClearStaticAndBoxes(collision, sx, sz, fy, playerR, playerH, stepH, user)) {
                    return {x: sx, z: sz, lookX: lx, lookZ: lz};
                }
            }
        }
        return null;
    }

    _walkCrossPoints(trig, collision, heights, playerR, playerH, stepH, user) {
        if (!heights || typeof heights.sectorIndexAt !== 'function' || !collision) return null;
        const dx = trig.x2 - trig.x1;
        const dz = trig.z2 - trig.z1;
        const len = Math.hypot(dx, dz);
        if (len < 1e-4) return null;
        const nx = dz / len;
        const nz = -dx / len;
        const d = 0.38;
        const sideR = {x: trig.midX + nx * d, z: trig.midZ + nz * d};
        const sideL = {x: trig.midX - nx * d, z: trig.midZ - nz * d};

        const clearPt = (pt) => {
            if (!heights || typeof heights.sectorIndexAt !== 'function') return false;
            const si = heights.sectorIndexAt(pt.x, pt.z);
            if (si === null) return false;
            const fy = collision.getFloor(pt.x, pt.z, playerR, heights.floorOf(si) * WadConstants.SCALE + stepH);
            if (fy === -Infinity) return false;
            return this._pointClearStaticAndBoxes(collision, pt.x, pt.z, fy, playerR, playerH, stepH, user);
        };
        if (!clearPt(sideR) || !clearPt(sideL)) return null;

        const dR = Math.hypot(sideR.x - user.x, sideR.z - user.z);
        const dL = Math.hypot(sideL.x - user.x, sideL.z - user.z);
        return (dR <= dL) ? {before: sideR, after: sideL} : {before: sideL, after: sideR};
    }

    _buildSectorSeq(prev, startSi, targetSi) {
        const seq = [];
        let cur = targetSi;
        while (cur !== startSi && prev.has(cur)) {
            const p = prev.get(cur);
            seq.push({si: cur, portal: {x: ((p.line.x1 + p.line.x2) / 2) * WadConstants.SCALE, z: ((p.line.y1 + p.line.y2) / 2) * WadConstants.SCALE}});
            cur = p.from;
        }
        seq.push({si: startSi, portal: null});
        seq.reverse();
        return seq;
    }

    // --- Dynamic Obstacles (Barrels, Decorations, Enemies, Projectiles) ----

    _stampDynamicObstacles(sim, user, collision, heights, playerR, playerH) {
        const g = this._grid;
        g.searchId++;
        const sid = g.searchId;
        g.dynBoxes = [];

        // Build lookup of monster records by instance for distinguishing barrels vs living enemies.
        const monsterByInst = new Map();
        if (sim && typeof sim.getMonsters === 'function') {
            for (const m of (sim.getMonsters() || [])) {
                if (m && m.inst) monsterByInst.set(m.inst, m);
            }
        }

        const stampBox = (cx, cz, half, yBottom, yTop, hardPad, softPad, softWeight) => {
            const totalR = half + playerR + Math.max(hardPad, softPad);
            const c0 = Math.max(0, Math.floor((cx - totalR - g.minX) / g.cell));
            const c1 = Math.min(g.cols - 1, Math.floor((cx + totalR - g.minX) / g.cell));
            const r0 = Math.max(0, Math.floor((cz - totalR - g.minZ) / g.cell));
            const r1 = Math.min(g.rows - 1, Math.floor((cz + totalR - g.minZ) / g.cell));

            const boxRec = {cx, cz, half: half + playerR + hardPad, yBottom, yTop};
            const boxIdx = g.dynBoxes.length;
            g.dynBoxes.push(boxRec);

            for (let r = r0; r <= r1; r++) {
                const wz = g.minZ + (r + 0.5) * g.cell;
                for (let c = c0; c <= c1; c++) {
                    const wx = g.minX + (c + 0.5) * g.cell;
                    const idx = r * g.cols + c;
                    const dx = Math.abs(wx - cx);
                    const dz = Math.abs(wz - cz);
                    if (dx < boxRec.half && dz < boxRec.half) {
                        g.dynBoxStamp[idx] = sid;
                    }
                    if (softWeight > 0) {
                        const dist = Math.hypot(wx - cx, wz - cz);
                        const softR = half + playerR + softPad;
                        if (dist < softR) {
                            const w = softWeight * (1 - dist / softR);
                            if (g.penaltyStamp[idx] !== sid) {
                                g.penaltyStamp[idx] = sid;
                                g.penaltyVal[idx] = w;
                            } else {
                                g.penaltyVal[idx] += w;
                            }
                        }
                    }
                }
            }
            return boxIdx;
        };

        const fistOn = this._fistOn(user);
        const killInst = this._killTargetInst;

        // 1. Collision boxes: solid decorations, burning barrels, exploding barrels, live monsters.
        for (const box of (collision._boxes || [])) {
            const m = monsterByInst.get(box.instance);
            if (m) {
                if (m.dead) continue;
                const isBarrel = (m.def && m.def.getCode && m.def.getCode() === 'barrel');
                if (isBarrel) {
                    stampBox(box.cx, box.cz, box.half, box.yBottom, box.yTop, 0.08, 0.38, 4.0);
                } else if (!fistOn && (box.instance !== killInst)) {
                    // Mobile living enemy: hard box + wide avoidance halo.
                    // Avoid enemies UNLESS fist is on; exclude the kill target.
                    stampBox(box.cx, box.cz, box.half, box.yBottom, box.yTop, 0.08, 0.85, 14.0);
                }
            } else {
                // Solid decoration (pillar, lamp, burning barrel, tree, hanging torso, etc.).
                stampBox(box.cx, box.cz, box.half, box.yBottom, box.yTop, 0.05, 0.15, 1.5);
            }
        }

        // 2. Other living players in coop / deathmatch.
        for (const other of (collision._users || [])) {
            if (!other || other === user || (other.isDead && other.isDead())) continue;
            const oh = (typeof other.getCurrentHeight === 'function') ? other.getCurrentHeight() : playerH;
            const or = (typeof other.getRadius === 'function') ? other.getRadius() : playerR;
            stampBox(other.x, other.z, or, other.y, other.y + oh, 0.05, 0.25, 4.0);
        }

        // 3. Active enemy projectiles. Avoid UNLESS fist is on.
        if (!fistOn && sim && typeof sim.getProjectiles === 'function') {
            for (const p of (sim.getProjectiles() || [])) {
                if (!p || p.ended || p.spot !== null) continue;
                if (DoomActorRef.isPlayer(p.owner)) continue;

                const dangerR = playerR + 0.55 + ((p.def?.splashDamage > 0) ? 0.5 : 0);
                if (p.def?.contactRadius > 0) {
                    stampBox(p.x, p.z, p.def.contactRadius, p.y - 0.5, p.y + 0.8, 0.15, 0.45, 20.0);
                    continue;
                }
                const speedTic = Math.hypot(p.vx, p.vz);
                if (speedTic < 1e-6) continue;
                const tMax = 45; // ~1.3 seconds ahead
                let travel = speedTic * tMax;
                const fullSpd = Math.hypot(p.vx, p.vy, p.vz) || 1;
                try {
                    const wallHit = collision.raycast(p.x, p.y, p.z, p.vx / fullSpd, p.vy / fullSpd, p.vz / fullSpd, travel * (fullSpd / speedTic));
                    if (wallHit !== null) {
                        travel = Math.min(travel, wallHit.dist * (speedTic / fullSpd));
                    }
                } catch (e) {}

                // Check vertical relevance over flight window.
                const tEnd = travel / speedTic;
                const y0 = p.y;
                const y1 = p.y + p.vy * tEnd;
                const minPy = Math.min(y0, y1) - ((p.def?.splashDamage > 0) ? 1.0 : 0.4);
                const maxPy = Math.max(y0, y1) + ((p.def?.splashDamage > 0) ? 1.0 : 0.4);
                if (maxPy < user.y - 0.3 || minPy > user.y + playerH + 0.5) continue;

                const ex = p.x + (p.vx / speedTic) * travel;
                const ez = p.z + (p.vz / speedTic) * travel;
                this._stampSegmentPenalty(p.x, p.z, ex, ez, dangerR, 28.0);
            }
        }
    }

    _stampSegmentPenalty(ax, az, bx, bz, radius, weight) {
        const g = this._grid;
        const sid = g.searchId;
        const c0 = Math.max(0, Math.floor((Math.min(ax, bx) - radius - g.minX) / g.cell));
        const c1 = Math.min(g.cols - 1, Math.floor((Math.max(ax, bx) + radius - g.minX) / g.cell));
        const r0 = Math.max(0, Math.floor((Math.min(az, bz) - radius - g.minZ) / g.cell));
        const r1 = Math.min(g.rows - 1, Math.floor((Math.max(az, bz) + radius - g.minZ) / g.cell));
        const rSq = radius * radius;

        for (let r = r0; r <= r1; r++) {
            const wz = g.minZ + (r + 0.5) * g.cell;
            for (let c = c0; c <= c1; c++) {
                const wx = g.minX + (c + 0.5) * g.cell;
                const d2 = WadGeometry.pointSegmentDistSq(wx, wz, ax, az, bx, bz);
                if (d2 >= rSq) continue;
                const d = Math.sqrt(d2);
                const w = weight * (1 - d / radius);
                const idx = r * g.cols + c;
                if (g.penaltyStamp[idx] !== sid) {
                    g.penaltyStamp[idx] = sid;
                    g.penaltyVal[idx] = w;
                } else {
                    g.penaltyVal[idx] += w;
                }
            }
        }
    }

    // --- 2D Grid A* + String Pulling ---------------------------------------

    _plan2DPath(startX, startZ, startFeetY, goalX, goalZ, allowedDoors, sim, user, collision, heights, levelData, playerR, playerH, stepH, _ignoreBoxes = false) {
        const g = this._grid;
        const sc = this._clampCol(Math.floor((startX - g.minX) / g.cell));
        const sr = this._clampRow(Math.floor((startZ - g.minZ) / g.cell));
        let gc   = this._clampCol(Math.floor((goalX  - g.minX) / g.cell));
        let gr   = this._clampRow(Math.floor((goalZ  - g.minZ) / g.cell));

        const startIdx = sr * g.cols + sc;
        let goalInfo = this._cellInfo(gc, gr, allowedDoors, collision, heights, levelData, playerR, playerH, stepH, false);
        if (!goalInfo.walkable) {
            const nearGoal = this._findNearestWalkableCell(gc, gr, goalX, goalZ, allowedDoors, collision, heights, levelData, playerR, playerH, stepH);
            if (nearGoal === null) return null;
            gc = nearGoal.c;
            gr = nearGoal.r;
        }
        const goalIdx = gr * g.cols + gc;

        if (startIdx === goalIdx) {
            return [{x: goalX, z: goalZ, radius: 0.35, doorSi: null}];
        }

        const sid = g.searchId;
        const aid = ++g.astarId;
        const heap = [];
        const pushHeap = (idx, f) => {
            heap.push({idx, f});
            let i = heap.length - 1;
            while (i > 0) {
                const p = (i - 1) >> 1;
                if (heap[p].f <= heap[i].f) break;
                const tmp = heap[p]; heap[p] = heap[i]; heap[i] = tmp;
                i = p;
            }
        };
        const popHeap = () => {
            const top = heap[0];
            const last = heap.pop();
            if (heap.length > 0) {
                heap[0] = last;
                let i = 0;
                const n = heap.length;
                while (true) {
                    let s = i;
                    const l = 2 * i + 1;
                    const r = 2 * i + 2;
                    if (l < n && heap[l].f < heap[s].f) s = l;
                    if (r < n && heap[r].f < heap[s].f) s = r;
                    if (s === i) break;
                    const tmp = heap[i]; heap[i] = heap[s]; heap[s] = tmp;
                    i = s;
                }
            }
            return top;
        };

        // Store per-cell evaluated floor/door cache for this search to avoid duplicate queries.
        const cellFloor = new Map();
        const cellDoor  = new Map();
        const startInfo = this._cellInfo(sc, sr, allowedDoors, collision, heights, levelData, playerR, playerH, stepH, true);
        const sFloor = (startInfo.floorY !== -Infinity) ? startInfo.floorY : startFeetY;
        cellFloor.set(startIdx, sFloor);
        cellDoor.set(startIdx, startInfo.doorSi);

        g.gStamp[startIdx] = aid;
        g.gScore[startIdx] = 0;
        g.parent[startIdx] = -1;
        pushHeap(startIdx, this._octile(sc, sr, gc, gr));

        const dirs = DoomMinimapClickLine.GRID_DIRS;
        let found = false;
        let expansions = 0;
        const MAX_EXPANSIONS = 32000;

        while (heap.length > 0 && expansions < MAX_EXPANSIONS) {
            const cur = popHeap();
            const curIdx = cur.idx;
            if (g.closedStamp[curIdx] === aid) continue;
            g.closedStamp[curIdx] = aid;
            expansions++;

            if (curIdx === goalIdx) {
                found = true;
                break;
            }

            const cc = curIdx % g.cols;
            const cr = (curIdx / g.cols) | 0;
            const curG = g.gScore[curIdx];
            const curFloor = cellFloor.get(curIdx);
            const nearStart = (Math.abs(cc - sc) <= 1 && Math.abs(cr - sr) <= 1);

            for (let d = 0; d < dirs.length; d++) {
                const [dc, dr, stepCost] = dirs[d];
                const nc = cc + dc;
                const nr = cr + dr;
                if (nc < 0 || nc >= g.cols || nr < 0 || nr >= g.rows) continue;
                const nIdx = nr * g.cols + nc;
                if (g.closedStamp[nIdx] === aid) continue;

                // Prevent corner cutting on diagonal moves: both adjacent cardinal cells must be walkable.
                if (dc !== 0 && dr !== 0) {
                    const c1Info = this._getCachedSearchCell(cc + dc, cr, cellFloor, cellDoor, allowedDoors, collision, heights, levelData, playerR, playerH, stepH, false);
                    if (!c1Info.walkable || (c1Info.floorY - curFloor) > stepH) continue;
                    const c2Info = this._getCachedSearchCell(cc, cr + dr, cellFloor, cellDoor, allowedDoors, collision, heights, levelData, playerR, playerH, stepH, false);
                    if (!c2Info.walkable || (c2Info.floorY - curFloor) > stepH) continue;
                }

                const allowSoftStart = nearStart && (nIdx !== goalIdx) && false;
                const nInfo = this._getCachedSearchCell(nc, nr, cellFloor, cellDoor, allowedDoors, collision, heights, levelData, playerR, playerH, stepH, allowSoftStart);
                if (!nInfo.walkable) continue;

                // Step up limit.
                if ((nInfo.floorY - curFloor) > (stepH + DoomMinimapClickLine.TRAVERSE_SLACK_WORLD)) continue;
                // Avoid lethal void drops (> 3m) if possible, add slight penalty for big drops (> 0.6m) so stairs are preferred.
                const drop = curFloor - nInfo.floorY;
                if (drop > 4.0) continue;

                let moveCost = stepCost;
                if (drop > stepH + 0.05) {
                    moveCost += drop * 1.5;
                }
                if (g.penaltyStamp[nIdx] === sid) {
                    moveCost += g.penaltyVal[nIdx];
                }

                const ng = curG + moveCost;
                if (g.gStamp[nIdx] !== aid || ng < g.gScore[nIdx]) {
                    g.gStamp[nIdx] = aid;
                    g.gScore[nIdx] = ng;
                    g.parent[nIdx] = curIdx;
                    pushHeap(nIdx, ng + this._octile(nc, nr, gc, gr));
                }
            }
        }

        if (!found) {
            // Dynamic obstacles (monsters, barrels, projectiles) are transient.
            // A single one parked in a corridor must not make the goal look
            // unreachable (this froze the bot on maps with crowded corridors,
            // e.g. E1M3). Retry the grid search ignoring them; static walls,
            // drops and doors are still fully enforced. If that still fails,
            // fall back to a validated portal path.
            if (!_ignoreBoxes) {
                this._grid.searchId++;
                return this._plan2DPath(startX, startZ, startFeetY, goalX, goalZ, allowedDoors, sim, user, collision, heights, levelData, playerR, playerH, stepH, true);
            }
            // Grid A* could not thread a cell path. If the sector graph says the
            // goal sector is reachable, fall back to a direct waypoint to the
            // goal (covers e.g. stepping forward + dropping down off a platform).
            const fb = this._directGoalFallback(sc, sr, startX, startZ, startFeetY, goalX, goalZ, allowedDoors, collision, heights, levelData, playerR, playerH, stepH, gc, gr, user);
            if (fb !== null) return fb;
            return null;
        }

        // Reconstruct raw cell waypoints.
        const rawIndices = [];
        let trace = goalIdx;
        while (trace !== -1) {
            rawIndices.push(trace);
            trace = g.parent[trace];
        }
        rawIndices.reverse();

        const rawPts = [{x: startX, z: startZ, floorY: sFloor, doorSi: null, fixed: true}];
        for (let i = 1; i < rawIndices.length - 1; i++) {
            const idx = rawIndices[i];
            const c = idx % g.cols;
            const r = (idx / g.cols) | 0;
            const dSi = cellDoor.get(idx) ?? null;
            rawPts.push({
                x: g.minX + (c + 0.5) * g.cell,
                z: g.minZ + (r + 0.5) * g.cell,
                floorY: cellFloor.get(idx),
                doorSi: dSi,
                fixed: false
            });
        }
        const gFloor = cellFloor.get(goalIdx) ?? sFloor;
        rawPts.push({x: goalX, z: goalZ, floorY: gFloor, doorSi: cellDoor.get(goalIdx) ?? null, fixed: true});

        // Annotate door entry waypoints (just before entering a closed openable door).
        const withDoors = this._annotateDoorApproaches(rawPts, allowedDoors, user, collision, heights, levelData, playerR, playerH, stepH);

        // String pull smooth corridors while keeping door/fixed points pinned.
        const smoothed = this._stringPull(withDoors, allowedDoors, collision, heights, levelData, playerR, playerH, stepH);

        // Return waypoints excluding start.
        const out = [];
        for (let i = 1; i < smoothed.length; i++) {
            const p = smoothed[i];
            out.push({
                x: p.x,
                z: p.z,
                radius: p.radius ?? 0.35,
                doorSi: p.doorSi ?? null,
                doorTrigger: p.doorTrigger ?? null,
                lookX: p.lookX ?? null,
                lookZ: p.lookZ ?? null,
                switchTrig: p.switchTrig ?? null,
                walkTrig: p.walkTrig ?? null,
                waitPlatformSi: p.waitPlatformSi ?? null
            });
        }
        return out;
    }

    _directGoalFallback(sc, sr, startX, startZ, startFeetY, goalX, goalZ, allowedDoors, collision, heights, levelData, playerR, playerH, stepH, gc, gr, user) {
        try {
            let si = null, targetSi = null;
            try { si = heights.sectorIndexAt(startX, startZ); } catch (e) { si = null; }
            try { targetSi = heights.sectorIndexAt(goalX, goalZ); } catch (e) { targetSi = null; }
            if (si === null || targetSi === null) return null;
            // Use the REAL user (keyed doors must check user.hasItem, not auto-open).
            // Reachability must be provable with what's actually unlocked NOW.
            const userLike = (user !== null && user !== undefined)
                ? user
                : {x: startX, z: startZ, y: startFeetY, hasItem: () => false};
            const info = this._findReachableSectors(si, new Set(), heights, levelData, userLike, playerH, stepH);
            if (!info.reachable.has(targetSi)) return null;
            // goal cell itself must be standable
            const gInfo = this._cellInfo(gc, gr, allowedDoors, collision, heights, levelData, playerR, playerH, stepH, false);
            if (!gInfo.walkable) return null;

            // Break the trip into staged sub-paths through sector portals, but
            // only keep a straight segment when it is an actually walkable
            // corridor. A drop is allowed on the final segment into the goal
            // (one-way drop-off); every intermediate segment must stay on the
            // same walkable level, so we never shortcut across a wall or a
            // ledge into a pit the player cannot leave.
            const SCALE = WadConstants.SCALE;
            const floorAt = (x, z) => {
                let s = null;
                try { s = heights.sectorIndexAt(x, z); } catch (e) { s = null; }
                return (s === null) ? 0 : heights.floorOf(s) * SCALE;
            };
            const seq = this._buildSectorSeq(info.prev, si, targetSi);
            const pts = [{x: startX, z: startZ, floorY: startFeetY}];
            if (seq.length > 1) {
                for (let k = 1; k < seq.length; k++) {
                    const portal = seq[k].portal;
                    if ((portal === null) || (portal === undefined)) continue;
                    pts.push({x: portal.x, z: portal.z, floorY: floorAt(portal.x, portal.z)});
                }
            }
            pts.push({x: goalX, z: goalZ, floorY: floorAt(goalX, goalZ)});

            for (let i = 0; i < pts.length - 1; i++) {
                const isFinal = (i === pts.length - 2);
                if (!this._isSafeCorridor(pts[i], pts[i + 1], allowedDoors, collision, heights, playerR, playerH, stepH, isFinal)) {
                    return null;
                }
            }

            const out = [];
            for (let i = 1; i < pts.length; i++) {
                out.push({x: pts[i].x, z: pts[i].z, radius: 0.35, doorSi: null});
            }
            return out;
        } catch (e) { return null; }
    }

    _getCachedSearchCell(c, r, cellFloor, cellDoor, allowedDoors, collision, heights, levelData, playerR, playerH, stepH, allowBoxOverlap) {
        const idx = r * this._grid.cols + c;
        if (cellFloor.has(idx)) {
            const fy = cellFloor.get(idx);
            return {walkable: fy !== -Infinity, floorY: fy, doorSi: cellDoor.get(idx) ?? null};
        }
        const info = this._cellInfo(c, r, allowedDoors, collision, heights, levelData, playerR, playerH, stepH, allowBoxOverlap);
        cellFloor.set(idx, info.walkable ? info.floorY : -Infinity);
        cellDoor.set(idx, info.doorSi);
        return info;
    }

    _cellInfo(c, r, allowedDoors, collision, heights, levelData, playerR, playerH, stepH, allowBoxOverlap) {
        const g = this._grid;
        const idx = r * g.cols + c;
        const wx = g.minX + (c + 0.5) * g.cell;
        const wz = g.minZ + (r + 0.5) * g.cell;

        let si = g.sectorId[idx];
        if (si === -2) {
            const found = heights.sectorIndexAt(wx, wz);
            si = (found === null) ? -1 : found;
            g.sectorId[idx] = si;
        }
        if (si < 0) return {walkable: false, floorY: -Infinity, doorSi: null};

        const moverCodes = levelData.moverCodes || {};
        const isMover = !!(moverCodes[si] && (moverCodes[si].floor || moverCodes[si].door));
        const isAllowedDoor = allowedDoors.has(si);

        // Static walkability check (cached permanently for non-mover cells).
        let floorY = -Infinity;
        let ceilY = Infinity;
        if (g.staticState[idx] === 0) {
            const staticOk = this._evalStaticCell(idx, wx, wz, si, collision, heights, playerR, playerH, stepH);
            if (!staticOk && !isAllowedDoor) {
                return {walkable: false, floorY: -Infinity, doorSi: null};
            }
        }
        // Don't permanently trust cached static results for movers or sectors
        // whose floor changed since sampling (stairs/lifts rising). A stale
        // "walkable" cache keeps the OLD floorY, which makes risen stairs look
        // like an 88u step at the top landing (E1M3 sector 13->14).
        const fhNow = heights.floorOf(si) * WadConstants.SCALE;
        const cachedFloor = g.staticFloor[idx];
        const floorChanged = (cachedFloor === -Infinity) || (Math.abs(fhNow - cachedFloor) > 0.05);
        if ((g.staticState[idx] === 2 || g.staticState[idx] === 1) && !isAllowedDoor && (isMover || floorChanged)) {
            g.staticState[idx] = 0;
            g.staticFloor[idx] = -Infinity;
            g.staticCeil[idx] = Infinity;
        }
        if (g.staticState[idx] === 2 && !isAllowedDoor) {
            return {walkable: false, floorY: -Infinity, doorSi: null};
        }

        floorY = g.staticFloor[idx];
        ceilY  = g.staticCeil[idx];

        // If mover sector or near any dynamic collider, evaluate live mover state.
        if (isMover || this._nearAnyDynamic(wx, wz, playerR, collision)) {
            if (isAllowedDoor) {
                floorY = heights.floorOf(si) * WadConstants.SCALE;
                const openCh = this._doorOpenCeilDu(si, levelData) * WadConstants.SCALE;
                if (isFinite(openCh) && (openCh - floorY) < playerH) {
                    return {walkable: false, floorY: -Infinity, doorSi: null};
                }
                if (!this._pointClearWallsIgnoringDoors(collision, wx, wz, floorY, playerR, playerH, stepH, allowedDoors)) {
                    return {walkable: false, floorY: -Infinity, doorSi: null};
                }
            } else {
                const fh = heights.floorOf(si) * WadConstants.SCALE;
                floorY = collision.getFloor(wx, wz, playerR, fh + DoomMinimapClickLine.TRAVERSE_SLACK_WORLD);
                if (floorY === -Infinity) return {walkable: false, floorY: -Infinity, doorSi: null};
                ceilY = collision.getCeiling(wx, wz, playerR, floorY + 0.05);
                if (isFinite(ceilY) && (ceilY - floorY) < playerH) {
                    return {walkable: false, floorY: -Infinity, doorSi: null};
                }
                if (!this._pointClearWallsIgnoringDoors(collision, wx, wz, floorY, playerR, playerH, stepH, allowedDoors)) {
                    return {walkable: false, floorY: -Infinity, doorSi: null};
                }
            }
        }

        // Keep the static cache in sync with live mover (stair/lift) floors so a
        // risen stair isn't later rejected as an 88u step at the top landing.
        if (isMover) {
            g.staticFloor[idx] = floorY;
            g.staticCeil[idx]  = ceilY;
            g.staticState[idx] = 1;
        }

        // Dynamic box blockers (barrels, pillars, living monsters, other players), height-checked!
        if (!allowBoxOverlap && g.dynBoxStamp[idx] === g.searchId) {
            for (const bx of g.dynBoxes) {
                if (floorY >= bx.yTop || (floorY + playerH) <= bx.yBottom) continue;
                if (Math.abs(wx - bx.cx) < bx.half && Math.abs(wz - bx.cz) < bx.half) {
                    return {walkable: false, floorY: -Infinity, doorSi: null};
                }
            }
        }

        return {walkable: true, floorY, doorSi: isAllowedDoor ? si : null};
    }

    _evalStaticCell(idx, wx, wz, si, collision, heights, playerR, playerH, stepH) {
        const g = this._grid;
        const fh = heights.floorOf(si) * WadConstants.SCALE;
        // Cap maxY just above this cell's own floor: a neighbouring higher sector
        // must not be returned here, or its height inflates curFloor and lets A*
        // step into a sector whose floor is out of reach. (fh + stepH would include it.)
        const probeMaxY = fh + DoomMinimapClickLine.TRAVERSE_SLACK_WORLD;
        const floorY = (typeof collision._findFloor === 'function')
            ? collision._findFloor(wx, wz, playerR, probeMaxY, Collision.DYN_NONE).y
            : collision.getFloor(wx, wz, playerR, probeMaxY);

        if (floorY === -Infinity) {
            g.staticState[idx] = 2;
            g.staticFloor[idx] = -Infinity;
            g.staticCeil[idx]  = Infinity;
            return false;
        }
        const ceilY = (typeof collision._findCeiling === 'function')
            ? collision._findCeiling(wx, wz, playerR, floorY + 0.05, Collision.DYN_NONE)
            : collision.getCeiling(wx, wz, playerR, floorY + 0.05);

        g.staticFloor[idx] = floorY;
        g.staticCeil[idx]  = ceilY;

        if (isFinite(ceilY) && (ceilY - floorY) < playerH) {
            g.staticState[idx] = 2;
            return false;
        }
        if (!this._pointClearStaticOnly(collision, wx, wz, floorY, playerR, playerH, stepH)) {
            g.staticState[idx] = 2;
            return false;
        }
        g.staticState[idx] = 1;
        return true;
    }

    _nearAnyDynamic(wx, wz, playerR, collision) {
        for (const dc of (collision._dynamic || [])) {
            const dx = wx - dc.centerWorld[0];
            const dz = wz - dc.centerWorld[2];
            const r = playerR + dc.bRadius + 0.1;
            if ((dx * dx + dz * dz) <= (r * r)) return true;
        }
        return false;
    }

    _pointClearStaticOnly(collision, x, z, feetY, playerR, playerH, stepH) {
        try {
            if (typeof collision._gatherWalls === 'function' && typeof collision._resolveWallFrom === 'function') {
                const tris = collision._wallScratch;
                const count = collision._gatherWalls(x, z, 0, 0, playerR, tris, false);
                const res = collision._resolveWallFrom(x, z, 0, 0, playerR, feetY, playerH, tris, count, stepH);
                return (Math.abs(res.x - x) <= 1e-3) && (Math.abs(res.z - z) <= 1e-3);
            }
            const res = collision.resolveWall(x, z, 0, 0, playerR, feetY, playerH, stepH);
            return (Math.abs(res.x - x) <= 1e-3) && (Math.abs(res.z - z) <= 1e-3);
        } catch (e) { return true; }
    }

    _pointClearWallsIgnoringDoors(collision, x, z, feetY, playerR, playerH, stepH, allowedDoors) {
        try {
            if (typeof collision._gatherWalls === 'function' && typeof collision._resolveWallFrom === 'function') {
                const tris = collision._wallScratch;
                let count = collision._gatherWalls(x, z, 0, 0, playerR, tris, false);
                const killInst = this._killTargetInst;
                for (const dc of (collision._dynamic || [])) {
                    if (dc.instance.isCrushPassable()) continue;
                    if ((killInst !== null && killInst !== undefined) && (dc.instance === killInst)) continue; // exclude kill target
                    const code = dc.instance.getCode();
                    if (code && code.startsWith('door_')) {
                        const doorSi = Number(code.slice(5));
                        if (allowedDoors && allowedDoors.has(doorSi)) continue;
                    }
                    for (const tri of dc.walls) {
                        tris[count++] = tri;
                    }
                }
                const res = collision._resolveWallFrom(x, z, 0, 0, playerR, feetY, playerH, tris, count, stepH);
                return (Math.abs(res.x - x) <= 1e-3) && (Math.abs(res.z - z) <= 1e-3);
            }
            const res = collision.resolveWall(x, z, 0, 0, playerR, feetY, playerH, stepH);
            return (Math.abs(res.x - x) <= 1e-3) && (Math.abs(res.z - z) <= 1e-3);
        } catch (e) { return true; }
    }

    _pointClearStaticAndBoxes(collision, x, z, feetY, playerR, playerH, stepH, self = null) {
        if (!this._pointClearStaticOnly(collision, x, z, feetY, playerR, playerH, stepH)) return false;
        const headY = feetY + playerH;
        const killInst = this._killTargetInst;
        const avoidEnemies = !this._fistOn(self);
        for (const box of (collision._boxes || [])) {
            // Exclude kill target; don't block on living enemies when fist is on.
            if ((killInst !== null && killInst !== undefined) && (box.instance === killInst)) continue;
            if (!avoidEnemies && this._isLivingEnemyBox(box)) continue;
            if (feetY >= box.yTop || headY <= box.yBottom) continue;
            const reach = box.half + playerR;
            if (Math.abs(x - box.cx) < reach && Math.abs(z - box.cz) < reach) return false;
        }
        for (const u of (collision._users || [])) {
            if (!u || u === self || (u.isDead && u.isDead())) continue;
            const uh = (typeof u.getCurrentHeight === 'function') ? u.getCurrentHeight() : playerH;
            if (feetY >= u.y + uh || headY <= u.y) continue;
            const ur = (typeof u.getRadius === 'function') ? u.getRadius() : playerR;
            if (Math.abs(x - u.x) < (ur + playerR) && Math.abs(z - u.z) < (ur + playerR)) return false;
        }
        return true;
    }

    _findNearestWalkableCell(gc, gr, wx, wz, allowedDoors, collision, heights, levelData, playerR, playerH, stepH) {
        const g = this._grid;
        let best = null, bestD = Infinity;
        for (let rad = 1; rad <= 4; rad++) {
            for (let dr = -rad; dr <= rad; dr++) {
                for (let dc = -rad; dc <= rad; dc++) {
                    if (Math.abs(dc) !== rad && Math.abs(dr) !== rad) continue;
                    const c = gc + dc, r = gr + dr;
                    if (c < 0 || c >= g.cols || r < 0 || r >= g.rows) continue;
                    const info = this._cellInfo(c, r, allowedDoors, collision, heights, levelData, playerR, playerH, stepH, false);
                    if (!info.walkable) continue;
                    const cx = g.minX + (c + 0.5) * g.cell;
                    const cz = g.minZ + (r + 0.5) * g.cell;
                    const d = (cx - wx) * (cx - wx) + (cz - wz) * (cz - wz);
                    if (d < bestD) { bestD = d; best = {c, r}; }
                }
            }
            if (best !== null) return best;
        }
        return null;
    }

    _annotateDoorApproaches(pts, allowedDoors, user, collision, heights, levelData, playerR, playerH, stepH) {
        if (allowedDoors.size === 0 || pts.length < 2) return pts;
        const SCALE = WadConstants.SCALE;
        const out = [pts[0]];
        let activeDoor = null;

        for (let i = 1; i < pts.length; i++) {
            const prev = out[out.length - 1];
            const cur = pts[i];
            let crossedDoor = cur.doorSi;
            if (crossedDoor === null) {
                for (const dSi of allowedDoors) {
                    if (dSi === activeDoor) continue;
                    const faces = this._doorsBySector?.[dSi] || [];
                    for (const f of faces) {
                        if (WadGeometry.segmentsCross(
                            prev.x, prev.z, cur.x, cur.z,
                            f.ln.x1 * SCALE, f.ln.y1 * SCALE, f.ln.x2 * SCALE, f.ln.y2 * SCALE)) {
                            crossedDoor = dSi;
                            break;
                        }
                    }
                    if (crossedDoor !== null) break;
                }
            }
            if (crossedDoor !== null && crossedDoor !== activeDoor && !this._doorClear(crossedDoor, heights, playerH)) {
                activeDoor = crossedDoor;
                const app = this._computeDoorApproach(crossedDoor, prev, user, collision, heights, playerR, playerH, stepH);
                if (app !== null) {
                    out.push({
                        x: app.x, z: app.z, floorY: prev.floorY,
                        doorSi: crossedDoor, doorTrigger: app.trigger,
                        lookX: app.lookX, lookZ: app.lookZ,
                        radius: 0.35, fixed: true
                    });
                    if (cur.doorSi === crossedDoor) continue;
                }
            } else if (crossedDoor === null) {
                activeDoor = null;
            }
            out.push(cur);
        }
        return out;
    }

    _computeDoorApproach(doorSi, fromPt, user, collision, heights, playerR, playerH, stepH) {
        const SCALE = WadConstants.SCALE;
        const faces = this._doorsBySector?.[doorSi] || [];
        let best = null, bestD = Infinity;
        for (const f of faces) {
            if (f.trigger !== 'action' && f.trigger !== 'proximity') continue;
            if (f.key && (!user || !user.hasItem(f.key))) continue;
            const mx = ((f.ln.x1 + f.ln.x2) / 2) * SCALE;
            const mz = ((f.ln.y1 + f.ln.y2) / 2) * SCALE;
            const d = Math.hypot(mx - fromPt.x, mz - fromPt.z);
            if (d < bestD) { bestD = d; best = f; }
        }
        if (best === null) return null;

        const x1 = best.ln.x1 * SCALE, z1 = best.ln.y1 * SCALE;
        const x2 = best.ln.x2 * SCALE, z2 = best.ln.y2 * SCALE;
        const mx = (x1 + x2) / 2, mz = (z1 + z2) / 2;
        const dx = x2 - x1, dz = z2 - z1;
        const len = Math.hypot(dx, dz) || 1;
        const nx = dz / len, nz = -dx / len; // front-side normal (cross2d <= 0)

        if (best.trigger === 'proximity') {
            return {x: mx, z: mz, trigger: 'proximity', lookX: mx, lookZ: mz};
        }

        const reach = Math.min(WadConstants.USE_REACH - 0.18, playerR + 0.35);
        const ax = mx + nx * reach;
        const az = mz + nz * reach;
        const fy = this._floorYAt(ax, az, heights, fromPt.floorY);
        if (fy !== -Infinity && this._pointClearStaticAndBoxes(collision, ax, az, fy, playerR, playerH, stepH, user)) {
            return {x: ax, z: az, trigger: 'action', lookX: mx, lookZ: mz};
        }
        return {x: fromPt.x, z: fromPt.z, trigger: 'action', lookX: mx, lookZ: mz};
    }

    _stringPull(pts, allowedDoors, collision, heights, levelData, playerR, playerH, stepH) {
        if (pts.length <= 2) return pts;
        const out = [pts[0]];
        let i = 0;
        while (i < pts.length - 1) {
            let farthest = i + 1;
            if (!pts[i].fixed) {
                // Keep special/fixed waypoints pinned: don't skip past any fixed point.
                let limit = pts.length - 1;
                for (let k = i + 1; k < pts.length; k++) {
                    if (pts[k].fixed || pts[k].doorSi !== null) {
                        limit = k;
                        break;
                    }
                }
                for (let j = limit; j > i + 1; j--) {
                    if (this._isSafeCorridor(pts[i], pts[j], allowedDoors, collision, heights, playerR, playerH, stepH)) {
                        farthest = j;
                        break;
                    }
                }
            } else {
                let limit = pts.length - 1;
                for (let k = i + 1; k < pts.length; k++) {
                    if (pts[k].fixed || pts[k].doorSi !== null) {
                        limit = k;
                        break;
                    }
                }
                for (let j = limit; j > i + 1; j--) {
                    if (this._isSafeCorridor(pts[i], pts[j], allowedDoors, collision, heights, playerR, playerH, stepH)) {
                        farthest = j;
                        break;
                    }
                }
            }
            out.push(pts[farthest]);
            i = farthest;
        }
        return out;
    }

    _isSafeCorridor(a, b, allowedDoors, collision, heights, playerR, playerH, stepH, allowDrop = false) {
        const g = this._grid;
        const sid = g.searchId;
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const dist = Math.hypot(dx, dz);
        if (dist < 1e-4) return true;
        const steps = Math.max(2, Math.ceil(dist / 0.14));
        // Accurate starting floor from the sector under `a`, not a neighbor-radius
        // pickup (_findFloor with playerR can return an adjacent higher sector).
        let curFloor = a.floorY;
        try {
            const aSi = heights.sectorIndexAt(a.x, a.z);
            if (aSi !== null) curFloor = heights.floorOf(aSi) * WadConstants.SCALE;
        } catch (e) {}
        // A straight shortcut may only cross walkable steps, never a ledge: a
        // drop bigger than the step height cannot be climbed back, so pulling a
        // line across it would strand the player (e.g. into a floor-0 pit).
        const maxStepUp   = stepH + DoomMinimapClickLine.TRAVERSE_SLACK_WORLD;
        const maxStepDown = allowDrop ? Infinity : maxStepUp;

        for (let s = 1; s <= steps; s++) {
            const t = s / steps;
            const px = a.x + dx * t;
            const pz = a.z + dz * t;

            const c = this._clampCol(Math.floor((px - g.minX) / g.cell));
            const r = this._clampRow(Math.floor((pz - g.minZ) / g.cell));
            const idx = r * g.cols + c;
            // Do not string-pull across enemy/projectile danger halos unless endpoint is already inside.
            if (g.penaltyStamp[idx] === sid && g.penaltyVal[idx] > 3.0 && s > 1 && s < steps) {
                return false;
            }

            const si = heights.sectorIndexAt(px, pz);
            if (si === null) return false;
            const isAllowedDoor = allowedDoors.has(si);

            let fy;
            if (isAllowedDoor) {
                fy = heights.floorOf(si) * WadConstants.SCALE;
            } else {
                // Sector rest floor under the sample.
                const sectorFh = heights.floorOf(si) * WadConstants.SCALE;
                // Query the TRUE floor at the sample point itself (radius 0).
                // A player-radius probe also sees the higher neighbouring sector
                // within the player's footprint, which masks a drop into a lower
                // sector and used to let string-pull shortcut off a ledge into a
                // pit. maxY stays Infinity so an unclimbable step up is still
                // caught by the step check below.
                const probe = collision.getFloor(px, pz, 0, Infinity);
                fy = (probe === -Infinity) ? sectorFh : Math.max(sectorFh, probe);
                const cy = collision.getCeiling(px, pz, playerR, fy + 0.05);
                if (isFinite(cy) && (cy - fy) < playerH) return false;
            }
            if ((fy - curFloor) > maxStepUp) return false;
            if ((curFloor - fy) > maxStepDown) return false; // never string-pull over a ledge/drop

            if (!this._pointClearWallsIgnoringDoors(collision, px, pz, fy, playerR + 0.03, playerH, stepH, allowedDoors)) {
                return false;
            }
            if (g.dynBoxStamp[idx] === sid || collision._boxes.length > 0) {
                const headY = fy + playerH;
                for (const bx of g.dynBoxes) {
                    if (fy >= bx.yTop || headY <= bx.yBottom) continue;
                    if (Math.abs(px - bx.cx) < bx.half && Math.abs(pz - bx.cz) < bx.half) return false;
                }
            }
            curFloor = fy;
        }
        return true;
    }

    // --- Reactive Enemy Projectile Dodging ---------------------------------

    _computeProjectileDodge(user, collision, sim, heights, playerR, playerH, stepH) {
        if (this._fistOn(user)) return null;   // no projectile avoidance when fist is on
        if (!sim || typeof sim.getProjectiles !== 'function') return null;
        const projectiles = sim.getProjectiles();
        if (!projectiles || projectiles.length === 0) return null;

        let bestThreat = null;
        let bestUrgency = Infinity;

        for (const p of projectiles) {
            if (!p || p.ended || p.spot !== null) continue;
            if (DoomActorRef.isPlayer(p.owner)) continue;

            // Standing floor-fire check.
            if (p.def?.contactRadius > 0) {
                const d = Math.hypot(user.x - p.x, user.z - p.z);
                const safeR = p.def.contactRadius + playerR + 0.35;
                if (d < safeR && d < bestUrgency) {
                    bestUrgency = d;
                    const ax = (d > 1e-4) ? (user.x - p.x) / d : 1;
                    const az = (d > 1e-4) ? (user.z - p.z) / d : 0;
                    bestThreat = {px: -az, pz: ax, awayX: ax, awayZ: az};
                }
                continue;
            }

            const v2 = p.vx * p.vx + p.vz * p.vz;
            if (v2 < 1e-8) continue;
            const speedTic = Math.sqrt(v2);

            const rx = user.x - p.x;
            const rz = user.z - p.z;
            const tClosest = (rx * p.vx + rz * p.vz) / v2; // in tics
            if (tClosest < -2 || tClosest > 38) continue;

            const tClamped = Math.max(0, tClosest);
            const cx = p.x + p.vx * tClamped;
            const cz = p.z + p.vz * tClamped;
            const cy = p.y + p.vy * tClamped;
            if (cy < user.y - 0.5 || cy > user.y + playerH + 0.5) continue;

            const dPerp = Math.hypot(user.x - cx, user.z - cz);
            const safeDist = playerR + 0.45 + ((p.def?.splashDamage > 0) ? 0.5 : 0);
            if (dPerp >= safeDist) continue;

            // Confirm line-of-sight from projectile to closest approach (not behind a wall).
            const distToApproach = speedTic * tClamped;
            const fullSpd = Math.hypot(p.vx, p.vy, p.vz) || 1;
            try {
                const hit = collision.raycast(p.x, p.y, p.z, p.vx / fullSpd, p.vy / fullSpd, p.vz / fullSpd, distToApproach * (fullSpd / speedTic));
                if (hit !== null) continue;
            } catch (e) {}

            if (tClamped < bestUrgency) {
                bestUrgency = tClamped;
                // Perpendiculars to projectile velocity.
                const ux = p.vx / speedTic;
                const uz = p.vz / speedTic;
                const leftX = -uz, leftZ = ux;
                const sideSign = ((rx * leftX + rz * leftZ) >= 0) ? 1 : -1;
                bestThreat = {
                    awayX: leftX * sideSign,
                    awayZ: leftZ * sideSign,
                    altX: -leftX * sideSign,
                    altZ: -leftZ * sideSign
                };
            }
        }

        if (bestThreat === null) return null;

        // Verify dodge direction doesn't run into a wall, barrel, or cliff.
        const canDodge = (dx, dz) => {
            for (const d of [0.35, 0.7]) {
                const tx = user.x + dx * d;
                const tz = user.z + dz * d;
                const fy = collision.getFloor(tx, tz, playerR, user.y + stepH);
                if (fy === -Infinity || (fy - user.y) > stepH || (user.y - fy) > 0.8) return false;
                const cy = collision.getCeiling(tx, tz, playerR, fy + 0.05);
                if (isFinite(cy) && (cy - fy) < playerH) return false;
                if (!this._pointClearStaticAndBoxes(collision, tx, tz, fy, playerR, playerH, stepH, user)) return false;
            }
            return true;
        };

        if (canDodge(bestThreat.awayX, bestThreat.awayZ)) {
            return {x: bestThreat.awayX, z: bestThreat.awayZ};
        }
        if (bestThreat.altX !== undefined && canDodge(bestThreat.altX, bestThreat.altZ)) {
            return {x: bestThreat.altX, z: bestThreat.altZ};
        }
        return null;
    }

    // --- Small Helpers -----------------------------------------------------

    _canTraverse(fromSi, toSi, heights, levelData, stepH = WadConstants.ACTOR_STEP_HEIGHT, fhToMin = null, fhFromMax = null, stepDu = null) {
        if (fromSi === null || fromSi === undefined || toSi === null || toSi === undefined) return false;
        let fhFrom, fhTo;
        try {
            fhFrom = heights.floorOf(fromSi);
            fhTo   = heights.floorOf(toSi);
        } catch (e) { return false; }
        if (!isFinite(fhFrom) || !isFinite(fhTo)) return false;
        // Step-up limit (Doom units). On EFFECTIVE heights when provided
        // (effFloorMin/effFloorMax incl. mover-lowered/raised + unlocked tags),
        // NOT raw heights.floorOf — a lowered lift sector must be enterable.
        const effTo   = (fhToMin !== null && fhToMin !== undefined) ? fhToMin : fhTo;
        const effFrom = (fhFromMax !== null && fhFromMax !== undefined) ? fhFromMax : fhFrom;
        const limit   = (stepDu !== null && stepDu !== undefined) ? stepDu : this._traverseStepDu(stepH);
        if ((effTo - effFrom) > limit) return false;
        return true;
    }

    _traverseStepDu(stepH = WadConstants.ACTOR_STEP_HEIGHT) {
        const base = ((stepH !== undefined && stepH !== null) ? stepH : WadConstants.ACTOR_STEP_HEIGHT) / WadConstants.SCALE;
        return base + DoomMinimapClickLine.TRAVERSE_SLACK_DU;
    }

    _traverseStepWorld(stepH) {
        return Math.min(stepH + DoomMinimapClickLine.TRAVERSE_SLACK_WORLD, DoomMinimapClickLine.TRAVERSE_MAX_WORLD);
    }

    _floorYAt(x, z, heights, hintY) {
        const si = heights.sectorIndexAt(x, z);
        if (si === null) return -Infinity;
        return heights.floorOf(si) * WadConstants.SCALE;
    }

    _doorOpenCeilDu(si, levelData) {
        const fh = levelData.doorFloorH?.[si] ?? levelData.heights.floorOf(si);
        const inst = this._getInstance('door_' + si);
        if (inst && Array.isArray(inst._animKeyframes) && inst._animKeyframes.length > 0) {
            let maxDy = 0;
            for (const kf of inst._animKeyframes) {
                if (kf.translate && kf.translate[1] > maxDy) maxDy = kf.translate[1];
            }
            if (maxDy > 0) return fh + (maxDy / WadConstants.SCALE);
        }
        let minCh = Infinity;
        for (const ln of (this._linesBySector?.[si] || [])) {
            const other = (ln.siR === si) ? ln.siL : ln.siR;
            if (other >= 0) {
                const och = levelData.sectors[other]?.ch;
                if (och !== undefined && och > fh && och < minCh) minCh = och;
            }
        }
        return isFinite(minCh) ? (minCh - 4) : (fh + 128);
    }

    _doorClear(si, heights, playerH) {
        if (heights === null || heights === undefined) return true;
        try {
            const fh = heights.floorOf(si) * WadConstants.SCALE;
            const ch = heights.ceilingOf(si) * WadConstants.SCALE;
            return ((ch - fh) >= playerH);
        } catch (e) { return true; }
    }

    _nearDoor(wp, user) {
        return Math.hypot(wp.x - user.x, wp.z - user.z) <= (WadConstants.USE_REACH + 0.15);
    }

    _nearSwitch(wp, user) {
        if (!wp.switchTrig) return false;
        const d2 = WadGeometry.pointSegmentDistSq(user.x, user.z, wp.switchTrig.x1, wp.switchTrig.z1, wp.switchTrig.x2, wp.switchTrig.z2);
        return d2 <= ((WadConstants.USE_REACH - 0.05) * (WadConstants.USE_REACH - 0.05));
    }

    _waypointReached(wp, user) {
        const dist = Math.hypot(wp.x - user.x, wp.z - user.z);
        const radius = (wp.radius ?? DoomMinimapClickLine.ARRIVE_RADIUS);
        if (dist < (radius - DoomMinimapClickLine.WP_EPSILON)) return true;
        // Door-approach waypoints sit a use-reach off the line and the wall
        // blocks the player ~playerRadius short; accept being within use range.
        if ((wp.doorSi !== null) && (wp.doorSi !== undefined) && this._nearDoor(wp, user)) return true;
        return false;
    }

    _hasManualInput(base) {
        if (base === null || base === undefined) return false;
        if (Math.abs(base.getMoveX()) > 0.2 || Math.abs(base.getMoveY()) > 0.2) return true;
        if (base.isPressed(UserCommand.ACTION) || base.isPressed(UserCommand.JUMP) ||
            base.isPressed(UserCommand.CROUCH) || base.isPressed(UserCommand.RUN)) return true;
        return false;
    }

    _clampCol(c) {
        return Math.max(0, Math.min(this._grid.cols - 1, c));
    }

    _clampRow(r) {
        return Math.max(0, Math.min(this._grid.rows - 1, r));
    }

    _octile(c1, r1, c2, r2) {
        const dx = Math.abs(c1 - c2);
        const dz = Math.abs(r1 - r2);
        return Math.max(dx, dz) + 0.41421356 * Math.min(dx, dz);
    }

    static _normAngle(a) {
        while (a > 180) a -= 360;
        while (a < -180) a += 360;
        return a;
    }
}

DoomMinimapClickLine.ARRIVE_RADIUS   = 0.4;
DoomMinimapClickLine.WP_EPSILON      = 0.05;
DoomMinimapClickLine.MAX_PITCH       = 89;
DoomMinimapClickLine.PLAYER_RADIUS   = 0.275;
DoomMinimapClickLine.GRID_CELL       = 0.25;
DoomMinimapClickLine.REPATH_MS       = 2000;
DoomMinimapClickLine.STUCK_REPATH_MS = 4000;
DoomMinimapClickLine.STUCK_ABORT_MS  = 6000;
DoomMinimapClickLine.KILL_REPATH_DIST = 0.5;
DoomMinimapClickLine.TRAVERSE_SLACK_DU = 0.5;
DoomMinimapClickLine.TRAVERSE_SLACK_WORLD = 0.01;
DoomMinimapClickLine.TRAVERSE_MAX_DU = 16.05;
DoomMinimapClickLine.TRAVERSE_MAX_WORLD = 0.125;
DoomMinimapClickLine.GRID_DIRS       = [
    [1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1],
    [1, 1, Math.SQRT2], [1, -1, Math.SQRT2], [-1, 1, Math.SQRT2], [-1, -1, Math.SQRT2]
];

