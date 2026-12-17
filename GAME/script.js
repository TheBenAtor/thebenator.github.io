with open("scriptnew.js", "r", encoding="utf-8") as f:
    s = f.read()

def rep(old, new):
    global s
    assert old in s, f"Not found: {old[:60]}"
    s = s.replace(old, new, 1)

# 1. Add flood-fill blue object shatter helper right after consumeGreenBullet
rep("    playSfx('heal');\n}",
"""    playSfx('heal');
}

// Flood-fills the entire connected blue object on hitCanvas and shatters all of it at once.
function shatterBlueObject(pt, area) {
    const W = hitCanvas.width, H = hitCanvas.height;
    const ix = Math.max(0, Math.min(W - 1, Math.round(pt.x)));
    const iy = Math.max(0, Math.min(H - 1, Math.round(pt.y)));
    const img = hitCtx.getImageData(0, 0, W, H).data;
    const isB = (x, y) => { const i = (y * W + x) * 4; return img[i + 3] >= 128 && isBlueBullet(img[i], img[i + 1], img[i + 2]); };

    // Find nearest blue pixel within a small search radius
    let sx = -1, sy = -1;
    for (let r = 0; r <= 12 && sx < 0; r++) {
        for (let dy = -r; dy <= r && sx < 0; dy++) {
            for (let dx = -r; dx <= r; dx++) {
                const nx = ix + dx, ny = iy + dy;
                if (nx >= 0 && ny >= 0 && nx < W && ny < H && isB(nx, ny)) { sx = nx; sy = ny; break; }
            }
        }
    }
    if (sx < 0) return;

    const seen = new Uint8Array(W * H);
    const stack = [sx, sy];
    seen[sy * W + sx] = 1;
    let minX = sx, maxX = sx, minY = sy, maxY = sy, n = 0;

    while (stack.length && n < 25000) {
        const y = stack.pop(), x = stack.pop();
        n++;
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
        for (let k = 0; k < 4; k++) {
            const nx = x + (k === 0) - (k === 1), ny = y + (k === 2) - (k === 3);
            if (nx < 0 || ny < 0 || nx >= W || ny >= H || seen[ny * W + nx]) continue;
            seen[ny * W + nx] = 1;
            if (isB(nx, ny)) stack.push(nx, ny);
        }
    }

    const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
    const rad = Math.hypot(maxX - minX, maxY - minY) / 2 + 6;
    addSoulErasure(cx, cy, rad, 60, 'blue', true);
    applySoulErasures();
    if (area) {
        spawnPerfectStars(area.x + cx, area.y + cy);
        spawnPerfectStars(area.x + minX, area.y + minY);
        spawnPerfectStars(area.x + maxX, area.y + maxY);
    }
    playSfx('enemy_hit');
}""")

# 2. Orange dash shatters the entire blue object instead of punching a small hole
rep("""    res.smash.forEach(q => {
        addSoulErasure(q.x, q.y, SOUL_ERASE_R, SOUL_ERASE_LIFE, 'blue');
        spawnPerfectStars(area.x + q.x, area.y + q.y);
    });""",
"""    res.smash.forEach(q => shatterBlueObject(q, area));""")

# 3. Yellow shots shatter the entire blue object instead of punching a small hole
rep("""        addSoulErasure(rx + (s.big ? 6 : 4), ry, s.big ? SOUL_BIG_ERASE_R : SOUL_ERASE_R, SOUL_ERASE_LIFE, 'blue');
        applySoulErasures();
        spawnPerfectStars(s.x + 4, s.y);""",
"""        shatterBlueObject({ x: rx + (s.big ? 6 : 4), y: ry }, area);""")

# 4. Allow tracked erasures in applySoulErasures to track both 'green' and 'blue'
rep("""    // tracked circles (green) follow the bullet they ate
    sm.erasures.forEach(e => {
        if (!e.track) return;
        const R = Math.ceil(e.r + 8);
        const tx = Math.max(0, Math.floor(e.x - R)), ty = Math.max(0, Math.floor(e.y - R));
        const tw = Math.min(W - tx, R * 2), th = Math.min(H - ty, R * 2);
        if (tw <= 0 || th <= 0) return;
        const d = hitCtx.getImageData(tx, ty, tw, th).data;
        let mnX = 1e9, mnY = 1e9, mxX = -1, mxY = -1;
        for (let py = 0; py < th; py++) for (let px = 0; px < tw; px++) {
            const i = (py * tw + px) * 4;
            if (d[i + 3] && isGreenBullet(d[i], d[i + 1], d[i + 2]) && Math.hypot(tx + px - e.x, ty + py - e.y) <= R) {
                if (tx + px < mnX) mnX = tx + px; if (tx + px > mxX) mxX = tx + px;
                if (ty + py < mnY) mnY = ty + py; if (ty + py > mxY) mxY = ty + py;
            }
        }
        if (mxX >= 0) { e.x = (mnX + mxX) / 2; e.y = (mnY + mxY) / 2; e.r = Math.min(60, Math.hypot(mxX - mnX, mxY - mnY) / 2 + 4); }
    });""",
"""    // tracked circles follow moving shattered/eaten objects so they never reappear mid-flight
    sm.erasures.forEach(e => {
        if (!e.track) return;
        const R = Math.ceil(e.r + 10);
        const tx = Math.max(0, Math.floor(e.x - R)), ty = Math.max(0, Math.floor(e.y - R));
        const tw = Math.min(W - tx, R * 2), th = Math.min(H - ty, R * 2);
        if (tw <= 0 || th <= 0) return;
        const d = hitCtx.getImageData(tx, ty, tw, th).data;
        let mnX = 1e9, mnY = 1e9, mxX = -1, mxY = -1;
        for (let py = 0; py < th; py++) for (let px = 0; px < tw; px++) {
            const i = (py * tw + px) * 4;
            if (d[i + 3] && match(e.kind, d[i], d[i + 1], d[i + 2]) && Math.hypot(tx + px - e.x, ty + py - e.y) <= R) {
                if (tx + px < mnX) mnX = tx + px; if (tx + px > mxX) mxX = tx + px;
                if (ty + py < mnY) mnY = ty + py; if (ty + py > mxY) mxY = ty + py;
            }
        }
        if (mxX >= 0) { e.x = (mnX + mxX) / 2; e.y = (mnY + mxY) / 2; e.r = Math.hypot(mxX - mnX, mxY - mnY) / 2 + 6; }
    });""")

with open("scriptnew.js", "w", encoding="utf-8") as f:
    f.write(s)
print("Shatter patch applied!")
