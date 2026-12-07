/**
 * Autopilot navigator: click a point on the minimap, pathfind there over the
 * level's sector graph (respecting step height, ceiling clearance and closed
 * doors), draw the resulting path, then walk to it. Door sectors on the route
 * are approached, opened with ACTION, and crossed only once clearance is high
 * enough. Manual movement/look/fire/action cancels the autopilot.
 *
 * All internal positions are world units (user.x / user.z). Click coordinates
 * arrive in Doom map units (doomX / doomY) and are converted with
 * WadConstants.SCALE.
 */
class DoomMinimapNavigator {
    constructor(levelData, getSimulation) {
        this._levelData = levelData;
        this._getSimulation = getSimulation;
        this._waypoints   = [];   // {x, z, radius, doorSi, doorLine, done}
        this._waypointIndex = 0;
        this._state       = 'idle'; // idle | moving | door
        this._targetDoom  = null;   // [doomX, doomY] clicked point
        this._status      = 'idle';
        this._doorWaitMs  = 0;
        this._doorSi      = null;
        this._doorPressMs = 0;
        this._stuckMs     = 0;
        this._lastPos     = null;
    }

    // --- Public API --------------------------------------------------------

    // Call every frame with the sampled player command; returns the command to
    // inject (or null when idle). Manual input cancels the autopilot.
    apply(dt, baseCommand) {
        if (this._state !== 'moving' && this._state !== 'door') return null;
        if (this._waypoints.length === 0) { this.stop('done'); return null; }

        const sim = this._getSimulation();
        if (!sim) { this.stop('no sim'); return null; }
        const world = sim.getWorld();
        if (!world) { this.stop('no world'); return null; }
        const user = world.getUser();
        if (!user || user.isDead()) { this.stop('no user'); return null; }

        if (this._hasManualInput(baseCommand)) {
            this.stop('cancelled');
            return baseCommand;
        }

        const cmd = new UserCommand();
        cmd.setLook(baseCommand.getLookYaw(), baseCommand.getLookPitch());

        // --- Door handling -------------------------------------------------
        if (this._state === 'door') {
            this._doorWaitMs += dt;
            const collision = world.getCollision();
            const clear = this._doorClearanceAt(world, this._doorSi, user) >=
                (WadConstants.ACTOR_STEP_HEIGHT / WadConstants.SCALE + 0.6);
            const inst = this._doorInstance(world);
            const opening = inst ? (inst._animPlaying === true && inst._animReverse !== true) : false;

            if (!opening && this._doorPressMs <= 0) {
                // Approach the door face, then press ACTION.
                const approach = this._doorApproachPoint(user, this._doorSi);
                if (approach) {
                    const ax = approach[0] - user.x;
                    const az = approach[1] - user.z;
                    const adist = Math.hypot(ax, az);
                    const ayaw = Math.atan2(ax, az) * (180 / Math.PI);
                    const ady = DoomMinimapNavigator._normAngle(ayaw - user.yaw);
                    const amaxTurn = Math.max(6, 400 * (dt / 1000));
                    cmd.setLook(Math.max(-amaxTurn, Math.min(amaxTurn, ady)), 0);
                    if (Math.abs(ady) < 25 && adist < WadConstants.USE_REACH - 0.1) {
                        cmd.press(UserCommand.ACTION);
                        this._doorPressMs = 200;
                    } else if (Math.abs(ady) < 60) {
                        cmd.setMove(0, 0.6);
                    }
                } else {
                    cmd.press(UserCommand.ACTION);
                    this._doorPressMs = 200;
                }
            } else if (this._doorPressMs > 0) {
                this._doorPressMs -= dt;
            }

            if (clear) {
                this._state = 'moving';
                this._doorSi = null;
                this._doorWaitMs = 0;
                this._waypointIndex++;
                if (this._waypointIndex >= this._waypoints.length) { this.stop('arrived'); return cmd; }
            } else if (this._doorWaitMs > 5000) {
                // Give up on this door and try to continue anyway.
                this._state = 'moving';
                this._doorSi = null;
                this._doorWaitMs = 0;
                this._waypointIndex++;
                if (this._waypointIndex >= this._waypoints.length) { this.stop('arrived'); return cmd; }
            }
            return cmd;
        }

        // --- Normal waypoint following -------------------------------------
        const wp = this._waypoints[this._waypointIndex];
        if (!wp) { this.stop('done'); return null; }

        const dx = wp.x - user.x;
        const dz = wp.z - user.z;
        const dist = Math.hypot(dx, dz);
        const reach = (wp.radius ?? 0.4);

        // Stuck detection: if we're not getting closer for a while, stop.
        const nowPos = [user.x, user.z];
        if (this._lastPos !== null) {
            const moved = Math.hypot(nowPos[0] - this._lastPos[0], nowPos[1] - this._lastPos[1]);
            if (moved < 0.02) {
                this._stuckMs += dt;
            } else {
                this._stuckMs = 0;
                this._lastPos = nowPos;
            }
        } else {
            this._lastPos = nowPos;
        }

        if (dist < reach) {
            if (wp.doorSi != null && !this._doorClear(world, wp.doorSi, user)) {
                this._state = 'door';
                this._doorSi = wp.doorSi;
                this._doorWaitMs = 0;
                this._doorPressMs = 0;
                return cmd;
            }
            this._waypointIndex++;
            this._stuckMs = 0;
            if (this._waypointIndex >= this._waypoints.length) { this.stop('arrived'); return cmd; }
            return this._moveToward(cmd, user, this._waypoints[this._waypointIndex], dt);
        }

        if (this._stuckMs > 2500) {
            this.stop('blocked');
            return cmd;
        }

        return this._moveToward(cmd, user, wp, dt);
    }

    _moveToward(cmd, user, wp, dt) {
        const dx = wp.x - user.x;
        const dz = wp.z - user.z;
        const dist = Math.hypot(dx, dz);
        if (dist < 0.01) return cmd;

        const targetYaw = Math.atan2(dx, dz) * (180 / Math.PI);
        let deltaYaw = DoomMinimapNavigator._normAngle(targetYaw - user.yaw);
        const maxTurn = Math.max(6, 400 * (dt / 1000));
        const turn = Math.max(-maxTurn, Math.min(maxTurn, deltaYaw));
        cmd.setLook(turn, 0);

        if (Math.abs(deltaYaw) < 20) {
            cmd.setMove(0, 1);
            cmd.press(UserCommand.RUN);
        } else if (Math.abs(deltaYaw) < 70) {
            cmd.setMove(0, 0.5);
            cmd.press(UserCommand.RUN);
        } else {
            cmd.setMove(0, 0);
        }
        return cmd;
    }

    _hasManualInput(base) {
        if (!base) return false;
        if (Math.abs(base.getMoveX()) > 0.2 || Math.abs(base.getMoveY()) > 0.2) return true;
        if (base.isPressed(UserCommand.ACTION) || base.isPressed(UserCommand.JUMP) ||
            base.isPressed(UserCommand.CROUCH) || base.isPressed(UserCommand.RUN)) return true;
        return false;
    }

    static _normAngle(a) {
        while (a > 180) a -= 360;
        while (a < -180) a += 360;
        return a;
    }

    // --- Click target ------------------------------------------------------

    // doomX / doomY are Doom map units from the minimap click.
    goTo(doomX, doomY) {
        try {
            const sim = this._getSimulation();
            if (!sim) { this._status = 'no sim'; return false; }
            const world = sim.getWorld();
            if (!world) { this._status = 'no world'; return false; }
            const user = world.getUser();
            if (!user) { this._status = 'no user'; return false; }
            const heights = this._levelData?.heights;
            const sg = this._levelData?.sectorGraph;
            const collision = world.getCollision();
            if (!heights || !collision) { this._status = 'no data'; return false; }

            const SCALE = WadConstants.SCALE;
            const userX = user.x, userZ = user.z;
            const targetWX = doomX / SCALE;
            const targetWZ = doomY / SCALE;

            const resolved = this._resolveTarget(collision, heights, user, targetWX, targetWZ);
            if (!resolved) {
                this.stop('unreachable target');
                try { window.__navDbg = 'target unresolved'; } catch (e) {}
                return false;
            }
            const targetX = resolved.x;
            const targetZ = resolved.z;
            const targetSi = resolved.si;

            const startSi = heights.sectorIndexAt(userX, userZ);
            if (startSi === null) { this.stop('unknown start'); return false; }

            this._targetDoom = [doomX, doomY];
            this._stuckMs = 0;
            this._lastPos = [userX, userZ];
            this._doorSi = null;

            if (startSi === targetSi) {
                // Same sector: direct walk if line-of-sight is clear.
                if (this._hasWalkableLOS(collision, userX, userZ, targetX, targetZ, user)) {
                    this._waypoints = [{x: targetX, z: targetZ, radius: 0.3, doorSi: null, doorLine: null}];
                } else {
                    // Obstacle between: still try direct; collision will slide us.
                    this._waypoints = [{x: targetX, z: targetZ, radius: 0.3, doorSi: null, doorLine: null}];
                }
            } else if (sg) {
                const path = this._findSectorPath(startSi, targetSi, heights, collision, user);
                if (!path || path.length === 0) {
                    // No sector route: fall back to direct (may hit walls).
                    this._waypoints = [{x: targetX, z: targetZ, radius: 0.3, doorSi: null, doorLine: null}];
                    try { window.__navDbg = 'no sector route -> direct'; } catch (e) {}
                } else {
                    this._waypoints = this._buildWaypointsFromPath(
                        path, userX, userZ, targetX, targetZ, heights);
                }
            } else {
                this._waypoints = [{x: targetX, z: targetZ, radius: 0.3, doorSi: null, doorLine: null}];
            }

            this._waypointIndex = 0;
            this._state = 'moving';
            this._status = 'walking';
            try { window.__navDbg = 'si=' + startSi + '->' + targetSi + ' pts=' + this._waypoints.length; } catch (e) {}
            return true;
        } catch (e) {
            this._status = 'error';
            try { window.__navDbg = 'ex:' + String(e); } catch (e2) {}
            return false;
        }
    }

    // Snap a clicked point to the nearest valid floor cell (so clicks on walls
    // or just outside the level still produce a usable target).
    _resolveTarget(collision, heights, user, wx, wz) {
        const SCALE = WadConstants.SCALE;
        const radius = 0.2;
        const maxSearchY = 256;

        const tryPoint = (x, z) => {
            const floor = collision.getFloor(x * SCALE, z * SCALE, radius, maxSearchY);
            if (floor === -Infinity) return null;
            const si = heights.sectorIndexAt(x, z);
            if (si === null) return null;
            const ch = heights.ceilingOf(si);
            const fh = heights.floorOf(si);
            if ((ch - fh) < (WadConstants.ACTOR_STEP_HEIGHT / WadConstants.SCALE + 8)) return null;
            return {x, z, si};
        };

        const direct = tryPoint(wx, wz);
        if (direct) return direct;

        // Spiral search around the click for the nearest walkable cell.
        const best = [];
        for (let r = 16; r <= 128; r += 16) {
            const steps = Math.max(8, Math.floor(r / 4));
            for (let i = 0; i < steps; i++) {
                const a = (i * Math.PI * 2) / steps;
                const cand = tryPoint(wx + Math.cos(a) * r / SCALE, wz + Math.sin(a) * r / SCALE);
                if (cand) best.push(cand);
            }
            if (best.length > 0) {
                best.sort((a, b) => {
                    const da = (a.x - wx) * (a.x - wx) + (a.z - wz) * (a.z - wz);
                    const db = (b.x - wx) * (b.x - wx) + (b.z - wz) * (b.z - wz);
                    return da - db;
                });
                return best[0];
            }
        }
        return null;
    }

    // --- Sector graph pathfinding ------------------------------------------

    _findSectorPath(startSi, targetSi, heights, collision, user) {
        const sg = this._levelData.sectorGraph;
        if (!sg || !sg.bySector || !sg.lines) return null;

        const visited = new Set();
        const prev = new Map();   // si -> {from, line}
        const queue = [startSi];
        visited.add(startSi);
        const R = 0.2;            // player radius world units

        while (queue.length > 0) {
            const si = queue.shift();
            if (si === targetSi) break;

            const linesIdx = sg.bySector[si] || [];
            for (const li of linesIdx) {
                const ln = sg.lines[li];
                if (!ln) continue;
                const next = (ln.siR === si) ? ln.siL : ln.siR;
                if (next == null || visited.has(next)) continue;
                if (!this._canTraverseSector(si, next, ln, heights, collision, user, R)) continue;
                visited.add(next);
                prev.set(next, {from: si, line: ln});
                queue.push(next);
            }
        }
        if (!visited.has(targetSi)) return null;

        const path = [];
        let cur = targetSi;
        while (cur !== startSi) {
            const p = prev.get(cur);
            if (!p) return null;
            path.push({si: cur, line: p.line});
            cur = p.from;
        }
        path.reverse();
        return path;
    }

    _canTraverseSector(fromSi, toSi, line, heights, collision, user, R) {
        try {
            // Step height (map units -> world units).
            const fhFrom = heights.floorOf(fromSi);
            const fhTo = heights.floorOf(toSi);
            if ((fhTo - fhFrom) > (WadConstants.ACTOR_STEP_HEIGHT / WadConstants.SCALE + 0.05)) return false;

            // Clearance at the portal midpoint (world units).
            const mx = ((line.x1 + line.x2) / 2) / WadConstants.SCALE;
            const mz = ((line.y1 + line.y2) / 2) / WadConstants.SCALE;
            const floor = collision.getFloor(mx * WadConstants.SCALE, mz * WadConstants.SCALE, R * WadConstants.SCALE, 256);
            const ceiling = collision.getCeiling(mx * WadConstants.SCALE, mz * WadConstants.SCALE, R * WadConstants.SCALE, floor + 256);
            if (floor === -Infinity || ceiling === -Infinity) return false;
            if ((ceiling - floor) < (WadConstants.ACTOR_STEP_HEIGHT / WadConstants.SCALE + 0.6)) return false;

            return true;
        } catch (e) { return false; }
    }

    _buildWaypointsFromPath(path, sx, sz, tx, tz, heights) {
        const wps = [];
        const sg = this._levelData.sectorGraph;
        const SCALE = WadConstants.SCALE;

        for (const step of path) {
            const ln = step.line;
            const mx = ((ln.x1 + ln.x2) / 2) / SCALE;
            const mz = ((ln.y1 + ln.y2) / 2) / SCALE;
            const moverCodes = this._levelData.moverCodes || {};
            const isDoor = !!(moverCodes[step.si] && moverCodes[step.si].door);
            wps.push({x: mx, z: mz, radius: 0.35, doorSi: isDoor ? step.si : null, doorLine: ln});
        }
        wps.push({x: tx, z: tz, radius: 0.4, doorSi: null, doorLine: null});
        return wps;
    }

    // --- Door helpers ------------------------------------------------------

    _doorInstance(world) {
        if (this._doorSi == null) return null;
        const moverCodes = this._levelData.moverCodes || {};
        const entry = moverCodes[this._doorSi];
        if (!entry || !entry.door) return null;
        try {
            return loader.instances().getByCode(entry.door);
        } catch (e) { return null; }
    }

    _doorClear(world, doorSi, user) {
        if (doorSi == null) return true;
        const heights = this._levelData.heights;
        if (!heights) return true;
        try {
            const fh = heights.floorOf(doorSi);
            const ch = heights.ceilingOf(doorSi);
            return (ch - fh) >= (WadConstants.ACTOR_STEP_HEIGHT / WadConstants.SCALE + 0.6);
        } catch (e) { return true; }
    }

    _doorApproachPoint(user, doorSi) {
        // Approach just before the door line on the usable (front) side.
        const moverCodes = this._levelData.moverCodes || {};
        const entry = moverCodes[doorSi];
        if (!entry || !entry.door) return null;
        try {
            const inst = loader.instances().getByCode(entry.door);
            if (!inst) return null;
            const t = inst.getTransform ? inst.getTransform() : null;
            if (!t) return null;
            const pos = t.position;
            // Offset back from the door center by USE_REACH so we stand off it.
            const reach = WadConstants.USE_REACH - 0.1;
            // Door faces inward; approach from outside the sector. Use the line normal:
            // line direction (dx, dz); right side normal = (dz, -dx). We want the
            // side the player stands on (cross <= 0 guard), so step back along -normal.
            const ln = this._doorLine(doorSi);
            if (!ln) return [pos[0], pos[2]];
            const dx = ln.x2 - ln.x1;
            const dz = ln.y2 - ln.y1;
            const len = Math.hypot(dx, dz) || 1;
            const nx = dz / len;
            const nz = -dx / len;
            // cross2d(lineStart, lineEnd, point) <= 0 is the usable side.
            const cross = (ln.x2 - ln.x1) * (user.z - ln.y1) - (ln.y2 - ln.y1) * (user.x - ln.x1);
            const side = (cross <= 0) ? -1 : 1; // move away from the line along normal
            const ax = pos[0] + side * nx * reach;
            const az = pos[2] + side * nz * reach;
            return [ax, az];
        } catch (e) { return null; }
    }

    _doorLine(doorSi) {
        const sg = this._levelData.sectorGraph;
        if (!sg) return null;
        for (const ln of sg.lines) {
            if ((ln.siR === doorSi || ln.siL === doorSi) &&
                this._levelData.moverCodes && this._levelData.moverCodes[doorSi] &&
                this._levelData.moverCodes[doorSi].door) {
                return ln;
            }
        }
        return null;
    }

    _doorClearanceAt(world, doorSi, user) {
        if (doorSi == null) return 1e9;
        const heights = this._levelData.heights;
        if (!heights) return 1e9;
        try {
            const fh = heights.floorOf(doorSi);
            const ch = heights.ceilingOf(doorSi);
            return ch - fh;
        } catch (e) { return 1e9; }
    }

    // --- LOS helper --------------------------------------------------------

    _hasWalkableLOS(collision, x1, z1, x2, z2, user) {
        try {
            const R = 0.2 * WadConstants.SCALE;
            const hit = collision.raycast(x1 * WadConstants.SCALE, user.getCameraY ? user.getCameraY() : user.y + 1.0,
                z1 * WadConstants.SCALE,
                Math.sin(((user.yaw || 0) * Math.PI) / 180), 0,
                Math.cos(((user.yaw || 0) * Math.PI) / 180),
                Math.hypot((x2 - x1) * WadConstants.SCALE, (z2 - z1) * WadConstants.SCALE));
            // We only use this as a hint; a hit doesn't necessarily block walking
            // (collision slides), so always return true here.
            return true;
        } catch (e) { return true; }
    }

    // --- Lifecycle ---------------------------------------------------------

    stop(reason) {
        this._state = 'idle';
        this._waypoints = [];
        this._waypointIndex = 0;
        this._targetDoom = null;
        this._doorSi = null;
        this._doorWaitMs = 0;
        this._doorPressMs = 0;
        this._stuckMs = 0;
        this._lastPos = null;
        if (reason) this._status = reason;
    }

    isActive() {
        return this._state === 'moving' || this._state === 'door';
    }

    getTargetDoom() {
        return this._targetDoom;
    }

    getPathDraw() {
        if (!this.isActive()) return {active: false, points: [], target: null, doors: []};
        const sim = this._getSimulation();
        const pts = [];
        if (sim) {
            const world = sim.getWorld();
            if (world && world.getUser()) {
                const u = world.getUser();
                pts.push({x: u.x * WadConstants.SCALE, z: u.z * WadConstants.SCALE});
            }
        }
        for (const w of this._waypoints) {
            pts.push({x: w.x * WadConstants.SCALE, z: w.z * WadConstants.SCALE});
        }
        const doors = this._waypoints.filter((w) => w.doorSi != null).map((w) => ({
            x: w.x * WadConstants.SCALE, z: w.z * WadConstants.SCALE
        }));
        return {active: true, points: pts, target: this._targetDoom, doors};
    }

    getStatus() {
        return this._status;
    }
}