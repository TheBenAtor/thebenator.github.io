function enablePersistentFullscreen() {
  const elem = document.documentElement;

  const tryFullscreen = () => {
    window.removeEventListener('pointerdown', tryFullscreen);
    window.removeEventListener('keydown', tryFullscreen);
    if (!document.fullscreenElement && !document.webkitFullscreenElement) {
      if (elem.requestFullscreen) {
        elem.requestFullscreen().catch(() => {});
      } else if (elem.webkitRequestFullscreen) {
        elem.webkitRequestFullscreen();
      }
    }
  };

  const armListeners = () => {
    window.addEventListener('pointerdown', tryFullscreen);
    window.addEventListener('keydown', tryFullscreen);
  };

  // Re-attach listeners whenever the user exits fullscreen
  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement) armListeners();
  });

  // Initial trigger
  armListeners();
}

enablePersistentFullscreen();

const canvas = document.getElementById('gameCanvas');
const ctx = canvas.getContext('2d');

const V_WIDTH = 640;
const V_HEIGHT = 480;

const FONT_FAMILY = '"Determination", monospace';
// Both are declared with @font-face in index.html. The sizes are multiples that keep the pixels crisp.
const BUBBLE_FONT = '13px "Determination Speech", "Determination", monospace';
const DAMAGE_FONT = '21px "Determination Damage", "Determination", monospace';

// Folder layout (all URLs are relative to index.html, which sits in the project root):
//   GAME/ASSETS/  base game assets (party sprite sheets, fonts, background.gif, ...)
//   MOD/          encounter.ini + ENEMY/ (enemy sprites) + ATTACKS/ (attack gifs / strip pngs) + BG/ (optional backgrounds)
const ASSET_BASE = 'GAME/ASSETS/';
const DEFAULT_BG_PATH = ASSET_BASE + 'background.gif';
const MOD_BASE = 'MOD/';
const MOD_SUBDIRS = { enemy: 'ENEMY/', attack: 'ATTACKS/', bg: 'BG/', audio: 'AUDIO/' };

const STATES = {
    ACTION_SELECT:  'ACTION_SELECT',
    SUB_MENU:       'SUB_MENU',
    EXECUTE_TURNS:  'EXECUTE_TURNS',
    ATTACK_BAR:     'ATTACK_BAR',
    ENEMY_DIALOGUE: 'ENEMY_DIALOGUE',
    ENEMY_TURN:     'ENEMY_TURN',
    VICTORY:        'VICTORY',
    GAME_OVER:      'GAME_OVER'
};

// Kris is the only one who can ACT. Susie and Ralsei get MAGIC instead.
const ACTIONS_BY_MEMBER = {
    kris:   ['FIGHT', 'ACT',   'ITEM', 'SPARE', 'DEFEND'],
    susie:  ['FIGHT', 'MAGIC', 'ITEM', 'SPARE', 'DEFEND'],
    ralsei: ['FIGHT', 'MAGIC', 'ITEM', 'SPARE', 'DEFEND']
};
const ACTION_ICONS = { FIGHT: 'F', ACT: 'A', MAGIC: 'M', ITEM: 'I', SPARE: 'S', DEFEND: 'D' };

// kind: damage | pacify | heal | mercy. 'mercy' spells are the S/R-Action "standard ACTs".
const SPELLS = {
    kris:   [],
    susie:  [
        { name: 'Rude Buster', cost: 50, target: 'enemy', kind: 'damage' },
        { name: 'S-Action',    cost: 0,  target: 'enemy', kind: 'mercy'  }
    ],
    ralsei: [
        { name: 'Pacify',      cost: 16, target: 'enemy', kind: 'pacify' },
        { name: 'Heal Prayer', cost: 32, target: 'party', kind: 'heal'   },
        { name: 'R-Action',    cost: 0,  target: 'enemy', kind: 'mercy'  }
    ]
};

// Command order: 1 immediate (DEFEND), 2 ACT, 3 MAGIC/SPARE/ITEM, 4 FIGHT
const PHASE = { DEFEND: 1, ACT: 2, MAGIC: 3, SPARE: 3, ITEM: 3, FIGHT: 4 };

// ============================================================================
// MOD ASSET REGISTRY & PURE-JS GIF DECODER
// ============================================================================
const modFiles = new Map(); // normalized relative path -> File object (from folder drop/picker)
const assetCache = new Map(); // path -> { type: 'frames', frames: [{canvas, delayMs}], w, h }

function normalizeModPath(p) {
    return p.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
}

function registerModFileList(fileList) {
    modFiles.clear();
    assetCache.clear();
    audioCache.clear();
    stopMusic();
    let iniFile = null;

    for (const file of fileList) {
        const rel = file.webkitRelativePath || file.name;
        const parts = rel.split('/');
        // Strip top-level folder name if a directory was dropped/selected
        const stripped = parts.length > 1 ? parts.slice(1).join('/') : parts[0];
        const norm = normalizeModPath(stripped);
        modFiles.set(norm, file);
        // Also index by basename as a convenient fallback
        const base = normalizeModPath(parts[parts.length - 1]);
        if (!modFiles.has(base)) modFiles.set(base, file);

        if (base === 'encounter.ini' || base === 'encounter.txt' || (!iniFile && (base.endsWith('.ini') || base.endsWith('.txt')))) {
            iniFile = file;
        }
    }
    return iniFile;
}

// ============================================================================
// ZIP MOD LOADER  (paste into GAME/script.js, right after registerModFileList)
// Reads a .zip fully in the browser and hands the files to the same code path
// that folder loading uses, so lookups stay case-insensitive with filename fallback.
// ============================================================================
async function inflateRaw(data) {
    if (typeof DecompressionStream === 'undefined') {
        throw new Error('This browser cannot unpack compressed ZIPs. Update it, or re-save the ZIP with "store"/no compression.');
    }
    const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
}

// Returns File objects whose webkitRelativePath looks like "MOD/<path inside the mod>".
async function zipToFiles(buffer) {
    const u8 = new Uint8Array(buffer);
    const dv = new DataView(buffer);

    // 1. Find the End Of Central Directory record
    let eocd = -1;
    for (let i = u8.length - 22; i >= Math.max(0, u8.length - 22 - 65535); i--) {
        if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('Not a valid ZIP file.');

    // 2. Read the central directory
    const count = dv.getUint16(eocd + 10, true);
    let p = dv.getUint32(eocd + 16, true);
    const decoder = new TextDecoder();
    const entries = [];
    for (let n = 0; n < count; n++) {
        if (dv.getUint32(p, true) !== 0x02014b50) break;
        const method = dv.getUint16(p + 10, true);
        const csize  = dv.getUint32(p + 20, true);
        const nameLen = dv.getUint16(p + 28, true);
        const extraLen = dv.getUint16(p + 30, true);
        const commentLen = dv.getUint16(p + 32, true);
        const localOffset = dv.getUint32(p + 42, true);
        const name = decoder.decode(u8.subarray(p + 46, p + 46 + nameLen)).replace(/\\/g, '/');
        p += 46 + nameLen + extraLen + commentLen;

        const lower = name.toLowerCase();
        if (name.endsWith('/') || lower.startsWith('__macosx/') || lower.endsWith('.ds_store') || lower.endsWith('thumbs.db')) continue;
        if (csize === 0xFFFFFFFF) throw new Error('ZIP64 archives are not supported.');
        entries.push({ name, method, csize, localOffset });
    }

    // 3. Work out where the mod root is (the folder that holds encounter.ini)
    const iniEntry = entries
        .filter(e => /(^|\/)encounter\.(ini|txt)$/i.test(e.name))
        .sort((a, b) => a.name.length - b.name.length)[0];
    const root = iniEntry ? iniEntry.name.slice(0, iniEntry.name.lastIndexOf('/') + 1) : '';

    // 4. Extract everything
    const files = [];
    for (const e of entries) {
        const lh = e.localOffset;
        const start = lh + 30 + dv.getUint16(lh + 26, true) + dv.getUint16(lh + 28, true);
        const raw = u8.subarray(start, start + e.csize);
        let data;
        if (e.method === 0) data = raw.slice();
        else if (e.method === 8) data = await inflateRaw(raw);
        else throw new Error(`Unsupported ZIP compression (method ${e.method}) in ${e.name}.`);

        const rel = e.name.startsWith(root) ? e.name.slice(root.length) : e.name;
        const file = new File([data], rel.split('/').pop());
        // registerModFileList() strips the first path segment (the folder name), so give it one.
        Object.defineProperty(file, 'webkitRelativePath', { value: 'MOD/' + rel });
        files.push(file);
    }
    if (files.length === 0) throw new Error('The ZIP is empty.');
    return files;
}

function findModFile(path) {
    const norm = normalizeModPath(path);
    return modFiles.get(norm) || modFiles.get(norm.split('/').pop()) || null;
}

function isAbsoluteUrl(p) {
    return /^(https?:|data:|blob:|\/)/i.test(p);
}

// URLs to try when a mod asset is fetched over HTTP, most specific first.
// "ENEMY/boss.png" -> MOD/ENEMY/boss.png. A bare "boss.png" also tries MOD/ENEMY/boss.png
// (or MOD/ATTACKS/ for attacks, MOD/BG/ for backgrounds) so mods can skip the folder name.
function modUrlCandidates(path, kind) {
    if (isAbsoluteUrl(path)) return [path];
    const clean = path.replace(/\\/g, '/').replace(/^\.\//, '');
    const list = [MOD_BASE + clean];
    const sub = MOD_SUBDIRS[kind];
    if (sub && !clean.toUpperCase().startsWith(sub)) list.push(MOD_BASE + sub + clean);
    return list;
}

async function fetchModBuffer(path, kind = 'attack') {
    const localFile = findModFile(path);
    if (localFile) return await localFile.arrayBuffer();

    let lastErr = null;
    for (const url of modUrlCandidates(path, kind)) {
        try {
            const res = await fetch(url);
            if (res.ok) return await res.arrayBuffer();
            lastErr = new Error(`HTTP ${res.status} loading ${url}`);
        } catch (err) {
            lastErr = err;
        }
    }
    throw lastErr || new Error(`Could not load ${path}`);
}

function loadImageUrl(url) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error(`Failed to load image: ${url}`));
        img.src = url;
    });
}

async function fetchModImage(path, kind = 'attack') {
    const localFile = findModFile(path);
    if (localFile) return await loadImageUrl(URL.createObjectURL(localFile));

    let lastErr = null;
    for (const url of modUrlCandidates(path, kind)) {
        try {
            return await loadImageUrl(url);
        } catch (err) {
            lastErr = err;
        }
    }
    throw lastErr || new Error(`Failed to load image: ${path}`);
}

// Pure-JS GIF87a/89a LZW Decoder -> returns [{ canvas, delayMs }]
function decodeGifBuffer(buffer) {
    const bytes = new Uint8Array(buffer);
    let pos = 0;
    const readByte = () => bytes[pos++];
    const readU16 = () => { const v = bytes[pos] | (bytes[pos + 1] << 8); pos += 2; return v; };
    const readSubBlocks = () => {
        const chunks = [];
        let total = 0, len;
        while ((len = readByte()) > 0) {
            chunks.push(bytes.subarray(pos, pos + len));
            pos += len;
            total += len;
        }
        const out = new Uint8Array(total);
        let offset = 0;
        for (const c of chunks) { out.set(c, offset); offset += c.length; }
        return out;
    };
    const readColorTable = (count) => {
        const table = new Uint8Array(count * 3);
        table.set(bytes.subarray(pos, pos + count * 3));
        pos += count * 3;
        return table;
    };

    const header = String.fromCharCode(...bytes.subarray(0, 6));
    if (header !== 'GIF87a' && header !== 'GIF89a') throw new Error('Invalid GIF header');
    pos = 6;

    const width = readU16();
    const height = readU16();
    const lsdPacked = readByte();
    pos += 2; // bgColorIndex, pixelAspect

    const gct = (lsdPacked & 0x80) ? readColorTable(1 << ((lsdPacked & 0x07) + 1)) : null;

    const masterCanvas = document.createElement('canvas');
    masterCanvas.width = width;
    masterCanvas.height = height;
    const masterCtx = masterCanvas.getContext('2d', { willReadFrequently: true });
    const masterImg = masterCtx.createImageData(width, height);

    const frames = [];
    let gce = { delay: 6, disposal: 0, hasTrans: false, transIndex: 0 };

    while (pos < bytes.length) {
        const blockType = readByte();
        if (blockType === 0x3B) break; // Trailer

        if (blockType === 0x21) { // Extension
            const label = readByte();
            if (label === 0xF9) { // Graphic Control Extension
                readByte(); // block size (4)
                const packed = readByte();
                gce.disposal = (packed >> 2) & 0x07;
                gce.hasTrans = (packed & 0x01) !== 0;
                gce.delay = readU16();
                gce.transIndex = readByte();
                readByte(); // terminator
            } else {
                let len;
                while ((len = readByte()) > 0) pos += len;
            }
            continue;
        }

        if (blockType === 0x2C) { // Image Descriptor
            const left = readU16();
            const top = readU16();
            const w = readU16();
            const h = readU16();
            const packed = readByte();
            const hasLct = (packed & 0x80) !== 0;
            const interlaced = (packed & 0x40) !== 0;
            const ct = hasLct ? readColorTable(1 << ((packed & 0x07) + 1)) : gct;

            const minCodeSize = readByte();
            const lzwData = readSubBlocks();
            const indexed = lzwDecode(minCodeSize, lzwData, w * h);

            const prevSnapshot = gce.disposal === 3 ? new Uint8ClampedArray(masterImg.data) : null;

            // De-interlace row mapping if needed
            const rowMap = new Int32Array(h);
            if (!interlaced) {
                for (let y = 0; y < h; y++) rowMap[y] = y;
            } else {
                let srcY = 0;
                for (const [start, step] of [[0, 8], [4, 8], [2, 4], [1, 2]]) {
                    for (let y = start; y < h; y += step) rowMap[srcY++] = y;
                }
            }

            const md = masterImg.data;
            for (let y = 0; y < h; y++) {
                const dy = top + rowMap[y];
                if (dy < 0 || dy >= height) continue;
                for (let x = 0; x < w; x++) {
                    const dx = left + x;
                    if (dx < 0 || dx >= width) continue;
                    const idx = indexed[y * w + x];
                    if (gce.hasTrans && idx === gce.transIndex) continue;
                    const dst = (dy * width + dx) * 4;
                    const src = idx * 3;
                    md[dst]     = ct[src];
                    md[dst + 1] = ct[src + 1];
                    md[dst + 2] = ct[src + 2];
                    md[dst + 3] = 255;
                }
            }

            masterCtx.putImageData(masterImg, 0, 0);
            const frameCanvas = document.createElement('canvas');
            frameCanvas.width = width;
            frameCanvas.height = height;
            frameCanvas.getContext('2d').drawImage(masterCanvas, 0, 0);

            frames.push({
                canvas: frameCanvas,
                delayMs: Math.max(20, (gce.delay || 6) * 10)
            });

            // Disposal
            if (gce.disposal === 2) {
                for (let y = 0; y < h; y++) {
                    const dy = top + y;
                    if (dy < 0 || dy >= height) continue;
                    for (let x = 0; x < w; x++) {
                        const dx = left + x;
                        if (dx < 0 || dx >= width) continue;
                        const dst = (dy * width + dx) * 4;
                        md[dst] = md[dst + 1] = md[dst + 2] = md[dst + 3] = 0;
                    }
                }
            } else if (gce.disposal === 3 && prevSnapshot) {
                masterImg.data.set(prevSnapshot);
            }

            gce = { delay: 6, disposal: 0, hasTrans: false, transIndex: 0 };
        }
    }
    return { frames, w: width, h: height };
}

function lzwDecode(minCodeSize, data, pixelCount) {
    const clearCode = 1 << minCodeSize;
    const endCode = clearCode + 1;
    let codeSize = minCodeSize + 1;
    let nextCode = endCode + 1;

    const prefix = new Int32Array(4096);
    const suffix = new Uint8Array(4096);
    const stack = new Uint8Array(4096);

    for (let i = 0; i < clearCode; i++) {
        prefix[i] = -1;
        suffix[i] = i;
    }

    const out = new Uint8Array(pixelCount);
    let outPos = 0, bitBuf = 0, bitCount = 0, bytePos = 0;
    let prevCode = -1, firstChar = 0;

    const readCode = () => {
        while (bitCount < codeSize && bytePos < data.length) {
            bitBuf |= data[bytePos++] << bitCount;
            bitCount += 8;
        }
        if (bitCount < codeSize) return endCode;
        const code = bitBuf & ((1 << codeSize) - 1);
        bitBuf >>= codeSize;
        bitCount -= codeSize;
        return code;
    };

    while (outPos < pixelCount) {
        const code = readCode();
        if (code === clearCode) {
            codeSize = minCodeSize + 1;
            nextCode = endCode + 1;
            prevCode = -1;
            continue;
        }
        if (code === endCode) break;

        let cur = code, stackTop = 0;
        if (cur >= nextCode) {
            stack[stackTop++] = firstChar;
            cur = prevCode;
        }
        while (cur >= clearCode && stackTop < 4096) {
            stack[stackTop++] = suffix[cur];
            cur = prefix[cur];
        }
        firstChar = suffix[cur];
        stack[stackTop++] = firstChar;

        while (stackTop > 0 && outPos < pixelCount) {
            out[outPos++] = stack[--stackTop];
        }

        if (prevCode !== -1 && nextCode < 4096) {
            prefix[nextCode] = prevCode;
            suffix[nextCode] = firstChar;
            nextCode++;
            if (nextCode >= (1 << codeSize) && codeSize < 12) codeSize++;
        }
        prevCode = code;
    }
    return out;
}

// Loads a .gif (all frames), a _stripN.png, or a single image into uniform frame canvases
async function loadAnimatedAsset(path, stripCountHint = 0, kind = 'attack') {
    if (!path) return null;
    const key = `${kind}|${normalizeModPath(path)}|${stripCountHint}`;
    if (assetCache.has(key)) return assetCache.get(key);

    const promise = (async () => {
        try {
            if (path.toLowerCase().endsWith('.gif')) {
                const buf = await fetchModBuffer(path, kind);
                return decodeGifBuffer(buf);
            }
            const img = await fetchModImage(path, kind);
            const stripMatch = path.match(/_strip(\d+)\.[^.]+$/i);
            const count = stripCountHint || (stripMatch ? parseInt(stripMatch[1], 10) : 1);
            const fw = Math.floor(img.naturalWidth / Math.max(1, count));
            const fh = img.naturalHeight;
            const frames = [];
            for (let i = 0; i < count; i++) {
                const fc = document.createElement('canvas');
                fc.width = fw;
                fc.height = fh;
                fc.getContext('2d').drawImage(img, i * fw, 0, fw, fh, 0, 0, fw, fh);
                frames.push({ canvas: fc, delayMs: 80 });
            }
            return { frames, w: fw, h: fh };
        } catch (err) {
            console.warn('Could not load mod asset:', path, err.message);
            return null;
        }
    })();

    assetCache.set(key, promise);
    return promise;
}

// ============================================================================
// BATTLE BACKGROUND LOADER (MOD GIF/PNG WITH FALLBACK TO GAME/ASSETS/background.gif)
// ============================================================================
let defaultBgAsset = null;
let activeBg = null; // { asset, frameIdx, frameTimerMs, fps }

async function loadDefaultBackground() {
    if (defaultBgAsset) return defaultBgAsset;
    try {
        const res = await fetch(DEFAULT_BG_PATH);
        if (res.ok) {
            const buf = await res.arrayBuffer();
            defaultBgAsset = decodeGifBuffer(buf);
            return defaultBgAsset;
        }
    } catch (_) {
        // Fallback for file:// where fetch() may be blocked by browser CORS
    }
    try {
        const img = await loadImageUrl(DEFAULT_BG_PATH);
        defaultBgAsset = {
            frames: [{ canvas: img, delayMs: 80 }],
            w: img.naturalWidth,
            h: img.naturalHeight
        };
    } catch (err) {
        console.warn('Could not load default background:', DEFAULT_BG_PATH, err.message);
    }
    return defaultBgAsset;
}

async function setBattleBackground(path = null, fps = null) {
    const epoch = battleEpoch;
    const fallback = await loadDefaultBackground();
    if (epoch !== battleEpoch) return;

    // Immediately show default background so there is no blank frame while a mod background loads
    if (!activeBg && fallback) {
        activeBg = { asset: fallback, frameIdx: 0, frameTimerMs: 0, fps: null };
    }

    if (path && typeof path === 'string') {
        const modAsset = await loadAnimatedAsset(path, 0, 'bg');
        if (epoch !== battleEpoch) return;
        if (modAsset && modAsset.frames.length > 0) {
            activeBg = { asset: modAsset, frameIdx: 0, frameTimerMs: 0, fps: fps || null };
            return;
        }
    }

    if (fallback) {
        activeBg = { asset: fallback, frameIdx: 0, frameTimerMs: 0, fps: fps || null };
    } else {
        activeBg = null;
    }
}

function updateBackground() {
    if (!activeBg || !activeBg.asset || activeBg.asset.frames.length <= 1) return;
    const frames = activeBg.asset.frames;
    const curFrame = frames[activeBg.frameIdx % frames.length];
    const frameDuration = activeBg.fps ? (1000 / activeBg.fps) : curFrame.delayMs;

    activeBg.frameTimerMs += STEP_MS;
    while (activeBg.frameTimerMs >= frameDuration) {
        activeBg.frameTimerMs -= frameDuration;
        activeBg.frameIdx = (activeBg.frameIdx + 1) % frames.length;
    }
}

function drawBackground() {
    if (!activeBg || !activeBg.asset || activeBg.asset.frames.length === 0) return;
    const frames = activeBg.asset.frames;
    const fc = frames[activeBg.frameIdx % frames.length].canvas;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(fc, 0, 0, V_WIDTH, V_HEIGHT);
}

// ============================================================================
// AUDIO: MUSIC, SOUND EFFECTS & ATTACK WARNINGS
// ============================================================================
// Each sound is picked in this order:
//   1. the mod's file from the [AUDIO] section of its INI
//   2. the base game file GAME/ASSETS/<sound name>.wav, .ogg or .mp3
// With neither, that sound is silent.
const BASE_AUDIO_EXTENSIONS = ['wav', 'ogg', 'mp3'];

const SOUND_NAMES = [
    'menu_move', 'menu_select', 'menu_back', 'menu_denied', 'text',
    'attack', 'attack_critical', 'attack_miss', 'enemy_hit',
    'magic', 'heal', 'item', 'act', 'spare', 'defend',
    'attack_start', 'warning', 'graze', 'hurt', 'down',
    'phase', 'victory', 'gameover',
    'rude_buster_swing', 'rude_buster_hit'
];

// Sounds that fall back to an older sound when they have no file of their own,
// so mods and base sets made before these existed keep working.
const SFX_FALLBACKS = {
    rude_buster_swing: 'magic',     // Susie casts Rude Buster
    rude_buster_hit:   'enemy_hit'  // the Rude Buster wave lands
};

const audioPrefs = { muted: false, music: 1, sfx: 1 };
try {
    audioPrefs.muted = localStorage.getItem('battleMuted') === '1';
    const mv = parseFloat(localStorage.getItem('battleMusicVol'));
    if (Number.isFinite(mv)) audioPrefs.music = Math.max(0, Math.min(1, mv));
    const sv = parseFloat(localStorage.getItem('battleSfxVol'));
    if (Number.isFinite(sv)) audioPrefs.sfx = Math.max(0, Math.min(1, sv));
} catch (_) {}

let audioCtx = null, masterGain = null, musicGain = null, sfxGain = null;
const audioCache = new Map(); // mod path -> Promise<AudioBuffer|null>
const sfxOverrides = new Map(); // sound name -> AudioBuffer | 'none'
const baseCache = new Map(); // sound name -> Promise<AudioBuffer|null>
const baseSfx = new Map(); // sound name -> AudioBuffer from GAME/ASSETS
let musicSource = null, musicKey = null, musicToken = 0;
let muteNoticeFrames = 0;

function getAudioContext() {
    if (audioCtx) return audioCtx;
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) return null;
    audioCtx = new Ctor();
    masterGain = audioCtx.createGain();
    musicGain = audioCtx.createGain();
    sfxGain = audioCtx.createGain();
    masterGain.gain.value = audioPrefs.muted ? 0 : 1;
    musicGain.connect(masterGain);
    sfxGain.connect(masterGain);
    masterGain.connect(audioCtx.destination);
    return audioCtx;
}

// Browsers keep audio locked until the first key press, click or tap.
function unlockAudio() {
    const ac = getAudioContext();
    if (ac && ac.state !== 'running' && !document.hidden) ac.resume().catch(() => {});
}
['keydown', 'pointerdown', 'pointerup', 'touchend'].forEach(type =>
    window.addEventListener(type, e => { if (e.isTrusted) unlockAudio(); }, true));
document.addEventListener('visibilitychange', () => {
    if (!audioCtx) return;
    (document.hidden ? audioCtx.suspend() : audioCtx.resume()).catch(() => {});
});

function toggleMute() {
    audioPrefs.muted = !audioPrefs.muted;
    applyAudioPrefs();
    try { localStorage.setItem('battleMuted', audioPrefs.muted ? '1' : '0'); } catch (_) {}
    muteNoticeFrames = 90;
}
// Applies the saved sound prefs on top of the current mod's [AUDIO] volumes.
function applyAudioPrefs() {
    if (masterGain) masterGain.gain.value = audioPrefs.muted ? 0 : 1;
    const aud = (loadedModConfig && loadedModConfig.audio) || {};
    const vol = (v, fallback) => Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : fallback;
    if (musicGain) musicGain.gain.value = vol(aud.musicvolume, 0.45) * audioPrefs.music;
    if (sfxGain) sfxGain.gain.value = vol(aud.sfxvolume, 0.7) * audioPrefs.sfx;
}
function setMusicVolume(v) {
    audioPrefs.music = Math.max(0, Math.min(1, Math.round(v * 10) / 10));
    try { localStorage.setItem('battleMusicVol', String(audioPrefs.music)); } catch (_) {}
    applyAudioPrefs();
}
function setSfxVolume(v) {
    audioPrefs.sfx = Math.max(0, Math.min(1, Math.round(v * 10) / 10));
    try { localStorage.setItem('battleSfxVol', String(audioPrefs.sfx)); } catch (_) {}
    applyAudioPrefs();
}

function loadModAudio(path) {
    const key = normalizeModPath(path);
    if (!audioCache.has(key)) {
        audioCache.set(key, (async () => {
            try {
                const bytes = await fetchModBuffer(path, 'audio');
                return await decodeAudio(bytes);
            } catch (err) {
                console.warn('Could not load audio:', path, (err && err.message) || err);
                return null;
            }
        })());
    }
    return audioCache.get(key);
}

function decodeAudio(bytes) {
    return new Promise((res, rej) => audioCtx.decodeAudioData(bytes, res, rej));
}

function loadBaseAudio(name) {
    if (!baseCache.has(name)) {
        baseCache.set(name, (async () => {
            for (const ext of BASE_AUDIO_EXTENSIONS) {
                const url = `${ASSET_BASE}${name}.${ext}`;
                try {
                    const res = await fetch(url);
                    if (!res.ok) continue;
                    const buffer = await decodeAudio(await res.arrayBuffer());
                    baseSfx.set(name, buffer);
                    return buffer;
                } catch (err) {
                    console.warn('Could not load base audio:', url, (err && err.message) || err);
                }
            }
            return null;
        })());
    }
    return baseCache.get(name);
}

function playBuffer(buffer) {
    const src = audioCtx.createBufferSource();
    src.buffer = buffer;
    src.connect(sfxGain);
    src.start();
}

function playSfx(name) {
    // Skipped while locked, otherwise queued sounds would all burst out on unlock
    if (!audioCtx || audioCtx.state !== 'running') return;
    const override = sfxOverrides.get(name);
    if (override === 'none') return;
    const buffer = override || baseSfx.get(name);
    if (buffer) playBuffer(buffer);
    else if (SFX_FALLBACKS[name]) playSfx(SFX_FALLBACKS[name]);
}

// One-off sound given by file path (per-attack "sound = ..." setting)
async function playFileSfx(path) {
    if (!getAudioContext() || isNone(path)) return;
    const epoch = battleEpoch;
    const buffer = await loadModAudio(String(path));
    if (buffer && epoch === battleEpoch && audioCtx.state === 'running') playBuffer(buffer);
}

const isNone = v => ['none', 'off', 'false'].includes(String(v).toLowerCase());

function stopMusic() {
    musicToken++;
    musicKey = null;
    if (musicSource) {
        musicSource.stop();
        musicSource.disconnect();
        musicSource = null;
    }
}

// path: a file in MOD/AUDIO/, empty for the base game music, or "none" for silence
async function playMusic(path, restart = false) {
    if (!getAudioContext()) return;
    const key = path ? String(path) : 'base';
    if (!restart && key === musicKey) return;
    stopMusic();
    musicKey = key;
    const token = musicToken;
    if (isNone(key)) return;
    let buffer = key === 'base' ? null : await loadModAudio(key);
    if (token !== musicToken) return; // another track was requested while loading
    if (!buffer) buffer = await loadBaseAudio('music');
    if (token !== musicToken) return;
    if (!buffer) return;
    musicSource = audioCtx.createBufferSource();
    musicSource.buffer = buffer;
    musicSource.loop = true;
    musicSource.connect(musicGain);
    musicSource.start();
}

// Reads [AUDIO] for the current mod and preloads its files
function setupBattleAudio(mod, music) {
    if (!getAudioContext()) return;
    const cfg = (mod && mod.audio) || {};
    const volume = (v, fallback) => Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : fallback;
    musicGain.gain.value = volume(cfg.musicvolume, 0.45) * audioPrefs.music;
    sfxGain.gain.value = volume(cfg.sfxvolume, 0.7) * audioPrefs.sfx;

    sfxOverrides.clear();
    const epoch = battleEpoch;
    SOUND_NAMES.forEach(name => {
        loadBaseAudio(name);
        const value = cfg[name];
        if (value === undefined || value === '') return;
        if (isNone(value)) { sfxOverrides.set(name, 'none'); return; }
        loadModAudio(String(value)).then(buffer => {
            if (buffer && epoch === battleEpoch) sfxOverrides.set(name, buffer);
        });
    });
    if (mod) {
        mod.phases.forEach(p => { if (p.music && !isNone(p.music)) loadModAudio(String(p.music)); });
        Object.values(mod.attackMeta).forEach(m => { if (m.sound && !isNone(m.sound)) loadModAudio(String(m.sound)); });
    }
    playMusic(music, true);
}

// --- Red (#FF0000) warning pixels -------------------------------------------
function frameHasWarning(frame) {
    if (frame.hasWarning === undefined) {
        const { width, height } = frame.canvas;
        const data = frame.canvas.getContext('2d').getImageData(0, 0, width, height).data;
        frame.hasWarning = false;
        for (let i = 0; i < data.length; i += 4) {
            if (data[i] === 255 && data[i + 1] === 0 && data[i + 2] === 0 && data[i + 3] >= 128) {
                frame.hasWarning = true;
                break;
            }
        }
    }
    return frame.hasWarning;
}

// Plays when red appears; red held across several frames only warns once
function updateAttackWarning() {
    const a = activeAttack;
    if (!a || !a.asset || !a.warn) return;
    const red = frameHasWarning(a.asset.frames[a.frameIdx % a.asset.frames.length]);
    if (red && !a.redShowing) playSfx('warning');
    a.redShowing = red;
}

// ============================================================================
// INI / TXT ENCOUNTER PARSER
// ============================================================================
function parseScalar(val) {
    if (val === 'true') return true;
    if (val === 'false') return false;
    const num = Number(val);
    return (val !== '' && !Number.isNaN(num)) ? num : val;
}

function parseEncounterIni(rawText) {
    const cfg = {
        arena: { w: 180, h: 150 },
        party: {},
        enemies: [],
        acts: {},
        audio: {},
        phases: [],
        attacks: { turns: {}, loop: 'last', maxTurn: 0 },
        attackMeta: {},
        background: null,
        victoryText: null,
        gameOverText: null
    };

    let sectionType = 'BATTLE';
    let sectionName = null;
    let currentObj = cfg;

    for (const rawLine of rawText.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#') || line.startsWith(';')) continue;

        if (line.startsWith('[') && line.endsWith(']')) {
            const header = line.slice(1, -1).trim();
            const upper = header.toUpperCase();

            if (upper === 'AUDIO' || upper === 'SOUND') {
                sectionType = 'AUDIO';
                currentObj = cfg.audio;
            } else if (upper === 'ARENA') {
                sectionType = 'ARENA';
                currentObj = cfg.arena;
            } else if (upper === 'BATTLE' || upper === 'BACKGROUND' || upper === 'BG') {
                sectionType = 'BATTLE';
                currentObj = cfg;
            } else if (upper.startsWith('PARTY_')) {
                sectionType = 'PARTY';
                sectionName = header.slice(6).toLowerCase();
                cfg.party[sectionName] = cfg.party[sectionName] || {};
                currentObj = cfg.party[sectionName];
            } else if (upper === 'ENEMY' || upper === 'BOSS') {
                sectionType = 'ENEMY';
                currentObj = {
                    name: 'Enemy', hp: 100, def: 0, x: 470, y: 80, scale: 2,
                    sprite: null, frameW: 0, frameH: 0, fps: 8,
                    anims: {}, flavor: ['* An enemy draws near!'], _defaultFlavor: true,
                    acts: ['Check', 'Flatter'], canTire: true
                };
                cfg.enemies.push(currentObj);
            } else if (upper.startsWith('ENEMY_ANIM:') || upper.startsWith('BOSS_ANIM:')) {
                sectionType = 'ENEMY_ANIM';
                sectionName = header.split(':')[1].trim();
                const targetEnemy = cfg.enemies[cfg.enemies.length - 1];
                currentObj = { frames: '0', ticks: 8, loop: true };
                if (targetEnemy) targetEnemy.anims[sectionName] = currentObj;
            } else if (upper.startsWith('ACT:')) {
                sectionType = 'ACT';
                sectionName = header.slice(4).trim();
                currentObj = { name: sectionName, mercy: 50, tired: false, text: '' };
                cfg.acts[sectionName.toLowerCase()] = currentObj;
            } else if (upper.startsWith('PHASE_') && upper.endsWith('_ATTACKS')) {
                sectionType = 'PHASE_ATTACKS';
                const pNum = parseInt(header.slice(6), 10);
                let phase = cfg.phases.find(p => p.num === pNum);
                if (!phase) {
                    phase = { num: pNum, trigger: null, dialogue: '', boss_anim: '', flavor: [], attacks: null };
                    cfg.phases.push(phase);
                }
                phase.attacks = { turns: {}, loop: 'last', maxTurn: 0 };
                currentObj = phase.attacks;
            } else if (upper.startsWith('PHASE_')) {
                sectionType = 'PHASE';
                const pNum = parseInt(header.slice(6), 10);
                let phase = cfg.phases.find(p => p.num === pNum);
                if (!phase) {
                    phase = { num: pNum, trigger: null, dialogue: '', boss_anim: '', flavor: [], attacks: null };
                    cfg.phases.push(phase);
                }
                currentObj = phase;
            } else if (upper === 'ATTACKS') {
                sectionType = 'ATTACKS';
                currentObj = cfg.attacks;
            } else if (upper.startsWith('ATTACK:') || upper.startsWith('GIF:')) {
                sectionType = 'ATTACK_META';
                sectionName = header.slice(header.indexOf(':') + 1).trim();
                currentObj = { file: sectionName };
                cfg.attackMeta[sectionName.toLowerCase()] = currentObj;
            } else {
                sectionType = null;
                currentObj = null;
            }
            continue;
        }

        const eqIdx = line.indexOf('=');
        if (eqIdx === -1 || !currentObj) continue;
        const key = line.slice(0, eqIdx).trim();
        const val = line.slice(eqIdx + 1).trim();
        const keyLower = key.toLowerCase();

        if (sectionType === 'ATTACKS' || sectionType === 'PHASE_ATTACKS') {
            if (keyLower === 'loop') {
                const n = Number(val);
                currentObj.loop = (val.toLowerCase() === 'last' || Number.isNaN(n)) ? 'last' : n;
            } else {
                const turnNum = Number(key);
                if (!Number.isNaN(turnNum)) {
                    const cleaned = val.replace(/^\{|\}$/g, '');
                    currentObj.turns[turnNum] = cleaned.split(',').map(s => s.trim()).filter(Boolean);
                    currentObj.maxTurn = Math.max(currentObj.maxTurn, turnNum);
                }
            }
            continue;
        }

        if (sectionType === 'AUDIO') {
            currentObj[keyLower] = parseScalar(val);
            continue;
        }

        if (sectionType === 'ENEMY' && keyLower === 'acts') {
            currentObj.acts = val.split(',').map(s => s.trim()).filter(Boolean);
            continue;
        }

        if ((sectionType === 'ENEMY' || sectionType === 'PHASE') && keyLower.startsWith('flavor')) {
            if (!Array.isArray(currentObj.flavor) || currentObj._defaultFlavor) {
                currentObj.flavor = [];
                currentObj._defaultFlavor = false;
            }
            currentObj.flavor.push(val);
            continue;
        }

       if (sectionType === 'ATTACK_META' && keyLower === 'green8way') {
            currentObj.green8Way = parseScalar(val) === true;
            continue;
        }

        currentObj[key] = parseScalar(val);
    }

    // Older files stored the sliding track under the yellow soul; move those attacks to orange
    for (const m of Object.values(cfg.attackMeta)) {
        if (String(m.soulMode || '').toLowerCase() !== 'yellow') continue;
        try {
            const raw = m.kfData || (m.kf ? JSON.parse(String(m.kf)) : null);
            const md = raw && raw.modeData;
            const oldRows = md && md.yellow && Array.isArray(md.yellow.rows) ? md.yellow.rows : null;
            const hasOrange = md && md.orange && Array.isArray(md.orange.rows) && md.orange.rows.length;
            const hasTargets = md && md.yellow && Array.isArray(md.yellow.targets) && md.yellow.targets.length;
            if (oldRows && oldRows.length && !hasOrange && !hasTargets) m.soulMode = 'orange';
        } catch (_) { /* ignore broken data */ }
    }
    cfg.phases.sort((a, b) => a.num - b.num);
    return cfg;
}

// --- Sprite sheet loader helper ----------------------------------------------
function loadSheet(candidates, stripBgRgb = null) {
    const state = { img: new Image(), drawable: null, idx: 0 };
    state.drawable = state.img;

    state.img.onload = () => {
        if (!stripBgRgb) {
            state.drawable = state.img;
            return;
        }
        try {
            const off = document.createElement('canvas');
            off.width = state.img.naturalWidth;
            off.height = state.img.naturalHeight;
            const octx = off.getContext('2d');
            octx.drawImage(state.img, 0, 0);
            const imgData = octx.getImageData(0, 0, off.width, off.height);
            const d = imgData.data;
            const [br, bg, bb] = stripBgRgb;
            for (let i = 0; i < d.length; i += 4) {
                if (Math.hypot(d[i] - br, d[i + 1] - bg, d[i + 2] - bb) < 42) {
                    d[i + 3] = 0;
                }
            }
            octx.putImageData(imgData, 0, 0);
            state.drawable = off;
        } catch (_) {
            state.drawable = state.img;
        }
    };

    state.img.onerror = () => {
        state.idx++;
        if (state.idx < candidates.length) {
            state.img.src = candidates[state.idx];
        } else {
            console.error('Could not load sprite sheet. Tried:', candidates.join(', '));
        }
    };

    state.img.src = candidates[0];
    return state;
}

const assets = names => names.map(n => ASSET_BASE + n);

const krisSheet = loadSheet(
    assets(['kris-sheet.jpg', 'kris-sheet.png']),
    [138, 90, 157]
);

const ralseiSheet = loadSheet(
    assets(['rals-sheet.png', 'rals-sheet.jpg', 'ralsei-sheet.png'])
);

const susieSheet = loadSheet(
    assets(['susie-sheet.png', 'susie-sheet_4.png', 'susie-sheet_4.jpg', 'susie-sheet_3.png', 'susie-sheet_3.jpg', 'susie-sheet.jpg'])
);

// Party panel name labels: one sheet with KRIS / SUSIE / RALSEI side by side (white pixel text).
// Rects are [sx, sy, sw, sh] in the sheet's native pixels.
const namesSheet = loadSheet(assets(['names.png']));
const NAME_RECTS = {
    kris:   [1,   1, 43, 15],
    susie:  [54,  1, 48, 15],
    ralsei: [112, 1, 54, 15]
};
const DEFAULT_NAMES = { kris: 'KRIS', susie: 'SUSIE', ralsei: 'RALSEI' };

// Draws the pixel-art name image; returns false (so the caller can use font text) if the
// image isn't loaded or the INI renamed the member (custom names have no image).
function drawNameImage(member, x, y) {
    const r = NAME_RECTS[member.id];
    const img = namesSheet.img;
    if (!r || !img.complete || !img.naturalWidth) return false;
    if (member.name !== DEFAULT_NAMES[member.id]) return false;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(namesSheet.drawable, r[0], r[1], r[2], r[3], Math.round(x), Math.round(y), r[2], r[3]);
    return true;
}

// ============================================================================
// BATTLE UI ACTION ICONS (GAME/ASSETS/spritesheet.png)
// ============================================================================
const battleSprSheet = loadSheet(assets(['battlespr.png']));

// [sx, sy, sw, sh] in spritesheet.png
const ACTION_SPRITES = {
    FIGHT:  { normal: [64,  87,  31, 26], active: [0,  54, 31, 32], off: [32,  120, 31, 26] },
    ACT:    { normal: [102, 0,   31, 26], active: [32, 54, 31, 32], off: [64,  120, 31, 26] },
    ITEM:   { normal: [102, 27,  31, 26], active: [70, 0,  31, 32], off: [96,  120, 31, 26] },
    SPARE:  { normal: [102, 54,  31, 26], active: [70, 33, 31, 32], off: [134, 0,   31, 26] },
    DEFEND: { normal: [102, 81,  31, 26], active: [0,  87, 31, 32], off: [134, 27,  31, 26] },
    MAGIC:  { normal: [0,   120, 31, 26], active: [32, 87, 31, 32], off: [134, 54,  31, 26] }
};

function drawActionButtonSprite(act, x, y, isSelected, isDisabled = false) {
    const entry = ACTION_SPRITES[act];
    const img = battleSprSheet.img;
    if (!entry || !img.complete || !img.naturalWidth) return false;

    const r = isDisabled ? entry.off : (isSelected ? entry.active : entry.normal);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(
        battleSprSheet.drawable,
        r[0], r[1], r[2], r[3],
        Math.round(x), Math.round(y), r[2], r[3]
    );
    return true;
}

// Party panel head icons [sx, sy, sw, sh] from spritesheet.png
const PARTY_HEAD_SPRITES = {
    kris:   { normal: [134, 81, 30, 25], down: [134, 107, 30, 25] },
    susie:  { normal: [35,  26, 33, 25], down: [35,  0,   34, 25] },
    ralsei: { normal: [0,   0,  34, 26], down: [0,   27,  34, 26] }
};

function drawPartyHeadSprite(member, x, y) {
    const entry = PARTY_HEAD_SPRITES[member.id];
    const img = battleSprSheet.img;
    if (!entry || !img.complete || !img.naturalWidth) return false;

    const r = member.downed ? entry.down : entry.normal;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(
        battleSprSheet.drawable,
        r[0], r[1], r[2], r[3],
        Math.round(x), Math.round(y), r[2], r[3]
    );
    return true;
}

// Queued action mini-icons [sx, sy, sw, sh]
// Supports per-member color variants (cyan = Kris, pink = Susie, green = Ralsei)
const QUEUED_ACTION_SPRITES = {
    kris: {
        FIGHT:  [105, 147, 19, 20], // F-k
        ACT:    [166, 98,  16, 18], // K-A
        ITEM:   [166, 0,   17, 19], // K-I
        SPARE:  [166, 117, 15, 15], // K-S
        DEFEND: [84,  147, 20, 20], // K-D
        MAGIC:  [0,   147, 20, 22]  // fallback to R-M if ever needed
    },
    susie: {
        FIGHT:  [125, 147, 19, 20], // S-F
        ACT:    [166, 60,  16, 18], // S-A
        ITEM:   [166, 20,  17, 19], // S-I
        SPARE:  [166, 133, 15, 15], // S-S
        DEFEND: [63,  147, 20, 20], // S-D
        MAGIC:  [21,  147, 20, 22]  // S-M
    },
    ralsei: {
        FIGHT:  [145, 147, 19, 20], // R-F
        ACT:    [166, 79,  16, 18], // R-A
        ITEM:   [166, 40,  17, 19], // R-I
        SPARE:  [166, 149, 15, 15], // R-S
        DEFEND: [42,  147, 20, 20], // R-D
        MAGIC:  [0,   147, 20, 22]  // R-M
    }
};

const PACIFY_ICON_SPRITE = [70, 66, 24, 18];

function drawQueuedBadgeSprite(memberId, action, x, y) {
    const memberSet = QUEUED_ACTION_SPRITES[memberId] || QUEUED_ACTION_SPRITES.kris;
    const r = memberSet[action];
    const img = battleSprSheet.img;
    if (!r || !img.complete || !img.naturalWidth) return false;

    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(
        battleSprSheet.drawable,
        r[0], r[1], r[2], r[3],
        Math.round(x), Math.round(y), r[2], r[3]
    );
    return true;
}

// ============================================================================
// ACTIVE PARTY PANEL BACKGROUND GIFS (GAME/ASSETS/*-active.gif)
// ============================================================================
const activePanelGifs = {
    kris:   { file: 'kris-active.gif',  asset: null, frameIdx: 0, timerMs: 0 },
    susie:  { file: 'susie-active.gif', asset: null, frameIdx: 0, timerMs: 0 },
    ralsei: { file: 'rals-active.gif',  asset: null, frameIdx: 0, timerMs: 0 }
};

// Decode all three GIFs using the engine's built-in GIF decoder
Object.values(activePanelGifs).forEach(async (entry) => {
    try {
        const res = await fetch(ASSET_BASE + entry.file);
        if (res.ok) {
            entry.asset = decodeGifBuffer(await res.arrayBuffer());
        }
    } catch (_) {
        // Fallback if opened via file:// where fetch() is blocked
        const img = await loadImageUrl(ASSET_BASE + entry.file).catch(() => null);
        if (img) {
            entry.asset = { frames: [{ canvas: img, delayMs: 80 }], w: img.naturalWidth, h: img.naturalHeight };
        }
    }
});

function updateActivePanelGifs() {
    Object.values(activePanelGifs).forEach(entry => {
        if (!entry.asset || entry.asset.frames.length <= 1) return;
        const frames = entry.asset.frames;
        const cur = frames[entry.frameIdx % frames.length];
        entry.timerMs += STEP_MS;
        while (entry.timerMs >= cur.delayMs) {
            entry.timerMs -= cur.delayMs;
            entry.frameIdx = (entry.frameIdx + 1) % frames.length;
        }
    });
}

const SPRITE_SCALE = 2;            // the sheets are native-res; the game draws them at 2x
const PARTY_X = 135;               // x of the party's feet (clear of the TP meter and Susie's axe)
const PARTY_FEET_Y = [98, 182, 266]; // 84px apart: idle sprites are ~76-86px tall, so nobody overlaps
// Party member position on the 640x360 stage: edited x/y (INI [PARTY_*] x, y) or the classic layout
const partyPos = (m, i) => ({
    x: m && Number.isFinite(m.x) ? m.x : PARTY_X,
    y: m && Number.isFinite(m.y) ? m.y : PARTY_FEET_Y[i]
});
// Enemies stay inside the 640x480 game screen (there is no widescreen mode yet).
const enemyBox = e => {
    const w = e && e.asset ? e.asset.w * (e.scale || 2) : 40;
    const h = e && e.asset ? e.asset.h * (e.scale || 2) : 40;
    return { w, h };
};
const clampEnemyPos = (e, x, y) => {
    const { w, h } = enemyBox(e);
    return {
        x: Math.round(Math.max(0, Math.min(Math.max(0, V_WIDTH - w), Number(x) || 0))),
        y: Math.round(Math.max(0, Math.min(Math.max(0, V_HEIGHT - h), Number(y) || 0)))
    };
};

// --- Frame & Animation Definitions -------------------------------------------
const KRIS_FRAMES = {
    idle: [
        [9, 37, 34, 37, 10, 37],
        [49, 37, 35, 37, 11, 37],
        [89, 37, 36, 37, 12, 37],
        [130, 36, 36, 38, 12, 38],
        [171, 36, 36, 38, 12, 38],
        [213, 36, 35, 38, 11, 38]
    ],
    attack: [
        [8, 90, 28, 43, 11, 43],
        [77, 92, 45, 47, 9, 41],
        [144, 92, 45, 47, 10, 41],
        [213, 100, 27, 40, 9, 33],
        [281, 100, 27, 40, 9, 33],
        [349, 100, 24, 39, 9, 33],
        [420, 100, 19, 39, 6, 33],
        [488, 100, 19, 39, 6, 33]
    ],
    prepare: [
        [12, 167, 29, 37, 14, 36],
        [80, 167, 30, 37, 14, 36]
    ],
    hurt: [
        [151, 167, 33, 37, 10, 36]
    ],
    downed: [
        [223, 179, 32, 25, 13, 25]
    ],
    act: [
        [12, 231, 30, 37, 14, 36],
        [80, 231, 41, 37, 14, 36],
        [149, 231, 50, 37, 13, 36],
        [217, 231, 54, 37, 13, 36],
        [285, 231, 56, 37, 13, 36],
        [353, 231, 47, 37, 13, 36],
        [421, 231, 36, 37, 13, 36],
        [489, 231, 36, 37, 13, 36],
        [555, 231, 27, 37, 15, 36],
        [622, 231, 35, 37, 9, 36],
        [689, 231, 34, 37, 10, 36]
    ],
    item: [
        [12, 295, 22, 37, 14, 36],
        [80, 295, 22, 37, 14, 36],
        [149, 295, 32, 37, 13, 36],
        [217, 289, 31, 43, 13, 42],
        [285, 294, 31, 38, 13, 37],
        [353, 292, 31, 40, 13, 39],
        [421, 290, 31, 42, 13, 41],
        [489, 295, 31, 37, 13, 36]
    ],
    defend: [
        [9, 357, 33, 37, 10, 37],
        [47, 354, 31, 40, 12, 40],
        [87, 358, 35, 36, 11, 36],
        [127, 354, 32, 40, 11, 40],
        [169, 358, 31, 36, 9, 36],
        [209, 358, 28, 36, 9, 36]
    ]
};

const KRIS_ANIMS = {
    idle:    { loop: true, ticks: 8 },
    attack:  { ticks: 4 },
    prepare: { ticks: 6 },
    hurt:    { ticks: 30 },
    downed:  { ticks: 1 },
    act:     { ticks: 5 },
    item:    { ticks: 6 },
    defend:  { ticks: 4 }
};

const RALSEI_FRAMES = {
    intro: [
        [7, 12, 19, 40, 12, 39],
        [82, 12, 19, 40, 11, 39],
        [154, 11, 28, 41, 13, 40],
        [227, 12, 40, 40, 14, 39],
        [302, 12, 44, 40, 13, 39],
        [375, 10, 47, 42, 14, 41],
        [449, 9, 46, 43, 14, 42],
        [523, 9, 30, 43, 14, 42],
        [600, 10, 25, 42, 11, 41],
        [672, 12, 27, 40, 13, 39],
        [746, 12, 27, 40, 13, 39]
    ],
    idle: [
        [6, 64, 27, 40, 13, 39],
        [80, 64, 27, 40, 13, 39],
        [154, 64, 27, 40, 13, 39],
        [229, 64, 25, 40, 12, 39],
        [303, 64, 26, 40, 12, 39]
    ],
    r_action: [
        [11, 117, 22, 39, 8, 38],
        [85, 118, 24, 38, 8, 38],
        [162, 129, 38, 27, 5, 26],
        [236, 129, 55, 27, 5, 26],
        [310, 127, 58, 29, 5, 28],
        [384, 125, 57, 31, 5, 30],
        [458, 125, 51, 31, 5, 30],
        [532, 130, 47, 26, 5, 25],
        [606, 130, 38, 26, 5, 25],
        [680, 129, 38, 27, 5, 26],
        [751, 118, 24, 38, 8, 38],
        [822, 116, 25, 40, 11, 39],
        [894, 116, 27, 40, 13, 39]
    ],
    attack: [
        [9, 169, 32, 39, 18, 38],
        [87, 169, 36, 39, 22, 38],
        [171, 170, 34, 38, 20, 37],
        [263, 168, 24, 40, 10, 39],
        [341, 168, 65, 40, 14, 39],
        [425, 167, 44, 41, 12, 40],
        [508, 166, 27, 42, 11, 41],
        [588, 167, 27, 41, 13, 40]
    ],
    defend: [
        [6, 220, 27, 40, 13, 39],
        [84, 220, 38, 40, 9, 39],
        [153, 220, 38, 40, 14, 39],
        [231, 220, 29, 40, 10, 39],
        [307, 219, 21, 41, 8, 40],
        [379, 220, 25, 40, 10, 39],
        [453, 220, 25, 40, 10, 39],
        [527, 220, 25, 40, 10, 39],
        [602, 220, 24, 40, 9, 39]
    ],
    hurt: [
        [8, 272, 33, 36, 19, 39]
    ],
    downed: [
        [90, 301, 29, 12, 17, 11]
    ],
    magic: [
        [11, 332, 32, 40, 13, 39],
        [12, 392, 31, 40, 12, 39],
        [91, 392, 31, 40, 12, 39],
        [170, 392, 31, 40, 12, 39],
        [249, 392, 32, 40, 12, 39],
        [328, 392, 31, 40, 12, 39],
        [408, 392, 30, 40, 11, 39],
        [487, 392, 25, 40, 11, 39]
    ]
};

const RALSEI_ANIMS = {
    intro:    { ticks: 4 },
    idle:     { loop: true, ticks: 8 },
    r_action: { ticks: 4 },
    attack:   { ticks: 4, dx: [0, 3, 6, 10, 12, 10, 5, 0] },
    defend:   { ticks: 4 },
    hurt:     { ticks: 30 },
    downed:   { ticks: 1 },
    magic:    { ticks: 5 }
};

const SUSIE_FRAMES = {
    idle: [
        [5, 3, 54, 45, 30, 44],
        [64, 3, 54, 45, 30, 44],
        [123, 3, 54, 45, 30, 44],
        [182, 3, 54, 45, 30, 44]
    ],
    attack: [
        [5, 53, 103, 71, 26, 67],
        [113, 53, 103, 71, 41, 68],
        [221, 53, 103, 71, 41, 68],
        [329, 53, 103, 71, 41, 68]
    ],
    s_act_prep: [
        [5, 129, 103, 71, 31, 68]
    ],
    s_act: [
        [220, 129, 103, 71, 31, 68],
        [328, 129, 103, 71, 31, 68],
        [436, 129, 103, 71, 31, 68],
        [544, 129, 103, 71, 31, 68],
        [652, 129, 103, 71, 31, 68],
        [760, 129, 103, 71, 31, 68],
        [868, 129, 103, 71, 31, 68],
        [976, 129, 103, 71, 31, 68],
        [1084, 129, 103, 71, 31, 68],
        [1192, 129, 103, 71, 31, 68],
        [1300, 129, 103, 71, 32, 67]
    ],
    attack_prep: [
        [5, 205, 103, 71, 31, 68]
    ],
    magic_prep: [
        [5, 281, 82, 62, 30, 58],
        [179, 281, 82, 62, 30, 58],
        [266, 281, 82, 62, 30, 58],
        [353, 281, 82, 62, 30, 58]
    ],
    spare: [
        [5, 348, 82, 77, 30, 73],
        [92, 348, 82, 77, 30, 73],
        [179, 348, 82, 77, 30, 73],
        [266, 348, 82, 77, 30, 73],
        [353, 348, 82, 77, 30, 73],
        [440, 348, 82, 77, 30, 73],
        [527, 348, 82, 77, 30, 73],
        [614, 348, 82, 77, 30, 73],
        [701, 348, 82, 77, 30, 73]
    ],
    rude_buster: [
        [5, 430, 123, 79, 52, 76],
        [133, 430, 123, 79, 53, 76],
        [261, 430, 123, 79, 58, 76],
        [389, 430, 123, 79, 57, 76],
        [517, 430, 123, 79, 57, 76],
        [645, 430, 123, 79, 57, 76],
        [773, 430, 123, 79, 47, 76],
        [901, 430, 123, 79, 47, 76],
        [1029, 430, 123, 79, 48, 76],
        [1157, 430, 123, 79, 48, 76],
        [1285, 430, 123, 79, 49, 76],
        [1413, 430, 123, 79, 48, 76],
        [1541, 430, 123, 79, 48, 76],
        [1669, 430, 123, 79, 48, 76],
        [1797, 430, 123, 79, 48, 76]
    ],
    item_prep: [
        [5, 514, 55, 45, 30, 44],
        [65, 514, 55, 45, 30, 44]
    ],
    item_exec: [
        [5, 564, 55, 45, 30, 44],
        [65, 564, 55, 45, 30, 44],
        [125, 564, 55, 45, 30, 44],
        [185, 564, 55, 45, 30, 44],
        [245, 564, 55, 45, 30, 44]
    ],
    defend: [
        [5, 614, 56, 66, 27, 66],
        [66, 614, 56, 66, 26, 66],
        [127, 614, 56, 66, 27, 66],
        [188, 614, 56, 66, 28, 66],
        [249, 614, 56, 66, 28, 66],
        [310, 614, 56, 66, 28, 66]
    ],
    hurt: [
        [5, 685, 54, 45, 30, 44]
    ],
    downed: [
        [123, 685, 60, 46, 39, 44]
    ]
};

const SUSIE_WAVE = [
    [788, 348, 44, 62],
    [836, 348, 44, 62],
    [884, 348, 44, 62],
    [932, 348, 44, 62],
    [980, 348, 44, 62],
    [1028, 348, 44, 62],
    [1076, 348, 44, 62],
    [1124, 348, 44, 62],
    [1172, 348, 44, 62],
    [1220, 348, 44, 62],
    [1268, 348, 44, 62],
    [1316, 348, 44, 62],
    [1364, 348, 44, 62],
    [1412, 348, 44, 62]
];

const SUSIE_ANIMS = {
    idle:         { loop: true, ticks: 8 },
    attack:       { ticks: 4, dx: [0, 8, 8, 3] },
    s_act_prep:   { ticks: 10 },
    s_act:        { ticks: 4 },
    attack_prep:  { ticks: 10 },
    magic_prep:   { loop: true, loopFrom: 1, ticks: 6 },
    spare:        { ticks: 5 },
    rude_buster:  { ticks: 4 },
    item_prep:    { loop: true, ticks: 10 },
    item_exec:    { ticks: 5 },
    defend:       { ticks: 4 },
    hurt:         { ticks: 30 },
    downed:       { ticks: 8 }
};

const SPRITE_CONFIGS = {
    kris: {
        sheet: krisSheet,
        frames: KRIS_FRAMES,
        anims: KRIS_ANIMS,
        prepareActions: ['ACT', 'SPARE'],
        introAnim: 'attack'
    },
    ralsei: {
        sheet: ralseiSheet,
        frames: RALSEI_FRAMES,
        anims: RALSEI_ANIMS,
        prepareActions: [],
        introAnim: 'intro'
    },
    susie: {
        sheet: susieSheet,
        refW: 1925,
        refH: 733,
        frames: SUSIE_FRAMES,
        anims: SUSIE_ANIMS,
        prepareFor: cmd => {
            if (cmd.action === 'FIGHT') return 'attack_prep';
            if (cmd.action === 'ITEM')  return 'item_prep';
            if (cmd.action === 'SPARE') return 's_act_prep';
            if (cmd.action === 'MAGIC') return cmd.spell.kind === 'mercy' ? 's_act_prep' : 'magic_prep';
            return null;
        },
        introAnim: 'attack'
    }
};

const IDLE_SPEED = 0.75, ANIM_SPEED = 1;
const animSpeed = name => name === 'idle' ? IDLE_SPEED
                        : (name === 'hurt' || name === 'downed') ? 0.5
                        : ANIM_SPEED;
const animLength = (cfg, name) => Math.ceil(cfg.frames[name].length * cfg.anims[name].ticks / animSpeed(name));

function restingAnimName(m) {
    const cfg = SPRITE_CONFIGS[m.id];
    if (m.downed) return 'downed';
    if (m.defending) return 'defend';
    if (cfg && m.pending) {
        if (cfg.prepareFor) {
            const p = cfg.prepareFor(m.pending);
            if (p && cfg.frames[p]) return p;
        } else if (cfg.prepareActions && cfg.prepareActions.includes(m.pending.action)) {
            return 'prepare';
        }
    }
    return 'idle';
}

function playOneShot(m, name) {
    const cfg = SPRITE_CONFIGS[m.id];
    if (cfg && cfg.frames[name]) {
        m.anim = { name, frame: 0, t: 0, oneShot: true };
    }
}

function playCommandAnim(cmd) {
    const m = cmd.member;
    const cfg = SPRITE_CONFIGS[m.id];
    if (!cfg) return 0;

    let animName = null;
    if (m.id === 'kris') {
        if (cmd.action === 'ITEM') animName = 'item';
        else if (cmd.action === 'ACT' || cmd.action === 'SPARE') animName = 'act';
    } else if (m.id === 'ralsei') {
        if (cmd.action === 'MAGIC') {
            animName = cmd.spell.kind === 'mercy' ? 'r_action' : 'magic';
        } else if (cmd.action === 'ITEM') {
            animName = 'magic';
        } else if (cmd.action === 'SPARE') {
            animName = 'r_action';
        }
    } else if (m.id === 'susie') {
        if (cmd.action === 'MAGIC') {
            animName = cmd.spell.kind === 'mercy' ? 's_act' : 'rude_buster';
        } else if (cmd.action === 'ITEM') {
            animName = 'item_exec';
        } else if (cmd.action === 'SPARE') {
            animName = 'spare';
        }
    }

    if (!animName || !cfg.frames[animName]) return 0;
    playOneShot(m, animName);
    return animLength(cfg, animName);
}

function stepAnimation(m) {
    const cfg = SPRITE_CONFIGS[m.id];
    if (!cfg) return;

    const rest = restingAnimName(m);
    if (!m.anim || (m.downed && m.anim.name !== 'downed') || (!m.anim.oneShot && m.anim.name !== rest)) {
        m.anim = { name: rest, frame: 0, t: 0, oneShot: false };
    }
    const a = m.anim;
    const def = cfg.anims[a.name];
    const last = cfg.frames[a.name].length - 1;

    a.t += animSpeed(a.name);
    if (a.t >= def.ticks) {
        a.t -= def.ticks;
        if (a.frame < last) a.frame++;
        else if (def.loop) a.frame = def.loopFrom || 0;
        else if (a.oneShot) m.anim = { name: rest, frame: 0, t: 0, oneShot: false };
    }

    const target = (def.dx ? def.dx[m.anim.frame] : 0) || 0;
    m.sx += (target - m.sx) * 0.194;
}

// Party panel heights: active member = full (1), everyone else = half (0).
const PANEL_FULL_H = 80, PANEL_HALF_H = 40, PANEL_BOTTOM = 360;
const PANEL_SNAP = 0.35; // higher = snappier (0.2 smooth, 0.5 very abrupt)

function updatePartyPanels() {
    const choosing = currentState === STATES.ACTION_SELECT || currentState === STATES.SUB_MENU;
    party.forEach((m, i) => {
        const target = (choosing && i === currentPartyIndex) ? 1 : 0;
        const t = m.panelT ?? 0;
        m.panelT = Math.abs(target - t) < 0.01 ? target : t + (target - t) * PANEL_SNAP;
    });
}

function updateAnimations() {
    party.forEach(m => { if (SPRITE_CONFIGS[m.id]) stepAnimation(m); });
    enemies.forEach(e => { if (!e.spared) stepEnemyAnimation(e); });
}

function drawMemberSprite(m, x, feetY) {
    const cfg = SPRITE_CONFIGS[m.id];
    if (!cfg || !m.anim || !cfg.sheet.img.complete || !cfg.sheet.img.naturalWidth) return false;
    const f = cfg.frames[m.anim.name][m.anim.frame];
    const S = SPRITE_SCALE;
    const rx = cfg.refW ? cfg.sheet.img.naturalWidth / cfg.refW : 1;
    const ry = cfg.refH ? cfg.sheet.img.naturalHeight / cfg.refH : 1;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(
        cfg.sheet.drawable,
        Math.round(f[0] * rx),
        Math.round(f[1] * ry),
        Math.round(f[2] * rx),
        Math.round(f[3] * ry),
        Math.round(x + m.sx * S - f[4] * S),
        Math.round(feetY - f[5] * S),
        f[2] * S,
        f[3] * S
    );
    return true;
}

// ============================================================================
// CUSTOM ENEMY / BOSS SPRITE ANIMATOR
// ============================================================================
function parseFrameRange(spec, totalFrames) {
    if (typeof spec === 'number') return [Math.min(spec, totalFrames - 1)];
    const out = [];
    for (const part of String(spec).split(',')) {
        const trimmed = part.trim();
        if (trimmed.includes('-')) {
            const [a, b] = trimmed.split('-').map(n => parseInt(n.trim(), 10));
            for (let i = a; i <= b && i < totalFrames; i++) out.push(i);
        } else {
            const idx = parseInt(trimmed, 10);
            if (!Number.isNaN(idx) && idx < totalFrames) out.push(idx);
        }
    }
    return out.length > 0 ? out : [0];
}

async function setupEnemyVisuals(enemy) {
    if (!enemy.sprite) return;
    let asset = null;

    if (enemy.sprite.toLowerCase().endsWith('.gif')) {
        asset = await loadAnimatedAsset(enemy.sprite, 0, 'enemy');
    } else {
        const img = await fetchModImage(enemy.sprite, 'enemy').catch(() => null);
        if (img) {
            const fw = enemy.frameW || img.naturalWidth;
            const fh = enemy.frameH || img.naturalHeight;
            const cols = Math.max(1, Math.floor(img.naturalWidth / fw));
            const rows = Math.max(1, Math.floor(img.naturalHeight / fh));
            const frames = [];
            for (let r = 0; r < rows; r++) {
                for (let c = 0; c < cols; c++) {
                    const fc = document.createElement('canvas');
                    fc.width = fw;
                    fc.height = fh;
                    fc.getContext('2d').drawImage(img, c * fw, r * fh, fw, fh, 0, 0, fw, fh);
                    frames.push({ canvas: fc, delayMs: Math.round(1000 / (enemy.fps || 8)) });
                }
            }
            asset = { frames, w: fw, h: fh };
        }
    }

    if (!asset || asset.frames.length === 0) return;
    enemy.asset = asset;
    // An enemy can never leave the 640x480 game screen: clamp again now that the real sprite size is known
    const cl = clampEnemyPos(enemy, enemy.x, enemy.y);
    if (cl.x !== enemy.x || cl.y !== enemy.y) {
        enemy.x = cl.x; enemy.y = cl.y;
        const idx = enemies.indexOf(enemy);
        if (idx >= 0 && loadedModConfig && Array.isArray(loadedModConfig.enemies) && loadedModConfig.enemies[idx]) {
            loadedModConfig.enemies[idx].x = cl.x; loadedModConfig.enemies[idx].y = cl.y;
        }
    }

    // Build named animations from [ENEMY_ANIM:name] blocks or default to all frames
    const builtAnims = {};
    for (const [animName, def] of Object.entries(enemy.anims || {})) {
        builtAnims[animName] = {
            indices: parseFrameRange(def.frames, asset.frames.length),
            ticks: def.ticks || 8,
            loop: def.loop !== false
        };
    }
    if (!builtAnims.idle) {
        builtAnims.idle = {
            indices: asset.frames.map((_, i) => i),
            ticks: Math.max(2, Math.round((asset.frames[0].delayMs || 100) / STEP_MS)),
            loop: true
        };
    }
    enemy.builtAnims = builtAnims;
    enemy.anim = { name: 'idle', idx: 0, t: 0, oneShot: false };
}

function playEnemyAnim(enemy, name) {
    if (!enemy || !enemy.builtAnims || !enemy.builtAnims[name]) return;
    enemy.anim = { name, idx: 0, t: 0, oneShot: !enemy.builtAnims[name].loop };
}

function triggerEnemyHurt(enemy, duration = 28) {
    enemy.hurtTimer = duration;
    if (enemy.builtAnims && enemy.builtAnims.hurt) {
        playEnemyAnim(enemy, 'hurt');
    }
}

function finalizeEnemyDeath(enemy) {
    if (enemy.spared) return;
    if (enemy.recruit === true) popupMessageOnEnemy(enemy, 'lost');
    enemy.spared = true;
    enemy.pendingDeath = false;
}

function stepEnemyAnimation(enemy) {
    if (enemy.hurtTimer > 0) {
        enemy.hurtTimer--;
        if (enemy.hurtTimer === 0 && enemy.pendingDeath) {
            finalizeEnemyDeath(enemy);
            return;
        }
    }

    if (!enemy.builtAnims || !enemy.anim) return;
    const def = enemy.builtAnims[enemy.anim.name];
    if (!def) return;
    enemy.anim.t++;
    if (enemy.anim.t >= def.ticks) {
        enemy.anim.t = 0;
        if (enemy.anim.idx + 1 < def.indices.length) {
            enemy.anim.idx++;
        } else if (def.loop) {
            enemy.anim.idx = 0;
        } else {
            enemy.anim = { name: 'idle', idx: 0, t: 0, oneShot: false };
        }
    }
}

// ============================================================================
// BATTLE STATE & MOD CONFIGURATION
// ============================================================================
let loadedModConfig = null;
let party, enemies, items;
let currentState, currentPartyIndex, selectedAction, menu;
let tensionPoints, flavorText;
// TP meter display values: tpApparent catches up to tensionPoints, tpCurrent is the animated fill level
let tpApparent = 0, tpCurrent = 0, tpChangeTimer = 15, tpSelect = 0, tpSelectTimer = 0;
let stepQueue, fightQueue, stepTimer, delayed;
let attackTracks, starParticles;
let bullets, enemyTurnTimer, soulInvuln, soulGrazing;
let effects = [];
let popups = []; // floating damage / heal / miss / mercy text
const queuedCommands = [];

// Phase & GIF attack state
let totalTurn = 1;
let phaseTurn = 1;
let currentPhaseIndex = 0;
let triggeredPhaseNums = new Set();
let pendingDialogue = null; // { text, speaker, onDone }
let dialogueCharCount = 0;
let activeAttack = null; // { file, asset, damage, duration, fps, elapsedMs, frameIdx, frameTimerMs }
let targetArena = { w: 180, h: 150 };

const TARGET_LINE_X = 110;
const arena = { x: 230, y: 115, w: 180, h: 150 };
const soul = { x: 320, y: 190, radius: 6, speed: 1.5 };
// At the start of each enemy turn the soul leaves Kris' body and quickly tweens to its start point
let soulIntro = 0;
const SOUL_INTRO_TICKS = 16;
let soulIntroFrom = { x: 320, y: 190 };
let soulIntroTo = { x: 320, y: 190 };
// Soul pop: the graze effect plays on top of Kris three staggered times while the soul pops out
const SOUL_POP_COUNT = 3, SOUL_POP_GAP = 4, SOUL_POP_DURATION = 12;   // frames between starts, frames per play
let soulPopTick = -1;   // frames since the attack started, -1 when no pop is running
let soulPopKris = null; // snapshot of Kris' sprite box while the pop plays
// At the end of the attack the soul flies back to Kris the same way
let soulExit = 0;
const SOUL_EXIT_TICKS = 16;
let soulExitFrom = { x: 320, y: 190 };
let soulExitTo = { x: 320, y: 190 };

// ============================================================================
// SOUL MODES  (set per attack with  soulMode = red | blue | green | yellow | orange)
//   red     free movement (default)
//   blue    gravity: left/right to walk, hold the opposite of gravity to jump (gravity = down|up|left|right)
//   green   stays in the centre, arrows turn the shield; the shield blocks anything in front of it
//   yellow  free movement, always faces up; hold Z to shoot. Shots destroy the bullets they touch
//   orange  keeps running the way it faces; arrows steer (cyan/orange bullet colours make little
//           sense here because the soul is always moving)
// Sprites: GAME/ASSETS/soul/<mode>.png (cut from GAME/ASSETS/soul/sheet.png; blue is the old individual sprite). Missing sprites fall back to a drawn heart.
// ============================================================================

const SOUL_MODES = ['red', 'blue', 'green', 'yellow', 'orange', 'purple'];
const SOUL_COLORS = { red: '#ff0000', blue: '#0060ff', green: '#00c800', yellow: '#ffff00', orange: '#ff9900', purple: '#d000ff' };
const SOUL_SPRITE_BASE = ASSET_BASE + 'soul/';
const SOUL_JUMP = 3.0, SOUL_FALL_MAX = 4.0;
const SOUL_SHIELD_DIST = 13, SOUL_SHIELD_HALF = 15, SOUL_SHIELD_REACH = 20;
const SOUL_SHOT_SPEED = 5, SOUL_SHOT_COOLDOWN = 10, SOUL_ERASE_R = 11, SOUL_ERASE_LIFE = 24;
const SOUL_CHARGE_FRAMES = 35, SOUL_BIG_ERASE_R = 20, SOUL_MAX_SHOTS = 3;     // yellow: hold >= 35 frames for a Big Shot
const SOUL_DASH_FRAMES = 12, SOUL_DASH_CD = 28, SOUL_DASH_SPEED = 8, SOUL_DASH_REACH = 12, SOUL_DASH_HOME = 0.4;   // orange
const SOUL_DASH_WALL_SPEED = 2.5;  // px per tick the attack walls (and dash ghosts) move at normal speed
const SOUL_GHOST_EVERY = 3, SOUL_GHOST_LIFE = 18;      // orange dash ghost trail: spawn every N ticks, fade over N ticks
const SOUL_PARRY_TP = 4, SOUL_PARRY_INVULN = 20;
const SOUL_ORANGE_CHARGE_FRAMES = 30;                                           // orange: hold >= 30 frames for charged dash
const GREEN_BULLET_HEAL = 10;                                                  // green bullet pixels heal this much
const GREEN_BOX_SIZE = 160;                                                    // fixed square size for green soul mode

const INV_SQRT2 = Math.SQRT1_2;
const GRAVITY_DIRS = { down: [0, 1], up: [0, -1], left: [-1, 0], right: [1, 0] };
const SHIELD_DIRS_4 = ['up', 'right', 'down', 'left'];
const SHIELD_DIRS_8 = ['up', 'upright', 'right', 'downright', 'down', 'downleft', 'left', 'upleft'];
const SHIELD_DIRS = {
    up:        [0, -1],
    upright:   [INV_SQRT2, -INV_SQRT2],
    right:     [1, 0],
    downright: [INV_SQRT2, INV_SQRT2],
    down:      [0, 1],
    downleft:  [-INV_SQRT2, INV_SQRT2],
    left:      [-1, 0],
    upleft:    [-INV_SQRT2, -INV_SQRT2]
};
const SHIELD_OPPOSITE = {
    up: 'down', down: 'up', left: 'right', right: 'left',
    upright: 'downleft', downleft: 'upright', upleft: 'downright', downright: 'upleft'
};
const SHIELD_DIR_ARROWS = {
    up: '↑', upright: '↗', right: '→', downright: '↘',
    down: '↓', downleft: '↙', left: '←', upleft: '↖'
};
const SHIELD_DIR_LABELS = {
    up: 'Up (↑)', upright: 'Up-Right (↗)', right: 'Right (→)', downright: 'Down-Right (↘)',
    down: 'Down (↓)', downleft: 'Down-Left (↙)', left: 'Left (←)', upleft: 'Up-Left (↖)'
};
const CARDINAL_FALLBACK = { upright: 'up', upleft: 'up', downright: 'down', downleft: 'down' };

const soulSprites = {};
SOUL_MODES.forEach(mode => {
    const rec = { img: new Image(), ok: false };
    rec.img.onload = () => { rec.ok = true; };
    rec.img.onerror = () => console.warn('Could not load soul sprite:', SOUL_SPRITE_BASE + mode + '.png');
    rec.img.src = SOUL_SPRITE_BASE + mode + '.png';
    soulSprites[mode] = rec;
});

// Battle effect frames cut from GAME/ASSETS/soul/sheet.png (stored in GAME/ASSETS/soul/fx/)
function loadSoulFxFile(file) {
    const rec = { img: new Image(), ok: false };
    rec.img.onload = () => { rec.ok = true; };
    rec.img.onerror = () => console.warn('Could not load soul fx:', SOUL_SPRITE_BASE + 'fx/' + file + '.png');
    rec.img.src = SOUL_SPRITE_BASE + 'fx/' + file + '.png';
    return rec;
}
const SOUL_FX = {};
[['grazeRed', 'graze_red_', 4], ['grazeYellow', 'graze_yellow_', 4],
 ['shotBig', 'shot_big_', 3], ['hit0', 'hit_0_', 4], ['hit1', 'hit_1_', 3], ['hit2', 'hit_2_', 4],
 ['trail', 'trail_', 4], ['shield', 'shield_', 4], ['shatter', 'shatter_', 7]
].forEach(([key, prefix, count]) => {
    SOUL_FX[key] = Array.from({ length: count }, (_, i) => loadSoulFxFile(prefix + i));
});
['charge_dark', 'charge_white', 'shot_small'].forEach(key => { SOUL_FX[key] = loadSoulFxFile(key); });

function drawSoulFx(rec, x, y) {
    if (!rec || !rec.ok) return false;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(rec.img, Math.round(x - rec.img.naturalWidth / 2), Math.round(y - rec.img.naturalHeight / 2));
    return true;
}

// Per-attack soul state; reset in resetSoulMode() at the start of every enemy turn
const sm = {
    mode: 'red', gravity: 'down', fv: 0, ground: false, face: [1, 0], shield: 'up', flash: 0, shots: [], cd: 0, erasures: [],
    green8Way: false,                                                   // green: 8-way shield + octagonal arena
    charge: 0,                                                          // yellow: frames Z has been held
    dashTimer: 0, dashCd: 0, dashing: false, dashCharged: false, orangeCharge: 0, parryCd: 0, // orange
    dashGhosts: [], dashGhostTick: 0,                                  // orange dash ghost trail
    webLines: 3, line: -1, pvx: 0, upPrev: false, downPrev: false,      // purple
    band: undefined,                                                    // fallback-bullet spawn clock
    shatterShards: [],                                                  // flying debris pieces from shattered blue objects
    grazeT: 0, blockT: 0, hitFx: [], soulShatter: []                   // sheet effect clocks and animations
};

function soulModeOf(meta) {
    const pick = String((meta && (meta.soulMode ?? (SOUL_MODES.includes(String(meta.soul || '').toLowerCase()) ? meta.soul : ''))) || '').toLowerCase();
    return SOUL_MODES.includes(pick) ? pick : 'red';
}
function green8WayOf(meta) {
    if (!meta) return false;
    const v = meta.green8Way ?? meta.green8way;
    return v === true || v === 1 || String(v).toLowerCase() === 'true';
}
function effectiveNoteDir(dir, allow8) {
    const d = SHIELD_DIRS[dir] ? dir : 'up';
    return allow8 ? d : (CARDINAL_FALLBACK[d] || d);
}
function shieldDirForVec(ix, iy, allow8) {
    if (ix === 0 && iy === 0) return null;
    if (allow8) {
        if (iy < 0 && ix > 0) return 'upright';
        if (iy > 0 && ix > 0) return 'downright';
        if (iy > 0 && ix < 0) return 'downleft';
        if (iy < 0 && ix < 0) return 'upleft';
    }
    if (iy < 0) return 'up';
    if (iy > 0) return 'down';
    if (ix < 0) return 'left';
    if (ix > 0) return 'right';
    return null;
}
function nearestShieldDir(dx, dy, allow8) {
    const list = allow8 ? SHIELD_DIRS_8 : SHIELD_DIRS_4;
    const len = Math.hypot(dx, dy) || 1;
    const nx = dx / len, ny = dy / len;
    let best = 'up', bestDot = -2;
    for (const dir of list) {
        const v = SHIELD_DIRS[dir];
        const dot = nx * v[0] + ny * v[1];
        if (dot > bestDot) { bestDot = dot; best = dir; }
    }
    return best;
}
function webLinesOf(meta) {
    const n = Math.round(Number(meta && meta.webLines));
    return Number.isFinite(n) && n >= 1 ? Math.min(9, n) : 3;
}
function gravityOf(meta) {
    const g = String((meta && meta.gravity) || 'down').toLowerCase();
    return GRAVITY_DIRS[g] ? g : 'down';
}
function resetSoulMode() {
    sm.mode = activeAttack ? activeAttack.soulMode || 'red' : 'red';
    sm.green8Way = !!(activeAttack && activeAttack.soulMode === 'green' && activeAttack.green8Way);
    sm.gravity = activeAttack ? activeAttack.gravity || 'down' : 'down';
    sm.fv = 0; sm.ground = false; sm.face = [1, 0]; sm.shield = 'up'; sm.flash = 0;
    sm.shots = []; sm.cd = 0; sm.erasures = [];
    sm.charge = 0;
    sm.dashTimer = 0; sm.dashCd = 0; sm.dashing = false; sm.dashCharged = false; sm.orangeCharge = 0; sm.parryCd = 0;
    sm.dashGhosts = []; sm.dashGhostTick = 0;
    sm.webLines = activeAttack ? activeAttack.webLines || 3 : 3;
    sm.line = -1; sm.pvx = 0; sm.upPrev = false; sm.downPrev = false;
    sm.band = undefined;
    sm.shatterShards = [];
    sm.grazeT = 0; sm.blockT = 0; sm.hitFx = []; sm.soulShatter = [];
    soulIntro = 0;
    soulPopTick = -1; soulPopKris = null;
    soulExit = 0;
}


const keys = {};

// Offscreen collision canvas sized strictly to the battle arena
const hitCanvas = document.createElement('canvas');
const hitCtx = hitCanvas.getContext('2d', { willReadFrequently: true });

function initBattle() {
    const mod = loadedModConfig;
    battleEpoch++;
    preparingEnemyTurn = false;

    // 0. Load mod background (.gif or .png) or fall back to GAME/ASSETS/background.gif
    const modBg = mod && (mod.background || mod.bg);
    const modBgFps = mod && (mod.bgFps || mod.backgroundFps);
    setBattleBackground(modBg, modBgFps);

    // 1. Party setup (supports INI overrides for maxHp, power, def, magic, color, name)
    const baseParty = [
        { id: 'kris',   name: 'KRIS',   hp: 90,  maxHp: 90,  power: 35, def: 0, magic: 0,  color: '#00ffff' },
        { id: 'susie',  name: 'SUSIE',  hp: 110, maxHp: 110, power: 50, def: 0, magic: 10, color: '#ff00ff' },
        { id: 'ralsei', name: 'RALSEI', hp: 70,  maxHp: 70,  power: 25, def: 0, magic: 20, color: '#00ff21' }
    ];
    party = baseParty.map(base => {
        const over = (mod && mod.party && mod.party[base.id]) || {};
        const maxHp = over.maxHp ?? base.maxHp;
        return {
            ...base,
            ...over,
            maxHp,
            hp: over.hp ?? maxHp,
            downed: false,
            defending: false,
            sx: 0,
            panelT: 0,
            anim: null,
            pending: null
        };
    });

    // 2. Enemies / Boss setup
    if (mod && mod.enemies.length > 0) {
        enemies = mod.enemies.map(e => ({
            ...e,
            hp: e.hp ?? 100,
            maxHp: e.hp ?? 100,
            def: e.def ?? 0,
            mercy: 0,
            tired: false,
            spared: false,
            hurtTimer: 0,
            pendingDeath: false,
            target: null,
            asset: null,
            builtAnims: null,
            anim: null
        }));
        enemies.forEach(e => setupEnemyVisuals(e));
    } else {
        enemies = [
            { name: 'Rudinn', hp: 100, maxHp: 100, def: 0, mercy: 0, tired: false, spared: false, hurtTimer: 0, pendingDeath: false, x: 470, y: 30,  target: null, flavor: ['* Rudinn glistens neutrally.'], acts: ['Check', 'Flatter'] },
            { name: 'Hathy',  hp: 120, maxHp: 120, def: 0, mercy: 0, tired: false, spared: false, hurtTimer: 0, pendingDeath: false, x: 470, y: 130, target: null, flavor: ['* Hathy is thinking about love.'], acts: ['Check', 'Flatter'] }
        ];
    }

    // 3. Arena defaults
    targetArena.w = (mod && mod.arena.w) || 180;
    targetArena.h = (mod && mod.arena.h) || 150;
    arena.w = targetArena.w;
    arena.h = targetArena.h;
    arena.x = Math.round(V_WIDTH / 2 - arena.w / 2);
    arena.y = Math.round(190 - arena.h / 2);

    items = [
        { name: 'Dark Candy',  heal: 40, count: 3 },
        { name: 'Revive Mint', heal: 90, count: 1 }
    ];

    tensionPoints = 0;
    tpApparent = tpCurrent = tensionPoints;
    tpChangeTimer = 15;
    tpSelect = 0; tpSelectTimer = 0;
    totalTurn = 1;
    phaseTurn = 1;
    currentPhaseIndex = mod ? mod.phases.findIndex(p => p.num === 1) : -1;
    triggeredPhaseNums = new Set([1]);
    pendingDialogue = null;
    activeAttack = null;

    const startPhase = getCurrentPhase();
    setupBattleAudio(mod, (startPhase && startPhase.music) || (mod && mod.audio.music));

    flavorText = getCurrentFlavorPool()[0] || '* Enemies blocked the way!';
    currentState = STATES.ACTION_SELECT;
    currentPartyIndex = 0;
    selectedAction = 0;
    menu = null;
    queuedCommands.length = 0;
    stepQueue = [];
    fightQueue = [];
    stepTimer = 0;
    delayed = null;
    attackTracks = [];
    starParticles = [];
    bullets = [];
    effects = [];
    popups = [];
    enemyTurnTimer = 0;
    party.forEach(m => {
        const cfg = SPRITE_CONFIGS[m.id];
        if (cfg && cfg.introAnim) playOneShot(m, cfg.introAnim);
    });
    soulInvuln = 0;
    soulGrazing = false;

    // Preload attack GIFs referenced in the INI so there is zero stutter mid-battle
    if (mod) {
        const allFiles = new Set();
        const collectSeq = seq => {
            if (!seq) return;
            Object.values(seq.turns).forEach(pool => pool.forEach(f => allFiles.add(f)));
        };
        collectSeq(mod.attacks);
        mod.phases.forEach(p => collectSeq(p.attacks));
        allFiles.forEach(f => {
            const meta = mod.attackMeta[f.toLowerCase()] || {};
            if (isKfMeta(meta)) kfLoadFromMeta(meta);   // warms the sprite cache
            else loadAnimatedAsset(meta.file || f);
        });
    }
}

function getCurrentPhase() {
    if (!loadedModConfig || loadedModConfig.phases.length === 0) return null;
    if (currentPhaseIndex < 0) return null;
    return loadedModConfig.phases[currentPhaseIndex] || null;
}

function getCurrentFlavorPool() {
    const phase = getCurrentPhase();
    if (phase && phase.flavor && phase.flavor.length > 0) return phase.flavor;
    const pool = activeEnemies();
    const list = [];
    pool.forEach(e => {
        if (Array.isArray(e.flavor)) list.push(...e.flavor);
        else if (e.flavor) list.push(e.flavor);
    });
    return list.length > 0 ? list : ['* The battle continues!'];
}

function getCurrentAttackSequence() {
    const phase = getCurrentPhase();
    if (phase && phase.attacks && phase.attacks.maxTurn > 0) return phase.attacks;
    if (loadedModConfig && loadedModConfig.attacks.maxTurn > 0) return loadedModConfig.attacks;
    return null;
}

const activeEnemies = () => enemies.filter(e => !e.spared && !e.pendingDeath);
const enemiesAnimatingHit = () => enemies.some(e => !e.spared && e.hurtTimer > 0);
const consciousParty = () => party.filter(p => !p.downed);
const currentActions = () => ACTIONS_BY_MEMBER[party[currentPartyIndex].id];

// --- Canvas letterboxing ---
// Fixed unit: 1 unit = 1 CSS pixel on every screen. DPI is never read here, so the look
// is the same on a laptop, a phone and a 4K monitor. 1 image pixel = 2 screen pixels:
// the 640x480 buffer is really 320x240 visual pixels (Toby Fox rule).
let scale = 1, offsetX = 0, offsetY = 0, viewScaleX = 1, viewScaleY = 1;
// The drawing buffer matches the shown frame (cw x ch), and all game drawing uses the virtual
// 640x480 grid through a transform. Sprites keep hard nearest-neighbour pixels; text is drawn
// at full screen resolution, so the Determination pixel font stays crisp instead of blocky.
function applyViewTransform() {
    ctx.setTransform(viewScaleX, 0, 0, viewScaleY, 0, 0);
    ctx.imageSmoothingEnabled = false;
}
function resizeCanvas() {
    const cssW = window.innerWidth;
    const cssH = window.innerHeight;

    // 1. Letterbox the virtual 640x480 playfield inside the window (or the editor's stage rect)
    //    at the largest fit scale. Snap the frame to whole CSS pixels. Nothing is scaled by DPI.
    const r = window.__stageRect || { x: 0, y: 0, w: cssW, h: cssH };
    const fit = Math.min(r.w / V_WIDTH, r.h / V_HEIGHT);
    const cw = Math.max(1, Math.floor(V_WIDTH * fit));
    const ch = Math.max(1, Math.floor(V_HEIGHT * fit));
    scale = cw / V_WIDTH;
    viewScaleX = cw / V_WIDTH;
    viewScaleY = ch / V_HEIGHT;
    offsetX = Math.round(r.x + (r.w - cw) / 2);
    offsetY = Math.round(r.y + (r.h - ch) / 2);

    // 2. The buffer is the on-screen frame size (1 canvas pixel = 1 CSS pixel). No DPI factor.
    if (canvas.width !== cw || canvas.height !== ch) { canvas.width = cw; canvas.height = ch; }

    // 3. CSS shows the frame at whole pixels, centred, with no scaling.
    const cs = canvas.style;
    cs.position = 'fixed';
    cs.left = `${offsetX}px`;
    cs.top = `${offsetY}px`;
    cs.width = `${cw}px`;
    cs.height = `${ch}px`;
    cs.imageRendering = 'auto';
}
window.addEventListener('resize', resizeCanvas);
resizeCanvas();

// --- Keyboard ---
window.addEventListener('keydown', (e) => {
    if (window.__makerMode || window.__appMode !== 'play') return;
    const key = e.key.toLowerCase();
    keys[key] = true;
    if (['arrowup', 'arrowdown', 'arrowleft', 'arrowright', ' '].includes(key)) e.preventDefault();
    if (e.repeat) return;
    if (key === 'm') { toggleMute(); return; }

    const confirm = key === 'z' || key === 'enter';
    const cancel  = key === 'x' || key === 'shift';

    switch (currentState) {
        case STATES.ACTION_SELECT: {
            const len = currentActions().length;
            const before = selectedAction;
            if (key === 'arrowright' || key === 'd') selectedAction = (selectedAction + 1) % len;
            if (key === 'arrowleft'  || key === 'a') selectedAction = (selectedAction - 1 + len) % len;
            if (selectedAction !== before) playSfx('menu_move');
            if (confirm) confirmActionSelect();
            if (cancel)  cancelPreviousCommand();
            break;
        }
        case STATES.SUB_MENU: {
            const len = menuOptions().length;
            const before = menu.index;
            if (key === 'arrowdown' || key === 's') menu.index = Math.min(menu.index + 1, len - 1);
            if (key === 'arrowup'   || key === 'w') menu.index = Math.max(menu.index - 1, 0);
            if (menu.index !== before) playSfx('menu_move');
            if (confirm) confirmSubMenu();
            if (cancel)  backOutOfSubMenu();
            break;
        }
        case STATES.ATTACK_BAR:
            if (confirm) hitLeftmostReticle();
            break;
        case STATES.ENEMY_DIALOGUE:
            if (pendingDialogue) {
                if (cancel) {
                    dialogueCharCount = pendingDialogue.text.length;
                } else if (confirm) {
                    playSfx('menu_select');
                    if (dialogueCharCount < pendingDialogue.text.length) {
                        dialogueCharCount = pendingDialogue.text.length;
                    } else {
                        const done = pendingDialogue.onDone;
                        pendingDialogue = null;
                        if (done) done();
                    }
                }
            }
            break;
        case STATES.VICTORY:
        case STATES.GAME_OVER:
            if (confirm) { playSfx('menu_select'); initBattle(); }
            break;
    }
});
window.addEventListener('keyup', (e) => { keys[e.key.toLowerCase()] = false; });
window.addEventListener('blur', () => { for (const k in keys) keys[k] = false; });

// --- Command selection ---
function confirmActionSelect() {
    const actor = party[currentPartyIndex];
    const action = currentActions()[selectedAction];
    menu = { action, stage: null, index: 0, target: null, spell: null, item: null };

    if (action === 'ITEM' && !items.some(i => i.count > 0)) {
        playSfx('menu_denied');
        menu = null;
        return;
    }
    playSfx('menu_select');

    if (action === 'DEFEND') {
        menu = null;
        queueMemberAction({ member: actor, action: 'DEFEND', phase: PHASE.DEFEND });
        return;
    }
    if (action === 'ITEM') {
        menu.stage = 'ITEM_LIST';
    } else if (action === 'MAGIC') {
        menu.stage = 'MAGIC_LIST';
    } else {
        menu.stage = 'TARGET';
    }
    currentState = STATES.SUB_MENU;
}

function menuOptions() {
    const actor = party[currentPartyIndex];
    switch (menu.stage) {
        case 'TARGET':
            return activeEnemies().map(e => ({
                label: e.name, enemy: e,
                extra: `HP ${Math.ceil(e.hp / e.maxHp * 100)}%  MERCY ${e.mercy}%`
            }));
        case 'ACT_LIST': {
            const actNames = (menu.target && menu.target.acts) || ['Check', 'Flatter'];
            return actNames.map(name => ({ label: name }));
        }
        case 'MAGIC_LIST':
            return SPELLS[actor.id].map(s => ({
                label: s.name, spell: s, extra: `${s.cost}% TP`, enabled: tensionPoints >= s.cost
            }));
        case 'ITEM_LIST':
            return items.filter(i => i.count > 0).map(i => ({
                label: `${i.name} x${i.count}`, item: i, extra: `+${i.heal} HP`
            }));
        case 'PARTY':
            return party.map(p => ({
                label: p.name, member: p, extra: p.downed ? 'DOWN' : `${p.hp}/${p.maxHp}`
            }));
    }
    return [];
}

function confirmSubMenu() {
    const opt = menuOptions()[menu.index];
    if (!opt || opt.enabled === false) { playSfx('menu_denied'); return; }
    playSfx('menu_select');
    const actor = party[currentPartyIndex];

    switch (menu.stage) {
        case 'TARGET':
            menu.target = opt.enemy;
            if (menu.action === 'FIGHT') {
                queueMemberAction({ member: actor, action: 'FIGHT', target: opt.enemy, phase: PHASE.FIGHT });
            } else if (menu.action === 'SPARE') {
                queueMemberAction({ member: actor, action: 'SPARE', target: opt.enemy, phase: PHASE.SPARE });
            } else if (menu.action === 'ACT') {
                menu.stage = 'ACT_LIST'; menu.index = 0;
            } else if (menu.action === 'MAGIC') {
                queueSpell(actor, menu.spell, opt.enemy);
            }
            break;
        case 'ACT_LIST':
            queueMemberAction({ member: actor, action: 'ACT', target: menu.target, actType: opt.label, phase: PHASE.ACT });
            break;
        case 'MAGIC_LIST':
            menu.spell = opt.spell;
            menu.stage = opt.spell.target === 'party' ? 'PARTY' : 'TARGET';
            menu.index = 0;
            break;
        case 'ITEM_LIST':
            menu.item = opt.item;
            menu.stage = 'PARTY';
            menu.index = 0;
            break;
        case 'PARTY':
            if (menu.action === 'ITEM') {
                queueMemberAction({ member: actor, action: 'ITEM', item: menu.item, target: opt.member, phase: PHASE.ITEM });
            } else {
                queueSpell(actor, menu.spell, opt.member);
            }
            break;
    }
}

function queueSpell(actor, spell, target) {
    queueMemberAction({
        member: actor, action: 'MAGIC', spell, target,
        phase: spell.kind === 'mercy' ? PHASE.ACT : PHASE.MAGIC
    });
}

function backOutOfSubMenu() {
    playSfx('menu_back');
    switch (menu.stage) {
        case 'ACT_LIST': menu.stage = 'TARGET'; menu.index = 0; return;
        case 'PARTY':    menu.stage = menu.action === 'ITEM' ? 'ITEM_LIST' : 'MAGIC_LIST'; menu.index = 0; return;
        case 'TARGET':
            if (menu.action === 'MAGIC') { menu.stage = 'MAGIC_LIST'; menu.index = 0; return; }
            break;
    }
    menu = null;
    currentState = STATES.ACTION_SELECT;
}

function queueMemberAction(cmd) {
    cmd.tpDelta = 0;
    if (cmd.action === 'DEFEND') cmd.tpDelta = addTP(16);
    if (cmd.action === 'MAGIC')  cmd.tpDelta = addTP(-cmd.spell.cost);
    if (cmd.action === 'ITEM')   cmd.item.count--;
    if (cmd.action === 'DEFEND') cmd.member.defending = true;
    cmd.member.pending = cmd;
    queuedCommands.push(cmd);
    menu = null;
    advanceToNextPartyMember();
}

function advanceToNextPartyMember() {
    currentPartyIndex++;
    while (currentPartyIndex < party.length && party[currentPartyIndex].downed) currentPartyIndex++;

    if (currentPartyIndex >= party.length) {
        startTurnExecution();
    } else {
        selectedAction = 0;
        currentState = STATES.ACTION_SELECT;
    }
}

function cancelPreviousCommand() {
    if (queuedCommands.length === 0) return;
    playSfx('menu_back');
    const cmd = queuedCommands.pop();
    addTP(-cmd.tpDelta);
    if (cmd.action === 'ITEM') cmd.item.count++;
    if (cmd.action === 'DEFEND') cmd.member.defending = false;
    cmd.member.pending = null;
    currentPartyIndex = party.indexOf(cmd.member);
    selectedAction = 0;
    menu = null;
    currentState = STATES.ACTION_SELECT;
}

// --- Party turn execution ---
function byOrder(a, b) {
    return (a.phase - b.phase) || (party.indexOf(a.member) - party.indexOf(b.member));
}

function startTurnExecution() {
    const sorted = queuedCommands.slice().sort(byOrder);
    stepQueue  = sorted.filter(c => c.phase < PHASE.FIGHT);
    fightQueue = sorted.filter(c => c.phase === PHASE.FIGHT);
    queuedCommands.length = 0;
    flavorText = "";
    currentState = STATES.EXECUTE_TURNS;
    stepTimer = 0;
}

function updateExecution() {
    if (--stepTimer > 0) return;
    if (effects.length > 0 || enemiesAnimatingHit()) return;
    if (checkVictory()) return;

    if (stepQueue.length > 0) {
        const cmd = stepQueue.shift();
        const executed = runCommand(cmd);
        if (checkVictory()) return;
        stepTimer = executed ? playCommandAnim(cmd) : 0;
        return;
    }
    if (fightQueue.length > 0) {
        beginAttackBars();
        return;
    }
    prepareEnemyTurn();
}

function runCommand(cmd) {
    const m = cmd.member;
    const t = cmd.target;
    m.pending = null;

    switch (cmd.action) {
        case 'DEFEND':
            m.defending = true;
            playSfx('defend');
            return true;

        case 'ACT': {
            if (t.spared) return false;
            playSfx('act');
            const actDef = loadedModConfig && loadedModConfig.acts[cmd.actType.toLowerCase()];
            if (actDef) {
                if (actDef.mercy) addMercy(t, actDef.mercy);
                if (actDef.tired && t.canTire !== false) setTired(t);
                if (actDef.popup) popupMessageOnEnemy(t, actDef.popup);
                if (actDef.text) flavorText = actDef.text;
            } else if (cmd.actType.toLowerCase() !== 'check') {
                addMercy(t, 50);
            }
            return true;
        }

        case 'ITEM':
            healMember(t, cmd.item.heal);
            playSfx('item');
            return true;

        case 'SPARE':
            if (t.spared) return false;
            if (t.mercy >= 100) {
                spareEnemy(t);
                playSfx('spare');
            } else {
                addMercy(t, 10);
                playSfx('act');
            }
            return true;

        case 'MAGIC':
            return runSpell(cmd);
    }
    return false;
}

function runSpell(cmd) {
    const { member: m, spell: s, target: t } = cmd;
    if (s.target === 'enemy' && t.spared) return false;

    switch (s.kind) {
        case 'damage': {
            playSfx('rude_buster_swing');
            // Scales with Susie's magic stat (default magic=10 gives original 2.5x multiplier)
            const mult = 2.5 + Math.max(0, (m.magic || 0) - 10) * 0.05;
            spawnRudeBusterWave(m, t, hitTarget => {
                applyDamage(m, hitTarget, mult, 'rude_buster_hit');
            });
            break;
        }
        case 'pacify':
            playSfx(t.tired ? 'spare' : 'menu_denied');
            if (t.tired) spareEnemy(t);
            break;
        case 'heal':
            // Scales with Ralsei's magic stat (default magic=20 heals 40 HP)
            healMember(t, 20 + (m.magic || 0));
            playSfx('heal');
            break;
        case 'mercy':
            addMercy(t, 25);
            playSfx('magic');
            break;
    }
    return true;
}

function addMercy(enemy, amount) {
    const before = enemy.mercy;
    enemy.mercy = Math.min(100, enemy.mercy + amount);
    const added = Math.round((enemy.mercy - before) * 100) / 100;
    if (before < 100 && enemy.mercy >= 100) popupMessageOnEnemy(enemy, 'mercy100');
    else if (added > 0) popupOnEnemy(enemy, `+${added}%`, POPUP_COLORS.mercy, { digits: 'yellow' });
}

function healMember(member, amount) {
    const before = member.hp;
    member.hp = Math.min(member.maxHp, member.hp + amount);
    if (member.downed && member.hp > 0) member.downed = false;
    if (member.hp >= member.maxHp && before < member.maxHp) popupMessageOnMember(member, 'max');
    else popupOnMember(member, amount, POPUP_COLORS.heal, { digits: true });
}

// Enemy state changes that also flash a battle message
function setTired(enemy) {
    if (enemy.tired) return;
    enemy.tired = true;
    popupMessageOnEnemy(enemy, 'tired');
}

function spareEnemy(enemy) {
    if (enemy.spared) return;
    enemy.spared = true;
    if (enemy.recruit === true) popupMessageOnEnemy(enemy, 'recruit');
}

function addTP(amount) {
    const before = tensionPoints;
    tensionPoints = Math.max(0, Math.min(100, tensionPoints + amount));
    return tensionPoints - before;
}

function checkVictory() {
    if (!enemies.every(e => e.spared)) return false;
    if (currentState !== STATES.VICTORY) {
        stopMusic();
        playSfx('victory');
    }
    party.forEach(m => {
        if (m.downed) { m.hp = Math.ceil(m.maxHp * 0.12); m.downed = false; }
        m.pending = null;
    });
    const dollars = 120 + Math.floor(tensionPoints);
    flavorText = (loadedModConfig && loadedModConfig.victoryText)
        || `* YOU WON! Got 0 EXP and ${dollars} D$. (Z to restart)`;
    currentState = STATES.VICTORY;
    stepQueue = []; fightQueue = []; attackTracks = []; delayed = null;
    return true;
}

// --- FIGHT minigame ---
function beginAttackBars() {
    currentState = STATES.ATTACK_BAR;
    attackTracks = fightQueue.splice(0).map((cmd, idx) => ({
        member: cmd.member,
        target: cmd.target,
        x: 520 + idx * 30 + Math.random() * 20,
        speed: (5 + Math.random() * 2) * 0.5,
        active: true,
        hitResult: null,
        color: cmd.member.color,
        trackY: 375 + idx * 22
    }));
}

function resolveAttackTarget(track) {
    if (track.target && !track.target.spared) return track.target;
    return activeEnemies()[0] || null;
}

function hitLeftmostReticle() {
    if (delayed) return;
    const active = attackTracks.filter(t => t.active);
    if (active.length === 0) return;
    active.sort((a, b) => a.x - b.x);
    const t = active[0];
    resolveTrack(t, Math.abs(t.x - TARGET_LINE_X));
}

function resolveTrack(t, dist) {
    t.active = false;
    t.member.pending = null;
    const target = resolveAttackTarget(t);
    if (!target) { t.hitResult = 'MISS'; checkAttackBarDone(); return; }
    t.target = target;

    if (dist <= 4) {
        t.hitResult = 'PERFECT';
        playSfx('attack_critical');
        playOneShot(t.member, 'attack');
        t.color = '#ffff00';
        addTP(6);
        spawnPerfectStars(TARGET_LINE_X, t.trackY);
        applyDamage(t.member, target, 1.5);
    } else if (dist <= 75) {
        t.hitResult = 'GOOD';
        playSfx('attack');
        playOneShot(t.member, 'attack');
        addTP(Math.floor(2 + (1 - dist / 75) * 2));
        applyDamage(t.member, target, 1.0 - dist / 100);
    } else {
        t.hitResult = 'MISS';
        playSfx('attack_miss');
        playOneShot(t.member, 'attack');
        if (target.def < 0) {
            applyDamage(t.member, target, 0.2);
        } else {
            popupMessageOnEnemy(target, 'miss');
        }
    }
    checkAttackBarDone();
}

function checkAttackBarDone() {
    if (delayed || !attackTracks.every(t => !t.active)) return;
    const partyWait = attackTracks.reduce((max, t) => {
        const cfg = SPRITE_CONFIGS[t.member.id];
        return cfg && cfg.frames.attack ? Math.max(max, animLength(cfg, 'attack')) : max;
    }, 0);
    const waitFrames = Math.max(partyWait, 30);
    delayed = { frames: waitFrames, fn: () => { if (!checkVictory()) prepareEnemyTurn(); } };
}

function updateAttackTracks() {
    attackTracks.forEach(t => {
        if (!t.active) return;
        t.x -= t.speed;
        if (t.x < TARGET_LINE_X - 15) resolveTrack(t, Infinity);
    });
}

function updateParticles() {
    for (let i = starParticles.length - 1; i >= 0; i--) {
        const p = starParticles[i];
        p.x += p.vx; p.y += p.vy; p.life--;
        if (p.life <= 0) starParticles.splice(i, 1);
    }
}

function spawnPerfectStars(x, y) {
    for (let i = 0; i < 8; i++) {
        starParticles.push({ x, y, vx: (Math.random() - 0.5) * 2, vy: (Math.random() - 0.5) * 2, life: 50 });
    }
}

function applyDamage(attacker, enemy, multiplier, hitSound = 'enemy_hit') {
    const finalDamage = Math.max(1, Math.floor(attacker.power * multiplier - enemy.def));
    enemy.hp = Math.max(0, enemy.hp - finalDamage);
    playSfx(hitSound);
    popupOnEnemy(enemy, finalDamage, lightenColor(attacker.color), { digits: true });
    triggerEnemyHurt(enemy, 28);

    if (enemy.hp <= 0) {
        enemy.pendingDeath = true;
    } else if (enemy.canTire !== false && enemy.hp < enemy.maxHp * 0.5) {
        setTired(enemy);
    }
}

// ============================================================================
// BOSS PHASES, ATTACK SEQUENCING & DIALOGUE BUBBLES
// ============================================================================
function evaluatePhaseTriggers() {
    if (!loadedModConfig || loadedModConfig.phases.length === 0) return null;
    const primary = activeEnemies()[0] || enemies[0];
    if (!primary) return null;

    const hpPct = (primary.hp / primary.maxHp) * 100;
    const mercyPct = primary.mercy;

    for (let i = 0; i < loadedModConfig.phases.length; i++) {
        const p = loadedModConfig.phases[i];
        if (triggeredPhaseNums.has(p.num) || !p.trigger) continue;

        const [kind, rawVal] = String(p.trigger).split(':').map(s => s.trim().toLowerCase());
        let matched = false;

        if (kind === 'hp_below') {
            if (rawVal.endsWith('%')) matched = hpPct <= parseFloat(rawVal);
            else matched = primary.hp <= parseFloat(rawVal);
        } else if (kind === 'mercy_above') {
            matched = mercyPct >= parseFloat(rawVal);
        } else if (kind === 'turn') {
            matched = totalTurn >= parseInt(rawVal, 10);
        }

        if (matched) {
            triggeredPhaseNums.add(p.num);
            currentPhaseIndex = i;
            phaseTurn = 1;
            return p;
        }
    }
    return null;
}

function pickAttackForTurn(seq, turn) {
    if (!seq || seq.maxTurn <= 0) return null;
    let targetTurn = turn;
    if (targetTurn > seq.maxTurn) {
        if (seq.loop === 'last' || typeof seq.loop !== 'number') {
            targetTurn = seq.maxTurn;
        } else {
            const loopStart = Math.max(1, Math.min(seq.loop, seq.maxTurn));
            const span = seq.maxTurn - loopStart + 1;
            targetTurn = loopStart + ((turn - loopStart) % span);
        }
    }
    const pool = seq.turns[targetTurn] || [];
    if (pool.length === 0) return null;
    return pool[Math.floor(Math.random() * pool.length)];
}

let preparingEnemyTurn = false;
let battleEpoch = 0;

// Guarded wrapper: updateExecution() calls this every frame, and the real work is async.
function prepareEnemyTurn() {
    if (preparingEnemyTurn) return;
    preparingEnemyTurn = true;
    prepareEnemyTurnImpl()
        .catch(err => {
            console.error('prepareEnemyTurn failed, falling back to default attack:', err);
            activeAttack = null;
            snapArenaToTarget();
            beginEnemyTurnBullets();
        })
        .finally(() => { preparingEnemyTurn = false; });
}

async function prepareEnemyTurnImpl() {
    const epoch = battleEpoch;
    // 1. Check if a boss phase transition just occurred
    const newPhase = evaluatePhaseTriggers();
    const boss = activeEnemies()[0] || enemies[0];
    if (newPhase) {
        playSfx('phase');
        if (newPhase.music) playMusic(newPhase.music);
        if (newPhase.boss_anim && boss) playEnemyAnim(boss, newPhase.boss_anim);
        if (newPhase.background || newPhase.bg) {
            setBattleBackground(newPhase.background || newPhase.bg, newPhase.bgFps || newPhase.backgroundFps);
        }
    }

    // 2. Pick this turn's GIF/image attack from the active phase (or global [ATTACKS])
    const seq = getCurrentAttackSequence();
    const atkName = pickAttackForTurn(seq, phaseTurn);
    const meta = (atkName && loadedModConfig && loadedModConfig.attackMeta[atkName.toLowerCase()]) || {};

    let asset = null, kfAttack = null, kfError = '';
    if (atkName && isKfMeta(meta)) {
        const r = await kfLoadFromMeta(meta);
        kfAttack = r.kf; kfError = r.error;
        if (kfError) console.error(`Keyframe attack "${atkName}": ${kfError}`);
        if (epoch !== battleEpoch) return;
    } else if (atkName) {
        asset = await loadAnimatedAsset(meta.file || atkName);
        if (epoch !== battleEpoch) return; // battle was restarted / mod reloaded while loading
    }

    // Advanced mode: a full-screen 640x480 GIF that is not tied to the battle box
    const advanced = String(meta.mode || '').toLowerCase() === 'advanced';
    let error = kfError;
    if (advanced) {
        const file = String(meta.file || atkName);
        if (!asset) error = `${file} could not be loaded`;
        else if (!/\.gif$/i.test(file)) error = `${file} is not a .gif`;
        else if (asset.w !== V_WIDTH || asset.h !== V_HEIGHT) error = `${file} is ${asset.w}x${asset.h}, needs ${V_WIDTH}x${V_HEIGHT}`;
        if (error) {
            console.error(`Advanced attack "${atkName}": ${error}`);
            asset = null; // the built-in bullets play instead
        }
    }
    const warn = !isNone(meta.warn ?? true);
    if (asset && warn) asset.frames.forEach(frameHasWarning); // scan before the turn to avoid stutter

    const defaultW = (loadedModConfig && loadedModConfig.arena.w) || 180;
    const defaultH = (loadedModConfig && loadedModConfig.arena.h) || 150;
    const autoW = !advanced && asset ? asset.w : defaultW;
    const autoH = !advanced && asset ? asset.h : defaultH;

    activeAttack = atkName ? {
        name: atkName,
        asset,
        kf: kfAttack, kfTick: 0,
        damage: meta.damage ?? 18,
        duration: meta.duration ?? 480,
        fps: meta.fps || null,
        // Box auto-matches the attack GIF/image size. [ATTACK] boxW/boxH still work as optional overrides.
        boxW: Math.max(48, Math.min(580, meta.boxW ?? autoW)),
        boxH: Math.max(48, Math.min(245, meta.boxH ?? autoH)),
        advanced: advanced && !error,
        freeSoul: advanced && !error && String(meta.soul || '').toLowerCase() === 'screen',
        error,
        warn,
        redShowing: false,
        sound: meta.sound || '',
        bossAnim: meta.boss_anim || '',
        dialogue: meta.dialogue || '',
        swoon: meta.swoon === true,
        soulMode: soulModeOf(meta),
        green8Way: green8WayOf(meta),
        gravity: gravityOf(meta),
        webLines: webLinesOf(meta)
    } : null;

    // Set target arena size (smoothly resizes during dialogue, or snaps immediately if no dialogue)
    targetArena.w = activeAttack ? activeAttack.boxW : ((loadedModConfig && loadedModConfig.arena.w) || 180);
    targetArena.h = activeAttack ? activeAttack.boxH : ((loadedModConfig && loadedModConfig.arena.h) || 150);

    const linesToSay = [];
    if (newPhase && newPhase.dialogue) linesToSay.push(newPhase.dialogue);
    if (activeAttack && activeAttack.dialogue) linesToSay.push(activeAttack.dialogue);

    if (linesToSay.length > 0 && boss) {
        startDialogueQueue(linesToSay, boss, () => beginEnemyTurnBullets());
    } else {
        snapArenaToTarget();
        beginEnemyTurnBullets();
    }
}

function startDialogueQueue(lines, speaker, onAllDone) {
    currentState = STATES.ENEMY_DIALOGUE;
    let idx = 0;
    const showNext = () => {
        if (idx >= lines.length) {
            snapArenaToTarget();
            onAllDone();
            return;
        }
        dialogueCharCount = 0;
        pendingDialogue = {
            text: lines[idx++],
            speaker,
            onDone: showNext
        };
    };
    showNext();
}

function updateEnemyDialogue() {
    if (!pendingDialogue) return;
    if (dialogueCharCount < pendingDialogue.text.length) {
        const shown = Math.floor(dialogueCharCount);
        dialogueCharCount += 0.65;
        const now = Math.floor(dialogueCharCount);
        if (now !== shown && now % 3 === 0 && pendingDialogue.text[now - 1] !== ' ') playSfx('text');
    }
    // Smoothly lerp the bullet board to the upcoming attack's dimensions while the boss talks
    arena.w += (targetArena.w - arena.w) * 0.18;
    arena.h += (targetArena.h - arena.h) * 0.18;
    arena.x = Math.round(V_WIDTH / 2 - arena.w / 2);
    arena.y = Math.round(190 - arena.h / 2);
}

function snapArenaToTarget() {
    arena.w = targetArena.w;
    arena.h = targetArena.h;
    arena.x = Math.round(V_WIDTH / 2 - arena.w / 2);
    arena.y = Math.round(190 - arena.h / 2);
}

function beginEnemyTurnBullets() {
    currentState = STATES.ENEMY_TURN;

    const boss = activeEnemies()[0] || enemies[0];
    if (activeAttack && activeAttack.bossAnim && boss) {
        playEnemyAnim(boss, activeAttack.bossAnim);
    }

    if (activeAttack) {
        activeAttack.frameIdx = 0;
        activeAttack.frameTimerMs = 0;
        activeAttack.kfTick = 0;
        const area = attackArea();
        hitCanvas.width = Math.round(area.w);
        hitCanvas.height = Math.round(area.h);
    }
    playSfx('attack_start');
    if (activeAttack && activeAttack.sound) playFileSfx(activeAttack.sound);
    updateAttackWarning(); // frame 1 may already be red

    const targets = consciousParty();
    activeEnemies().forEach(e => {
        e.target = targets[Math.floor(Math.random() * targets.length)];
    });

    resetSoulMode();
    const startX = arena.x + arena.w / 2, startY = arena.y + arena.h / 2;
    const chest = krisChestPoint();
    soul.x = chest.x; soul.y = chest.y;
    soulIntroFrom = { x: chest.x, y: chest.y };
    soulIntroTo = { x: startX, y: startY };
    soulIntro = SOUL_INTRO_TICKS;
    startSoulPop();
    bullets = [];
    enemyTurnTimer = activeAttack ? activeAttack.duration : 480;
    soulInvuln = 0;
    soulGrazing = false;
    phaseTurn++;
}

// ============================================================================
// ENEMY TURN & OFFSCREEN PIXEL COLLISION
// ============================================================================
// ============================================================================
// KEYFRAME ATTACKS
// An attack is a list of objects (circle / rectangle / sprite). Each object has keyframes
// (time in ticks at 60/sec, position relative to the battle box, rotation, scale, alpha, easing).
// Nothing is baked into frames: shapes and sprites are drawn live at full resolution, they can
// travel anywhere on screen (outside the box too), and hits are tested against the same scene.
// ============================================================================
// All destructible things are dark blue #0000ff (yellow shots and the orange dash destroy them)
const KF_COLORS = { white: '#ffffff', cyan: '#00f0ff', orange: '#ff8c00', blue: '#0000ff', green: '#00ff00', warn: '#ff0000' };
const KF_EASES = ['linear', 'in', 'out', 'inout', 'step'];
const KF_SHAPES = ['circle', 'rect', 'sprite'];
const isKfMeta = m => !!m && String(m.mode || '').toLowerCase() === 'keyframe';

// Extra data owned by the soul-mode editors (all optional, kept inside the keyframe data).
function kfEmptyModeData() {
    return { blue: { platforms: [] }, green: { speed: 45, notes: [] }, orange: { rows: [] }, yellow: { targets: [] } };
}

function kfNormalize(raw) {
    const num = (v, d) => (Number.isFinite(Number(v)) && v !== '' && v !== null) ? Number(v) : d;
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const kf = { v: 1, clip: !!(raw && raw.clip), objects: [] };
    const list = raw && Array.isArray(raw.objects) ? raw.objects.slice(0, 200) : [];
    list.forEach((o, i) => {
        if (!o) return;
        const byT = new Map();
        (Array.isArray(o.keys) ? o.keys : []).forEach(k => {
            const t = Math.max(0, Math.round(num(k.t, 0)));
            byT.set(t, {
                t, x: num(k.x, 0), y: num(k.y, 0), rot: num(k.rot, 0),
                sx: num(k.sx, 1), sy: num(k.sy, 1), a: clamp(num(k.a, 1), 0, 1),
                e: KF_EASES.includes(k.e) ? k.e : 'linear'
            });
        });
        const keys = [...byT.values()].sort((a, b) => a.t - b.t);
        if (!keys.length) return;
        kf.objects.push({
            id: String(o.id || ('o' + (i + 1))),
            name: String(o.name || ('Object ' + (i + 1))).slice(0, 24),
            shape: KF_SHAPES.includes(o.shape) ? o.shape : 'circle',
            color: KF_COLORS[o.color] ? o.color : 'white',
            r: clamp(num(o.r, 6), 1, 300), w: clamp(num(o.w, 16), 1, 600), h: clamp(num(o.h, 16), 1, 600),
            sprite: String(o.sprite || ''), fps: clamp(num(o.fps, 10), 1, 60),
            harm: o.harm !== false, hs: clamp(num(o.hs, 1), 0.05, 3),
            rep: clamp(Math.round(num(o.rep, 1)), 1, 60), repDt: clamp(Math.round(num(o.repDt, 0)), 0, 3600),
            smooth: !!o.smooth, track: clamp(Math.round(num(o.track, -1)), -1, 8), keys
        });
    });
    // Soul-mode editor data
    const md = (raw && raw.modeData && typeof raw.modeData === 'object') ? raw.modeData : {};
    const mb = (md.blue && typeof md.blue === 'object') ? md.blue : {};
    const mg = (md.green && typeof md.green === 'object') ? md.green : {};
    const mo = (md.orange && typeof md.orange === 'object') ? md.orange : {};
    const my = (md.yellow && typeof md.yellow === 'object') ? md.yellow : {};
    // Older files stored the sliding track under yellow.rows; keep them working
    const trackRows = Array.isArray(mo.rows) ? mo.rows : (Array.isArray(my.rows) ? my.rows : []);
    kf.modeData = {
        blue: {
            platforms: (Array.isArray(mb.platforms) ? mb.platforms : []).slice(0, 40).filter(Boolean).map(p => ({
                x: clamp(Math.round(num(p.x, 0)), -600, 1200), y: clamp(Math.round(num(p.y, 0)), -600, 1200),
                w: clamp(Math.round(num(p.w, 60)), 4, 600), h: clamp(Math.round(num(p.h, 10)), 2, 245)
            }))
        },
        green: {
            speed: clamp(Math.round(num(mg.speed, 45)), 5, 300),
            notes: (Array.isArray(mg.notes) ? mg.notes : []).slice(0, 500).filter(Boolean).map(n => ({
                t: Math.max(0, Math.round(num(n.t, 0))), dir: SHIELD_DIRS[n.dir] ? n.dir : 'up'
            })).sort((a, b) => a.t - b.t)
        },
        orange: {
            rows: trackRows.slice(0, 20).filter(Boolean).map(r => ({
                y: clamp(Math.round(num(r.y, 90)), -600, 1200), h: clamp(Math.round(num(r.h, 16)), 4, 245),
                speed: clamp(Math.round(num(r.speed, -2) * 100) / 100, -30, 30),
                segments: (Array.isArray(r.segments) ? r.segments : []).slice(0, 80).filter(Boolean).map(s => ({
                    x: Math.round(num(s.x, 0)), w: clamp(Math.round(num(s.w, 40)), 4, 600), blue: !!s.blue
                }))
            }))
        },
        yellow: {
            targets: (Array.isArray(my.targets) ? my.targets : []).slice(0, 80).filter(Boolean).map(t => ({
                shape: t.shape === 'rect' ? 'rect' : 'circle',
                x: clamp(Math.round(num(t.x, 0)), -600, 1200), y: clamp(Math.round(num(t.y, 0)), -600, 1200),
                r: clamp(Math.round(num(t.r, 8)), 1, 300), w: clamp(Math.round(num(t.w, 20)), 4, 600), h: clamp(Math.round(num(t.h, 20)), 4, 600),
                vx: clamp(Math.round(num(t.vx, 0) * 100) / 100, -30, 30), vy: clamp(Math.round(num(t.vy, 0) * 100) / 100, -30, 30)
            }))
        }
    };
    return kf;
}

// plain copy for saving: drops caches such as loaded sprites
const kfPlain = kf => JSON.parse(JSON.stringify(kf, (k, v) => (k === 'sprites' || k[0] === '_') ? undefined : v));

function kfEase(e, u) {
    switch (e) {
        case 'in': return u * u;
        case 'out': return 1 - (1 - u) * (1 - u);
        case 'inout': return u < 0.5 ? 2 * u * u : 1 - 2 * (1 - u) * (1 - u);
        case 'step': return 0;
        default: return u;
    }
}

// State of one object at time t (ticks), or null while it does not exist (before its first / after its last key)
function kfSample(o, t) {
    const k = o.keys, n = k.length;
    if (!n || t < k[0].t || t > k[n - 1].t) return null;
    const end = k[n - 1];
    if (n === 1 || t === end.t) return { x: end.x, y: end.y, rot: end.rot, sx: end.sx, sy: end.sy, a: end.a };   // exactly on the last key (also keeps "hold" easing right)
    let i = 0;
    while (i < n - 2 && t >= k[i + 1].t) i++;
    const a = k[i], b = k[i + 1];
    const span = b.t - a.t;
    const u = kfEase(a.e, span > 0 ? (t - a.t) / span : 1);
    const L = (p, q) => p + (q - p) * u;
    let x = L(a.x, b.x), y = L(a.y, b.y);
    if (o.smooth) {   // Catmull-Rom curve through the keyframes
        const p0 = k[i - 1] || a, p3 = k[i + 2] || b, u2 = u * u, u3 = u2 * u;
        const cr = (v0, v1, v2, v3) => 0.5 * ((2 * v1) + (-v0 + v2) * u + (2 * v0 - 5 * v1 + 4 * v2 - v3) * u2 + (-v0 + 3 * v1 - 3 * v2 + v3) * u3);
        x = cr(p0.x, a.x, b.x, p3.x);
        y = cr(p0.y, a.y, b.y, p3.y);
    }
    return { x, y, rot: L(a.rot, b.rot), sx: L(a.sx, b.sx), sy: L(a.sy, b.sy), a: L(a.a, b.a) };
}

function kfSilhouette(kf, file, idx, fr, col) {
    kf._sil = kf._sil || new Map();
    const key = file + '|' + idx + '|' + col;
    let s = kf._sil.get(key);
    if (!s) {
        s = document.createElement('canvas');
        s.width = fr.width; s.height = fr.height;
        const x = s.getContext('2d');
        x.drawImage(fr, 0, 0);
        x.globalCompositeOperation = 'source-in';
        x.fillStyle = col;
        x.fillRect(0, 0, s.width, s.height);
        kf._sil.set(key, s);
    }
    return s;
}

// Draws every object at `tick` into context `c` (origin = top-left of the battle box).
// opt.hit: draw only what can hurt, as flat danger colours, for the collision scan.
function kfDrawScene(c, kf, tick, opt = {}) {
    const hit = !!opt.hit, sprites = opt.sprites || kf.sprites || {};
    const md = kf.modeData || {};
    const boxW = opt.boxW || (activeAttack ? activeAttack.boxW : arena.w) || 180;
    const boxH = opt.boxH || (activeAttack ? activeAttack.boxH : arena.h) || 150;
    // Blue soul platforms (solid floors; drawn here, blocked in moveSoul)
    if (!hit) {
        for (const p of ((md.blue && md.blue.platforms) || [])) {
            c.save();
            c.fillStyle = '#3a4a8a';
            c.fillRect(p.x, p.y, p.w, p.h);
            c.strokeStyle = '#9fb4ff';
            c.lineWidth = 1.5;
            c.strokeRect(p.x + 0.75, p.y + 0.75, p.w - 1.5, p.h - 1.5);
            c.restore();
        }
    }
    for (const o of kf.objects) {
        if (hit && (!o.harm || o.color === 'warn')) continue;
        for (let i = 0; i < o.rep; i++) {
            if (kf._broken && kf._broken.has(o.id + ':' + i)) continue;
            const lt = tick - i * o.repDt;
            let st = kfSample(o, lt);
            // Purple soul: objects bound to a web line follow that line's y
            if (st && o.track >= 0 && opt.purple) {
                const n = Math.max(1, opt.webLines || 3);
                const lo = soul.radius + 4, hi = boxH - soul.radius - 4;
                const ly = n === 1 ? (lo + hi) / 2 : lo + (hi - lo) * Math.min(o.track, n - 1) / (n - 1);
                st = { ...st, y: ly };
            }
            if (!st || (hit && st.a < 0.5)) continue;
            c.save();
            c.translate(st.x, st.y);
            c.rotate(st.rot * Math.PI / 180);
            const k = hit ? o.hs : 1;
            c.scale(st.sx * k, st.sy * k);
            c.globalAlpha = hit ? 1 : st.a;
            const col = KF_COLORS[o.color];
            c.fillStyle = col;
            if (o.shape === 'sprite') {
                const asset = sprites[o.sprite];
                if (asset && asset.frames.length) {
                    const idx = asset.frames.length > 1 ? Math.floor(Math.max(0, lt) * o.fps / 60) % asset.frames.length : 0;
                    const fr = asset.frames[idx].canvas;
                    c.imageSmoothingEnabled = false;   // keep the art at its original, crisp pixels
                    c.drawImage(hit ? kfSilhouette(kf, o.sprite, idx, fr, col) : fr, -fr.width / 2, -fr.height / 2);
                } else {
                    c.fillRect(-o.w / 2, -o.h / 2, o.w, o.h);   // sprite missing: plain box stands in
                    if (opt.editor) { c.strokeStyle = '#ff00ff'; c.lineWidth = 1; c.strokeRect(-o.w / 2, -o.h / 2, o.w, o.h); }
                }
            } else if (o.shape === 'rect') {
                c.fillRect(-o.w / 2, -o.h / 2, o.w, o.h);
            } else {
                c.beginPath();
                c.arc(0, 0, o.r, 0, Math.PI * 2);
                c.fill();
            }
            c.restore();
        }
    }
    // Green soul chart: notes travel toward the middle of the box, from the side the shield must face
    // (their hit is judged by shield direction in updateEnemyTurn, so they are not drawn into the hit canvas)
    const notes = (md.green && md.green.notes) || [];
    if (!hit && notes.length) {
        const speed = (md.green && md.green.speed) || 45;
        const cx = boxW / 2, cy = boxH / 2, D = Math.hypot(boxW, boxH) / 2 + 24;
        for (const n of notes) {
            const u = 0.5 + (tick - n.t) / speed;
            if (u < 0 || u > 1) continue;
            const v = SHIELD_DIRS[n.dir] || SHIELD_DIRS.up;
            const x = cx + v[0] * (2 * u - 1) * D;
            const y = cy + v[1] * (2 * u - 1) * D;
            c.save();
            c.beginPath();
            c.arc(x, y, 5, 0, Math.PI * 2);
            c.fillStyle = '#ffffff';
            if (hit) c.fill();
            else { c.fill(); c.strokeStyle = '#3a7bd5'; c.lineWidth = 2; c.stroke(); }
            c.restore();
        }
    }
}

function kfWarnActive(kf, tick) {
    for (const o of kf.objects) {
        if (o.color !== 'warn') continue;
        for (let i = 0; i < o.rep; i++) {
            const st = kfSample(o, tick - i * o.repDt);
            if (st && st.a > 0.05) return true;
        }
    }
    return false;
}

function kfSpritesOf(metaOrKf) {
    let kf = null;
    try {
        kf = metaOrKf && metaOrKf.objects ? metaOrKf : kfNormalize(metaOrKf.kfData || JSON.parse(String(metaOrKf.kf || '{}')));
    } catch (_) { return []; }
    return [...new Set(kf.objects.filter(o => o.shape === 'sprite' && o.sprite).map(o => o.sprite))];
}

async function kfLoadSprites(kf) {
    kf.sprites = {};
    for (const file of kfSpritesOf(kf)) {
        const asset = await loadAnimatedAsset(file);
        if (asset) kf.sprites[file] = asset;
    }
    return kf;
}

// meta.kfData (live editor copy) or meta.kf (JSON text from encounter.ini) -> ready-to-play attack
async function kfLoadFromMeta(meta) {
    try {
        const raw = meta.kfData || JSON.parse(String(meta.kf || ''));
        const kf = await kfLoadSprites(kfNormalize(raw));
        return { kf, error: '' };
    } catch (e) {
        return { kf: null, error: `keyframe data is broken (${e.message})` };
    }
}

// Screen rectangle the attack frame covers: the whole screen in advanced mode, else the box
function attackArea() {
    return activeAttack && activeAttack.advanced ? { x: 0, y: 0, w: V_WIDTH, h: V_HEIGHT } : arena;
}

function checkAttackPixels(frameCanvas) {
    hitCtx.setTransform(1, 0, 0, 1, 0, 0);
    hitCtx.imageSmoothingEnabled = false;
    hitCtx.clearRect(0, 0, hitCanvas.width, hitCanvas.height);
    hitCtx.drawImage(frameCanvas, 0, 0, hitCanvas.width, hitCanvas.height);
    return scanHitCanvas();
}

// Bullet colour tests (hitCanvas holds flat colours)
const isBlueBullet  = (r, g, b) => r < 60 && g < 100 && b > 200;   // #0000ff: dark blue, hurts; only yellow shots / orange dash destroy it
const isGreenBullet = (r, g, b) => r < 80 && g > 200 && b < 80;    // #00ff00: heals once, then is eaten

// Looks for danger colours around the soul in whatever is currently on hitCanvas.
// Pure scan: returns { hit, graze, parry, heal, smash }; updateEnemyTurn applies the side effects (applyScanEffects).
function scanHitCanvas() {
    const area = attackArea();
    const relX = Math.round(soul.x - area.x);
    const relY = Math.round(soul.y - area.y);
    const grazeRadius = 22;

    // Yellow soul: bullets the shots already destroyed stay gone for a moment, and new shots hit now
    applySoulErasures();
    shotsVsHitCanvas(area);

    const x0 = Math.max(0, relX - grazeRadius);
    const y0 = Math.max(0, relY - grazeRadius);
    const w = Math.min(hitCanvas.width - x0, grazeRadius * 2);
    const h = Math.min(hitCanvas.height - y0, grazeRadius * 2);
    if (w <= 0 || h <= 0) return { hit: false, graze: false, parry: false, heal: null, smash: [] };

    const data = hitCtx.getImageData(x0, y0, w, h).data;
    const dashing = sm.mode === 'orange' && sm.dashing;
    // Green never moves (arrows only turn the shield); a dash counts as moving
    const isMoving = sm.mode === 'green' ? false : Boolean(dashing ||
        keys['arrowleft'] || keys['arrowright'] || keys['arrowup'] || keys['arrowdown'] ||
        keys['a'] || keys['d'] || keys['w'] || keys['s']
    );
    const reach = dashing ? SOUL_DASH_REACH : soul.radius;
    const shield = sm.mode === 'green' ? SHIELD_DIRS[sm.shield] : null;

    let hit = false, graze = false, parry = false, heal = null;
    const smash = [];

    for (let py = 0; py < h; py++) {
        for (let px = 0; px < w; px++) {
            const i = (py * w + px) * 4;
            const r = data[i], g = data[i + 1], b = data[i + 2], a = data[i + 3];
            if (a < 128) continue;

            // White (normal), Cyan (hurt if moving), Orange (hurt if still), Blue (normal, only destroyed by
            // yellow shots / orange dash), Green (heals)
            const isWhite  = r > 230 && g > 230 && b > 230;
            const isCyan   = r < 80  && g > 200 && b > 220;
            const isOrange = r > 220 && g > 100 && g < 190 && b < 80;
            const isBlue   = isBlueBullet(r, g, b);
            const isGreen  = isGreenBullet(r, g, b);
            if (!isWhite && !isCyan && !isOrange && !isBlue && !isGreen) continue;

            const rx = (x0 + px) - relX, ry = (y0 + py) - relY;
            const dist = Math.hypot(rx, ry);
            if (isGreen) {
                if (!heal && dist <= soul.radius) heal = { x: x0 + px, y: y0 + py };
                continue;
            }
            if (shield) {
                // anything inside the shield's rectangle is blocked (and counts as a graze)
                const along = rx * shield[0] + ry * shield[1];
                const lat = Math.abs(-rx * shield[1] + ry * shield[0]);
                if (along >= -1 && along <= SOUL_SHIELD_REACH && lat <= SOUL_SHIELD_HALF) {
                    sm.flash = 6;
                    graze = true;
                    continue;
                }
            }
            if (dist <= reach) {
                if (isBlue) {
                    if (dashing) {
                        // orange dash smashes blue
                        const sx = x0 + px, sy = y0 + py;
                        if (smash.length < 4 && !smash.some(q => Math.hypot(q.x - sx, q.y - sy) < 8)) smash.push({ x: sx, y: sy });
                    } else hit = true;
                } else if (isWhite || (isCyan && isMoving) || (isOrange && !isMoving)) {
                    if (dashing) parry = true;     // orange dash parries everything that is not blue
                    else hit = true;
                }
            } else if (dist <= grazeRadius) {
                graze = true;
            }
        }
    }
    if (dashing) graze = false;
    return { hit, graze, parry, heal, smash };
}

// Side effects of a scan (kept out of scanHitCanvas so look-ahead scans, e.g. the autoplayer, stay pure)
function applyScanEffects(res) {
    const area = attackArea();
    res.smash.forEach(q => shatterBlueObject(q, area));
    if (res.smash.length) applySoulErasures();
    if (res.parry) {
        if (sm.parryCd <= 0) {
            addTP(sm.dashCharged ? SOUL_PARRY_TP * 2 : SOUL_PARRY_TP);
            playSfx('graze');
            spawnPerfectStars(soul.x + 6, soul.y);
            sm.parryCd = 10;
        }
        soulInvuln = Math.max(soulInvuln, SOUL_PARRY_INVULN);
    }
    if (res.heal) consumeGreenBullet(res.heal);
}

// Heals a random conscious party member and erases the whole touched green cluster (flood fill on hitCanvas).
// The erasure follows the cluster while it lives, so a moving green bullet cannot heal twice.
function consumeGreenBullet(pt) {
    const W = hitCanvas.width, H = hitCanvas.height;
    if (pt.x < 0 || pt.y < 0 || pt.x >= W || pt.y >= H) return;
    const img = hitCtx.getImageData(0, 0, W, H).data;
    const seen = new Uint8Array(W * H);
    const isG = (x, y) => { const i = (y * W + x) * 4; return img[i + 3] >= 128 && isGreenBullet(img[i], img[i + 1], img[i + 2]); };
    const stack = [pt.x, pt.y];
    seen[pt.y * W + pt.x] = 1;
    let minX = pt.x, maxX = pt.x, minY = pt.y, maxY = pt.y, n = 0;
    while (stack.length && n < 8000) {
        const y = stack.pop(), x = stack.pop();
        n++;
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
        for (let k = 0; k < 4; k++) {
            const nx = x + (k === 0) - (k === 1), ny = y + (k === 2) - (k === 3);
            if (nx < 0 || ny < 0 || nx >= W || ny >= H || seen[ny * W + nx]) continue;
            seen[ny * W + nx] = 1;
            if (isG(nx, ny)) stack.push(nx, ny);
        }
    }
    addSoulErasure((minX + maxX) / 2, (minY + maxY) / 2, Math.min(60, Math.hypot(maxX - minX, maxY - minY) / 2 + 4), 60, 'green', true);
    applySoulErasures();
    const alive = consciousParty();
    if (alive.length) healMember(alive[Math.floor(Math.random() * alive.length)], GREEN_BULLET_HEAL);
    playSfx('heal');
}

// Flood-fills the entire connected blue object, permanently removes it, and splits it into flying pieces.
function shatterBlueObject(pt, area) {
    const W = hitCanvas.width, H = hitCanvas.height;
    const ix = Math.max(0, Math.min(W - 1, Math.round(pt.x)));
    const iy = Math.max(0, Math.min(H - 1, Math.round(pt.y)));
    const img = hitCtx.getImageData(0, 0, W, H).data;
    const isB = (x, y) => { const i = (y * W + x) * 4; return img[i + 3] >= 128 && isBlueBullet(img[i], img[i + 1], img[i + 2]); };

    // Find nearest blue pixel within a small search radius
    let sx = -1, sy = -1;
    for (let r = 0; r <= 14 && sx < 0; r++) {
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

    while (stack.length && n < 30000) {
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

    const bw = maxX - minX + 1, bh = maxY - minY + 1;
    const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;

    // Snapshot the blue object's actual pixels so we can slice it into real fragments
    const snap = document.createElement('canvas');
    snap.width = bw; snap.height = bh;
    const sctx = snap.getContext('2d');
    const sImg = sctx.createImageData(bw, bh);
    const sd = sImg.data;
    for (let y = 0; y < bh; y++) {
        for (let x = 0; x < bw; x++) {
            const gx = minX + x, gy = minY + y;
            if (!seen[gy * W + gx]) continue;
            const si = (gy * W + gx) * 4, di = (y * bw + x) * 4;
            sd[di] = img[si]; sd[di + 1] = img[si + 1]; sd[di + 2] = img[si + 2]; sd[di + 3] = img[si + 3];
        }
    }
    sctx.putImageData(sImg, 0, 0);

    // Slice the object into a grid of pieces that burst outward and tumble
    const cols = Math.max(2, Math.min(4, Math.round(bw / 10)));
    const rows = Math.max(2, Math.min(5, Math.round(bh / 14)));
    const pw = Math.max(3, Math.ceil(bw / cols)), ph = Math.max(3, Math.ceil(bh / rows));
    const ox = area ? area.x : arena.x, oy = area ? area.y : arena.y;

    for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
            const px = c * pw, py = r * ph;
            const cw = Math.min(pw, bw - px), ch = Math.min(ph, bh - py);
            if (cw <= 0 || ch <= 0) continue;

            const piece = document.createElement('canvas');
            piece.width = cw; piece.height = ch;
            piece.getContext('2d').drawImage(snap, px, py, cw, ch, 0, 0, cw, ch);

            const worldX = ox + minX + px + cw / 2;
            const worldY = oy + minY + py + ch / 2;
            const ang = Math.atan2(worldY - (oy + iy), worldX - (ox + ix)) + (Math.random() - 0.5) * 0.7;
            const spd = 1.6 + Math.random() * 2.8;

            sm.shatterShards.push({
                canvas: piece,
                x: worldX, y: worldY,
                vx: Math.cos(ang) * spd + 0.8,
                vy: Math.sin(ang) * spd - 1.2,
                rot: 0,
                vrot: (Math.random() - 0.5) * 0.35,
                life: 32 + Math.floor(Math.random() * 14),
                maxLife: 46
            });
        }
    }

    // If this is a keyframe attack, permanently remove the matching object instance from the scene
    if (activeAttack && activeAttack.kf) {
        const kf = activeAttack.kf;
        kf._broken = kf._broken || new Set();
        const tick = Math.floor(activeAttack.kfTick);
        for (const o of kf.objects) {
            if (!o.harm || o.color !== 'blue') continue;
            for (let i = 0; i < o.rep; i++) {
                const key = o.id + ':' + i;
                if (kf._broken.has(key)) continue;
                const st = kfSample(o, tick - i * o.repDt);
                if (!st || st.a < 0.5) continue;
                if (Math.hypot(st.x - cx, st.y - cy) <= Math.max(bw, bh) * 0.75 + 24) {
                    kf._broken.add(key);
                }
            }
        }
    }

    // Also keep hitCanvas erasure active so GIF attacks stay completely destroyed
    const rad = Math.hypot(bw, bh) / 2 + 6;
    addSoulErasure(cx, cy, rad, 90, 'blue', true);
    applySoulErasures();
    if (area) spawnPerfectStars(ox + ix, oy + iy);
    playSfx('enemy_hit');
}

function soulBounds() {
    const b = activeAttack && activeAttack.freeSoul ? attackArea() : arena;
    return {
        minX: b.x + soul.radius + 4, maxX: b.x + b.w - soul.radius - 4,
        minY: b.y + soul.radius + 4, maxY: b.y + b.h - soul.radius - 4
    };
}

// y of each purple web line, evenly spaced inside the soul's bounds
function purpleLineYs() {
    const { minY, maxY } = soulBounds();
    const n = Math.max(1, sm.webLines | 0);
    if (n === 1) return [(minY + maxY) / 2];
    return Array.from({ length: n }, (_, i) => minY + (maxY - minY) * i / (n - 1));
}

function moveSoul() {
    const { minX, maxX, minY, maxY } = soulBounds();
    const L = keys['arrowleft'] || keys['a'], R = keys['arrowright'] || keys['d'];
    const U = keys['arrowup'] || keys['w'],   D = keys['arrowdown'] || keys['s'];
    const ix = (R ? 1 : 0) - (L ? 1 : 0), iy = (D ? 1 : 0) - (U ? 1 : 0);
    const spd = (keys['x'] || keys['shift']) ? soul.speed / 2 : soul.speed;
    const clampX = () => { soul.x = Math.max(minX, Math.min(maxX, soul.x)); };
    const clampY = () => { soul.y = Math.max(minY, Math.min(maxY, soul.y)); };

    switch (sm.mode) {
        case 'green': {
            // the soul stays put; the newest arrow turns the shield (8-way with green8Way)
            const dir = shieldDirForVec(ix, iy, sm.green8Way);
            if (dir) sm.shield = dir;
            return;
        }
        case 'blue': {
            const g = GRAVITY_DIRS[sm.gravity];
            const vertical = g[0] === 0;
            // walk along the floor, jump by pushing against gravity
            if (vertical) { soul.x += ix * spd; clampX(); } else { soul.y += iy * spd; clampY(); }
            const against = ix * g[0] + iy * g[1] < 0;

            if (sm.ground && against) { sm.fv = -SOUL_JUMP; sm.ground = false; }
            else if (!against && sm.fv < -0.5) sm.fv = -0.5;        // let go early = short hop

            // Undertale's 5-tier gravity curve (scaled for 60 FPS)
            let grav = 0;
            if (sm.fv <= -2.0) grav = 0.05;
            else if (sm.fv <= -0.5) grav = 0.125;
            else if (sm.fv <= 0.25) grav = 0.05;
            else if (sm.fv < SOUL_FALL_MAX) grav = 0.15;

            sm.fv = Math.min(SOUL_FALL_MAX, sm.fv + grav);
            const beforeX = soul.x, beforeY = soul.y;
            const wantX = beforeX + g[0] * sm.fv, wantY = beforeY + g[1] * sm.fv;
            soul.x = wantX; soul.y = wantY;
            clampX(); clampY();
            const hitFloor = (g[1] === 1 && soul.y < wantY) || (g[1] === -1 && soul.y > wantY) ||
                             (g[0] === 1 && soul.x < wantX) || (g[0] === -1 && soul.x > wantX);
            const hitCeil  = (g[1] === 1 && soul.y > wantY) || (g[1] === -1 && soul.y < wantY) ||
                             (g[0] === 1 && soul.x > wantX) || (g[0] === -1 && soul.x < wantX);
            if (hitFloor) { sm.fv = 0; sm.ground = true; }
            else { sm.ground = false; if (hitCeil && sm.fv < 0) sm.fv = 0; }

            // Blue editor platforms: land on top (gravity down) or on the underside (gravity up)
            const plats = (activeAttack && activeAttack.kf && activeAttack.kf.modeData && activeAttack.kf.modeData.blue && activeAttack.kf.modeData.blue.platforms) || [];
            if (vertical && plats.length && sm.fv >= 0) {
                const R = soul.radius;
                for (const p of plats) {
                    const px0 = arena.x + p.x, px1 = px0 + p.w;
                    if (soul.x + R <= px0 || soul.x - R >= px1) continue;
                    const py0 = arena.y + p.y, py1 = py0 + p.h;
                    if (g[1] === 1) {
                        const top = py0 - R;
                        if (beforeY <= top + 0.01 && wantY >= top) { soul.y = top; sm.fv = 0; sm.ground = true; break; }
                    } else if (g[1] === -1) {
                        const under = py1 + R;
                        if (beforeY >= under - 0.01 && wantY <= under) { soul.y = under; sm.fv = 0; sm.ground = true; break; }
                    }
                }
            }
            return;
        }
        case 'orange': {
            // Deltarune Ch.5 orange: dead center X-axis, Up/Down dodge only;
            // Hold Z/Enter to charge, release to dash and accelerate attack scroll speed
            sm.face = [1, 0];
            if (sm.dashCd > 0) sm.dashCd--;
            if (iy) { soul.y += iy * spd; clampY(); }

            const zNow = !!(keys['z'] || keys['enter']);
            if (zNow && sm.dashCd <= 0 && sm.dashTimer <= 0) {
                sm.orangeCharge = Math.min(sm.orangeCharge + 1, SOUL_ORANGE_CHARGE_FRAMES + 30);
            } else if (!zNow && sm.orangeCharge > 0) {
                const charged = sm.orangeCharge >= SOUL_ORANGE_CHARGE_FRAMES;
                sm.dashCharged = charged;
                sm.dashTimer = charged ? Math.round(SOUL_DASH_FRAMES * 1.6) : SOUL_DASH_FRAMES;
                sm.dashCd = SOUL_DASH_CD;
                sm.parryCd = 0;
                sm.orangeCharge = 0;
            }

            sm.dashing = sm.dashTimer > 0;
            if (sm.dashing) sm.dashTimer--;
            else sm.dashCharged = false;
            return;
        }
        case 'purple': {
            // locked to horizontal web lines: Left/Right slide, tapping Up/Down hops one line
            const ys = purpleLineYs();
            if (sm.line < 0 || sm.line >= ys.length) {
                sm.line = 0;
                ys.forEach((y, k) => { if (Math.abs(y - soul.y) < Math.abs(ys[sm.line] - soul.y)) sm.line = k; });
            }
            const up = !!U, down = !!D;
            if (up && !sm.upPrev && sm.line > 0) sm.line--;
            if (down && !sm.downPrev && sm.line < ys.length - 1) sm.line++;
            sm.upPrev = up; sm.downPrev = down;
            sm.pvx += (ix * spd - sm.pvx) * 0.3;
            if (Math.abs(sm.pvx) < 0.02) sm.pvx = 0;
            soul.x += sm.pvx; clampX();
            const dy = ys[sm.line] - soul.y;
            soul.y = Math.abs(dy) < 0.5 ? ys[sm.line] : soul.y + dy * 0.35;
            return;
        }
        default: // red, yellow
            if (ix) { soul.x += ix * spd; clampX(); }
            if (iy) { soul.y += iy * spd; clampY(); }
    }
}

// ----- yellow soul: shots (face right; tap = normal shot, hold >= SOUL_CHARGE_FRAMES = Big Shot) -----
function updateSoulShots() {
    if (sm.mode !== 'yellow') { sm.shots.length = 0; sm.charge = 0; return; }
    const area = activeAttack && activeAttack.freeSoul ? attackArea() : arena;
    if (sm.cd > 0) sm.cd--;
    if (keys['z'] || keys['enter']) {
        sm.charge = Math.min(sm.charge + 1, SOUL_CHARGE_FRAMES + 30);
    } else if (sm.charge > 0) {
        if (sm.charge >= SOUL_CHARGE_FRAMES) {
            sm.shots.push({ x: soul.x + 10, y: soul.y, vx: SOUL_SHOT_SPEED, big: true, age: 0 });
            sm.cd = SOUL_SHOT_COOLDOWN;
        } else if (sm.cd <= 0 && sm.shots.length < SOUL_MAX_SHOTS) {
            sm.shots.push({ x: soul.x + 8, y: soul.y, vx: SOUL_SHOT_SPEED, big: false, age: 0 });
            sm.cd = SOUL_SHOT_COOLDOWN;
        }
        sm.charge = 0;
    }
    for (let i = sm.shots.length - 1; i >= 0; i--) {
        const s = sm.shots[i];
        s.x += s.vx;
        s.age++;
        if (s.x > area.x + area.w + 12) sm.shots.splice(i, 1);
    }
}

// Everything that hurts, except green (which heals)
function isHurtColor(r, g, b) {
    return (r > 230 && g > 230 && b > 230) || (r < 80 && g > 200 && b > 220) || (r > 220 && g > 100 && g < 190 && b < 80) || isBlueBullet(r, g, b);
}

// kind: 'blue' (shots / dash) or 'green' (eaten heal bullet) - an erasure only removes pixels of its own colour.
// track: the circle re-centres on the matching pixels every frame (used for moving green bullets).
function addSoulErasure(relX, relY, r = SOUL_ERASE_R, life = SOUL_ERASE_LIFE, kind = 'blue', track = false) {
    sm.erasures.push({ x: relX, y: relY, r, life, kind, track });
    if (sm.erasures.length > 48) sm.erasures.shift();
}

function applySoulErasures() {
    if (!sm.erasures.length) return;
    const W = hitCanvas.width, H = hitCanvas.height;
    const match = (kind, r, g, b) => kind === 'green' ? isGreenBullet(r, g, b) : isBlueBullet(r, g, b);

    // tracked circles follow moving shattered/eaten objects so they never reappear mid-flight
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
    });

    let ux0 = W, uy0 = H, ux1 = 0, uy1 = 0;
    sm.erasures.forEach(e => {
        ux0 = Math.min(ux0, Math.floor(e.x - e.r)); uy0 = Math.min(uy0, Math.floor(e.y - e.r));
        ux1 = Math.max(ux1, Math.ceil(e.x + e.r));  uy1 = Math.max(uy1, Math.ceil(e.y + e.r));
    });
    ux0 = Math.max(0, ux0); uy0 = Math.max(0, uy0); ux1 = Math.min(W, ux1); uy1 = Math.min(H, uy1);
    const uw = ux1 - ux0, uh = uy1 - uy0;
    if (uw <= 0 || uh <= 0) return;
    const img = hitCtx.getImageData(ux0, uy0, uw, uh), d = img.data;
    sm.erasures.forEach(e => {
        const ex0 = Math.max(ux0, Math.floor(e.x - e.r)), ex1 = Math.min(ux1, Math.ceil(e.x + e.r));
        const ey0 = Math.max(uy0, Math.floor(e.y - e.r)), ey1 = Math.min(uy1, Math.ceil(e.y + e.r));
        for (let y = ey0; y < ey1; y++) for (let x = ex0; x < ex1; x++) {
            if (Math.hypot(x + 0.5 - e.x, y + 0.5 - e.y) > e.r) continue;
            const i = ((y - uy0) * uw + (x - ux0)) * 4;
            if (d[i + 3] && match(e.kind, d[i], d[i + 1], d[i + 2])) d[i + 3] = 0;
        }
    });
    hitCtx.putImageData(img, ux0, uy0);
}

// A shot that touches a BLUE pixel wipes a circle of blue pixels. Normal shots are used up by it;
// Big Shots (bigger circle) pierce and keep going.
// (Full-screen "advanced" attacks are not erased because the screen has no plain backdrop to show it on.)
function shotsVsHitCanvas(area) {
    if (!sm.shots.length || (activeAttack && activeAttack.advanced)) return;
    for (let i = sm.shots.length - 1; i >= 0; i--) {
        const s = sm.shots[i];
        const rx = Math.round(s.x - area.x), ry = Math.round(s.y - area.y);
        const hw = s.big ? 10 : 6, hh = s.big ? 10 : 3;
        const x0 = Math.max(0, rx - hw), y0 = Math.max(0, ry - hh);
        const w = Math.min(hitCanvas.width - x0, hw * 2 + 1), h = Math.min(hitCanvas.height - y0, hh * 2 + 1);
        if (w <= 0 || h <= 0) continue;
        const d = hitCtx.getImageData(x0, y0, w, h).data;
        let found = false;
        for (let p = 0; p < d.length; p += 4) {
            if (d[p + 3] >= 128 && isBlueBullet(d[p], d[p + 1], d[p + 2])) { found = true; break; }
        }
        if (!found) continue;
        shatterBlueObject({ x: rx + (s.big ? 6 : 4), y: ry }, area);
        sm.hitFx.push({ x: s.x + (s.big ? 6 : 4), y: s.y, kind: s.big ? 'hit2' : 'hit0', t: 0 });
        if (sm.hitFx.length > 24) sm.hitFx.shift();
        if (!s.big) sm.shots.splice(i, 1);
    }
}

// Fallback built-in bullets are white, so shots only pop ones flagged blue
function shotsVsBullets() {
    for (let i = sm.shots.length - 1; i >= 0; i--) {
        const s = sm.shots[i];
        const j = bullets.findIndex(b => b.blue && Math.hypot(b.x - (s.x + 4), b.y - s.y) < b.size + (s.big ? 10 : 5));
        if (j < 0) continue;
        spawnPerfectStars(bullets[j].x, bullets[j].y);
        sm.hitFx.push({ x: s.x + (s.big ? 6 : 4), y: s.y, kind: s.big ? 'hit2' : 'hit0', t: 0 });
        if (sm.hitFx.length > 24) sm.hitFx.shift();
        bullets.splice(j, 1);
        if (!s.big) sm.shots.splice(i, 1);
    }
}

// Chest point of Kris' current sprite frame, where the soul comes out
function krisChestPoint() {
    const idx = Math.max(0, party.findIndex(m => m.id === 'kris'));
    const m = party[idx] || party[0];
    if (!m) return { x: 135, y: 54 };
    const pos = partyPos(m, idx);
    let cx = pos.x, cy = pos.y - 44;
    const cfg = SPRITE_CONFIGS[m.id];
    const frames = cfg && cfg.frames && m.anim && cfg.frames[m.anim.name];
    const f = frames && frames[m.anim.frame || 0];
    if (f) {
        const S = SPRITE_SCALE;
        cx = pos.x + (m.sx || 0) * S - f[4] * S + f[2] * S * 0.5;
        cy = pos.y - f[5] * S + f[3] * S * 0.42;
    }
    return { x: cx, y: cy };
}

// Sprite box of Kris on screen, for effects that play on top of Kris
function krisSpriteBox() {
    const idx = Math.max(0, party.findIndex(m => m.id === 'kris'));
    const m = party[idx] || party[0];
    if (!m) return null;
    const pos = partyPos(m, idx);
    const cfg = SPRITE_CONFIGS[m.id];
    const frames = cfg && cfg.frames && m.anim && cfg.frames[m.anim.name];
    const f = frames && frames[m.anim.frame || 0];
    if (!f) return { x: pos.x - 34, y: pos.y - 76, w: 68, h: 76 };
    const S = SPRITE_SCALE;
    return {
        x: pos.x + (m.sx || 0) * S - f[4] * S,
        y: pos.y - f[5] * S,
        w: f[2] * S,
        h: f[3] * S
    };
}

function startSoulPop() {
    soulPopTick = 0;
    soulPopKris = krisSpriteBox();
}

function updateSoulPop() {
    if (soulPopTick < 0) return;
    soulPopTick++;
    const lastStart = (SOUL_POP_COUNT - 1) * SOUL_POP_GAP;
    if (soulPopTick < lastStart) soulPopKris = krisSpriteBox();   // follow Kris while the pop plays
    if (soulPopTick >= lastStart + SOUL_POP_DURATION) { soulPopTick = -1; soulPopKris = null; }
}

// Three graze rings on Kris' chest, each one later than the last, each one growing from a small size
function drawSoulPop() {
    if (soulPopTick < 0 || !soulPopKris) return;
    const frames = SOUL_FX.grazeRed;
    if (!frames || !frames[0] || !frames[0].ok) return;
    const box = soulPopKris;
    const cx = box.x + box.w * 0.5, cy = box.y + box.h * 0.42;   // Kris' chest
    ctx.save();
    ctx.imageSmoothingEnabled = false;
    for (let i = 0; i < SOUL_POP_COUNT; i++) {
        const age = soulPopTick - i * SOUL_POP_GAP;
        if (age < 0 || age >= SOUL_POP_DURATION) continue;
        const p = age / (SOUL_POP_DURATION - 1);              // 0 -> 1 over one play
        const scale = 0.35 + 0.65 * p;                        // grows from small to full size
        const rec = frames[Math.min(frames.length - 1, Math.floor(p * frames.length))];
        if (!rec || !rec.ok) continue;
        const w = rec.img.naturalWidth * scale, h = rec.img.naturalHeight * scale;
        ctx.globalAlpha = 1 - 0.55 * p;                       // fades a little as it grows
        ctx.drawImage(rec.img, Math.round(cx - w / 2), Math.round(cy - h / 2), Math.round(w), Math.round(h));
    }
    ctx.restore();
}

function updateSoulIntro() {
    soulIntro--;
    const p = 1 - Math.max(0, soulIntro) / SOUL_INTRO_TICKS;
    const e = 1 - Math.pow(1 - p, 3);                 // fast start, soft landing
    soul.x = soulIntroFrom.x + (soulIntroTo.x - soulIntroFrom.x) * e;
    soul.y = soulIntroFrom.y + (soulIntroTo.y - soulIntroFrom.y) * e - Math.sin(Math.PI * e) * 10;   // small arc
    if (soulIntro <= 0) {
        soulIntro = 0;
        soul.x = soulIntroTo.x;
        soul.y = soulIntroTo.y;
    }
}

// End of the attack: the soul flies back to Kris while the box shrinks and spins out
function beginEnemyTurnExit() {
    if (soulExit > 0) return;
    const chest = krisChestPoint();
    soulExitFrom = { x: soul.x, y: soul.y };
    soulExitTo = { x: chest.x, y: chest.y };
    soulExit = SOUL_EXIT_TICKS;
}

function updateSoulExit() {
    soulExit--;
    const p = 1 - Math.max(0, soulExit) / SOUL_EXIT_TICKS;
    const e = 1 - Math.pow(1 - p, 3);                 // fast start, soft landing
    soul.x = soulExitFrom.x + (soulExitTo.x - soulExitFrom.x) * e;
    soul.y = soulExitFrom.y + (soulExitTo.y - soulExitFrom.y) * e - Math.sin(Math.PI * e) * 10;   // small arc
    if (soulExit <= 0) {
        soulExit = 0;
        soul.x = soulExitTo.x;
        soul.y = soulExitTo.y;
        endEnemyTurn();
    }
}

// Orange dash aftereffect: ghosts of the soul's past positions, drifting backwards at the speed of the walls
function updateDashGhosts(dashMult) {
    if (sm.mode !== 'orange') { if (sm.dashGhosts.length) sm.dashGhosts.length = 0; return; }
    for (let i = sm.dashGhosts.length - 1; i >= 0; i--) {
        const g = sm.dashGhosts[i];
        g.x -= SOUL_DASH_WALL_SPEED * dashMult;      // walls rush left during the dash, so past positions do too
        if (--g.life <= 0) sm.dashGhosts.splice(i, 1);
    }
    if (!sm.dashing) { sm.dashGhostTick = 0; return; }
    if (sm.dashGhostTick++ % SOUL_GHOST_EVERY !== 0) return;
    const n = sm.dashGhosts.length;
    sm.dashGhosts.push({
        x: soul.x - 6, y: soul.y,                     // just behind the soul, so the newest ghost does not peek out of it
        life: SOUL_GHOST_LIFE, max: SOUL_GHOST_LIFE,
        frame: sm.dashCharged ? (n % 2 ? 1 : 3) : (n % 2 ? 1 : 0)   // white silhouettes from the soul sheet (big ones when charged)
    });
    if (sm.dashGhosts.length > 16) sm.dashGhosts.shift();
}

function updateEnemyTurn() {
    if (soulIntro > 0) { updateSoulIntro(); return; }
    if (soulExit > 0) { updateSoulExit(); return; }
    const dashMult = (sm.mode === 'orange' && sm.dashing) ? (sm.dashCharged ? 3.5 : 2.5) : 1;
    enemyTurnTimer -= dashMult;

    moveSoul();
    updateDashGhosts(dashMult);
    updateSoulShots();
    if (sm.flash > 0) { sm.flash--; sm.blockT++; } else sm.blockT = 0;
    if (sm.parryCd > 0) sm.parryCd--;
    for (let i = sm.shatterShards.length - 1; i >= 0; i--) {
        const sh = sm.shatterShards[i];
        sh.x += sh.vx;
        sh.y += sh.vy;
        sh.vy += 0.14;   // light gravity pull as debris falls
        sh.rot += sh.vrot;
        if (--sh.life <= 0) sm.shatterShards.splice(i, 1);
    }
    for (let i = sm.erasures.length - 1; i >= 0; i--) if (--sm.erasures[i].life <= 0) sm.erasures.splice(i, 1);

    if (soulInvuln > 0) soulInvuln--;
    let grazing = false;

    // Mode K: keyframe attack, drawn live and tested against the same scene
    if (activeAttack && activeAttack.kf) {
        const kf = activeAttack.kf;
        const tick = Math.floor(activeAttack.kfTick);
        activeAttack.kfTick += dashMult;
        if (activeAttack.warn) {
            const red = kfWarnActive(kf, tick);
            if (red && !activeAttack.redShowing) playSfx('warning');
            activeAttack.redShowing = red;
        }
        hitCtx.setTransform(1, 0, 0, 1, 0, 0);
        hitCtx.clearRect(0, 0, hitCanvas.width, hitCanvas.height);
        kfDrawScene(hitCtx, kf, tick, { hit: true, boxW: hitCanvas.width, boxH: hitCanvas.height, purple: activeAttack.soulMode === 'purple', webLines: activeAttack.webLines });
        const res = scanHitCanvas();
        applyScanEffects(res);
        // Green chart notes: face the shield toward the arrow to block, otherwise the note hurts
        if (sm.mode === 'green') {
            const chartNotes = (kf.modeData && kf.modeData.green && kf.modeData.green.notes) || [];
            for (const n of chartNotes) {
                if (Math.round(n.t) !== tick) continue;
                if (sm.shield === effectiveNoteDir(n.dir, sm.green8Way)) { sm.flash = 6; res.graze = true; }
                else res.hit = true;
            }
        }
        if (soulInvuln <= 0 && res.hit) {
            const attacker = activeEnemies()[0];
            damageParty(attacker ? attacker.target : null, activeAttack.damage);
            soulInvuln = 90;
            if (currentState === STATES.GAME_OVER) return;
        } else if (res.graze) {
            grazing = true;
        }
    // Mode A: GIF / Image pixel-based attack pattern
    } else if (activeAttack && activeAttack.asset && activeAttack.asset.frames.length > 0) {
        const frames = activeAttack.asset.frames;
        const curFrame = frames[activeAttack.frameIdx % frames.length];
        const frameDuration = activeAttack.fps ? (1000 / activeAttack.fps) : curFrame.delayMs;

        activeAttack.frameTimerMs += STEP_MS * dashMult;
        if (activeAttack.frameTimerMs >= frameDuration) {
            activeAttack.frameTimerMs -= frameDuration;
            activeAttack.frameIdx = (activeAttack.frameIdx + 1) % frames.length;
            updateAttackWarning();
        }

        const res = checkAttackPixels(curFrame.canvas);
        applyScanEffects(res);
        if (soulInvuln <= 0 && res.hit) {
            const attacker = activeEnemies()[0];
            damageParty(attacker ? attacker.target : null, activeAttack.damage);
            soulInvuln = 90;
            if (currentState === STATES.GAME_OVER) return;
        } else if (res.graze) {
            grazing = true;
        }
    } else {
        // Mode B: Fallback built-in aimed bullets (when no GIF attack is active)
        // (the timer can drop by fractions when grazing, so spawn on crossing a 50-frame band instead of on '% 50')
        const band = Math.floor(enemyTurnTimer / 50);
        const crossed = sm.band !== undefined && band < sm.band;
        sm.band = band;
        if (crossed && band >= 2) {
            activeEnemies().forEach(e => {
                const angle = Math.atan2(soul.y - (e.y + 20), soul.x - e.x);
                bullets.push({ x: e.x, y: e.y + 20, vx: Math.cos(angle) * 1.5, vy: Math.sin(angle) * 1.5, size: 6, target: e.target });
            });
        }

        shotsVsBullets();
        for (let i = bullets.length - 1; i >= 0; i--) {
            const b = bullets[i];
            b.x += b.vx * dashMult;
            b.y += b.vy * dashMult;

            if (b.x < -30 || b.x > V_WIDTH + 30 || b.y < -30 || b.y > V_HEIGHT + 30) {
                bullets.splice(i, 1);
                continue;
            }

            const dist = Math.hypot(soul.x - b.x, soul.y - b.y);
            if (soulInvuln > 0) continue;

            if (dist < soul.radius + b.size) {
                damageParty(b.target, 18);
                soulInvuln = 90;
                bullets.splice(i, 1);
                if (currentState === STATES.GAME_OVER) return;
            } else if (dist < 22) {
                grazing = true;
            }
        }
    }

    // Grazing shortens the turn - but not while invulnerable or in the last 10 frames
    if (soulInvuln > 0 || enemyTurnTimer <= 10) grazing = false;
    if (grazing) {
        if (!soulGrazing) { playSfx('graze'); enemyTurnTimer -= 1; }
        else enemyTurnTimer -= 0.5;
        addTP(0.125);
        sm.grazeT = 24;                                   // brightest graze frame while grazing
    } else if (sm.grazeT > 0) {
        sm.grazeT--;                                      // fade out after the graze ends
    }
    soulGrazing = grazing;

    if (enemyTurnTimer <= 0) beginEnemyTurnExit();
}

function damageParty(preferred, baseDamage = 18) {
    let victim = preferred && !preferred.downed ? preferred : null;
    if (!victim) {
        const c = consciousParty();
        if (c.length === 0) return;
        victim = c[Math.floor(Math.random() * c.length)];
    }

    const reduced = Math.max(1, baseDamage - (victim.def || 0));
    const dmg = victim.defending ? Math.max(1, Math.ceil(reduced * 0.6)) : reduced;
    victim.hp -= dmg;
    if (SPRITE_CONFIGS[victim.id] && !victim.defending) playOneShot(victim, 'hurt');

    if (victim.hp <= 0) {
        // Dropping a full max-HP below zero (or an attack marked swoon = true) is a SWOON, not a plain DOWN
        const swooned = victim.hp <= -victim.maxHp || Boolean(activeAttack && activeAttack.swoon);
        victim.hp = -Math.ceil(victim.maxHp * 0.5);
        victim.downed = true;
        victim.defending = false;
        playSfx('down');
        popupMessageOnMember(victim, swooned ? 'swoon' : 'down');
    } else {
        playSfx('hurt');
        popupOnMember(victim, dmg, POPUP_COLORS.damage, { digits: true });
    }
    if (consciousParty().length === 0) {
        stopMusic();
        playSfx('gameover');
        spawnSoulShatter(soul.x, soul.y);
        currentState = STATES.GAME_OVER;
        bullets = [];
        flavorText = (loadedModConfig && loadedModConfig.gameOverText)
            || "* THE WORLD WAS COVERED IN DARKNESS. (Z to retry)";
    }
}

function endEnemyTurn() {
    party.forEach(m => { m.defending = false; });
    enemies.forEach(e => playEnemyAnim(e, 'idle'));
    bullets = [];
    activeAttack = null;
    totalTurn++;
    beginPartyTurn();
}

function beginPartyTurn() {
    const revived = [];
    party.forEach(m => {
        if (!m.downed) return;
        const regen = Math.ceil(m.maxHp * 0.13);
        m.hp += regen;
        popupOnMember(m, regen, POPUP_COLORS.heal, { digits: true });
        if (m.hp > 0) {
            m.hp = Math.ceil(m.maxHp * 0.17);
            m.downed = false;
            revived.push(m.name);
        }
    });

    currentState = STATES.ACTION_SELECT;
    currentPartyIndex = 0;
    while (currentPartyIndex < party.length && party[currentPartyIndex].downed) currentPartyIndex++;
    selectedAction = 0;
    menu = null;

    if (revived.length > 0) {
        flavorText = `* ${revived.join(' and ')} stood back up!`;
    } else {
        const pool = getCurrentFlavorPool();
        flavorText = pool[Math.floor(Math.random() * pool.length)];
    }
}

// --- Rude Buster wave ---
const WAVE_DELAY = 24;
const WAVE_KEY_TOLERANCE = 40;
const WAVE_MAX_LIFE = 180;
const WAVE_TRAIL_DECAY = 0.08;
const WAVE_BAND = { x0: 784, x1: 1457, y0: 346, y1: 409 };

function enemyCenter(e) {
    if (e.asset) {
        const S = e.scale || 2;
        return { x: e.x + (e.asset.w * S) / 2, y: e.y + (e.asset.h * S) / 2 };
    }
    return { x: e.x + 20, y: e.y + 20 };
}

function spawnRudeBusterWave(member, target, onHit) {
    const { x, y } = partyPos(member, party.indexOf(member));
    const x0 = x + 40, y0 = y - 40;
    const c = enemyCenter(target);
    const arcDir = (y0 >= c.y) ? -1 : 1;
    effects.push({
        delay: WAVE_DELAY,
        age: 0,
        t: 0,
        x0, y0,
        x: x0, y: y0,
        arcOffset: 55 * arcDir,
        angle: Math.atan2(c.y - y0, c.x - x0),
        speed: 0.025,
        trail: [],
        hit: false,
        target, onHit
    });
}

function updateEffects() {
    if (!waveFrames) getWaveSheet();

    for (let i = effects.length - 1; i >= 0; i--) {
        const e = effects[i];
        if (e.delay > 0) { e.delay--; continue; }

        for (let j = e.trail.length - 1; j >= 0; j--) {
            e.trail[j].alpha -= WAVE_TRAIL_DECAY;
            e.trail[j].scale = Math.max(0.05, e.trail[j].scale - 0.045);
            if (e.trail[j].alpha <= 0) e.trail.splice(j, 1);
        }

        if (e.hit) {
            if (e.trail.length === 0) effects.splice(i, 1);
            continue;
        }

        if (waveFrames) {
            e.trail.push({
                x: e.x,
                y: e.y,
                angle: e.angle,
                scale: 0.92,
                frameIdx: Math.floor(e.age / 4) % waveFrames.length,
                alpha: 0.65
            });
        }

        e.age++;

        if (e.target.spared || e.target.pendingDeath) {
            const next = activeEnemies()[0];
            if (!next) {
                if (e.trail.length === 0) effects.splice(i, 1);
                else e.hit = true;
                continue;
            }
            e.target = next;
        }

        const c = enemyCenter(e.target);
        const midX = (e.x0 + c.x) * 0.5;
        const midY = (e.y0 + c.y) * 0.5 + e.arcOffset;

        e.speed = Math.min(0.075, e.speed + 0.003);
        e.t = Math.min(1, e.t + e.speed);

        const inv = 1 - e.t;
        const nextX = inv * inv * e.x0 + 2 * inv * e.t * midX + e.t * e.t * c.x;
        const nextY = inv * inv * e.y0 + 2 * inv * e.t * midY + e.t * e.t * c.y;

        e.angle = Math.atan2(nextY - e.y, nextX - e.x);
        e.x = nextX;
        e.y = nextY;

        if (e.t >= 1 || e.age >= WAVE_MAX_LIFE) {
            e.hit = true;
            if (e.onHit) e.onHit(e.target);
            spawnPerfectStars(c.x, c.y);
        }
    }
}

let waveSheet = null, waveFrames = null;
function getWaveSheet() {
    const img = susieSheet.img;
    if (waveSheet || !img.complete || !img.naturalWidth) return waveSheet || null;
    const rX = img.naturalWidth / SPRITE_CONFIGS.susie.refW;
    const rY = img.naturalHeight / SPRITE_CONFIGS.susie.refH;
    try {
        const off = document.createElement('canvas');
        off.width = img.naturalWidth; off.height = img.naturalHeight;
        const octx = off.getContext('2d', { willReadFrequently: true });
        octx.drawImage(img, 0, 0);

        const bx = Math.round(WAVE_BAND.x0 * rX), by = Math.round(WAVE_BAND.y0 * rY);
        const bw = Math.round((WAVE_BAND.x1 - WAVE_BAND.x0) * rX);
        const bh = Math.round((WAVE_BAND.y1 - WAVE_BAND.y0) * rY);
        const band = octx.getImageData(bx, by, bw, bh);
        const d = band.data;
        for (let i = 0; i < d.length; i += 4) {
            if (d[i + 3] < 8 || Math.hypot(d[i] - 138, d[i + 1] - 90, d[i + 2] - 157) < WAVE_KEY_TOLERANCE) d[i + 3] = 0;
        }
        octx.putImageData(band, bx, by);

        const occ = new Array(bw).fill(false);
        for (let x = 0; x < bw; x++)
            for (let y = 0; y < bh; y++)
                if (d[(y * bw + x) * 4 + 3] > 0) { occ[x] = true; break; }

        const runs = [];
        let start = -1, gap = 0;
        for (let x = 0; x <= bw; x++) {
            if (x < bw && occ[x]) { if (start < 0) start = x; gap = 0; }
            else if (start >= 0 && (++gap >= 2 || x === bw)) {
                const end = x - gap;
                if (end - start + 1 >= 6) runs.push([start, end]);
                start = -1; gap = 0;
            }
        }

        if (runs.length !== 14) throw new Error(`found ${runs.length} wave frames, expected 14`);

        waveFrames = runs.map(([x0, x1]) => {
            let y0 = bh, y1 = -1;
            for (let x = x0; x <= x1; x++)
                for (let y = 0; y < bh; y++)
                    if (d[(y * bw + x) * 4 + 3] > 0) { if (y < y0) y0 = y; if (y > y1) y1 = y; }
            return { sx: bx + x0, sy: by + y0, sw: x1 - x0 + 1, sh: y1 - y0 + 1 };
        });
        waveSheet = off;
    } catch (err) {
        waveSheet = img;
        waveFrames = SUSIE_WAVE.map(f => ({
            sx: Math.round(f[0] * rX), sy: Math.round(f[1] * rY),
            sw: Math.round((f[2] - 3) * rX), sh: Math.round(f[3] * rY)
        }));
    }
    return waveSheet;
}

function drawEffects() {
    const sheet = getWaveSheet();
    if (!sheet || !waveFrames) return;
    ctx.imageSmoothingEnabled = false;
    const S = SPRITE_SCALE;

    effects.forEach(e => {
        if (e.delay > 0) return;

        e.trail.forEach(t => {
            const tf = waveFrames[t.frameIdx];
            const ts = S * t.scale;
            ctx.save();
            ctx.globalAlpha = Math.max(0, t.alpha);
            ctx.translate(Math.round(t.x), Math.round(t.y));
            ctx.rotate(t.angle);
            ctx.drawImage(
                sheet,
                tf.sx, tf.sy, tf.sw, tf.sh,
                Math.round(-tf.sw * ts / 2),
                Math.round(-tf.sh * ts / 2),
                Math.round(tf.sw * ts),
                Math.round(tf.sh * ts)
            );
            ctx.restore();
        });

        if (!e.hit) {
            const f = waveFrames[Math.floor(e.age / 4) % waveFrames.length];
            ctx.save();
            ctx.translate(Math.round(e.x), Math.round(e.y));
            ctx.rotate(e.angle);
            ctx.drawImage(
                sheet,
                f.sx, f.sy, f.sw, f.sh,
                Math.round(-f.sw * S / 2),
                Math.round(-f.sh * S / 2),
                f.sw * S,
                f.sh * S
            );
            ctx.restore();
        }
    });
}

// ============================================================================
// DAMAGE / HEAL / MISS / MERCY POPUPS
// ============================================================================
const POPUP_COLORS = { damage: '#ffffff', miss: '#ffffff', heal: '#00ff00', mercy: '#ffff00' };
const POPUP_LIFE = 75;    // frames on screen (60 per second)
const POPUP_FADE = 20;    // the last frames fade out while drifting upward
const POPUP_SPACING = 28; // vertical gap when several popups share one target
const POPUP_LIGHTEN = 0.5; // 0 = the character's exact color, 1 = white

// Mixes any CSS color (the INI can set party colors) toward white
const colorParser = document.createElement('canvas').getContext('2d');
function lightenColor(color, amount = POPUP_LIGHTEN) {
    colorParser.fillStyle = '#ffffff'; // stays if the color is invalid
    colorParser.fillStyle = color;
    const c = colorParser.fillStyle;   // normalized to "#rrggbb" or "rgba(r, g, b, a)"
    const rgb = c.startsWith('#')
        ? [1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16))
        : c.match(/[\d.]+/g).slice(0, 3).map(Number);
    return '#' + rgb.map(v => Math.round(v + (255 - v) * amount).toString(16).padStart(2, '0')).join('');
}

// ----------------------------------------------------------------------------
// BATTLE MESSAGE SPRITES (GAME/ASSETS/battlemessages.png)
// Used in preference to the font. If the sheet is missing (or can't be read, e.g. on file://)
// every popup falls back to the Determination-font text it had before.
// ----------------------------------------------------------------------------
const msgSheet = loadSheet(assets(['battlemessages.png']), [138, 90, 157]);

// [sx, sy, sw, sh] in the sheet's native pixels
const MSG_RECTS = {
    miss:     [8,   8,   83,  20],
    down:     [93,  8,   83,  20],
    max:      [178, 8,   83,  20],
    up:       [263, 8,   83,  20],
    mercy100: [8,   30,  83,  20],   // "+100%"
    recruit:  [93,  30,  83,  20],
    lost:     [178, 30,  83,  20],
    frozen:   [263, 30,  83,  20],
    swoon:    [8,   52,  83,  20],
    tired:    [93,  52,  83,  20],
    awake:    [178, 52,  83,  20],
    doki:     [263, 52,  83,  20],
    purified: [8,   74,  90,  20],
    oldman:   [8,   96,  140, 41],   // "RECRUITED BY OLDMAN"
    // Japanese variants (select with  messageLang = jp  under [BATTLE])
    friend:   [8,   221, 83,  20],
    jiisan:   [8,   243, 140, 41],
    fell:     [8,   305, 84,  20],
    doki_jp:  [8,   347, 84,  20]
};
const MSG_JP = { recruit: 'friend', oldman: 'jiisan', swoon: 'fell', doki: 'doki_jp' };
const MSG_ALIASES = { '100': 'mercy100', 'mercy': 'mercy100', 'recruited': 'recruit', 'recruitedbyoldman': 'oldman',
                      'down': 'down', 'downed': 'down', 'ko': 'down', 'fell': 'swoon' };

// Text used when the sprite sheet isn't available
const MSG_FALLBACK = {
    miss: ['miss', '#ffffff'],        down: ['down', '#ff3030'],     max: ['max', '#00ff00'],
    up: ['up', '#00ff00'],            mercy100: ['+100%', '#ffff00'], recruit: ['recruit', '#ffff00'],
    lost: ['lost', '#ff3030'],        frozen: ['frozen', '#40c8ff'], swoon: ['swoon', '#ff3030'],
    tired: ['tired', '#8888ff'],      awake: ['awake', '#ffffff'],   doki: ['doki', '#ff69b4'],
    purified: ['purified', '#ffffff'], oldman: ['recruited by oldman', '#00ff21']
};

// Number font: 20x20 cells, 22px apart, starting at x = 8
const NUM_X0 = 8, NUM_PITCH = 22, NUM_SIZE = 20, NUM_ADVANCE = 17;
const NUM_ROWS = { white: 401, yellow: 425, pink: 447 };
const NUM_CHARS = { white: '0123456789+-%', yellow: '0123456789+-%/F$', pink: '0123456789+-%/P$' };

// Normalizes "+100%", "Recruited By Oldman", "FROZEN"... to a key of MSG_RECTS (or null)
function resolveMsgKey(name) {
    let k = String(name || '').toLowerCase();
    if (k === '+100%') return 'mercy100';
    k = k.replace(/[^a-z0-9]/g, '');
    k = MSG_ALIASES[k] || k;
    if (loadedModConfig && String(loadedModConfig.messageLang || '').toLowerCase() === 'jp' && MSG_JP[k]) k = MSG_JP[k];
    return MSG_RECTS[k] ? k : null;
}

// True only once the purple background has been keyed out (a canvas, not the raw <img>)
function battleMessagesReady() {
    const img = msgSheet.img;
    return img.complete && img.naturalWidth > 0 && msgSheet.drawable !== img;
}

// The white digit row, multiplied by a color (heal = green, damage = the character's color)
const tintedDigitCache = new Map();
function tintedDigits(color) {
    let c = tintedDigitCache.get(color);
    if (c) return c;
    const src = msgSheet.drawable;
    c = document.createElement('canvas');
    c.width = NUM_PITCH * 16;
    c.height = NUM_SIZE;
    const g = c.getContext('2d');
    const strip = () => g.drawImage(src, NUM_X0, NUM_ROWS.white, c.width, NUM_SIZE, 0, 0, c.width, NUM_SIZE);
    strip();
    g.globalCompositeOperation = 'multiply';
    g.fillStyle = color;
    g.fillRect(0, 0, c.width, c.height);
    g.globalCompositeOperation = 'destination-in'; // restore the original transparency
    strip();
    tintedDigitCache.set(color, c);
    return c;
}

// Returns { w, h, draw(x, y) } for a popup's sprite version, or null to use font text
function popupGraphic(p) {
    if (!battleMessagesReady()) return null;
    const sheet = msgSheet.drawable;
    ctx.imageSmoothingEnabled = false;

    if (p.msg) {
        const r = MSG_RECTS[resolveMsgKey(p.msg)];
        if (!r) return null;
        return { w: r[2], h: r[3], draw: (x, y) => ctx.drawImage(sheet, r[0], r[1], r[2], r[3], Math.round(x), Math.round(y), r[2], r[3]) };
    }

    if (p.digits) {
        const rowName = p.digits === 'yellow' || p.digits === 'pink' ? p.digits : 'white';
        const chars = NUM_CHARS[rowName];
        const text = String(p.text);
        if (!text.length || [...text].some(ch => !chars.includes(ch))) return null; // e.g. "12.5%" -> font
        const tint = rowName === 'white' && p.color.toLowerCase() !== '#ffffff';
        const w = (text.length - 1) * NUM_ADVANCE + NUM_SIZE;
        return {
            w, h: NUM_SIZE,
            draw: (x, y) => {
                [...text].forEach((ch, i) => {
                    const idx = chars.indexOf(ch);
                    const dx = Math.round(x) + i * NUM_ADVANCE, dy = Math.round(y);
                    if (tint) ctx.drawImage(tintedDigits(p.color), idx * NUM_PITCH, 0, NUM_SIZE, NUM_SIZE, dx, dy, NUM_SIZE, NUM_SIZE);
                    else ctx.drawImage(sheet, NUM_X0 + idx * NUM_PITCH, NUM_ROWS[rowName], NUM_SIZE, NUM_SIZE, dx, dy, NUM_SIZE, NUM_SIZE);
                });
            }
        };
    }
    return null;
}

// owner groups popups so that new ones stack below the ones still showing.
// opts: { msg: 'tired' }  -> battle message sprite    { digits: true | 'yellow' | 'pink' } -> number sprites
function spawnPopup(owner, x, y, text, color, opts = {}) {
    const taken = new Set(popups.filter(p => p.owner === owner).map(p => p.slot));
    let slot = 0;
    while (taken.has(slot)) slot++;
    popups.push({
        owner, slot, x, y: y + slot * POPUP_SPACING, text: String(text), color, age: 0,
        msg: opts.msg || null, digits: opts.digits || null
    });
}

function popupOnEnemy(enemy, text, color, opts) {
    const c = enemyCenter(enemy);
    spawnPopup(enemy, c.x, c.y, text, color, opts);
}

function popupOnMember(member, text, color, opts) {
    const { x, y } = partyPos(member, party.indexOf(member));
    spawnPopup(member, x + 70, y - 24, text, color, opts);
}

// Flash a named battle message (miss, down, max, up, tired, frozen, recruit, lost, ...).
// Unknown names are ignored; without the sprite sheet the plain text version is shown.
function popupMessageOnEnemy(enemy, name) {
    const key = resolveMsgKey(name);
    if (!key || !enemy) return;
    const [text, color] = MSG_FALLBACK[key] || [key, '#ffffff'];
    popupOnEnemy(enemy, text, color, { msg: key });
}

function popupMessageOnMember(member, name) {
    const key = resolveMsgKey(name);
    if (!key || !member) return;
    const [text, color] = MSG_FALLBACK[key] || [key, '#ffffff'];
    popupOnMember(member, text, color, { msg: key });
}

function updatePopups() {
    popups.forEach(p => p.age++);
    popups = popups.filter(p => p.age < POPUP_LIFE);
}

function drawPopups() {
    ctx.save();
    ctx.font = DAMAGE_FONT;
    ctx.textAlign = 'center';
    popups.forEach(p => {
        const intro = Math.min(1, p.age / 10);             // squashes in from wide and flat
        const bounce = p.age < 24 ? Math.abs(Math.sin(p.age / 24 * Math.PI * 2)) * (24 - p.age) * 0.5 : 0;
        const out = Math.max(0, (p.age - (POPUP_LIFE - POPUP_FADE)) / POPUP_FADE);
        const gfx = popupGraphic(p);
        const half = (gfx ? gfx.w : ctx.measureText(p.text).width) / 2 + 4;
        const x = Math.max(half, Math.min(V_WIDTH - half, p.x));
        const y = Math.max(26, p.y - bounce - out * 18);

        ctx.save();
        ctx.translate(Math.round(x), Math.round(y));
        ctx.scale(2 - intro, 0.4 + 0.6 * intro);
        ctx.globalAlpha = 1 - out;
        if (gfx) {
            // the sprites carry their own black outline, so no drop shadow
            gfx.draw(-gfx.w / 2, -Math.round(gfx.h * 0.8));
        } else {
            ctx.fillStyle = '#000000'; // drop shadow keeps light numbers readable on any background
            ctx.fillText(p.text, 2, 2);
            ctx.fillStyle = p.color;
            ctx.fillText(p.text, 0, 0);
        }
        ctx.restore();
    });
    ctx.restore();
}

// --- Update loop ---
function updateSoulFx() {
    for (let i = sm.hitFx.length - 1; i >= 0; i--) {
        const fx = sm.hitFx[i];
        fx.t++;
        if (fx.t >= SOUL_FX[fx.kind].length * 3) sm.hitFx.splice(i, 1);
    }
    for (let i = sm.soulShatter.length - 1; i >= 0; i--) {
        const p = sm.soulShatter[i];
        p.x += p.vx; p.y += p.vy; p.vy += 0.18; p.rot += p.vrot;
        if (--p.life <= 0) sm.soulShatter.splice(i, 1);
    }
}

function update() {
    updateSoulFx();
    updateTPMeter();
    updateSoulPop();
    updateBackground();
    updateParticles();
    updateAnimations();
    updatePartyPanels();
    updateActivePanelGifs();
    updateEffects();
    updatePopups();
    if (muteNoticeFrames > 0) muteNoticeFrames--;
    // ...

    if (delayed) {
        if (--delayed.frames <= 0) {
            const fn = delayed.fn;
            delayed = null;
            fn();
        }
        return;
    }

    switch (currentState) {
        case STATES.EXECUTE_TURNS:  updateExecution();     break;
        case STATES.ATTACK_BAR:     updateAttackTracks();  break;
        case STATES.ENEMY_DIALOGUE: updateEnemyDialogue(); break;
        case STATES.ENEMY_TURN:     updateEnemyTurn();     break;
    }
}

// --- Rendering ---
function drawHeart(cx, cy, r, color) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(cx, cy + r);
    ctx.bezierCurveTo(cx - r * 1.6, cy - r * 0.2, cx - r * 0.9, cy - r * 1.3, cx, cy - r * 0.4);
    ctx.bezierCurveTo(cx + r * 0.9, cy - r * 1.3, cx + r * 1.6, cy - r * 0.2, cx, cy + r);
    ctx.fill();
}

// Splits text into lines no wider than maxW, using the current ctx.font
function wrapLines(text, maxW) {
    const lines = [];
    let line = '';
    text.split(' ').forEach(word => {
        const test = line ? line + ' ' + word : word;
        if (ctx.measureText(test).width > maxW && line) {
            lines.push(line);
            line = word;
        } else {
            line = test;
        }
    });
    lines.push(line);
    return lines;
}

function drawWrapped(text, x, y, maxW, lineH) {
    wrapLines(text, maxW).forEach((line, i) => ctx.fillText(line, x, y + i * lineH));
}

function enemyNameColor(e) {
    if (e.mercy >= 100) return '#ffff00';
    if (e.tired) return '#8888ff';
    return '#ffffff';
}

// --- TP meter (Deltarune Chapter 2+ style) -----------------------------------
// Sprites live in GAME/ASSETS/tp/: dark red empty bar, fill layers (white = TP coming in,
// red = TP going out, orange = filled, yellow-orange = MAX), black cutout, outline, TP logo and fill marker.
const TP_BAR_X = 35, TP_BAR_Y = 22, TP_BAR_W = 25, TP_BAR_H = 196;
const TP_IMG = {};
['bar', 'outline', 'cutout', 'fill_white', 'fill_orange', 'fill_red', 'fill_max', 'tplogo', 'marker'].forEach(key => {
    const img = new Image();
    img.onerror = () => console.warn('Could not load TP meter sprite:', `${ASSET_BASE}tp/${key}.png`);
    img.src = `${ASSET_BASE}tp/${key}.png`;
    TP_IMG[key] = img;
});
const tpImgOk = key => { const img = TP_IMG[key]; return !!(img && img.complete && img.naturalWidth > 0); };
const tpBuf = document.createElement('canvas');
tpBuf.width = TP_BAR_W; tpBuf.height = TP_BAR_H;
const tpBufCtx = tpBuf.getContext('2d');

// Same motion as Deltarune's obj_tensionbar (its 0..250 scale is 0..100% here):
// tpApparent jumps toward the real TP by 8% per tick; tpCurrent chases it by 0.8-2% per tick.
// While gaining, the part not filled in yet shows white; while spending, the part about to be lost shows red.
function updateTPMeter() {
    if (Math.abs(tpApparent - tensionPoints) < 8) tpApparent = tensionPoints;
    else tpApparent += tpApparent < tensionPoints ? 8 : -8;

    if (tpApparent !== tpCurrent) {
        tpChangeTimer++;
        if (tpChangeTimer > 15) {
            const diff = tpApparent - tpCurrent;
            const size = Math.abs(diff);
            let step = 0.8;                                  // 2 of 250
            if (size > 4)  step += 0.8;                      // > 10 of 250
            if (size > 10) step += 1.2;                      // > 25
            if (size > 20) step += 1.6;                      // > 50
            if (size > 40) step += 2;                        // > 100
            tpCurrent += Math.sign(diff) * Math.min(step, size);
            if (Math.abs(tpApparent - tpCurrent) < 1.2) tpCurrent = tpApparent;   // < 3 of 250
        }
    }

    // Cost preview: highlight the spell under the cursor in the MAGIC list
    let cost = 0;
    if (currentState === STATES.SUB_MENU && menu && menu.stage === 'MAGIC_LIST') {
        const opt = menuOptions()[menu.index];
        if (opt && opt.spell) cost = opt.spell.cost;
    }
    tpSelect = cost;
    if (tpSelect > 0) tpSelectTimer++;
}

function drawTPMeter() {
    if (!['bar', 'outline', 'cutout', 'fill_white', 'fill_orange', 'fill_red', 'fill_max', 'tplogo', 'marker'].every(tpImgOk)) {
        drawTPMeterFallback();
        return;
    }
    const b = tpBufCtx, W = TP_BAR_W, H = TP_BAR_H;
    const app = Math.max(0, Math.min(100, tpApparent));
    const cur = Math.max(0, Math.min(100, tpCurrent));
    const maxed = Math.floor(app) >= 100;
    const fillTop = v => Math.round(H - (v / 100) * H);         // bar-local y of the fill top

    b.clearRect(0, 0, W, H);
    b.globalCompositeOperation = 'source-over';
    b.imageSmoothingEnabled = false;
    b.drawImage(TP_IMG.bar, 0, 0);

    const fillSpan = (key, top) => {
        if (top >= H) return;
        b.save();
        b.beginPath(); b.rect(0, top, W, H - top); b.clip();
        b.drawImage(TP_IMG[key], 0, 0);
        b.restore();
    };

    if (cur > 0) {
        const orangeKey = maxed ? 'fill_max' : 'fill_orange';
        if (app < cur) {                       // spending: the part about to be lost turns red
            fillSpan('fill_red', fillTop(cur));
            fillSpan('fill_orange', fillTop(app));
        } else if (app > cur) {                // gaining: the part still filling in shows white
            fillSpan('fill_white', fillTop(app));
            fillSpan(orangeKey, fillTop(cur));
        } else {
            fillSpan(orangeKey, fillTop(cur));
        }
    }

    // Cost preview: pulsing white band over the top of the filled part; dark gray if TP does not cover the cost
    if (tpSelect > 0 && cur > 0) {
        const tH = fillTop(cur);
        let tH2 = tH + Math.round((tpSelect / 100) * H);
        let color = '#ffffff';
        let alpha = Math.abs(Math.sin(tpSelectTimer / 8) * 0.5) + 0.2;
        if (tH2 > H - 1) { tH2 = H - 1; color = '#404040'; alpha = 0.7; }
        b.save();
        b.globalAlpha = alpha;
        b.fillStyle = color;
        b.fillRect(3, tH2, W - 3, tH - tH2);
        b.restore();
    }

    // White marker line on top of the fill (hidden below 8% and at MAX)
    if (tpApparent > 8 && tpApparent < 100 && cur > 0) b.drawImage(TP_IMG.marker, 3, fillTop(cur));

    b.drawImage(TP_IMG.outline, 0, 0);
    b.globalCompositeOperation = 'destination-out';    // trim the fill to the slanted bar shape
    b.drawImage(TP_IMG.cutout, 0, 0);
    b.globalCompositeOperation = 'source-over';

    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(tpBuf, TP_BAR_X, TP_BAR_Y);

    // TP logo and percentage / MAX readout to the left of the bar
    ctx.drawImage(TP_IMG.tplogo, TP_BAR_X - 30, TP_BAR_Y + 30);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.font = `bold 24px ${FONT_FAMILY}`;
    if (maxed) {
        ctx.fillStyle = '#ffff00';
        ctx.fillText('M', TP_BAR_X - 28, TP_BAR_Y + 70);
        ctx.fillText('A', TP_BAR_X - 24, TP_BAR_Y + 90);
        ctx.fillText('X', TP_BAR_X - 20, TP_BAR_Y + 110);
    } else {
        ctx.fillStyle = '#ffffff';
        ctx.fillText(String(Math.max(0, Math.floor(tpApparent))), TP_BAR_X - 30, TP_BAR_Y + 70);
        ctx.fillText('%', TP_BAR_X - 25, TP_BAR_Y + 95);
    }
    ctx.textBaseline = 'alphabetic';
}

// Shown only if the TP sprites could not be loaded
function drawTPMeterFallback() {
    const x = 35, y = 30, width = 24, height = 150, skew = 12;
    ctx.fillStyle = '#660000';
    ctx.beginPath();
    ctx.moveTo(x + skew, y); ctx.lineTo(x + width + skew, y);
    ctx.lineTo(x + width, y + height); ctx.lineTo(x, y + height);
    ctx.closePath(); ctx.fill();

    if (tensionPoints > 0) {
        const fillHeight = (tensionPoints / 100) * height;
        ctx.fillStyle = tensionPoints >= 100 ? '#ffff00' : '#ff6600';
        ctx.beginPath();
        ctx.moveTo(x + skew, y + (height - fillHeight));
        ctx.lineTo(x + width + skew, y + (height - fillHeight));
        ctx.lineTo(x + width, y + height);
        ctx.lineTo(x, y + height);
        ctx.closePath(); ctx.fill();
    }

    ctx.fillStyle = '#ffffff';
    ctx.font = `bold 16px ${FONT_FAMILY}`;
    ctx.fillText('T', x - 25, y + 40);
    ctx.fillText('P', x - 25, y + 60);
    ctx.fillText(tensionPoints >= 100 ? 'MAX' : `${Math.floor(tensionPoints)}%`, x - 25, y + 100);
}

// Party member an enemy is aiming at this turn (they stay bright during the attack)
function isTargetedMember(p) {
    return currentState === STATES.ENEMY_TURN && enemies.some(e => !e.spared && e.target === p);
}

// layer: true = only members NOT targeted (drawn under the dark shade), false = only targets, undefined = all
function drawPartySprites(layer) {
    party.forEach((p, i) => {
        const dimmed = currentState === STATES.ENEMY_TURN && !isTargetedMember(p);
        if (layer !== undefined && dimmed !== layer) return;
        const { x: px, y: feetY } = partyPos(p, i);
        if (SPRITE_CONFIGS[p.id] && drawMemberSprite(p, px, feetY)) return;
        ctx.fillStyle = p.downed ? '#444444' : p.color;
        ctx.fillRect(px - 15, feetY - 64, 30, 64);
    });
}

function drawSprites(layer) {
    drawPartySprites(layer);
    if (layer === true) return;             // enemies stay bright: they are drawn after the shade

    enemies.forEach(e => {
        if (e.spared) return;
        const shakeX = e.hurtTimer > 0
            ? Math.round(Math.sin(e.hurtTimer * 1.4) * (e.hurtTimer / 28) * 10)
            : 0;

        if (e.asset && e.builtAnims && e.anim) {
            const def = e.builtAnims[e.anim.name];
            const frameIdx = def ? def.indices[e.anim.idx] : 0;
            const fc = e.asset.frames[frameIdx].canvas;
            const S = e.scale || 2;
            ctx.imageSmoothingEnabled = false;
            ctx.drawImage(fc, Math.round(e.x + shakeX), Math.round(e.y), fc.width * S, fc.height * S);
        } else {
            ctx.fillStyle = e.tired ? '#8888ff' : (e.mercy >= 100 ? '#ffff00' : '#00ff77');
            ctx.fillRect(Math.round(e.x + shakeX), e.y, 40, 40);
        }
        ctx.fillStyle = enemyNameColor(e);
        ctx.font = `14px ${FONT_FAMILY}`;
        ctx.fillText(e.name, e.x - 5, e.y - 8);
    });
}

function drawPartyUI() {
    if (window.__makerMode && window.__drawMakerPartyTabs) {
        window.__drawMakerPartyTabs();
        return;
    }

    // Solid strip behind the half-height panels so nothing shows through under them
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, PANEL_BOTTOM - PANEL_HALF_H, V_WIDTH, PANEL_HALF_H);

    party.forEach((member, i) => {
        const pX = 4 + i * 214;
        const t = member.panelT ?? 0;
        const h = PANEL_HALF_H + (PANEL_FULL_H - PANEL_HALF_H) * t;
        const top = Math.round(PANEL_BOTTOM - h);
        const choosing = currentState === STATES.ACTION_SELECT || currentState === STATES.SUB_MENU;
        const isActive = choosing && i === currentPartyIndex;

        ctx.fillStyle = '#000000';
        ctx.fillRect(pX, top, 204, h);

        ctx.fillStyle = member.color;
        ctx.globalAlpha = 0.35 + 0.65 * t;
        ctx.fillRect(pX, top, 204, 2);
        ctx.globalAlpha = 1;

        if (currentState === STATES.ENEMY_TURN && !member.downed &&
            enemies.some(e => !e.spared && e.target === member)) {
            ctx.strokeStyle = '#ffffff';
            ctx.lineWidth = 2;
            ctx.strokeRect(pX, top + 1, 204, h - 2);
            ctx.fillStyle = '#ffffff';
            ctx.font = `bold 12px ${FONT_FAMILY}`;
            ctx.fillText('TARGET', pX + 4, top - 4);
        }

        const queuedCmd = !isActive ? (member.pending || queuedCommands.find(c => c.member === member)) : null;
        if (queuedCmd) {
            if (!drawQueuedBadgeSprite(member.id, queuedCmd.action, pX + 10, top + 9)) {
                ctx.fillStyle = '#ff9900';
                ctx.font = `bold 12px ${FONT_FAMILY}`;
                ctx.fillText(queuedCmd.action, pX + 8, top + 22);
            }
        } else if (!drawPartyHeadSprite(member, pX + 4, top + 6)) {
            ctx.fillStyle = member.downed ? '#ff0000' : member.color;
            ctx.fillRect(pX + 8, top + 8, 20, 20);
        }

        ctx.fillStyle = '#ffffff';
        ctx.font = `bold 14px ${FONT_FAMILY}`;
        if (!drawNameImage(member, pX + 38, top + 10)) ctx.fillText(member.name, pX + 38, top + 22);
        ctx.fillText(member.downed ? 'DOWN' : `${member.hp}/${member.maxHp}`, pX + 130, top + 20);

        ctx.fillStyle = '#800000';
        ctx.fillRect(pX + 120, top + 24, 70, 8);
        ctx.fillStyle = member.color;
        ctx.fillRect(pX + 120, top + 24, (Math.max(0, member.hp) / member.maxHp) * 70, 8);

        if (t > 0.05 && isActive) {
            ctx.save();
            ctx.beginPath();
            ctx.rect(pX, top, 204, h);
            ctx.clip();
            ctx.globalAlpha = Math.min(1, t * 1.5);

            const bgGif = activePanelGifs[member.id];
            if (bgGif && bgGif.asset && bgGif.asset.frames.length > 0) {
                const frames = bgGif.asset.frames;
                const fc = frames[bgGif.frameIdx % frames.length].canvas;
                ctx.imageSmoothingEnabled = false;
                ctx.drawImage(fc, pX, top + PANEL_HALF_H, 204, PANEL_HALF_H);
            }

            ACTIONS_BY_MEMBER[member.id].forEach((act, a) => {
                const btnX = pX + 8 + a * 38, btnY = top + 42;
                const isSelected = a === selectedAction;
                const isDisabled = act === 'ITEM' && !items.some(i => i.count > 0);
                if (!drawActionButtonSprite(act, btnX, btnY, isSelected, isDisabled)) {
                    ctx.fillStyle = isSelected ? '#331100' : '#000000';
                    ctx.fillRect(btnX, btnY, 32, 28);
                    ctx.strokeStyle = isSelected ? '#ffff00' : '#d16000';
                    ctx.lineWidth = 2;
                    ctx.strokeRect(btnX, btnY, 32, 28);
                    ctx.fillStyle = '#ff9900';
                    ctx.font = `bold 14px ${FONT_FAMILY}`;
                    ctx.fillText(ACTION_ICONS[act], btnX + 12, btnY + 18);
                }
            });
            ctx.restore();
        } else if (!isActive && !queuedCmd && member.downed) {
            ctx.fillStyle = '#888888';
            ctx.font = `12px ${FONT_FAMILY}`;
            ctx.fillText('Down...', pX + 38, top + 36);
        }
    });
}

function drawDialogueArea() {
    const y = 370;
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, y, V_WIDTH, V_HEIGHT - y);
    if (currentState === STATES.ENEMY_TURN || currentState === STATES.ENEMY_DIALOGUE) return;

    ctx.font = `bold 20px ${FONT_FAMILY}`;

    if (currentState === STATES.SUB_MENU && menu) {
        const opts = menuOptions();
        opts.forEach((opt, i) => {
            const rowY = y + 32 + i * 24;
            if (i === menu.index) drawMenuSoul('sub', 34, rowY - 6, 13);
            ctx.fillStyle = opt.enabled === false ? '#666666'
                          : opt.enemy ? enemyNameColor(opt.enemy) : '#ffffff';
            ctx.fillText(`* ${opt.label}`, 48, rowY);
            if (opt.extra) {
                ctx.font = `14px ${FONT_FAMILY}`;
                ctx.fillStyle = opt.enabled === false ? '#666666' : '#cccccc';
                ctx.fillText(opt.extra, 260, rowY);
                ctx.font = `bold 20px ${FONT_FAMILY}`;
            }
        });
    } else {
        ctx.fillStyle = '#ffffff';
        drawWrapped(flavorText, 25, y + 35, V_WIDTH - 50, 26);
    }
}

function drawSpeechBubble() {
    if (!pendingDialogue) return;
    const sp = pendingDialogue.speaker;
    const bw = 175, lineH = 17;
    ctx.font = BUBBLE_FONT;
    // Sized from the full line, so the bubble doesn't grow while the text types out
    const lines = wrapLines(pendingDialogue.text, bw - 20).length;
    const bh = Math.max(86, lines * lineH + 18);
    const bx = Math.max(180, (sp ? sp.x : 470) - bw - 18);
    const by = Math.max(20, Math.min(PANEL_BOTTOM - PANEL_HALF_H - bh, sp ? sp.y : 80));

    // White rounded speech bubble with tail pointing right toward the boss
    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = '#000000';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(bx, by, bw, bh, 10);
    ctx.fill();
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(bx + bw - 1, by + 24);
    ctx.lineTo(bx + bw + 14, by + 32);
    ctx.lineTo(bx + bw - 1, by + 42);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = '#000000';
    ctx.font = BUBBLE_FONT;
    const visible = pendingDialogue.text.slice(0, Math.floor(dialogueCharCount));
    drawWrapped(visible, bx + 10, by + 20, bw - 20, lineH);
}

function drawAttackBar() {
    const barY = 370;
    ctx.fillStyle = '#111111';
    ctx.fillRect(100, barY, 440, 75);
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2;
    ctx.strokeRect(100, barY, 440, 75);

    ctx.fillStyle = '#ff0000';
    ctx.fillRect(TARGET_LINE_X, barY, 4, 75);

    attackTracks.forEach(t => {
        if (!t.active) return;
        ctx.fillStyle = t.color;
        ctx.fillRect(t.x, t.trackY, 8, 18);
        ctx.fillStyle = '#000000';
        ctx.font = `bold 12px ${FONT_FAMILY}`;
        ctx.fillText(t.member.name[0], t.x + 1, t.trackY + 13);
    });
}

function drawStars() {
    ctx.fillStyle = '#ffff00';
    starParticles.forEach(p => ctx.fillRect(p.x, p.y, 4, 4));
}

// Battle box entry / exit animation: grows from almost nothing and spins in, or shrinks and spins out
function arenaBoxAnim() {
    if (currentState !== STATES.ENEMY_TURN) return null;
    if (soulIntro > 0) {
        const e = 1 - Math.pow(Math.max(0, soulIntro) / SOUL_INTRO_TICKS, 3);   // same curve as the soul tween
        return { scale: 0.06 + 0.94 * e, rot: -Math.PI * (1 - e) };
    }
    if (soulExit > 0) {
        const e = 1 - Math.pow(Math.max(0, soulExit) / SOUL_EXIT_TICKS, 3);
        return { scale: 1 - 0.94 * e, rot: -Math.PI * e };
    }
    return null;
}

function drawBattleArena() {
    // With a screen-wide soul there is no box to draw
    if (currentState === STATES.ENEMY_TURN && activeAttack && activeAttack.freeSoul) {
        drawAdvancedAttack();
        if (currentState === STATES.ENEMY_TURN && sm.mode === 'purple') drawPurpleWeb();
        drawSoul();
        return;
    }
    const boxAnim = arenaBoxAnim();
    ctx.save();
    if (boxAnim) {
        const bcx = arena.x + arena.w / 2, bcy = arena.y + arena.h / 2;
        ctx.translate(bcx, bcy);
        ctx.rotate(boxAnim.rot);
        ctx.scale(boxAnim.scale, boxAnim.scale);
        ctx.translate(-bcx, -bcy);
    }
    ctx.fillStyle = '#000000';
    ctx.fillRect(arena.x, arena.y, arena.w, arena.h);
    if (currentState === STATES.ENEMY_TURN && sm.mode === 'purple') drawPurpleWeb();

    const kfa = currentState === STATES.ENEMY_TURN && activeAttack && activeAttack.kf ? activeAttack : null;
    if (kfa && kfa.kf.clip) drawKeyframeAttack(kfa, true);

    // Draw active GIF/image attack clipped inside the battle box
    if (currentState === STATES.ENEMY_TURN && activeAttack && !activeAttack.advanced && activeAttack.asset && activeAttack.asset.frames.length > 0) {
        const frames = activeAttack.asset.frames;
        const fc = frames[activeAttack.frameIdx % frames.length].canvas;
        ctx.save();
        ctx.beginPath();
        ctx.rect(arena.x, arena.y, arena.w, arena.h);
        ctx.clip();
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(fc, arena.x, arena.y, arena.w, arena.h);
        ctx.restore();
    }

    ctx.strokeStyle = '#00ff00';
    ctx.lineWidth = 4;
    ctx.strokeRect(arena.x, arena.y, arena.w, arena.h);

    // keyframe bullets are not clipped by default: they can fly in from outside the box
    if (kfa && !kfa.kf.clip) drawKeyframeAttack(kfa, false);

    if (currentState === STATES.ENEMY_TURN) {
        if (activeAttack && activeAttack.advanced) drawAdvancedAttack();
        if (activeAttack && activeAttack.error) {
            ctx.fillStyle = '#ffff00';
            ctx.font = `14px ${FONT_FAMILY}`;
            ctx.fillText(`ADVANCED ATTACK ERROR: ${activeAttack.error}`, 20, 392);
        }

        bullets.forEach(b => {
            ctx.fillStyle = '#ffffff';
            ctx.beginPath();
            ctx.arc(b.x, b.y, b.size, 0, Math.PI * 2);
            ctx.fill();
        });
    }
    ctx.restore();
    if (currentState !== STATES.ENEMY_TURN) return;

    drawSoul();
}

function drawPurpleWeb() {
    const b = activeAttack && activeAttack.freeSoul ? attackArea() : arena;
    ctx.save();
    ctx.lineWidth = 2;
    purpleLineYs().forEach((y, i) => {
        ctx.strokeStyle = i === sm.line ? SOUL_COLORS.purple : 'rgba(208, 0, 255, 0.55)';
        ctx.beginPath();
        ctx.moveTo(b.x + 2, Math.round(y) + 0.5);
        ctx.lineTo(b.x + b.w - 2, Math.round(y) + 0.5);
        ctx.stroke();
    });
    ctx.restore();
}

function drawKeyframeAttack(a, clip) {
    ctx.save();
    if (clip) {
        ctx.beginPath();
        ctx.rect(arena.x, arena.y, arena.w, arena.h);
        ctx.clip();
    }
    ctx.translate(arena.x, arena.y);
    kfDrawScene(ctx, a.kf, a.kfTick, { boxW: a.boxW, boxH: a.boxH, purple: a.soulMode === 'purple', webLines: a.webLines });
    ctx.restore();
}

function drawAdvancedAttack() {
    const frames = activeAttack.asset.frames;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(frames[activeAttack.frameIdx % frames.length].canvas, 0, 0, V_WIDTH, V_HEIGHT);
}

// Rotation that points each sprite the right way. Hearts point down, the yellow/orange sprites point right.
function soulSpriteAngle() {
    switch (sm.mode) {
        case 'blue': {
            const g = GRAVITY_DIRS[sm.gravity];
            return Math.atan2(g[1], g[0]) - Math.PI / 2;
        }
        case 'yellow': return 0;
        case 'orange': return Math.atan2(sm.face[1], sm.face[0]);
        default: return 0;
    }
}

function drawSoulSprite(mode, x, y, angle) {
    const rec = soulSprites[mode];
    ctx.save();
    ctx.translate(Math.round(x), Math.round(y));
    if (angle) ctx.rotate(angle);
    if (rec && rec.ok) {
        ctx.imageSmoothingEnabled = false;
        const w = rec.img.naturalWidth || 20, h = rec.img.naturalHeight || 20;
        ctx.drawImage(rec.img, -w / 2, -h / 2, w, h);
    } else {
        drawHeart(0, 0, 7, SOUL_COLORS[mode] || '#ff0000');
    }
    ctx.restore();
}

// Red soul sprite used as a menu pointer / cursor icon (fallback: a drawn heart)
function drawSoulIcon(x, y, size) {
    const rec = soulSprites.red;
    if (rec && rec.ok) {
        ctx.save();
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(rec.img, Math.round(x - size / 2), Math.round(y - size / 2), size, size);
        ctx.restore();
        return;
    }
    drawHeart(x, y + 1, size * 0.36, '#ff0000');
}

// Menu soul pointers (one per menu): slide between options with an ease-in-out tween; snap when a menu opens
const menuSouls = {};
let menuSoulFrame = 0;
function drawMenuSoul(key, tx, ty, size) {
    const now = performance.now(), dur = 120;
    const ease = p => p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
    let m = menuSouls[key];
    if (!m) m = menuSouls[key] = { fx: 0, fy: 0, tx: 0, ty: 0, t0: 0, lastFrame: -1 };
    const stale = menuSoulFrame - m.lastFrame > 1;
    m.lastFrame = menuSoulFrame;
    if (stale) {
        m.fx = m.tx = tx; m.fy = m.ty = ty;
        m.t0 = now - dur;
    } else if (tx !== m.tx || ty !== m.ty) {
        const p = Math.min(1, (now - m.t0) / dur), e = ease(p);
        m.fx += (m.tx - m.fx) * e;                          // start the new tween from where the soul is now
        m.fy += (m.ty - m.fy) * e;
        m.tx = tx; m.ty = ty; m.t0 = now;
    }
    const p = Math.min(1, (now - m.t0) / dur), e = ease(p);
    drawSoulIcon(m.fx + (m.tx - m.fx) * e, m.fy + (m.ty - m.fy) * e, size);
}

// Paints the destroyed pixels black again, but only those of the erasure's own colour (blue / green),
// so a hole never hides a bullet that still hurts.
function drawSoulErasures() {
    if (!sm.erasures.length || (activeAttack && activeAttack.advanced)) return;
    const t = ctx.getTransform();
    const cx0 = arena.x + 2, cy0 = arena.y + 2, cx1 = arena.x + arena.w - 2, cy1 = arena.y + arena.h - 2;
    let ux0 = Infinity, uy0 = Infinity, ux1 = -Infinity, uy1 = -Infinity;
    sm.erasures.forEach(e => {
        ux0 = Math.min(ux0, arena.x + e.x - e.r); uy0 = Math.min(uy0, arena.y + e.y - e.r);
        ux1 = Math.max(ux1, arena.x + e.x + e.r); uy1 = Math.max(uy1, arena.y + e.y + e.r);
    });
    ux0 = Math.max(ux0, cx0); uy0 = Math.max(uy0, cy0); ux1 = Math.min(ux1, cx1); uy1 = Math.min(uy1, cy1);
    if (ux1 <= ux0 || uy1 <= uy0) return;
    const dx0 = Math.max(0, Math.floor(ux0 * t.a + t.e)), dy0 = Math.max(0, Math.floor(uy0 * t.d + t.f));
    const dx1 = Math.min(canvas.width, Math.ceil(ux1 * t.a + t.e)), dy1 = Math.min(canvas.height, Math.ceil(uy1 * t.d + t.f));
    const dw = dx1 - dx0, dh = dy1 - dy0;
    if (dw <= 0 || dh <= 0) return;
    const img = ctx.getImageData(dx0, dy0, dw, dh), d = img.data;
    sm.erasures.forEach(e => {
        const ex0 = Math.max(dx0, Math.floor((arena.x + e.x - e.r) * t.a + t.e)), ex1 = Math.min(dx1, Math.ceil((arena.x + e.x + e.r) * t.a + t.e));
        const ey0 = Math.max(dy0, Math.floor((arena.y + e.y - e.r) * t.d + t.f)), ey1 = Math.min(dy1, Math.ceil((arena.y + e.y + e.r) * t.d + t.f));
        for (let y = ey0; y < ey1; y++) {
            const vy = (y + 0.5 - t.f) / t.d - arena.y;
            if (vy + arena.y < cy0 || vy + arena.y > cy1) continue;
            for (let x = ex0; x < ex1; x++) {
                const vx = (x + 0.5 - t.e) / t.a - arena.x;
                if (vx + arena.x < cx0 || vx + arena.x > cx1 || Math.hypot(vx - e.x, vy - e.y) > e.r) continue;
                const i = ((y - dy0) * dw + (x - dx0)) * 4;
                const r = d[i], g = d[i + 1], b = d[i + 2];
                const m = e.kind === 'green' ? (g > r + 60 && g > b + 60) : (b > r + 40 && b > g + 30);
                if (m) { d[i] = 0; d[i + 1] = 0; d[i + 2] = 0; d[i + 3] = 255; }
            }
        }
    });
    ctx.putImageData(img, dx0, dy0);
}

function spawnSoulShatter(cx, cy) {
    // 3 big pieces + 4 small bits, laid out like the broken heart on the sheet
    const pieces = [
        [0, -4, -5, -1.3, -2.6, -0.05],
        [1, 3, -4, 0.4, -2.9, 0.04],
        [2, 7, -3, 1.7, -2.0, 0.07],
        [3, -6, 4, -1.5, 0.1, -0.12],
        [4, -1, 7, -0.4, 0.8, 0.1],
        [5, 4, 5, 0.8, 0.4, -0.1],
        [6, 9, 6, 1.8, -0.2, 0.14]
    ];
    sm.soulShatter = pieces.map(([frame, ox, oy, vx, vy, vrot]) => ({
        frame, x: cx + ox, y: cy + oy, vx, vy, rot: ((frame * 37) % 13 - 6) * 0.08, vrot,
        life: 52 + ((frame * 13) % 16)
    }));
}

function drawSoulShatter() {
    if (!sm.soulShatter.length) return;
    ctx.save();
    ctx.imageSmoothingEnabled = false;
    sm.soulShatter.forEach(p => {
        const rec = SOUL_FX.shatter[p.frame];
        if (!rec || !rec.ok) return;
        ctx.save();
        ctx.globalAlpha = Math.max(0, Math.min(1, p.life / 14));
        ctx.translate(Math.round(p.x), Math.round(p.y));
        ctx.rotate(p.rot);
        ctx.drawImage(rec.img, -rec.img.naturalWidth / 2, -rec.img.naturalHeight / 2);
        ctx.restore();
    });
    ctx.restore();
}

function drawSoulShield() {
    const d = SHIELD_DIRS[sm.shield];
    const rec = SOUL_FX.shield[sm.flash > 0 ? 1 + (Math.floor(sm.blockT / 2) % 3) : 0];
    ctx.save();
    ctx.translate(Math.round(soul.x + d[0] * SOUL_SHIELD_DIST), Math.round(soul.y + d[1] * SOUL_SHIELD_DIST));
    ctx.rotate(Math.atan2(d[1], d[0]));
    if (rec && rec.ok) {
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(rec.img, 0, 0, 20, 64, -9, -16, 10, 32);   // half size: 32 px bar matches the shield reach
    } else {
        ctx.fillStyle = sm.flash > 0 ? '#ffffff' : '#00ff00';
        ctx.fillRect(-1, -SOUL_SHIELD_HALF + 1, 3, SOUL_SHIELD_HALF * 2 - 2);
        ctx.fillStyle = sm.flash > 0 ? '#b0ffb0' : '#008800';
        ctx.fillRect(-2, -SOUL_SHIELD_HALF + 3, 1, SOUL_SHIELD_HALF * 2 - 6);
    }
    ctx.restore();
}

function drawSoulShots() {
    ctx.imageSmoothingEnabled = false;
    sm.shots.forEach(s => {
        const x = Math.round(s.x), y = Math.round(s.y);
        if (s.big) {
            const rec = (s.age < 4 ? SOUL_FX.shotBig[0] : SOUL_FX.shotBig[1]);
            if (rec && rec.ok) {
                ctx.drawImage(rec.img, x - Math.round(rec.img.naturalWidth * 0.69), y - Math.round(rec.img.naturalHeight / 2));
            } else {
                ctx.fillStyle = 'rgba(255, 255, 0, 0.35)';
                ctx.fillRect(x - 20, y - 4, 14, 8);                       // trail
                ctx.fillStyle = '#ffff00';
                ctx.beginPath(); ctx.ellipse(x, y, 10, 8, 0, 0, Math.PI * 2); ctx.fill();
                ctx.fillStyle = '#ffffff';
                ctx.beginPath(); ctx.ellipse(x + 1, y, 6, 4, 0, 0, Math.PI * 2); ctx.fill();
            }
        } else {
            const rec = SOUL_FX.shot_small;
            if (rec && rec.ok) ctx.drawImage(rec.img, x - 18, y - 4);
            else {
                ctx.fillStyle = '#ffff00';
                ctx.fillRect(x - 5, y - 2, 10, 4);
                ctx.fillStyle = '#ffffff';
                ctx.fillRect(x - 4, y - 1, 7, 2);
            }
        }
    });
    sm.hitFx.forEach(fx => {
        const frames = SOUL_FX[fx.kind];
        drawSoulFx(frames[Math.min(frames.length - 1, Math.floor(fx.t / 3))], fx.x, fx.y);
    });
}

function drawShatterShards() {
    if (!sm.shatterShards.length) return;
    ctx.save();
    ctx.imageSmoothingEnabled = false;
    sm.shatterShards.forEach(sh => {
        ctx.save();
        ctx.globalAlpha = Math.max(0, Math.min(1, sh.life / 16));
        ctx.translate(Math.round(sh.x), Math.round(sh.y));
        ctx.rotate(sh.rot);
        ctx.drawImage(sh.canvas, -sh.canvas.width / 2, -sh.canvas.height / 2);
        ctx.restore();
    });
    ctx.restore();
}

function drawSoul() {
    drawSoulErasures();
    drawShatterShards();
    if (sm.grazeT > 0 && sm.mode !== 'green') {
        const grazeFrames = sm.mode === 'red' ? SOUL_FX.grazeRed : sm.mode === 'yellow' ? SOUL_FX.grazeYellow : null;
        if (!(grazeFrames && drawSoulFx(grazeFrames[Math.min(3, Math.floor(sm.grazeT / 6))], soul.x, soul.y))) {
            ctx.strokeStyle = '#ffffff';
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.arc(soul.x, soul.y, 13, 0, Math.PI * 2);
            ctx.stroke();
        }
    }
    if (sm.mode === 'yellow') {
        drawSoulShots();
        if (sm.charge > 5) {                                            // charging glow
            const p = Math.min(1, sm.charge / SOUL_CHARGE_FRAMES);
            const pulse = sm.charge >= SOUL_CHARGE_FRAMES ? 0.5 + 0.5 * Math.sin(sm.charge * 0.6) : 0;
            const rad = 8 + 12 * p + pulse * 3;
            const gr = ctx.createRadialGradient(soul.x, soul.y, 2, soul.x, soul.y, rad);
            gr.addColorStop(0, `rgba(255, 255, 160, ${0.35 + 0.45 * p})`);
            gr.addColorStop(1, 'rgba(255, 255, 0, 0)');
            ctx.fillStyle = gr;
            ctx.beginPath(); ctx.arc(soul.x, soul.y, rad, 0, Math.PI * 2); ctx.fill();
        }
    }
    if (sm.mode === 'orange' && sm.orangeCharge > 4) {                  // orange charging glow
        const p = Math.min(1, sm.orangeCharge / SOUL_ORANGE_CHARGE_FRAMES);
        const pulse = sm.orangeCharge >= SOUL_ORANGE_CHARGE_FRAMES ? 0.5 + 0.5 * Math.sin(sm.orangeCharge * 0.6) : 0;
        const rad = 8 + 12 * p + pulse * 3;
        const gr = ctx.createRadialGradient(soul.x, soul.y, 2, soul.x, soul.y, rad);
        gr.addColorStop(0, `rgba(255, 180, 60, ${0.35 + 0.45 * p})`);
        gr.addColorStop(1, 'rgba(255, 120, 0, 0)');
        ctx.fillStyle = gr;
        ctx.beginPath(); ctx.arc(soul.x, soul.y, rad, 0, Math.PI * 2); ctx.fill();
    }
    if (sm.mode === 'orange' && sm.dashGhosts.length) {                 // dash aftereffect: ghost trail of past positions
        const inBox = !(activeAttack && activeAttack.freeSoul);
        ctx.save();
        if (inBox) {
            ctx.beginPath();
            ctx.rect(arena.x + 1, arena.y + 1, arena.w - 2, arena.h - 2);
            ctx.clip();
        }
        ctx.imageSmoothingEnabled = false;
        sm.dashGhosts.forEach(g => {
            const rec = SOUL_FX.trail[g.frame];
            if (!rec || !rec.ok) return;
            ctx.globalAlpha = Math.max(0, Math.min(1, g.life / g.max)) * 0.85;
            ctx.drawImage(rec.img, Math.round(g.x - rec.img.naturalWidth / 2), Math.round(g.y - rec.img.naturalHeight / 2));
        });
        ctx.restore();
    }
    if (soulInvuln <= 0 || soulInvuln % 16 < 8) {
        let chargeRec = null;
        if (sm.mode === 'yellow' && sm.charge > 0 && Math.floor(sm.charge / 4) % 2 === 1) {
            chargeRec = sm.charge >= SOUL_CHARGE_FRAMES ? SOUL_FX.charge_white : SOUL_FX.charge_dark;
        }
        // Pops out of Kris: grows from small to full size; sinks back into Kris on the way out
        const introScale = soulIntro > 0 ? Math.min(1, 0.35 + (1 - soulIntro / SOUL_INTRO_TICKS) / 0.3 * 0.65)
                         : soulExit > 0 ? Math.max(0.35, 1 - (1 - soulExit / SOUL_EXIT_TICKS) * 0.65) : 1;
        ctx.save();
        if (introScale < 1) { ctx.translate(soul.x, soul.y); ctx.scale(introScale, introScale); ctx.translate(-soul.x, -soul.y); }
        if (!(chargeRec && drawSoulFx(chargeRec, soul.x, soul.y))) drawSoulSprite(sm.mode, soul.x, soul.y, soulSpriteAngle());
        ctx.restore();
    }
    if (sm.mode === 'green') drawSoulShield();
}

function render() {
    menuSoulFrame++;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    applyViewTransform();

    ctx.save();

    drawBackground();
    const attacking = currentState === STATES.ENEMY_TURN;
    if (attacking) drawSprites(true);       // non-targeted party sprites go under the shade
    if (attacking) {                        // darken the background and the non-targeted characters a bit
        ctx.fillStyle = 'rgba(0, 0, 0, 0.42)';
        ctx.fillRect(0, 0, V_WIDTH, V_HEIGHT);
    }
    drawTPMeter();
    drawSprites(attacking ? false : undefined);
    drawPartyUI();

    if (currentState === STATES.ENEMY_TURN) {
        drawDialogueArea();
        drawBattleArena();
        drawSoulPop();
    } else if (currentState === STATES.ENEMY_DIALOGUE) {
        drawDialogueArea();
        drawBattleArena();
        drawSpeechBubble();
    } else if (currentState === STATES.ATTACK_BAR && attackTracks.some(t => t.active)) {
        drawAttackBar();
    } else {
        drawDialogueArea();
    }
    drawStars();
    drawEffects();
    drawSoulShatter();
    drawSoulPop();
    drawPopups();
    if (muteNoticeFrames > 0) {
        ctx.fillStyle = '#ffff00';
        ctx.font = `14px ${FONT_FAMILY}`;
        ctx.fillText(audioPrefs.muted ? 'SOUND OFF (M)' : 'SOUND ON (M)', 270, 16);
    }

    ctx.restore();
}

// ============================================================================
// SERVERLESS MOD FOLDER LOADER (DRAG & DROP + TOP-RIGHT BUTTON)
// ============================================================================
const README_URL = 'https://github.com/TheBenAtor/thebenator.github.io';
// Relative on purpose: resolves to https://thebenator.github.io/editor/ when hosted, and works on local servers too.
const EDITOR_URL = 'editor/';

// Mod loader file inputs + actions (shown in the pause menu). Only created when no encounter was auto-loaded.
function createToolbarButtons(applyFiles, applyZip) {
    const input = document.createElement('input');
    input.type = 'file';
    input.webkitdirectory = true;
    input.multiple = true;
    input.style.display = 'none';
    document.body.appendChild(input);
    input.onchange = e => { if (e.target.files.length) applyFiles(e.target.files); };

    const zipInput = document.createElement('input');
    zipInput.type = 'file';
    zipInput.accept = '.zip,application/zip';
    zipInput.style.display = 'none';
    document.body.appendChild(zipInput);
    zipInput.onchange = e => { if (e.target.files[0]) applyZip(e.target.files[0]); e.target.value = ''; };

    // The corner buttons are gone: these actions are listed in the pause menu sidebar instead.
    window.__modLoaderActions = { loadZip: () => zipInput.click(), loadMod: () => input.click() };
}

function setupModLoaderUI(showButtons = true) {
    const applyFiles = async (files) => {
        const iniFile = registerModFileList(files);
        if (!iniFile) {
            alert('No encounter.ini or encounter.txt found in the selected folder.');
            return;
        }
        const text = await iniFile.text();
        loadedModConfig = parseEncounterIni(text);
        initBattle();
    };

    const applyZip = async (file) => {
        try { await applyFiles(await zipToFiles(await file.arrayBuffer())); }
        catch (err) { alert('Could not read ZIP: ' + err.message); }
    };
    if (showButtons) createToolbarButtons(applyFiles, applyZip);

    // Drag-and-drop a mod folder or files onto the game window
    window.addEventListener('dragover', e => e.preventDefault());
    window.addEventListener('drop', async e => {
        e.preventDefault();
        const items = e.dataTransfer && e.dataTransfer.items;
        if (!items) return;

        // The item list is only valid synchronously, so grab every entry BEFORE any await.
        const entries = [];
        for (const item of items) {
            const entry = item.webkitGetAsEntry && item.webkitGetAsEntry();
            if (entry) entries.push(entry);
        }

        // readEntries() returns at most ~100 entries per call; loop until empty.
        const readAllEntries = async (reader) => {
            const all = [];
            while (true) {
                const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
                if (batch.length === 0) break;
                all.push(...batch);
            }
            return all;
        };

        const collected = [];
        const walkEntry = async (entry, prefix = '') => {
            if (entry.isFile) {
                const file = await new Promise((res, rej) => entry.file(res, rej));
                Object.defineProperty(file, 'webkitRelativePath', { value: prefix + file.name });
                collected.push(file);
            } else if (entry.isDirectory) {
                const children = await readAllEntries(entry.createReader());
                for (const child of children) await walkEntry(child, prefix + entry.name + '/');
            }
        };

        for (const entry of entries) await walkEntry(entry);
        const zip = collected.find(f => /\.zip$/i.test(f.name));
        if (zip && !collected.some(f => /^encounter\.(ini|txt)$/i.test(f.name))) applyZip(zip);
        else if (collected.length > 0) applyFiles(collected);
    });
}

async function tryAutoLoadDefaultIni() {
    for (const candidate of ['encounter.ini', 'encounter.txt']) {
        try {
            const res = await fetch(MOD_BASE + candidate);
            if (!res.ok) continue;
            const text = await res.text();
            if (/^\s*</.test(text)) continue; // a server returned an HTML page instead of the file
            loadedModConfig = parseEncounterIni(text);
            return true;
        } catch (_) {
            // Running via file:// without a server; fall back to built-in battle
        }
    }
    // No MOD/encounter.ini: try a MOD.zip shipped next to index.html
    try {
        const res = await fetch('MOD.zip');
        if (res.ok) {
            const ini = registerModFileList(await zipToFiles(await res.arrayBuffer()));
            if (ini) { loadedModConfig = parseEncounterIni(await ini.text()); return true; }
        }
    } catch (_) { /* no MOD.zip, fall through to the built-in battle */ }
    return false;
}

// Fixed 60 Hz logic step
const STEP_MS = 1000 / 60;
let lastTime = 0, accumulator = 0;
function frame(now) {
    accumulator += Math.min(now - lastTime, 100);
    lastTime = now;
    while (accumulator >= STEP_MS) {
        update();
        accumulator -= STEP_MS;
    }
    render();
    requestAnimationFrame(frame);
}

Promise.all([
    tryAutoLoadDefaultIni().catch(() => false),
    loadDefaultBackground()
]).then(([autoLoaded]) => {
    // A mod that ships with the page (auto-loaded encounter.ini) hides the README / EDITOR / LOAD MOD buttons.
    setupModLoaderUI(!autoLoaded);
    initBattle();
    // Fonts live in GAME/ASSETS/fonts and are declared with @font-face in index.html.
    // A font that fails to load falls back instead of stopping the game.
    Promise.allSettled([`bold 16px ${FONT_FAMILY}`, BUBBLE_FONT, DAMAGE_FONT].map(f => document.fonts.load(f)))
        .then(() => document.fonts.ready)
        .then(() => {
            lastTime = performance.now();
            requestAnimationFrame(frame);
        });
});

// ============================================================================
// MOBILE FLOATING 8-WAY JOYSTICK & Z/X/C CONTROLS
// ============================================================================
(function initMobileControls() {
    // Only show on touch-capable devices (remove this check if testing on desktop mouse)
    const isTouchDevice = ('ontouchstart' in window) || (navigator.maxTouchPoints > 0);
    if (!isTouchDevice) return;

    // Helper to trigger your engine's exact keydown/keyup logic and keys[] state
    function setVirtualKey(key, isDown) {
        const k = key.toLowerCase();
        if (Boolean(keys[k]) === isDown) return; // Avoid duplicate spam
        keys[k] = isDown;
        window.dispatchEvent(new KeyboardEvent(isDown ? 'keydown' : 'keyup', {
            key: key,
            bubbles: true
        }));
    }

    // 1. Floating Joystick Elements (Left Side)
    const joyZone = document.createElement('div');
    Object.assign(joyZone.style, {
        position: 'fixed', left: '0', top: '0', width: '55vw', height: '100vh',
        zIndex: '900', touchAction: 'none'
    });

    const joyBase = document.createElement('div');
    Object.assign(joyBase.style, {
        position: 'fixed', width: '110px', height: '110px', borderRadius: '50%',
        border: '2px solid rgba(255, 255, 255, 0.5)',
        background: 'rgba(0, 0, 0, 0.35)',
        display: 'none', pointerEvents: 'none', zIndex: '901',
        transform: 'translate(-50%, -50%)'
    });

    const joyNub = document.createElement('div');
    Object.assign(joyNub.style, {
        position: 'absolute', left: '50%', top: '50%',
        width: '44px', height: '44px', borderRadius: '50%',
        background: 'rgba(255, 0, 0, 0.85)', // Deltarune SOUL red
        border: '2px solid #ffffff',
        transform: 'translate(-50%, -50%)'
    });
    joyBase.appendChild(joyNub);
    document.body.appendChild(joyZone);
    document.body.appendChild(joyBase);
    window.__mobileUI = window.__mobileUI || {};
    window.__mobileUI.joyZone = joyZone;

    let joyPointerId = null;
    let originX = 0, originY = 0;
    const maxRadius = 38;
    const deadzone = 12;

    function updateDpadFromAngle(dx, dy, dist) {
        let up = false, down = false, left = false, right = false;

        if (dist >= deadzone) {
            const deg = (Math.atan2(dy, dx) * (180 / Math.PI) + 360) % 360;
            if (deg >= 337.5 || deg < 22.5)        { right = true; }
            else if (deg >= 22.5 && deg < 67.5)    { right = true; down = true; }
            else if (deg >= 67.5 && deg < 112.5)   { down = true; }
            else if (deg >= 112.5 && deg < 157.5)  { down = true; left = true; }
            else if (deg >= 157.5 && deg < 202.5)  { left = true; }
            else if (deg >= 202.5 && deg < 247.5)  { left = true; up = true; }
            else if (deg >= 247.5 && deg < 292.5)  { up = true; }
            else if (deg >= 292.5 && deg < 337.5)  { up = true; right = true; }
        }

        setVirtualKey('ArrowUp', up);
        setVirtualKey('ArrowDown', down);
        setVirtualKey('ArrowLeft', left);
        setVirtualKey('ArrowRight', right);
    }

    joyZone.addEventListener('pointerdown', (e) => {
        if (joyPointerId !== null) return;
        joyPointerId = e.pointerId;
        joyZone.setPointerCapture(e.pointerId);

        originX = e.clientX;
        originY = e.clientY;
        joyBase.style.left = `${originX}px`;
        joyBase.style.top = `${originY}px`;
        joyBase.style.display = 'block';
        joyNub.style.transform = 'translate(-50%, -50%)';
    });

    joyZone.addEventListener('pointermove', (e) => {
        if (e.pointerId !== joyPointerId) return;
        const dx = e.clientX - originX;
        const dy = e.clientY - originY;
        const dist = Math.hypot(dx, dy);
        const angle = Math.atan2(dy, dx);

        const clamped = Math.min(dist, maxRadius);
        const nx = Math.cos(angle) * clamped;
        const ny = Math.sin(angle) * clamped;
        joyNub.style.transform = `translate(calc(-50% + ${nx}px), calc(-50% + ${ny}px))`;

        updateDpadFromAngle(dx, dy, dist);
    });

    const releaseJoystick = (e) => {
        if (e.pointerId !== joyPointerId) return;
        joyPointerId = null;
        joyBase.style.display = 'none';
        updateDpadFromAngle(0, 0, 0);
    };
    joyZone.addEventListener('pointerup', releaseJoystick);
    joyZone.addEventListener('pointercancel', releaseJoystick);

    // 2. Z / X / C Action Buttons (Bottom-Right)
    const btnContainer = document.createElement('div');
    Object.assign(btnContainer.style, {
        position: 'fixed', right: '20px', bottom: '24px',
        display: 'flex', gap: '12px', alignItems: 'flex-end',
        zIndex: '910', touchAction: 'none'
    });

    function createActionButton(label, keyName, size, borderColor) {
        const btn = document.createElement('div');
        btn.textContent = label;
        Object.assign(btn.style, {
            width: `${size}px`, height: `${size}px`, borderRadius: '50%',
            background: 'rgba(0, 0, 0, 0.55)',
            border: `2px solid ${borderColor}`,
            color: borderColor,
            fontFamily: FONT_FAMILY, fontSize: `${Math.round(size * 0.36)}px`,
            fontWeight: 'bold', display: 'flex', alignItems: 'center',
            justifyContent: 'center', touchAction: 'none', userSelect: 'none'
        });

        let btnPointer = null;
        btn.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (btnPointer !== null) return;
            btnPointer = e.pointerId;
            btn.setPointerCapture(e.pointerId);
            btn.style.background = 'rgba(255, 255, 255, 0.25)';
            setVirtualKey(keyName, true);
        });

        const releaseBtn = (e) => {
            if (e.pointerId !== btnPointer) return;
            btnPointer = null;
            btn.style.background = 'rgba(0, 0, 0, 0.55)';
            setVirtualKey(keyName, false);
        };
        btn.addEventListener('pointerup', releaseBtn);
        btn.addEventListener('pointercancel', releaseBtn);

        return btn;
    }

    // C (Menu/Extra), X (Cancel / Slow SOUL), Z (Confirm / Attack)
    const btnC = createActionButton('C', 'c', 56, '#00ff21');
    const btnX = createActionButton('X', 'x', 66, '#00ffff');
    const btnZ = createActionButton('Z', 'z', 78, '#ffff00');

    btnContainer.appendChild(btnC);
    btnContainer.appendChild(btnX);
    btnContainer.appendChild(btnZ);
    document.body.appendChild(btnContainer);
    window.__mobileUI.btnContainer = btnContainer;
})();

// ============================================================================
// DELTARUNE ENCOUNTER MAKER — UNIFIED TIMELINE & PARTY PANEL STUDIO (TAB / F2)
// Tab 1 (Kris Slot): Phases & Attacks Timeline + Integrated Bullet Maker
// Tab 2 (Susie Slot): Party & Enemies
// Tab 3 (Ralsei Slot): File Management
// ============================================================================
(function initCleanEncounterMaker() {
    window.__makerMode = false;
    let selectedTurn = 1;
    let selectedPhaseIdx = 0;
    let selectedAttackFile = ''; // Currently selected attack in the turn's attack timeline
    let selectedEnemyIdx = 0;
    let selectedPartyId = 'kris';
    let snapToGrid = true;
    let dragTarget = null;
    const studio = () => !!window.__makerMode;   // the editor is always a fullscreen, tab-less studio

    // Phones / tablets (coarse primary pointer): the 3 tabs sit on the bottom edge of the screen and a single
    // tap opens that tab's editor fullscreen. There is no docked party-panel menu. Desktop is unchanged.
    const coarseMQ = window.matchMedia ? window.matchMedia('(pointer: coarse)') : null;
    const isMobileMaker = () => !!(coarseMQ && coarseMQ.matches);

    // Integrated Bullet Maker State (renders directly inside Tab 1 of the Party Panel)
    const bm = {
        open: false,
        mode: 'keys', // 'keys' | 'math'
        duration: 360,
        damage: 18,
        kf: null,          // keyframe attack being edited
        sel: 0,            // selected object
        t: 0,              // playhead (frames, 60 per second)
        playing: false,
        last: 0,
        zoom: 2,           // timeline pixels per frame
        sprites: {},       // loaded bullet art for the stage
        emitters: [],
        selectedEmitter: 0,
        previewPlaying: false,
        previewTick: 0,
        _panelOpen: false,     // left floating panel (object inspector / mode tools)
        _atkOpen: false,       // right floating panel (attack settings)
        _pillCollapsed: false, // the bottom pill can fold to a small pill at any time
        _pickerOpen: true      // the attacks list panel in the picker view
    };

    function ensureConfig() {
        if (!loadedModConfig) {
            loadedModConfig = {
                arena: { w: 180, h: 150 },
                party: {
                    kris:   { name: 'KRIS',   maxHp: 90,  power: 35, def: 0, magic: 0,  color: '#00ffff' },
                    susie:  { name: 'SUSIE',  maxHp: 110, power: 50, def: 0, magic: 10, color: '#ff00ff' },
                    ralsei: { name: 'RALSEI', maxHp: 70,  power: 25, def: 0, magic: 20, color: '#00ff21' }
                },
                enemies: (enemies || []).map(e => ({
                    name: e.name, hp: e.maxHp, def: e.def || 0, x: e.x, y: e.y, scale: e.scale || 2,
                    sprite: e.sprite || '', frameW: e.frameW || 0, frameH: e.frameH || 0, fps: e.fps || 8,
                    anims: e.anims || {}, flavor: Array.isArray(e.flavor) ? [...e.flavor] : ['* An enemy draws near!'],
                    acts: Array.isArray(e.acts) ? [...e.acts] : ['Check', 'Flatter'], canTire: e.canTire !== false
                })),
                acts: {
                    check:   { name: 'Check',   mercy: 0,  tired: false, text: '* Enemy stats analyzed!' },
                    flatter: { name: 'Flatter', mercy: 50, tired: false, text: '* You complimented the enemy!' }
                },
                audio: { music: '', musicvolume: 0.45, sfxvolume: 0.7 },
                phases: [],
                attacks: { turns: { 1: [] }, loop: 'last', maxTurn: 1 },
                attackMeta: {},
                background: '',
                victoryText: '',
                gameOverText: ''
            };
        }

        if (!Array.isArray(loadedModConfig.phases)) loadedModConfig.phases = [];
        if (loadedModConfig.phases.length === 0) {
            loadedModConfig.phases.push({
                num: 1,
                trigger: '',
                dialogue: '',
                music: loadedModConfig.audio?.music || '',
                boss_anim: '',
                flavor: [],
                attacks: loadedModConfig.attacks || { turns: { 1: [] }, loop: 'last', maxTurn: 1 }
            });
        } else {
            loadedModConfig.phases[0].num = 1;
            if (!loadedModConfig.phases[0].attacks) {
                loadedModConfig.phases[0].attacks = loadedModConfig.attacks || { turns: { 1: [] }, loop: 'last', maxTurn: 1 };
            }
            loadedModConfig.attacks = loadedModConfig.phases[0].attacks;
        }

        loadedModConfig.phases.forEach((ph, idx) => {
            ph.num = idx + 1;
            if (!ph.attacks || !ph.attacks.turns) {
                ph.attacks = { turns: { 1: [] }, loop: 'last', maxTurn: 1 };
            }
            if (Object.keys(ph.attacks.turns).length === 0) {
                ph.attacks.turns[1] = [];
                ph.attacks.maxTurn = 1;
            }
        });

        return loadedModConfig;
    }

    // --- Touch-Friendly & Responsive Editor Styles ---
    const style = document.createElement('style');
    style.textContent = `
        #dtm-ui {
            position: fixed; inset: 0; pointer-events: none; z-index: 2500;
            font-family: ${FONT_FAMILY}; color: #fff; user-select: none;
        }
        #dtm-ui * { box-sizing: border-box; font-family: ${FONT_FAMILY}; }
        .dtm-box {
            pointer-events: auto; background: #000; border: 2px solid #fff;
            box-shadow: 0 0 0 2px #000;
        }
        .dtm-btn {
            pointer-events: auto; background: #0a0a0f; color: #fff;
            padding: 7px 12px; min-height: 34px; font-size: 12px; cursor: pointer;
            display: inline-flex; align-items: center; justify-content: center; gap: 5px;
            touch-action: manipulation;
            border:10px solid transparent;border-image:url("GAME/ASSETS/btn.png") 5 fill repeat;image-rendering:pixelated;
        }
        .dtm-btn.pill-btn { border-image: none; border: 2px solid currentColor; }
        .dtm-btn:hover { border-color: #ffff00; color: #ffff00; }
        .dtm-btn.play { border-color: #00ff21; color: #00ff21; font-weight: bold; }
        .dtm-btn.play:hover { background: #00ff21; color: #000; }
        .dtm-btn.active { border-color: #ffff00; color: #ffff00; background: #222200; }
        .dtm-btn.danger { border-color: #ff3030; color: #ff3030; }
        .dtm-btn.danger:hover { background: #ff3030; color: #000; }
        #ed-tip {
            position: fixed; display: none; z-index: 99999; pointer-events: none;
            background: #000; color: #fff; border: 2px solid #ffff00; border-radius: 8px;
            padding: 4px 8px; font-size: 11px; font-weight: bold; white-space: nowrap;
            font-family: ${FONT_FAMILY}; box-shadow: 0 4px 12px rgba(0,0,0,.6);
        }

        /* Keyframe studio */
        .kf-time { font-size: 12px; color: #00ff21; min-width: 104px; }
        .kf-scroll { flex: 1 1 0; min-height: 70px; overflow: auto; border: 1px solid #444; background: #05050a; position: relative; -webkit-overflow-scrolling: touch; }
        .kf-content { position: relative; min-height: 100%; touch-action: pan-y; }
        .kf-row { display: flex; height: 26px; border-bottom: 1px solid #1d1d28; }
        .kf-row.sel { background: #14140a; }
        .kf-lbl { position: sticky; left: 0; z-index: 3; flex: 0 0 76px; width: 76px; background: #0a0a12; border-right: 1px solid #444;
            font-size: 11px; padding: 0 6px; display: flex; align-items: center; gap: 5px; overflow: hidden; white-space: nowrap; cursor: pointer; }
        .kf-row.sel .kf-lbl { background: #1e1e08; color: #ffff00; }
        .kf-lbl i { flex: 0 0 9px; height: 9px; border: 1px solid #888; }
        .kf-lane { position: relative; flex: 0 0 auto; cursor: crosshair; }
        .kf-life { position: absolute; top: 10px; height: 6px; opacity: 0.3; pointer-events: none; }
        .kf-key { position: absolute; top: 7px; width: 12px; height: 12px; margin-left: -6px; background: #00f0ff; border: 2px solid #000;
            transform: rotate(45deg); cursor: ew-resize; z-index: 2; }
        .kf-key.cur { background: #ffff00; box-shadow: 0 0 0 2px #fff; }
        .kf-ruler-row { position: sticky; top: 0; z-index: 5; background: #0a0a12; }
        .kf-ruler { cursor: col-resize; }
        .kf-tick { position: absolute; top: 0; bottom: 0; border-left: 1px solid #555; font-size: 9px; color: #aaa; padding: 3px 0 0 3px; pointer-events: none; }
        .kf-head { position: absolute; top: 0; bottom: 0; width: 2px; margin-left: -1px; background: #ff3030; pointer-events: none; z-index: 4; }
        @media (pointer: coarse) {
            .kf-row { height: 40px; }
            .kf-key { top: 11px; width: 18px; height: 18px; margin-left: -9px; }
            .kf-life { top: 17px; }
        }

        /* Docked Party Panel Deck (Expands upward when a Phase or Bullet Maker is open!) */
        #dtm-dock-deck {
            position: fixed;
            display: flex; flex-direction: column; gap: 8px; padding: 10px 12px;
            overflow: hidden;
            transition: top 0.16s ease-out, height 0.16s ease-out;
        }
        .dtm-col {
            flex: 1; display: flex; flex-direction: column; gap: 8px;
            overflow-y: auto; padding-right: 6px; border-right: 1px solid #333;
            -webkit-overflow-scrolling: touch;
        }
        .dtm-col:last-child { border-right: none; padding-right: 0; }

        .dtm-sec-title {
            color: #ffff00; font-size: 12px; border-bottom: 1px solid #444;
            padding-bottom: 4px; margin-bottom: 2px;
            display: flex; justify-content: space-between; align-items: center; gap: 6px;
        }
        .dtm-field {
            display: flex; align-items: center; gap: 8px; font-size: 12px; min-height: 32px;
        }
        .dtm-field label { flex: 0 0 84px; color: #bbb; white-space: nowrap; }
        .dtm-field input, .dtm-field select, .dtm-field textarea {
            flex: 1; background: #0d0d14; color: #fff; border: 2px solid #555;
            padding: 6px 8px; min-height: 32px; font-size: 12px; outline: none; min-width: 0;
        }
        .dtm-field input:focus, .dtm-field select:focus, .dtm-field textarea:focus { border-color: #ffff00; }

        /* Horizontal Editor Timeline Strip */
        .dtm-timeline {
            display: flex; gap: 10px; overflow-x: auto; padding: 4px 2px 8px 2px;
            align-items: stretch; -webkit-overflow-scrolling: touch;
        }
        .dtm-timeline::-webkit-scrollbar { height: 7px; }
        .dtm-timeline::-webkit-scrollbar-thumb { background: #444; border: 1px solid #000; }

        /* Large Phase Timeline Card */
        .dtm-phase-card {
            flex: 0 0 186px; min-height: 76px; background: #0c0c14;
            border: 2px solid #555; padding: 10px 12px; cursor: pointer;
            display: flex; flex-direction: column; justify-content: space-between;
            touch-action: manipulation; position: relative;
        }
        .dtm-phase-card:hover { border-color: #00ffff; background: #101820; }
        .dtm-phase-card.active { border-color: #ffff00; background: #1d1d05; }
        .dtm-phase-card .ph-title { font-size: 14px; font-weight: bold; color: #00ffff; }
        .dtm-phase-card.active .ph-title { color: #ffff00; }
        .dtm-phase-card .ph-meta { font-size: 11px; color: #aaa; margin-top: 4px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .dtm-phase-card .ph-cta { font-size: 10px; color: #00ff21; margin-top: 6px; }

        /* Attack Timeline Card */
        .dtm-atk-card {
            flex: 0 0 144px; min-height: 64px; background: #0c0c14;
            border: 2px solid #555; padding: 8px 10px; cursor: pointer;
            display: flex; flex-direction: column; justify-content: space-between;
            touch-action: manipulation;
        }
        .dtm-atk-card:hover { border-color: #ff00ff; }
        .dtm-atk-card.active { border-color: #ffff00; background: #1e1e00; }
        .dtm-atk-card .atk-name { font-size: 12px; font-weight: bold; color: #fff; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .dtm-atk-card.active .atk-name { color: #ffff00; }
        .dtm-atk-card .atk-sub { font-size: 10px; color: #aaa; }

        .dtm-chip-row { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
        .dtm-chip {
            background: #0d0d14; border: 2px solid #555; color: #ccc;
            padding: 6px 10px; min-height: 32px; font-size: 12px; cursor: pointer;
            touch-action: manipulation;
        }
        .dtm-chip.active { border-color: #ffff00; color: #ffff00; background: #1e1e00; }

        .dtm-swatch {
            width: 28px; height: 28px; border: 2px solid #666; cursor: pointer;
            display: inline-block; touch-action: manipulation;
        }
        .dtm-swatch.active { border-color: #ffff00; transform: scale(1.12); }

    `;
    document.head.appendChild(style);

    // Play-mode badge (larger touch target)
    const playBadge = document.createElement('button');
    playBadge.className = 'dtm-btn play';
    Object.assign(playBadge.style, { position: 'fixed', top: '8px', left: '8px', zIndex: '2600' });
    playBadge.innerHTML = `<img src="${SOUL_SPRITE_BASE}red.png" alt="" style="width:15px;height:15px;margin-right:4px;vertical-align:-3px;image-rendering:pixelated">EDIT [TAB]`;
    // (corner badge removed: EDIT MODE now lives in the pause menu; Tab / F2 still work)

    // Main UI Container
    const ui = document.createElement('div');
    ui.id = 'dtm-ui';
    ui.style.display = 'none';
    ui.innerHTML = `<div id="dtm-dock-deck" class="dtm-box"></div>`;
    document.body.appendChild(ui);

    const dockDeck = ui.querySelector('#dtm-dock-deck');

    // On-screen popups: soul / background pickers and the enemy settings popup.
    // They live in #dtm-ui (not inside the deck) so they float above the stage and survive panel re-renders.
    const edPop = document.createElement('div');
    edPop.id = 'ed-pop'; edPop.className = 'ed-pop'; edPop.style.display = 'none';
    ui.appendChild(edPop);
    const enPop = document.createElement('div');
    enPop.id = 'en-pop'; enPop.className = 'en-pop'; enPop.style.display = 'none';
    ui.appendChild(enPop);
    const paPop = document.createElement('div');
    paPop.id = 'pa-pop'; paPop.className = 'en-pop'; paPop.style.display = 'none';
    ui.appendChild(paPop);
    const filesModal = document.createElement('div');
    filesModal.id = 'ed-files'; filesModal.className = 'ed-files';
    ui.appendChild(filesModal);
    let edPopFor = '', enPopIdx = -1, paPopIdx = -1;

    // ===== STUDIO: the game fills the window; the bars cover it and slide away during a drag =====
    const P = '#dtm-dock-deck.studio';
    style.textContent += `
    ${P}{inset:0;width:100%!important;height:100%!important;border:0;box-shadow:none;background:none;transition:none;padding:0;pointer-events:none;display:block;overflow:visible;min-height:0}
    .st-bar{display:flex;gap:6px;align-items:center;padding:5px 8px;background:#0b0b11;pointer-events:auto;border:2px solid #2a2a3c;border-radius:16px;box-shadow:0 6px 20px rgba(0,0,0,.55)}
    .st-bar .dtm-btn{white-space:nowrap;flex:none}
    .st-hideable{transition:transform .2s cubic-bezier(.2,.8,.2,1),opacity .2s ease-out}
    .st-hideable.away{opacity:0;pointer-events:none!important}
    .st-hideable.away[data-side=top]{transform:translateY(-140%)}
    .st-hideable.away[data-side=left]{transform:translateX(-140%)}
    .st-hideable.away[data-side=bottom]{transform:translateY(140%)}
    .st-hideable.away[data-side=right]{transform:translateX(140%)}
    #dtm-dock-deck{will-change:transform,opacity}
    ${P}.ed{--sw:96px;--gp:10px;--dock:64px}
    .ed-side{position:fixed;left:8px;top:8px;bottom:calc(8px + var(--dock) + var(--gp));width:var(--sw);display:flex;flex-direction:column;gap:6px;padding:6px;overflow-y:auto;overflow-x:hidden;-webkit-overflow-scrolling:touch;scrollbar-width:none;pointer-events:auto;background:#0b0b11;border-radius:16px;z-index:6;border:12px solid transparent;border-image:url("GAME/ASSETS/btn.png") 6 fill repeat;image-rendering:pixelated}
    .ed-side::-webkit-scrollbar{display:none}
    .st-back{position:fixed;left:8px;bottom:8px;width:var(--sw);height:var(--dock);min-height:0!important;padding:2px!important;border-radius:16px!important;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:1px;background-color:#16161f!important;color:#ffcc00;font-size:21px;line-height:1;z-index:7;border:12px solid transparent;border-image:url("GAME/ASSETS/btn.png") 6 fill repeat;image-rendering:pixelated}
    .st-back .st-back-lbl{font-size:8px;letter-spacing:.4px;color:#cfcfe0;font-weight:bold;line-height:1}
    .st-back.danger{color:#ff6060}
    .st-back:hover{filter:sepia(1) saturate(20);color:#ffff00}
    .st-pill{position:fixed;left:calc(8px + var(--sw) + var(--gp));bottom:8px;min-height:var(--dock);max-width:calc(100vw - var(--sw) - var(--gp) - 16px);display:flex;align-items:center;gap:6px;padding:5px 8px;background:#0b0b11;border-radius:34px;box-shadow:0 6px 22px rgba(0,0,0,.6);pointer-events:auto;z-index:7;border:12px solid transparent;border-image:url("GAME/ASSETS/btn.png") 6 fill repeat;image-rendering:pixelated}
    .st-pill .pill-btn{flex:none;width:42px;height:42px;min-height:0!important;padding:0!important;border-radius:50%!important;display:flex;align-items:center;justify-content:center;font-size:18px;line-height:1}
    .st-pill .pill-btn.small{width:32px;height:32px;font-size:14px}
    .st-pill .pill-btn.play{color:#00ff21;border-color:#00ff21}
    .st-pill .pill-btn.cyan{color:#00f0ff;border-color:#00f0ff}
    .st-pill .pill-btn.danger{color:#ff6060;border-color:#ff4040}
    .st-pill .pill-btn.active{background:#ffff00;color:#000;border-color:#ffff00}
    .st-pill .pill-chip{flex:none;font-size:10px;color:#9aa;font-weight:bold;letter-spacing:.4px;white-space:nowrap;padding:0 3px}
    .st-pill .pill-chip b{color:#ffff00}
    .st-pill .kf-time{flex:none;min-width:0;font-size:11px;white-space:nowrap}
    .st-pill .pill-collapsed-only{display:none}
    .st-pill.collapsed .pill-expanded-only{display:none!important}
    .st-pill.collapsed .pill-collapsed-only{display:inline}
    .kf-strip{flex:0 1 auto;min-width:70px;width:260px;height:46px;border:1px solid #2c2c40;border-radius:14px;background:#05050a;overflow:hidden}
    .kf-strip .kf-scroll{width:100%;height:100%;min-height:0;border:0;border-radius:0;background:transparent;overflow-x:auto;overflow-y:hidden;scrollbar-width:none}
    .kf-strip .kf-scroll::-webkit-scrollbar{display:none}
    .st-pill .kf-row{height:26px}
    .st-pill .kf-ruler-row{height:17px}
    .st-pill .kf-ruler-row .kf-lbl{font-size:8px;justify-content:center;letter-spacing:.4px}
    .st-pill .kf-tick{font-size:8px;padding:1px 0 0 2px}
    .st-float{position:fixed;top:8px;width:310px;max-width:calc(100vw - var(--sw) - var(--gp) - 18px);max-height:calc(100vh - 8px - var(--dock) - 24px);display:flex;flex-direction:column;gap:6px;overflow-y:auto;overflow-x:hidden;pointer-events:auto;background:#0b0b11;border-radius:16px;padding:8px;box-shadow:0 10px 30px rgba(0,0,0,.6);z-index:5;scrollbar-width:none;-webkit-overflow-scrolling:touch;border:12px solid transparent;border-image:url("GAME/ASSETS/btn.png") 6 fill repeat;image-rendering:pixelated}
    .st-float::-webkit-scrollbar{display:none}
    .st-float.left{left:calc(8px + var(--sw) + var(--gp))}
    .st-float.right{left:auto;right:8px;width:320px}
    .st-float.closed{display:none}
    .st-float.pk{width:344px}
    .st-float .st-x{flex:none;align-self:flex-end;position:sticky;top:0;width:30px;height:30px;margin-bottom:2px;border-radius:9px;border:2px solid #ff4040;background:#1a0d0d;color:#ff6060;font-weight:bold;font-size:12px;cursor:pointer;z-index:2;touch-action:manipulation}
    .st-float .st-x:active{background:#ff4040;color:#000}
    .st-float .dtm-col{border-right:0;padding-right:0;overflow:visible;flex:none}
    .st-float .dtm-sec-title{padding-right:34px}
    #kf-status{position:fixed;right:12px;bottom:calc(8px + var(--dock) + 12px);z-index:8;background:#000;border:2px solid #ff8c00;border-radius:10px;padding:3px 8px;color:#ff8c00;font-size:11px;font-weight:bold;pointer-events:none;max-width:calc(100vw - 24px)}
    #kf-status:empty{display:none}
    @media (max-width:560px), (max-height:460px){
      ${P}.ed{--sw:80px;--gp:8px;--dock:56px}
      .ed-side{left:6px;top:6px;bottom:calc(6px + var(--dock) + var(--gp));padding:4px;gap:4px}
      .ed-side .ed-sb-lbl{display:none}
      .ed-side .ed-sb-btn{min-height:54px;padding:2px;border-radius:12px;border-width:6px;border-image:url("GAME/ASSETS/btn.png") 3 fill repeat}
      .ed-side .ed-sb-btn .ico{width:32px;height:32px;font-size:19px}
      .ed-side .ed-sb-tool{min-height:34px;padding:2px;font-size:8px}
      .st-back{left:6px;bottom:6px;font-size:18px;border-radius:14px}
      .st-pill{left:calc(6px + var(--sw) + var(--gp));bottom:6px;padding:4px 6px;border-radius:26px;gap:3px;min-height:var(--dock);max-width:calc(100vw - var(--sw) - var(--gp) - 12px)}
      .st-pill .pill-btn{width:34px;height:34px;font-size:15px}
      .st-pill .pill-btn.small{width:28px;height:28px;font-size:12px}
      .st-pill .pill-zoom,.st-pill .kf-time{display:none}
      .kf-strip{height:40px;min-width:52px;border-radius:11px}
      .st-float .dtm-field{flex-wrap:wrap}
      .st-float .dtm-field .dtm-btn{flex:1 1 auto!important;white-space:nowrap}
      .st-float{top:6px;max-height:calc(100vh - 6px - var(--dock) - 16px);padding:7px}
      .st-float.left{left:calc(6px + var(--sw) + var(--gp))}
      .st-float.right{right:6px}
      .st-float.pk{width:min(344px,calc(100vw - var(--sw) - var(--gp) - 12px))}
    }`;
    canvas.style.touchAction = 'none';

    function fitStage() {
        // The game fills the whole window; the studio bars cover it like a game HUD.
        window.__stageRect = null;
        resizeCanvas();
    }

    // Universal editor bars: left sidebar, bottom-back + pill (the same in every editor view).
    // There is no top bar: the sidebar holds every control (its + button adds objects).
    function decorateStudio() {
        const on = studio();
        ui.classList.toggle('in-studio', on);
        dockDeck.classList.toggle('ed', on);
        if (!on) { fitStage(); return; }
        // Bottom-left square button: back to the attack list (editor) or leave the editor (attacks list)
        const closeTop = document.createElement('button');
        closeTop.type = 'button';
        closeTop.id = 'bm-close-panel';
        closeTop.className = 'dtm-btn st-back st-hideable' + (bm.open ? '' : ' danger');
        closeTop.dataset.side = 'bottom';
        closeTop.innerHTML = bm.open ? '<span class="st-back-ico">◀</span><span class="st-back-lbl">ATTACKS</span>'
                                    : '<span class="st-back-ico">✕</span><span class="st-back-lbl">CLOSE</span>';
        closeTop.setAttribute('aria-label', bm.open ? 'Back to attacks' : 'Close the editor');
        closeTop.onclick = () => { if (bm.open) toggleBulletMaker(false); else setMakerMode(false); };
        dockDeck.appendChild(closeTop);
        // one toast host for every view, so messages also show in the ATTACKS list
        let status = dockDeck.querySelector('#kf-status');
        if (!status) { status = document.createElement('div'); status.id = 'kf-status'; }
        dockDeck.append(status);
        fitStage();
    }

    // ---- View transition: attacks list <-> attack editor ----
    let viewKey = '', viewAnim = null;
    function animateView() {
        const key = bm.open ? 'ed' : 'list';
        if (key === viewKey) return;
        const prev = viewKey;
        viewKey = key;
        if (viewAnim) { viewAnim.cancel(); viewAnim = null; }
        if (!prev || !window.__makerMode || !dockDeck.animate) return;
        if (window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        // slide forward into the editor, back out to the list
        const dir = bm.open ? 1 : -1;
        viewAnim = dockDeck.animate([{ transform: `translateX(${dir * 48}px)`, opacity: 0 }, { transform: 'none', opacity: 1 }],
            { duration: 300, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'none' });
        viewAnim.onfinish = viewAnim.oncancel = () => { viewAnim = null; fitStage(); };
    }

    function renderActiveTabDock() {
        closeEdPop();
        closeEnemyPop();
        closePartyPop();
        renderTabDockBase();
        decorateStudio();
        animateView();
    }

    // The editor deck is always fullscreen while the maker is on; outside the maker it is hidden with #dtm-ui.
    function positionDockDeck() {
        dockDeck.classList.toggle('studio', studio());
        if (studio()) {
            Object.assign(dockDeck.style, { left: '0px', top: '0px', visibility: '', pointerEvents: '' });
            return;
        }
        ui.classList.remove('in-studio');
        if (window.__stageRect) fitStage();
    }
    window.addEventListener('resize', positionDockDeck);

    // The bottom party-panel tabs are gone: the editor is always a fullscreen, tab-less studio.
    window.__drawMakerPartyTabs = function () { return; };

    // Mobile maker: the bottom of the screen belongs to the 3 tabs, so skip the game's flavor-text / menu box
    const _drawDialogueAreaGame = drawDialogueArea;
    drawDialogueArea = function () {
        if (window.__makerMode && isMobileMaker()) return;
        return _drawDialogueAreaGame();
    };

    // --- Toggle Mode ---
    function setMakerMode(enabled) {
        window.__makerMode = enabled;
        ui.style.display = enabled ? 'block' : 'none';
        playSfx(enabled ? 'menu_select' : 'attack_start');

        if (enabled) {
            if (!bm.open) bm._pickerOpen = true;
            ensureEditorEnemies(ensureConfig());
            syncRuntimeToConfig();
            positionDockDeck();
            renderActiveTabDock();
        } else {
            bm.open = false;
            bm.playing = false;
            bm.previewPlaying = false;
            bm._pickerOpen = true;
            closeEdPop();
            closeEnemyPop();
            closePartyPop();
            closeFilesModal();
            dockDeck.classList.remove('ed', 'editing', 'attacks');
            stShowChrome();
            positionDockDeck();
        }
    }

    playBadge.onclick = () => setMakerMode(true);
    // Lets the controller's BACK button close an open popup before it leaves the editor
    window.__makerClosePopups = () => {
        const f = closeFloatPanels();
        const a = closeEdPop(); const b = closeEnemyPop(); const c = closePartyPop(); const d = closeFilesModal();
        return a || b || c || d || f;
    };
    window.__dfmMaker = { setMakerMode, serializeIni, ensureConfig };

    // Used by the controller layer (LB / RB): jump to the previous / next attack of this turn.
    window.__makerCycleTab = function (dir) {
        if (!window.__makerMode) return;
        const cfg = ensureConfig();
        const curPhase = cfg.phases[selectedPhaseIdx] || cfg.phases[0];
        const pool = (curPhase.attacks.turns[selectedTurn] || []);
        if (!pool.length) { playSfx('menu_denied'); return; }
        const i = Math.max(0, pool.indexOf(selectedAttackFile));
        selectedAttackFile = pool[(i + dir + pool.length) % pool.length];
        bm.open = false;
        bm.previewPlaying = false;
        toggleBulletMaker(true);
    };

    window.addEventListener('keydown', (e) => {
        const tag = document.activeElement && document.activeElement.tagName;
        const isEditingText = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
        if ((e.key === 'Tab' && !isEditingText) || e.key === 'F2') {
            e.preventDefault();
            e.stopImmediatePropagation();
            setMakerMode(!window.__makerMode);
        }
    }, true);

    function syncRuntimeToConfig() {
        const cfg = ensureConfig();
        targetArena.w = cfg.arena.w || 180;
        targetArena.h = cfg.arena.h || 150;
        snapArenaToTarget();

        if (party) {
            party.forEach((m, i) => {
                const over = cfg.party[m.id];
                if (!over) return;
                if (over.name) m.name = String(over.name);
                if (over.maxHp !== undefined) { m.maxHp = Number(over.maxHp) || 0; m.hp = Math.min(m.hp, m.maxHp); }
                if (over.power !== undefined) m.power = Number(over.power) || 0;
                if (over.def !== undefined) m.def = Number(over.def) || 0;
                if (over.magic !== undefined) m.magic = Number(over.magic) || 0;
                const px = Number(over.x), py = Number(over.y);
                m.x = over.x !== undefined && Number.isFinite(px) ? px : PARTY_X;
                m.y = over.y !== undefined && Number.isFinite(py) ? py : PARTY_FEET_Y[i];
            });
        }

        if (enemies && cfg.enemies.length === enemies.length) {
            cfg.enemies.forEach((ec, i) => {
                const rt = enemies[i];
                const spriteChanged = rt.sprite !== ec.sprite || rt.frameW !== ec.frameW || rt.frameH !== ec.frameH;
                Object.assign(rt, {
                    name: ec.name, maxHp: ec.hp, hp: Math.min(rt.hp, ec.hp),
                    def: ec.def || 0, x: ec.x, y: ec.y, scale: ec.scale || 2,
                    sprite: ec.sprite, frameW: ec.frameW, frameH: ec.frameH,
                    acts: ec.acts, flavor: ec.flavor
                });
                if (spriteChanged) {
                    rt.asset = null;
                    setupEnemyVisuals(rt);
                }
                // No widescreen mode yet: an enemy can never sit outside the 640x480 game screen
                const cl = clampEnemyPos(rt, ec.x, ec.y);
                rt.x = ec.x = cl.x; rt.y = ec.y = cl.y;
            });
        }
    }

    // ========================================================================
    // INTEGRATED BULLET MAKER (RENDERS DIRECTLY INSIDE THE PARTY PANEL DECK)
    // ========================================================================
    function toggleBulletMaker(force) {
        bm.open = typeof force === 'boolean' ? force : !bm.open;
        if (bm.open) {
            bm._pickerOpen = true; // the attacks list is open again when we come back to it
            bm._panelOpen = false;
            bm._atkOpen = false;
            bm._modeKey = '';      // always start in the default editor for this attack's soul
            if (bm.emitters.length === 0) {
                bm.emitters.push({
                    x: Math.round(arena.w / 2), y: 20, pattern: 'radial',
                    count: 6, speed: 2.2, interval: 18, spread: 360,
                    color: '#ffffff', assetFile: '', size: 5
                });
            }
            if (selectedAttackFile) bm._saveName = selectedAttackFile.replace(/\.(gif|png|kf)$/i, '');
            kfLoadForSelection();
        } else {
            bm.previewPlaying = false;
            bm.playing = false;
            bm._autoMode = null;
            bm._trackSel = null;
            bm._panelOpen = false;
            bm._atkOpen = false;
            closeEdPop();
            closeEnemyPop();
        }
        playSfx(bm.open ? 'menu_select' : 'menu_back');
        positionDockDeck();
        renderActiveTabDock();
    }

    // ========================================================================
    // KEYFRAME STUDIO: objects + keyframes + timeline (replaces the frame painter)
    // ========================================================================
    const KF_LBL_W = 76;
    const KF_PAD = 10;   // small gutter so keys at frame 0 and at the last frame stay fully visible
    const KF_KIND_LABEL = { white: 'White (hurts)', cyan: 'Cyan (hurts if moving)', orange: 'Orange (hurts if still)', blue: 'Dark blue #0000ff (hurts; Yellow shots / Orange dash destroy it)', green: 'Green (heals a party member)', warn: 'Red (warning only)' };
    const kfEsc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const kfRound = v => Math.round(v * 100) / 100;
    const kfInt = (v, lo, hi, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };
    const kfNum = (v, lo, hi, d) => { const n = Number(v); return (Number.isFinite(n) && v !== '') ? Math.max(lo, Math.min(hi, n)) : d; };
    const kfObj = () => (bm.kf && bm.kf.objects[bm.sel]) || null;
    const kfDeepCopy = x => JSON.parse(JSON.stringify(x));

    // ---- Touch-first editor building blocks: cards, big steppers, pill buttons ----
    let edStyleReady = false;
    function edEnsureStyle() {
        if (edStyleReady) return;
        edStyleReady = true;
        const st = document.createElement('style');
        st.textContent = `
            .ed-panel{display:flex;flex-direction:column;gap:8px;font-size:12px;color:#ddd;min-height:0}
            .ed-hero{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-weight:bold;font-size:13px}
            .ed-card{border-radius:14px;padding:8px;background:linear-gradient(160deg,#14141f,#0a0a10);display:flex;flex-direction:column;gap:6px;border:12px solid transparent;border-image:url("GAME/ASSETS/btn.png") 6 fill repeat;image-rendering:pixelated}
            .ed-card.sel{border-color:#ffff00;box-shadow:0 0 14px rgba(255,255,0,.25)}
            .ed-card-head{display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:12px;font-weight:bold}
            .ed-steppers{display:flex;flex-wrap:wrap;gap:6px}
            .ed-step{display:flex;align-items:center;gap:3px;background:#0a0a12;border:1px solid #232333;border-radius:11px;padding:2px 3px;flex:1 1 128px;min-width:0}
            .ed-step label{font-size:10px;color:#99a;padding-left:4px;min-width:24px;letter-spacing:.5px}
            .ed-step button{width:36px;height:36px;flex:none;border-radius:9px;background-color:#16161f;color:#fff;font-size:19px;font-weight:bold;line-height:1;touch-action:manipulation;cursor:pointer;border:10px solid transparent;border-image:url("GAME/ASSETS/btn.png") 5 fill repeat;image-rendering:pixelated;padding:0}
            .ed-step button:hover{filter:sepia(1) saturate(20)}
            .ed-step button:active{background:#00ff21;color:#000;transform:scale(.94)}
            .ed-step input{width:100%;min-width:0;flex:1;text-align:center;border:0;background:transparent;color:#fff;font-size:15px;font-weight:bold;-moz-appearance:textfield}
            .ed-step input::-webkit-outer-spin-button,.ed-step input::-webkit-inner-spin-button{-webkit-appearance:none;margin:0}
            .ed-pill{min-height:38px;padding:6px 13px;border-radius:999px;background-color:#16161f;color:#eee;font-size:12px;font-weight:bold;touch-action:manipulation;cursor:pointer;flex:none;border:12px solid transparent;border-image:url("GAME/ASSETS/btn.png") 6 fill repeat;image-rendering:pixelated}
            .ed-pill:hover,.ed-pill.on{filter:sepia(1) saturate(20)}
            .ed-pill:active{transform:scale(.95)}
            .ed-pill.on{background:#000;color:#ffff00;border-color:transparent}
            .ed-pill.dark.on{background:#000;color:#ffff00;border-color:transparent;box-shadow:0 0 10px rgba(0,0,255,.65)}
            .ed-pill.danger{border-color:#ff4040;color:#ff6060}
            .ed-pill.big{min-height:46px;font-size:14px;padding:8px 18px}
            .ed-hint{display:none}
            .ed-empty{font-size:12px;color:#889;text-align:center;padding:16px;border:1px dashed #333;border-radius:14px}
            .ed-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
            .ch-cell{border-radius:6px;background:#111119;border:1px solid #2a2a3a;transition:background .1s, transform .1s, border-color .1s, box-shadow .1s}
            .ch-cell.now{border:2px solid #ffff00;background:#2a2a10}
            .ch-cell.on{background:#fff !important;box-shadow:0 0 10px rgba(255,255,255,.8)}
            .ch-cell.on.now{box-shadow:0 0 14px #ffff00}
            .ch-cell:active{transform:scale(1.25)}
            .ch-arrow{font-size:12px;font-weight:bold;color:#0a0a12;display:flex;align-items:center;justify-content:center;width:100%;height:100%}
            /* Mario-Maker-style left sidebar: SOUL MODE, BACKGROUND, editor tools */
            .ed-sb-lbl{display:none}
            .ed-sb-btn{position:relative;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:0;width:100%;min-height:46px;border-radius:13px;border:12px solid transparent;color:#fff;cursor:pointer;touch-action:manipulation;font-weight:bold;padding:4px;border-image:url("GAME/ASSETS/btn.png") 6 fill repeat;image-rendering:pixelated}
            .ed-sb-btn:hover,.ed-sb-btn.on{filter:sepia(1) saturate(20)}
            .ed-sb-btn:active{transform:scale(.95)}
            .ed-sb-btn .ico{position:relative;width:38px;height:38px;border-radius:11px;display:flex;align-items:center;justify-content:center;background:#1c1c28;font-size:24px;line-height:1;flex:none;overflow:hidden}
            .ed-sb-btn .ico img{position:absolute;inset:4px;width:30px;height:30px;object-fit:contain;image-rendering:pixelated}
            .ed-sb-btn .ico.ed-ico{inset:0;width:32px;height:32px;border-radius:0;background:transparent}
            .ed-sb-btn .ico.bgimg{background-size:cover;background-position:center;image-rendering:pixelated;font-size:0}
            .ed-sb-btn .cap{display:none}
            .ed-sb-btn.soul{border-color:var(--c,#666);box-shadow:0 0 12px -2px var(--c,#000)}
            .ed-sb-btn.soul .ico{color:var(--c,#fff);text-shadow:0 0 10px var(--c,#fff)}
            .ed-sb-btn.bg .ico{background-color:#1a1a26;color:#7a7a90;font-weight:bold;font-size:13px}
            .ed-sb-tools{display:flex;flex-direction:column;gap:5px}
            .ed-sb-tool{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;width:100%;min-height:42px;border-radius:12px;background-color:#16161f;color:#c8c8da;font-size:9px;font-weight:bold;letter-spacing:0;cursor:pointer;touch-action:manipulation;padding:4px 2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;border:6px solid transparent;border-image:url("GAME/ASSETS/btn.png") 3 fill repeat;image-rendering:pixelated}
            .ed-sb-tool:hover,.ed-sb-tool.on{filter:sepia(1) saturate(20)}
            .ed-sb-tool.on{color:#ffff00;box-shadow:0 0 10px rgba(255,255,0,.25)}
            .ed-sb-tool:active{transform:scale(.95)}
            .ed-sb-tool img{width:24px;height:24px;flex:none;object-fit:contain;image-rendering:pixelated}
            .ed-sb-tool img.red{filter:invert(8%) sepia(97%) saturate(7400%) hue-rotate(3deg) brightness(95%) contrast(115%)}
            .ed-sb-add{margin-top:auto;flex:none;width:100%;min-height:52px;border-radius:13px;background-color:#16161f;color:#00ff21;font-size:22px;font-weight:bold;line-height:1;cursor:pointer;touch-action:manipulation;border:12px solid transparent;border-image:url("GAME/ASSETS/btn.png") 6 fill repeat;image-rendering:pixelated}
            .ed-sb-add:hover{filter:sepia(1) saturate(20);color:#ffff00}
            .ed-sb-add:active{transform:scale(.95)}
            .ed-add-menu{position:fixed;z-index:3000;display:flex;flex-direction:column;gap:5px;min-width:150px;padding:7px;background:#0b0b11;border-radius:14px;box-shadow:0 12px 34px rgba(0,0,0,.7);pointer-events:auto;border:12px solid transparent;border-image:url("GAME/ASSETS/btn.png") 6 fill repeat;image-rendering:pixelated}
            .ed-add-hd{font-size:9px;letter-spacing:.5px;color:#8a8aa0;font-weight:bold;padding:0 4px 1px}
            .ed-add-item{display:flex;align-items:center;gap:8px;min-height:40px;padding:4px 10px;border-radius:10px;background-color:#16161f;color:#e6e6ee;font-size:11px;font-weight:bold;letter-spacing:.4px;cursor:pointer;touch-action:manipulation;text-align:left;border:12px solid transparent;border-image:url("GAME/ASSETS/btn.png") 6 fill repeat;image-rendering:pixelated}
            .ed-add-item:hover{filter:sepia(1) saturate(20);color:#ffff00}
            .ed-add-item:active{transform:scale(.97)}
            .ed-add-ico{flex:none;width:22px;height:22px;display:flex;align-items:center;justify-content:center;font-size:17px;line-height:1;color:var(--pc,#fff);text-shadow:0 0 8px var(--pc,#fff)}
            .ed-add-ico img{width:16px;height:16px;image-rendering:pixelated}
            .ed-grid-tog{flex:none;width:32px;height:32px;padding:0;border:0;border-radius:0;background:transparent url("GAME/ASSETS/ed_grid_tog.png") 0 0 / 100% 200% no-repeat;cursor:pointer;touch-action:manipulation;image-rendering:pixelated}
            .ed-grid-tog.on{background-position:0 0}
            .ed-grid-tog:not(.on){background-position:0 100%}
            .ed-grid-tog:active{transform:scale(.95)}
            @media (max-width:560px), (max-height:460px){
              .ed-side .ed-sb-tool img{width:18px;height:18px}
              .ed-grid-tog{width:26px;height:26px}
              .ed-sb-add{min-height:44px;font-size:16px}
            }
            .ed-sb-btn.dim{opacity:.5}
            .ed-sb-btn.atk .ico{color:#ffcc00;text-shadow:0 0 8px #ffcc00}
            .ed-sb-btn.atk.on{border-color:#ffcc00;box-shadow:0 0 12px -2px #ffcc00;background:#1c1705}
            .ed-sb-btn.file .ico{color:#00ff21;text-shadow:0 0 8px #00ff21}
            /* ATTACKS view: big tap cards for phases, turns and attacks */
            .ed-atk-list{display:flex;flex-direction:column;gap:6px}
            .ed-atk{display:flex;align-items:center;gap:8px;width:100%;padding:7px 8px;border-radius:14px;background-color:#16161f;color:#fff;cursor:pointer;text-align:left;touch-action:manipulation;border:12px solid transparent;border-image:url("GAME/ASSETS/btn.png") 6 fill repeat;image-rendering:pixelated}
            .ed-atk:hover{filter:sepia(1) saturate(20)}
            .ed-atk:active{transform:scale(.98)}
            .ed-atk-ico{position:relative;flex:none;width:36px;height:36px;border-radius:11px;display:flex;align-items:center;justify-content:center;background:#08080e;color:var(--c,#ffff00);font-size:20px;text-shadow:0 0 8px var(--c,#ffff00)}
            .ed-atk-ico img{position:absolute;inset:3px;width:30px;height:30px;object-fit:contain;image-rendering:pixelated;background:#08080e;border-radius:8px}
            .ed-atk-txt{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}
            .ed-atk-txt b{font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
            .ed-atk-txt small{font-size:10px;color:#99a;letter-spacing:.3px}
            .ed-atk-go{flex:none;color:#ffff00;font-size:16px;padding:0 4px}
            .ed-atk.add .ed-atk-ico{color:#00ff21;text-shadow:0 0 8px #00ff21}
            .ed-details{border:2px solid #232335;border-radius:14px;padding:6px 8px;background:#0a0a12}
            .ed-details summary{cursor:pointer;font-size:11px;font-weight:bold;letter-spacing:.5px;color:#9aa;padding:4px 2px;touch-action:manipulation}
            .ed-details[open] summary{color:#ffff00;margin-bottom:4px}
            .ed-details .dtm-field label{flex-basis:78px}
            /* FILES modal */
            .ed-files{position:fixed;inset:0;z-index:60;background:rgba(0,0,0,.72);display:none;align-items:center;justify-content:center;padding:10px;pointer-events:auto}
            .ed-files.open{display:flex}
            .ed-files-card{width:min(860px,100%);max-height:100%;display:flex;flex-direction:column;gap:8px;background:#0b0b11;border-radius:18px;box-shadow:0 18px 60px rgba(0,0,0,.8);padding:12px;border:12px solid transparent;border-image:url("GAME/ASSETS/btn.png") 6 fill repeat;image-rendering:pixelated}
            .ed-files-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
            .ed-files-head b{color:#00ff21;font-size:13px;letter-spacing:.5px}
            .ed-files-cols{display:flex;gap:10px;min-height:0;flex:1}
            .ed-files-col{flex:1;min-width:0;min-height:0;display:flex;flex-direction:column;gap:7px;overflow-y:auto;font-size:12px;color:#ddd}
            .ed-file-row{display:flex;align-items:center;gap:8px}
            .ed-file-row label{flex:0 0 86px;color:#bbb;font-size:12px}
            .ed-file-row input{flex:1;min-width:0;background:#0d0d14;color:#fff;border:2px solid #555;border-radius:9px;padding:6px 8px;min-height:34px;font-size:12px;outline:none}
            .ed-file-row input:focus{border-color:#ffff00}
            .ed-file-row input[type=file]{color:#aaa;font-size:11px;padding:4px}
            .ed-files-col textarea{flex:1;min-height:170px;width:100%;background:#08080c;color:#0f0;border:2px solid #444;border-radius:12px;font-size:11px;resize:none;padding:6px;outline:none}
            @media (max-width:640px){.ed-files-cols{flex-direction:column;overflow-y:auto}.ed-files-col{overflow:visible;flex:none}}
            /* on-screen popups: soul picker, background picker, enemy settings */
            .ed-pop,.en-pop{position:fixed;left:0;top:0;display:none;z-index:40;pointer-events:auto;background:#0b0b11;border-radius:18px;box-shadow:0 14px 44px rgba(0,0,0,.7);padding:12px;color:#fff;max-width:min(364px,calc(100vw - 16px));max-height:calc(100vh - 16px);overflow-y:auto;border:12px solid transparent;border-image:url("GAME/ASSETS/btn.png") 6 fill repeat;image-rendering:pixelated}
            .ed-pop h3{margin:0 0 3px;font-size:13px;color:#ffff00;letter-spacing:.6px}
            .ed-pop .sub{font-size:10px;color:#99a;line-height:1.4;margin-bottom:9px}
            .ed-pop .sub b{color:#ddd}
            .ed-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}
            .ed-soul-opt{display:flex;flex-direction:column;align-items:center;gap:3px;padding:8px 4px;border-radius:14px;background-color:#16161f;color:#fff;cursor:pointer;touch-action:manipulation;border:12px solid transparent;border-image:url("GAME/ASSETS/btn.png") 6 fill repeat;image-rendering:pixelated}
            .ed-soul-opt:hover,.ed-soul-opt.on{filter:sepia(1) saturate(20)}
            .ed-soul-opt .glyph{position:relative;width:34px;height:34px;display:flex;align-items:center;justify-content:center;font-size:26px;line-height:1;color:var(--c,#fff);text-shadow:0 0 10px var(--c,#fff)}
            .ed-soul-opt .glyph img{position:absolute;inset:1px;width:32px;height:32px;object-fit:contain;image-rendering:pixelated}
            .ed-soul-opt .nm{font-size:11px;font-weight:bold;letter-spacing:.5px}
            .ed-soul-opt .ds{font-size:9px;color:#99a;text-align:center;line-height:1.25}
            .ed-soul-opt.on{box-shadow:0 0 14px -2px var(--c,#ffff00)}
            .ed-soul-opt:active{transform:scale(.95)}
            .ed-bg-list{display:flex;flex-direction:column;gap:6px;max-height:min(280px,46vh);overflow-y:auto}
            .ed-bg-opt{display:flex;align-items:center;gap:10px;width:100%;min-height:46px;padding:5px 8px;border-radius:12px;background-color:#16161f;color:#fff;font-size:12px;font-weight:bold;cursor:pointer;touch-action:manipulation;text-align:left;border:12px solid transparent;border-image:url("GAME/ASSETS/btn.png") 6 fill repeat;image-rendering:pixelated}
            .ed-bg-opt:hover,.ed-bg-opt.on{filter:sepia(1) saturate(20)}
            .ed-bg-opt .thumb{flex:none;width:58px;height:34px;border-radius:8px;background:#1c1c28 center/cover no-repeat;image-rendering:pixelated;border:1px solid #333}
            .ed-bg-opt .nm{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
            .ed-bg-opt.on{border-color:#ffff00;color:#ffff00;background:#1e1e00}
            .ed-bg-opt:active{transform:scale(.98)}
            .ed-bg-manual{min-height:38px;border-radius:10px;border:2px solid #343446;background:#12121c;color:#fff;padding:5px 9px;font-size:12px;outline:none;user-select:text;-webkit-user-select:text}
            .ed-bg-manual:focus{border-color:#ffff00}
            .en-pop{width:min(288px,calc(100vw - 16px))}
            .en-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:4px}
            .en-head b{font-size:13px;color:#ffff00;letter-spacing:.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
            .en-x{flex:none;width:34px;height:34px;border-radius:10px;background-color:#16161f;color:#ff6060;font-weight:bold;font-size:14px;cursor:pointer;touch-action:manipulation;border:10px solid transparent;border-image:url("GAME/ASSETS/btn.png") 5 fill repeat;image-rendering:pixelated}
            .en-x:hover{filter:sepia(1) saturate(20)}
            .en-x:active{background:#ff4040;color:#000}
            .ep-row{display:flex;align-items:center;gap:6px;margin-top:6px;font-size:10px;font-weight:bold;letter-spacing:.4px;color:#99a}
            .ep-row span{flex:none;min-width:38px}
            .ep-row input{flex:1;min-width:0;min-height:36px;border-radius:10px;border:2px solid #343446;background:#12121c;color:#fff;padding:4px 8px;font-size:13px;font-weight:bold;outline:none;user-select:text;-webkit-user-select:text;-moz-appearance:textfield}
            .ep-row input:focus{border-color:#ffff00}
            .ep-row input[type=number]{max-width:92px}
            .ep-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:10px}
            #dtm-dock-deck.ed .dtm-btn,#dtm-dock-deck.menu .dtm-btn{min-height:38px;border-radius:10px}
            #dtm-dock-deck.ed select,#dtm-dock-deck.menu select,#dtm-dock-deck.ed input[type=text],#dtm-dock-deck.menu input[type=text]{min-height:34px;border-radius:9px}
            @media (pointer:coarse){
                #dtm-dock-deck.ed .dtm-btn{min-height:44px}
                .ed-step button{width:42px;height:42px}
                .ed-pill{min-height:44px}
                .en-x{width:42px;height:42px}
                .ep-row input,.ed-bg-manual{min-height:42px;font-size:16px}
            }
        `;
        document.head.appendChild(st);
    }
    // Big − [value] + control. Same data-* attributes as the old plain number input.
    const edStep = (label, attrs, value, step = 1, lo = -9999, hi = 9999, title = '') => {
        const a = Object.entries(attrs).map(([k, v]) => `${k}="${kfEsc(v)}"`).join(' ');
        return `<div class="ed-step" ${title ? `title="${kfEsc(title)}"` : ''}><label>${label}</label>
            <button type="button" data-nudge="-1" data-step="${step}" data-lo="${lo}" data-hi="${hi}" aria-label="${kfEsc(label)} minus">−</button>
            <input type="number" ${a} value="${value}" step="${step}" min="${lo}" max="${hi}">
            <button type="button" data-nudge="1" data-step="${step}" data-lo="${lo}" data-hi="${hi}" aria-label="${kfEsc(label)} plus">+</button></div>`;
    };
    // The + / − buttons type into their number input and fire input + change, so the panel's own handlers run.
    const edWireNudges = root => root.querySelectorAll('.ed-step button[data-nudge]').forEach(btn => {
        btn.onclick = () => {
            const inp = btn.parentNode.querySelector('input');
            if (!inp) return;
            const lo = btn.dataset.lo !== undefined ? Number(btn.dataset.lo) : -Infinity;
            const hi = btn.dataset.hi !== undefined ? Number(btn.dataset.hi) : Infinity;
            const cur = Number(inp.value) || 0;
            inp.value = Math.max(lo, Math.min(hi, cur + Number(btn.dataset.nudge) * (Number(btn.dataset.step) || 1)));
            inp.dispatchEvent(new Event('input', { bubbles: true }));
            inp.dispatchEvent(new Event('change', { bubbles: true }));
        };
    });

    // ---- Popups: soul picker, background picker (left sidebar) and enemy settings (right-click / long-press) ----
    const kfBgUrlCache = new Map();
    function kfBgUrl(name) {
        if (!name) return DEFAULT_BG_PATH;
        if (kfBgUrlCache.has(name)) return kfBgUrlCache.get(name);
        let url = '';
        const f = findModFile(name);
        if (f && window.URL && URL.createObjectURL) {
            try { url = URL.createObjectURL(f); } catch (_) { url = ''; }
        }
        if (!url) url = modUrlCandidates(name, 'bg')[0];
        kfBgUrlCache.set(name, url);
        return url;
    }
    const edPopOpen = () => edPop.style.display !== 'none';
    function closeEdPop() {
        const was = edPopOpen();
        edPop.style.display = 'none'; edPop.innerHTML = ''; edPopFor = '';
        return was;
    }
    const enemyPopOpen = () => enPopIdx >= 0 && enPop.style.display !== 'none';
    let enemyHold = null;
    function clearEnemyHold() { if (enemyHold) { clearTimeout(enemyHold.timer); enemyHold = null; } }
    function closeEnemyPop() {
        const was = enemyPopOpen();
        enPopIdx = -1; enPop.style.display = 'none'; enPop.innerHTML = '';
        clearEnemyHold();
        return was;
    }
    function startEnemyHold(i) {
        clearEnemyHold();
        enemyHold = { idx: i, timer: setTimeout(() => {
            enemyHold = null;
            if (dragTarget && dragTarget.type === 'enemy' && dragTarget.idx === i && !dragTarget.moved) {
                dragTarget = null;
                openEnemyPop(i);
            }
        }, 480) };
    }
    // Popup submenus grow out of the square toolbar button they come from and tween to their full box.
    const POP_TWEEN_MS = 240;
    function popTween(el, anchor) {
        if (!el || !el.animate) return;
        if (window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        const a = anchor && anchor.left !== undefined ? anchor : (anchor && anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : null);
        if (!a || !a.width || !a.height) return;
        if (el._popTween) { try { el._popTween.cancel(); } catch (_) {} el._popTween = null; }
        const fr = el.getBoundingClientRect();
        if (!fr.width || !fr.height) return;
        const side = Math.max(16, Math.round(Math.min(a.width, a.height)));
        const ox = a.left + a.width / 2, oy = a.top + a.height / 2;
        const prevOverflow = el.style.overflow;
        el.style.overflow = 'hidden';
        const anim = el.animate([
            { left: `${ox - side / 2}px`, top: `${oy - side / 2}px`, width: `${side}px`, height: `${side}px` },
            { left: `${fr.left}px`, top: `${fr.top}px`, width: `${fr.width}px`, height: `${fr.height}px` }
        ], { duration: POP_TWEEN_MS, easing: 'cubic-bezier(.2,.8,.2,1)' });
        el._popTween = anim;
        const done = () => {
            if (el._popTween !== anim) return;
            el._popTween = null;
            if (el.style.overflow === 'hidden') el.style.overflow = prevOverflow;
        };
        anim.onfinish = done;
        anim.oncancel = done;
    }
    function openEdPop(anchor, html, cls, forWhat) {
        edEnsureStyle();
        closeEnemyPop();
        closePartyPop();
        edPop.className = 'ed-pop' + (cls ? ' ' + cls : '');
        edPop.innerHTML = html;
        edPopFor = forWhat || '';
        edPop.style.display = 'block';
        edPop.style.visibility = 'hidden';
        const r = anchor.getBoundingClientRect();
        const w = edPop.offsetWidth, h = edPop.offsetHeight;
        let left = r.right + 8;
        if (left + w > window.innerWidth - 8) left = r.left - w - 8;
        if (left < 8) left = Math.max(8, window.innerWidth - w - 8);
        let top = r.top - 4;
        if (top + h > window.innerHeight - 8) top = window.innerHeight - h - 8;
        if (top < 8) top = 8;
        edPop.style.left = Math.round(left) + 'px';
        edPop.style.top = Math.round(top) + 'px';
        edPop.style.visibility = '';
        popTween(edPop, r);
    }

    // SOUL MODE picker (left sidebar). Edits the selected attack only; an incompatible board is cleared.
    const ED_SOUL_DESC = { red: 'Dodge bullets', blue: 'Jump on platforms', green: 'Shield vs notes', orange: 'Dash through walls', yellow: 'Shoot dark blue', purple: 'Slide on web lines' };
    function edCurrentSoul() {
        const cfg = ensureConfig();
        if (!selectedAttackFile && SOUL_MODES.includes(bm._pendingSoul)) return bm._pendingSoul;
        return soulModeOf(selectedAttackFile ? (cfg.attackMeta[selectedAttackFile.toLowerCase()] || {}) : {});
    }
    function kfBoardCounts(kf) {
        const md = (kf && kf.modeData) || {};
        return {
            objects: kf && kf.objects ? kf.objects.length : 0,
            platforms: md.blue && md.blue.platforms ? md.blue.platforms.length : 0,
            notes: md.green && md.green.notes ? md.green.notes.length : 0,
            rows: md.orange && md.orange.rows ? md.orange.rows.length : 0,
            targets: md.yellow && md.yellow.targets ? md.yellow.targets.length : 0
        };
    }
    // Can the board on the stage stay when the attack switches to this soul mode?
    function kfSoulFits(soul, c) {
        const only = keep => ['objects', 'platforms', 'notes', 'rows', 'targets'].every(k => k === keep || !c[k]);
        if (soul === 'green') return only('notes');
        if (soul === 'orange') return c.platforms === 0 && c.notes === 0 && c.targets === 0 && (c.rows > 0 || c.objects === 0);
        if (soul === 'blue') return c.notes === 0 && c.rows === 0 && c.targets === 0;
        if (soul === 'yellow') return c.platforms === 0 && c.notes === 0 && c.rows === 0;
        return c.platforms === 0 && c.notes === 0 && c.rows === 0 && c.targets === 0;   // red / purple: keyframes only
    }
    function applySoulMode(m) {
        if (!SOUL_MODES.includes(m)) return;
        const cfg = ensureConfig();
        const prev = edCurrentSoul();
        if (m === prev) return;
        const counts = kfBoardCounts(bm.kf);
        const empty = !counts.objects && !counts.platforms && !counts.notes && !counts.rows && !counts.targets;
        const clear = !empty && !kfSoulFits(m, counts);
        if (clear) {
            bm.kf = { v: 1, clip: !!(bm.kf && bm.kf.clip), objects: [], modeData: kfEmptyModeData() };
            if (m === 'red' || m === 'purple' || m === 'blue') bm.kf.objects = [kfMakeObject('circle', 0, 1)];
            bm.sel = 0;
        }
        if (selectedAttackFile) {
            const key = selectedAttackFile.toLowerCase();
            const meta = cfg.attackMeta[key] || (cfg.attackMeta[key] = { file: selectedAttackFile, damage: bm.damage, duration: bm.duration, boxW: Math.round(arena.w), boxH: Math.round(arena.h) });
            meta.soulMode = m;
            // Commit a cleared board right away, so leaving the editor without Save cannot bring the old board back
            if (clear) meta.kfData = kfNormalize(kfPlain(bm.kf));
        } else {
            bm._pendingSoul = m;
        }
        bm._modeKey = '';          // start again in the default editor for the new soul
        bm._autoMode = null;       // let the new editor start its own preview
        bm.edSel = null; bm._trackSel = null; bm._chCol = null;
        bm.green8Way = undefined;  // read again from the attack settings
        bm.t = 0; bm.playing = false;
        playSfx(clear ? 'menu_back' : 'menu_select');
        renderActiveTabDock();
        if (clear) kfToast(`BOARD CLEARED FOR ${m.toUpperCase()} SOUL`);
    }
    function openSoulPicker(anchor) {
        const cur = edCurrentSoul();
        openEdPop(anchor, `<h3>SOUL MODE</h3>
            <div class="sub">For <b>${kfEsc(selectedAttackFile || 'this new attack')}</b> only. If the new soul cannot use what is on the board, the board is cleared.</div>
            <div class="ed-grid">${SOUL_MODES.map(m => `
                <button type="button" class="ed-soul-opt ${m === cur ? 'on' : ''}" data-soul="${m}" style="--c:${SOUL_COLORS[m]}">
                    <span class="glyph"><img src="${SOUL_SPRITE_BASE}${m}.png" alt=""></span>
                    <span class="nm">${m.toUpperCase()}</span><span class="ds">${ED_SOUL_DESC[m] || ''}</span>
                </button>`).join('')}</div>`, 'soul-pop', 'soul');
        edPop.querySelectorAll('[data-soul]').forEach(b => b.onclick = () => { closeEdPop(); applySoulMode(b.dataset.soul); });
    }

    // BACKGROUND picker (left sidebar): default, mod BG/ image files, or a typed file name
    function applyBg(name) {
        const cfg = ensureConfig();
        cfg.background = String(name || '').trim();
        delete cfg.bg;   // the short alias from the INI must not override the new pick
        setBattleBackground(cfg.background || null);
        playSfx('menu_select');
        closeEdPop();
        renderActiveTabDock();
    }
    function openBgPicker(anchor) {
        const cfg = ensureConfig();
        const curVal = cfg.background || cfg.bg || '';
        const cur = curVal.toLowerCase();
        const list = [{ value: '', label: 'Default background' }];
        const seen = new Set(['']);
        for (const k of modFiles.keys()) {
            const n = k.replace(/\\/g, '/');
            if (!/^bg\//.test(n) || !/\.(gif|png|jpe?g|webp|bmp)$/i.test(n) || seen.has(n)) continue;
            seen.add(n); list.push({ value: n, label: n.slice(3) });
        }
        if (curVal && !seen.has(cur)) list.unshift({ value: curVal, label: curVal.replace(/^bg\//i, '') });
        openEdPop(anchor, `<h3>BACKGROUND</h3><div class="sub">Battle background. Files come from the mod BG/ folder.</div>
            <div class="ed-bg-list" id="ed-bg-list"></div>
            <div class="ed-row" style="margin-top:8px; gap:6px;">
                <input type="text" class="ed-bg-manual" id="ed-bg-manual" placeholder="or type a file, e.g. BG/glitch.gif" style="flex:1; min-width:0;">
                <button type="button" class="ed-pill" id="ed-bg-apply">Set</button>
            </div>`, 'bg-pop', 'bg');
        const listEl = edPop.querySelector('#ed-bg-list');
        list.forEach(b => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'ed-bg-opt' + (cur === b.value.toLowerCase() ? ' on' : '');
            const th = document.createElement('span'); th.className = 'thumb';
            const url = kfBgUrl(b.value);
            if (url) th.style.backgroundImage = `url("${String(url).replace(/["\\]/g, '\\$&')}")`;
            const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = b.label;
            btn.append(th, nm);
            btn.onclick = () => applyBg(b.value);
            listEl.appendChild(btn);
        });
        edPop.querySelector('#ed-bg-apply').onclick = () => applyBg(edPop.querySelector('#ed-bg-manual').value);
        edPop.querySelector('#ed-bg-manual').onkeydown = e => { if (e.key === 'Enter') applyBg(e.target.value); };
    }

    // ENEMY settings popup: right-click an enemy or hold (long-press) it on the stage
    function placeEnemyPop() {
        if (!enemyPopOpen()) return;
        const en = enemies[enPopIdx] || ensureConfig().enemies[enPopIdx];
        if (!en) return;
        const ew = en.asset ? en.asset.w * (en.scale || 2) : 44;
        const eh = en.asset ? en.asset.h * (en.scale || 2) : 44;
        const cx = (en.x + ew / 2) * scale + offsetX;
        const cy = (en.y + eh / 2) * scale + offsetY;
        const pw = enPop.offsetWidth, ph = enPop.offsetHeight;
        let left = cx + 24;
        if (left + pw > window.innerWidth - 8) left = cx - pw - 24;
        left = Math.max(8, Math.min(window.innerWidth - pw - 8, left));
        const top = Math.max(8, Math.min(window.innerHeight - ph - 8, cy - ph / 2));
        enPop.style.left = Math.round(left) + 'px';
        enPop.style.top = Math.round(top) + 'px';
    }
    function openEnemyPop(i) {
        const cfg = ensureConfig();
        if (!cfg.enemies[i]) return;
        edEnsureStyle();
        clearEnemyHold();
        if (edPopOpen()) closeEdPop();
        if (partyPopOpen()) closePartyPop();
        enPopIdx = i;
        selectedEnemyIdx = i;
        renderEnemyPop();
        enPop.style.display = 'block';
        placeEnemyPop();
        {
            const en = cfg.enemies[i];
            const ew = en.asset ? en.asset.w * (en.scale || 2) : 44;
            const eh = en.asset ? en.asset.h * (en.scale || 2) : 44;
            const cx = (en.x + ew / 2) * scale + offsetX, cy = (en.y + eh / 2) * scale + offsetY;
            const side = Math.max(18, Math.min(ew, eh) * scale);
            popTween(enPop, { left: cx - side / 2, top: cy - side / 2, width: side, height: side });
        }
        playSfx('menu_select');
    }
    function renderEnemyPop() {
        const cfg = ensureConfig();
        const en = cfg.enemies[enPopIdx];
        if (!en) { closeEnemyPop(); return; }
        const imgs = [...new Set([...modFiles.keys()].filter(k => /\.(png|gif)$/i.test(k)).map(k => k.split('/').pop()))].sort();
        enPop.innerHTML = `
            <div class="en-head"><b id="ep-ttl"></b><button type="button" class="en-x" id="ep-close" aria-label="Close">✕</button></div>
            <div class="ep-row"><span>NAME</span><input type="text" id="ep-name" maxlength="24" value="${kfEsc(en.name)}"></div>
            <div class="ep-row"><span>HP</span><input type="number" id="ep-hp" min="1" step="10" value="${en.hp ?? 100}"><span>DEF</span><input type="number" id="ep-def" min="0" step="1" value="${en.def ?? 0}"></div>
            <div class="ep-row"><span>X</span><input type="number" id="ep-x" step="5" value="${Math.round(en.x ?? 0)}"><span>Y</span><input type="number" id="ep-y" step="5" value="${Math.round(en.y ?? 0)}"></div>
            <div class="ep-row"><span>SPRITE</span><input type="text" id="ep-spr" list="ep-img-list" value="${kfEsc(en.sprite || '')}" placeholder="boss.gif"><datalist id="ep-img-list">${imgs.map(n => `<option value="${kfEsc(n)}">`).join('')}</datalist></div>
            <div class="ep-row"><span>SCALE</span><input type="number" id="ep-scl" min="0.5" max="8" step="0.5" value="${en.scale || 2}"></div>
            <div class="ep-row"><span>ACTs</span><input type="text" id="ep-acts" value="${kfEsc((en.acts || []).join(', '))}" placeholder="Check, Flatter"></div>
            <div class="ep-foot">
                <button type="button" class="ed-pill danger" id="ep-del"${cfg.enemies.length <= 1 ? ' disabled style="opacity:.35;"' : ''}>Remove enemy</button>
                <button type="button" class="ed-pill on" id="ep-done">Done</button>
            </div>`;
        const q = id => enPop.querySelector(id);
        const sync = () => syncRuntimeToConfig();
        const setTtl = () => { q('#ep-ttl').textContent = `ENEMY ${enPopIdx + 1} · ${en.name.toUpperCase()}`; };
        setTtl();
        q('#ep-close').onclick = () => closeEnemyPop();
        q('#ep-done').onclick = () => closeEnemyPop();
        q('#ep-name').oninput = e => { en.name = e.target.value.slice(0, 24) || 'Enemy'; setTtl(); sync(); };
        q('#ep-hp').oninput = e => { const v = Math.round(Number(e.target.value)); if (e.target.value !== '' && Number.isFinite(v) && v >= 1) { en.hp = v; sync(); } };
        q('#ep-def').oninput = e => { const v = Math.round(Number(e.target.value)); if (e.target.value !== '' && Number.isFinite(v) && v >= 0) { en.def = v; sync(); } };
        q('#ep-x').oninput = e => { const v = Number(e.target.value); if (e.target.value !== '' && Number.isFinite(v)) { en.x = clampEnemyPos(en, v, en.y ?? 0).x; sync(); } };
        q('#ep-x').onchange = e => { e.target.value = Math.round(en.x ?? 0); };
        q('#ep-y').oninput = e => { const v = Number(e.target.value); if (e.target.value !== '' && Number.isFinite(v)) { en.y = clampEnemyPos(en, en.x ?? 0, v).y; sync(); } };
        q('#ep-y').onchange = e => { e.target.value = Math.round(en.y ?? 0); };
        q('#ep-spr').onchange = e => { en.sprite = e.target.value.trim(); sync(); };
        q('#ep-scl').oninput = e => { const v = Number(e.target.value); if (Number.isFinite(v) && v >= 0.25 && v <= 8) { en.scale = v; sync(); } };
        q('#ep-acts').oninput = e => {
            en.acts = e.target.value.split(',').map(s => s.trim()).filter(Boolean);
            en.acts.forEach(a => { if (!cfg.acts[a.toLowerCase()]) cfg.acts[a.toLowerCase()] = { name: a, mercy: 50, tired: false, text: `* You used ${a}!` }; });
            sync();
        };
        q('#ep-del').onclick = () => {
            if (cfg.enemies.length <= 1) return;
            cfg.enemies.splice(enPopIdx, 1);
            closeEnemyPop();
            selectedEnemyIdx = 0;
            initBattle();
            playSfx('menu_back');
            renderActiveTabDock();
        };
    }
    // Mods without [ENEMY] sections use the game's built-in enemies; copy them in so the editor can edit them.
    function ensureEditorEnemies(cfg) {
        if (cfg.enemies.length || !enemies || !enemies.length) return;
        cfg.enemies = enemies.map(e => ({
            name: e.name, hp: e.maxHp ?? e.hp ?? 100, def: e.def || 0, x: e.x, y: e.y, scale: e.scale || 2,
            sprite: e.sprite || '', frameW: e.frameW || 0, frameH: e.frameH || 0, fps: e.fps || 8,
            anims: e.anims || {}, flavor: Array.isArray(e.flavor) ? [...e.flavor] : ['* An enemy draws near!'],
            acts: Array.isArray(e.acts) ? [...e.acts] : ['Check', 'Flatter'], canTire: e.canTire !== false
        }));
    }

    // Hover tooltips: any element with data-tip shows its short label in a small box next to it.
    // The box hides when the pointer moves to anything else, so the editor stays text-free.
    (function initEditorTips() {
        const tip = document.createElement('div');
        tip.id = 'ed-tip';
        document.body.appendChild(tip);
        let cur = null;
        const place = el => {
            const r = el.getBoundingClientRect();
            const tw = tip.offsetWidth, th = tip.offsetHeight;
            let x = r.right + 8, y = r.top + r.height / 2 - th / 2;
            if (x + tw > innerWidth - 6) x = Math.max(6, r.left - tw - 8);   // right bar: show on the left
            if (y + th > innerHeight - 6) y = innerHeight - th - 6;
            if (y < 6) y = 6;
            tip.style.left = Math.round(x) + 'px';
            tip.style.top = Math.round(y) + 'px';
        };
        const hide = () => { cur = null; tip.style.display = 'none'; };
        const check = e => {
            const t = e.target;
            if (!t || t === tip || (t.closest && t.closest('#ed-tip'))) return;
            const el = t.closest ? t.closest('[data-tip]') : null;
            if (el && el.getAttribute('data-tip')) {
                if (el !== cur) { cur = el; tip.textContent = el.getAttribute('data-tip'); tip.style.display = 'block'; place(el); }
                else if (tip.style.display !== 'block') { tip.style.display = 'block'; place(el); }
            } else if (cur) hide();
        };
        document.addEventListener('pointermove', check, { passive: true, capture: true });
        document.addEventListener('pointerover', check, { passive: true, capture: true });
        window.addEventListener('pointerdown', hide, true);
        window.addEventListener('blur', hide);
        window.addEventListener('scroll', hide, true);
    })();

    // The + Add button offers what can be added in the current view (bullet / rect / sprite, enemy, ...).
    // One button instead of a row of buttons, so the sidebar stays short.
    let addMenu = null, addMenuFor = null;
    function closeAddMenu() {
        if (addMenu) { addMenu.remove(); addMenu = null; addMenuFor = null; }
    }
    function toggleAddMenu(anchor) {
        if (addMenuFor === anchor) { closeAddMenu(); return; }
        closeAddMenu();
        edEnsureStyle();
        const list = edPalette();
        if (!list.length) { kfToast('OPEN AN ATTACK TO ADD OBJECTS'); return; }
        const menu = document.createElement('div');
        menu.id = 'ed-add-menu';
        menu.className = 'ed-add-menu';
        // Clicks inside the menu must not reach the game stage or the editor's outside-click handlers
        menu.addEventListener('pointerdown', e => e.stopPropagation());
        menu.addEventListener('mousedown', e => e.stopPropagation());
        menu.addEventListener('click', e => e.stopPropagation());
        const add = (ico, label, color, fn) => {
            const b = document.createElement('button');
            b.type = 'button'; b.className = 'ed-add-item';
            b.style.setProperty('--pc', color);
            b.innerHTML = `<span class="ed-add-ico">${ico}</span><span class="ed-add-lbl">${label}</span>`;
            b.onclick = e => { e.stopPropagation(); closeAddMenu(); fn(); };
            menu.appendChild(b);
        };
        const hd = document.createElement('div'); hd.className = 'ed-add-hd'; hd.textContent = 'ADD';
        menu.appendChild(hd);
        list.forEach(([ico, label, color, fn]) => add(ico, 'ADD ' + label, color, fn));
        document.body.appendChild(menu);
        addMenu = menu; addMenuFor = anchor;
        const r = anchor.getBoundingClientRect();
        const mw = menu.offsetWidth, mh = menu.offsetHeight;
        let x = r.right + 8, y = r.bottom - mh;
        if (x + mw > innerWidth - 6) x = Math.max(6, r.left - mw - 8);
        if (y + mh > innerHeight - 6) y = innerHeight - mh - 6;
        if (y < 6) y = 6;
        menu.style.left = Math.round(x) + 'px';
        menu.style.top = Math.round(y) + 'px';
        popTween(menu, r);
        playSfx('menu_move');
    }
    // Close the menu on a press anywhere else. The + button itself toggles it in its own click handler.
    document.addEventListener('pointerdown', e => {
        if (!addMenu) return;
        const t = e.target;
        if (t && t.closest && (t.closest('#ed-add-menu') || t.closest('#ed-add-btn'))) return;
        closeAddMenu();
    }, true);
    window.addEventListener('resize', closeAddMenu);

    // Grid snap toggle: top sprite of the 32x64 icon = on, bottom sprite = off
    function syncGridTog() {
        document.querySelectorAll('.ed-grid-tog').forEach(b => {
            b.classList.toggle('on', snapToGrid);
            b.title = `Grid snap: ${snapToGrid ? 'on' : 'off'}`;
            b.setAttribute('data-tip', b.title);
            b.setAttribute('aria-pressed', String(snapToGrid));
        });
    }

    // Shared left sidebar for every editor view: SOUL MODE, BACKGROUND, ATTACKS, FILES and the editor tools.
    function edMountSidebar(cols, opts) {
        const cfg = ensureConfig();
        const editing = !!bm.open;
        const bgName = cfg.background || cfg.bg || '';
        const bgUrl = kfBgUrl(bgName);
        const side = document.createElement('aside');
        side.className = 'ed-side st-hideable';
        side.id = 'ed-side';
        side.dataset.side = 'left';
        side.innerHTML = `
            <button type="button" class="ed-sb-btn soul ${editing ? '' : 'dim'}" id="ed-soul-btn" style="--c:${SOUL_COLORS[opts.soul]}" data-tip="${editing ? `Soul: ${opts.soul} — pick the soul mode` : `Soul: ${opts.soul} — open an attack to change it`}" aria-label="Soul mode">
                <span class="ico"><img src="${SOUL_SPRITE_BASE}${opts.soul}.png" alt=""></span>
            </button>
            <button type="button" class="ed-sb-btn bg" id="ed-bg-btn" data-tip="${bgName ? `Background: ${kfEsc(bgName.split('/').pop())}` : 'Background: default — pick one'}">
                <span class="ico"><img class="ed-ico" src="GAME/ASSETS/ed_bg.png" alt=""></span>
            </button>
            <button type="button" class="ed-sb-btn atk ${editing ? '' : (bm._pickerOpen === false ? '' : 'on')}" id="ed-attacks-btn" data-tip="Attacks list">
                <span class="ico"><img class="ed-ico" src="GAME/ASSETS/ed_attacks.png" alt=""></span>
            </button>
            <button type="button" class="ed-sb-btn file" id="ed-files-btn" data-tip="Files">
                <span class="ico"><img class="ed-ico" src="GAME/ASSETS/ed_files.png" alt=""></span>
            </button>
            ${opts.tools && opts.tools.length ? `<div class="ed-sb-tools">
                ${opts.tools.map(([m, l]) => { const ico = m === 'keys' ? 'ed_kf.png' : m === 'platforms' ? 'ed_obj.png' : null;
                    return `<button type="button" class="ed-sb-tool ${opts.mode === m ? 'on' : ''}" id="bm-mode-${m}" data-edmode="${m}" data-tip="${kfEsc(l)}" aria-label="${kfEsc(l)}">${ico ? `<img src="GAME/ASSETS/${ico}" alt="">` : ''}${ico ? '' : `<span>${l}</span>`}</button>`; }).join('')}
            </div>` : ''}
            <button type="button" class="ed-grid-tog${snapToGrid ? ' on' : ''}" id="ed-grid-tog" data-tip="Grid snap: ${snapToGrid ? 'on' : 'off'}" aria-label="Toggle grid snap"></button>
            <button type="button" class="ed-sb-add" id="ed-add-btn" data-tip="${kfEsc(edPalette().map(([, l]) => 'Add ' + l.toLowerCase()).join(' / '))}" aria-label="Add">＋</button>
        `;
        cols.appendChild(side);
        side.querySelector('#ed-soul-btn').onclick = e => {
            if (!bm.open) {
                // soul mode is picked inside the attack editor
                if (!selectedAttackFile) { kfToast('PICK OR ADD AN ATTACK FIRST'); return; }
                toggleBulletMaker(true);
                return;
            }
            if (edPopFor === 'soul' && edPopOpen()) { closeEdPop(); return; }
            openSoulPicker(e.currentTarget);
        };
        side.querySelector('#ed-bg-btn').onclick = e => { if (edPopFor === 'bg' && edPopOpen()) { closeEdPop(); return; } openBgPicker(e.currentTarget); };
        side.querySelector('#ed-attacks-btn').onclick = () => { if (bm.open) toggleBulletMaker(false); else togglePickerPanel(); };
        side.querySelector('#ed-grid-tog').onclick = () => { snapToGrid = !snapToGrid; syncGridTog(); playSfx('menu_move'); };
        const addBtn = side.querySelector('#ed-add-btn');
        // One handler (press), on purpose. The + button sits just above the menu's first item:
        // a pointer that "jumps" to the button and releases there would otherwise land on an item.
        addBtn.onpointerdown = e => { e.preventDefault(); e.stopPropagation(); toggleAddMenu(addBtn); };
        addBtn.onclick = e => { e.stopPropagation(); };
        side.querySelector('#ed-files-btn').onclick = () => { if (filesModal.classList.contains('open')) closeFilesModal(); else openFilesModal(); };
        side.querySelectorAll('[data-edmode]').forEach(b => b.onclick = () => {
            if (bm.mode === b.dataset.edmode) return;
            bm.mode = b.dataset.edmode; bm.playing = false; bm.previewPlaying = false; bm.edSel = null; bm._chCol = null;
            bm._panelOpen = true;
            playSfx('menu_move'); positionDockDeck(); renderActiveTabDock();
        });
    }

    // "New attack" card: adds an empty attack to the current turn and opens it in the editor
    function edNewAttack(openNow = true) {
        const cfg = ensureConfig();
        const curPhase = cfg.phases[selectedPhaseIdx] || cfg.phases[0];
        const phaseAttacks = curPhase.attacks;
        const pool = (phaseAttacks.turns[selectedTurn] = phaseAttacks.turns[selectedTurn] || []);
        let n = pool.length + 1;
        let base = `attack_p${curPhase.num}_t${selectedTurn}_${n}.gif`;
        while (pool.includes(base) || cfg.attackMeta[base.toLowerCase()]) { n++; base = `attack_p${curPhase.num}_t${selectedTurn}_${n}.gif`; }
        pool.push(base);
        phaseAttacks.maxTurn = Math.max(phaseAttacks.maxTurn || 1, selectedTurn);
        cfg.attackMeta[base.toLowerCase()] = { file: base, damage: 18, duration: 480, boxW: cfg.arena.w || 180, boxH: cfg.arena.h || 150 };
        selectedAttackFile = base;
        if (openNow) toggleBulletMaker(true);
        return base;
    }

    // FILES button: assets, background, music, export and the live encounter.ini in one popup
    function closeFilesModal() {
        const was = filesModal.classList.contains('open');
        filesModal.classList.remove('open');
        filesModal.innerHTML = '';
        return was;
    }
    function openFilesModal() {
        const cfg = ensureConfig();
        edEnsureStyle();
        closeEdPop(); closeEnemyPop(); closePartyPop();
        filesModal.innerHTML = `
            <div class="ed-files-card">
                <div class="ed-files-head"><b>📁 FILES · ASSETS, EXPORT & ENCOUNTER.INI</b><button type="button" class="en-x" id="ef-close" aria-label="Close">✕</button></div>
                <div class="ed-files-cols">
                    <div class="ed-files-col">
                        <div class="ed-file-row"><label>Load files</label><input type="file" id="t3-files" multiple></div>
                        <div class="ed-file-row"><label>Background</label><input type="text" id="t3-bg" value="${kfEsc(cfg.background || '')}" placeholder="bg.gif"></div>
                        <div class="ed-file-row"><label>Music</label><input type="text" id="t3-mus" value="${kfEsc(cfg.audio.music || '')}" placeholder="theme.ogg"></div>
                        <div class="ed-row" style="gap:6px;">
                            <button type="button" class="ed-pill" id="t3-zip">Level .zip</button>
                            <button type="button" class="ed-pill" id="t3-analyze">Difficulty</button>
                            <button type="button" class="ed-pill" id="t3-publish">Publish</button>
                        </div>
                        <div class="ed-row" style="gap:6px;">
                            <button type="button" class="ed-pill on" id="t3-export">Download encounter.ini</button>
                            <button type="button" class="ed-pill danger" id="t3-restart">Restart</button>
                        </div>
                        <div id="t3-diff" style="min-height:14px; color:#ffff00; font-size:11px;"></div>
                    </div>
                    <div class="ed-files-col">
                        <span style="font-size:11px; color:#9a9; letter-spacing:.4px;">LIVE ENCOUNTER.INI (PASTE OR EDIT)</span>
                        <textarea id="t3-ini" spellcheck="false"></textarea>
                    </div>
                </div>
            </div>`;
        filesModal.classList.add('open');
        {
            const card = filesModal.querySelector('.ed-files-card');
            const fbtn = document.querySelector('#ed-files-btn');
            if (card && fbtn && card.animate && !(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches)) {
                const fr = card.getBoundingClientRect(), ar = fbtn.getBoundingClientRect();
                if (fr.width && fr.height && ar.width && ar.height) {
                    const side = Math.min(ar.width, ar.height);
                    const ox = ar.left + ar.width / 2, oy = ar.top + ar.height / 2;
                    const fx = fr.left + fr.width / 2, fy = fr.top + fr.height / 2;
                    card.animate([
                        { transform: `translate(${ox - fx}px, ${oy - fy}px) scale(${side / fr.width}, ${side / fr.height})` },
                        { transform: 'none' }
                    ], { duration: POP_TWEEN_MS, easing: 'cubic-bezier(.2,.8,.2,1)' });
                }
            }
        }
        const q = s => filesModal.querySelector(s);
        q('#ef-close').onclick = () => closeFilesModal();
        q('#t3-files').onchange = ev => {
            for (const f of ev.target.files) modFiles.set(normalizeModPath(f.name), f);
            assetCache.clear(); audioCache.clear();
            playSfx('spare');
            renderActiveTabDock();
        };
        q('#t3-bg').onchange = e => {
            cfg.background = e.target.value.trim();
            delete cfg.bg;
            setBattleBackground(cfg.background || null);
            renderActiveTabDock();
        };
        q('#t3-mus').onchange = e => { cfg.audio.music = e.target.value.trim(); playMusic(cfg.audio.music, true); };
        q('#t3-export').onclick = () => {
            const a = document.createElement('a');
            a.href = URL.createObjectURL(new Blob([serializeIni(cfg)], { type: 'text/plain' }));
            a.download = 'encounter.ini';
            a.click();
        };
        q('#t3-restart').onclick = () => { initBattle(); renderActiveTabDock(); };
        const msg = q('#t3-diff');
        const say = m => { msg.textContent = m; };
        const err = e => say('ERROR: ' + String(e && e.message || e).toUpperCase());
        q('#t3-zip').onclick = async () => {
            try { say('PACKING...'); const r = await DFM.downloadZip(); say(`SAVED level.zip (${r.files} FILES, ${Math.ceil(r.blob.size / 1024)} KB)`); } catch (e) { err(e); }
        };
        q('#t3-analyze').onclick = async () => {
            try {
                say('ANALYZING...');
                const r = await DFM.analyze(cfg);
                say(r.attacks.length ? `EST. DIFFICULTY: ${r.tier.label} (${r.score}/100, ${r.attacks.length} ATTACKS)` : r.note);
            } catch (e) { err(e); }
        };
        q('#t3-publish').onclick = async () => {
            try { const r = await DFM.publish(say); say('PUBLISHED' + (r && r.id ? ': ' + r.id : '!')); } catch (e) { err(e); }
        };
        const ta = q('#t3-ini');
        ta.value = serializeIni(cfg);
        ta.onchange = () => {
            loadedModConfig = parseEncounterIni(ta.value);
            bm.open = false; bm.playing = false; bm.previewPlaying = false;
            selectedAttackFile = ''; selectedPhaseIdx = 0; selectedTurn = 1;
            ensureEditorEnemies(loadedModConfig);
            initBattle();
            renderActiveTabDock();
        };
    }

    // PARTY settings popup: click (tap), right-click or hold a party member on the stage
    const PARTY_BASE = {
        kris:   { name: 'KRIS',   maxHp: 90,  power: 35, def: 0, magic: 0,  color: '#00ffff' },
        susie:  { name: 'SUSIE',  maxHp: 110, power: 50, def: 0, magic: 10, color: '#ff00ff' },
        ralsei: { name: 'RALSEI', maxHp: 70,  power: 25, def: 0, magic: 20, color: '#00ff21' }
    };
    const partyPopOpen = () => paPopIdx >= 0 && paPop.style.display !== 'none';
    let partyHold = null;
    function clearPartyHold() { if (partyHold) { clearTimeout(partyHold.timer); partyHold = null; } }
    function closePartyPop() {
        const was = partyPopOpen();
        paPopIdx = -1; paPop.style.display = 'none'; paPop.innerHTML = '';
        clearPartyHold();
        return was;
    }
    function startPartyHold(i) {
        clearPartyHold();
        partyHold = { idx: i, timer: setTimeout(() => {
            partyHold = null;
            if (dragTarget && dragTarget.type === 'party' && dragTarget.idx === i && !dragTarget.moved) {
                dragTarget = null;
                openPartyPop(i);
            }
        }, 480) };
    }
    function placePartyPop() {
        if (!partyPopOpen()) return;
        const m = party && party[paPopIdx];
        if (!m) return;
        const { x: px, y: fy } = partyPos(m, paPopIdx);
        const cx = px * scale + offsetX;
        const cy = (fy - 40) * scale + offsetY;
        const pw = paPop.offsetWidth, ph = paPop.offsetHeight;
        let left = cx + 40;
        if (left + pw > window.innerWidth - 8) left = cx - pw - 40;
        left = Math.max(8, Math.min(window.innerWidth - pw - 8, left));
        const top = Math.max(8, Math.min(window.innerHeight - ph - 8, cy - ph / 2));
        paPop.style.left = Math.round(left) + 'px';
        paPop.style.top = Math.round(top) + 'px';
    }
    function openPartyPop(i) {
        if (!party || !party[i]) return;
        edEnsureStyle();
        clearPartyHold();
        if (edPopOpen()) closeEdPop();
        if (enemyPopOpen()) closeEnemyPop();
        paPopIdx = i;
        selectedPartyId = party[i].id;
        renderPartyPop();
        paPop.style.display = 'block';
        placePartyPop();
        {
            const m2 = party[i];
            const { x: px, y: fy } = partyPos(m2, i);
            const cx = px * scale + offsetX, cy = (fy - 40) * scale + offsetY;
            const side = Math.max(18, 48 * scale);
            popTween(paPop, { left: cx - side / 2, top: cy - side / 2, width: side, height: side });
        }
        playSfx('menu_select');
    }
    function renderPartyPop() {
        const m = party && party[paPopIdx];
        if (!m) { closePartyPop(); return; }
        const cfg = ensureConfig();
        const id = m.id;
        const base = PARTY_BASE[id] || {};
        const p = cfg.party[id] = cfg.party[id] || {};
        const val = (k, d) => p[k] !== undefined ? p[k] : d;
        paPop.innerHTML = `
            <div class="en-head"><b id="pp-ttl"></b><button type="button" class="en-x" id="pp-close" aria-label="Close">✕</button></div>
            <div class="ep-row"><span>NAME</span><input type="text" id="pp-name" maxlength="16" value="${kfEsc(val('name', base.name || id.toUpperCase()))}"></div>
            <div class="ep-row"><span>MAX HP</span><input type="number" id="pp-hp" min="1" step="5" value="${val('maxHp', base.maxHp)}"></div>
            <div class="ep-row"><span>ATTACK</span><input type="number" id="pp-atk" min="0" step="1" value="${val('power', base.power)}"><span>DEF</span><input type="number" id="pp-def" min="0" step="1" value="${val('def', base.def)}"></div>
            <div class="ep-row"><span>MAGIC</span><input type="number" id="pp-mag" min="0" step="1" value="${val('magic', base.magic)}"></div>
            <div class="ep-row"><span>X</span><input type="number" id="pp-x" step="5" value="${Math.round(val('x', PARTY_X))}"><span>Y</span><input type="number" id="pp-y" step="5" value="${Math.round(val('y', PARTY_FEET_Y[paPopIdx]))}"></div>
            <div class="ep-foot">
                <span style="font-size:10px; color:#889;">Drag the sprite to move it.</span>
                <button type="button" class="ed-pill on" id="pp-done">Done</button>
            </div>`;
        const q = s => paPop.querySelector(s);
        const head = () => { q('#pp-ttl').textContent = `PARTY · ${String(p.name || base.name || id).toUpperCase()}`; };
        head();
        const sync = () => syncRuntimeToConfig();
        q('#pp-close').onclick = () => closePartyPop();
        q('#pp-done').onclick = () => closePartyPop();
        q('#pp-name').oninput = e => { p.name = e.target.value.slice(0, 16) || base.name || id.toUpperCase(); head(); sync(); };
        q('#pp-hp').oninput = e => { const v = Math.round(Number(e.target.value)); if (e.target.value !== '' && Number.isFinite(v) && v >= 1) { p.maxHp = v; sync(); } };
        q('#pp-atk').oninput = e => { const v = Math.round(Number(e.target.value)); if (e.target.value !== '' && Number.isFinite(v) && v >= 0) { p.power = v; sync(); } };
        q('#pp-def').oninput = e => { const v = Math.round(Number(e.target.value)); if (e.target.value !== '' && Number.isFinite(v) && v >= 0) { p.def = v; sync(); } };
        q('#pp-mag').oninput = e => { const v = Math.round(Number(e.target.value)); if (e.target.value !== '' && Number.isFinite(v) && v >= 0) { p.magic = v; sync(); } };
        q('#pp-x').oninput = e => { const v = Number(e.target.value); if (e.target.value !== '' && Number.isFinite(v)) { p.x = Math.max(8, Math.min(632, Math.round(v))); sync(); } };
        q('#pp-y').oninput = e => { const v = Number(e.target.value); if (e.target.value !== '' && Number.isFinite(v)) { p.y = Math.max(24, Math.min(352, Math.round(v))); sync(); } };
    }

    // "Enemy" palette button: put a new enemy on the stage and open its settings popup
    function edAddEnemy() {
        const cfg = ensureConfig();
        if (cfg.enemies.length >= 16) { kfToast('MAX 16 ENEMIES'); return; }
        cfg.enemies.push({
            name: 'Enemy ' + (cfg.enemies.length + 1), hp: 120, def: 0,
            x: 470, y: 40 + ((cfg.enemies.length * 56) % 220), scale: 2,
            sprite: '', frameW: 0, frameH: 0, fps: 8, anims: {},
            flavor: ['* A new foe draws near!'], acts: ['Check', 'Flatter'], canTire: true
        });
        selectedEnemyIdx = cfg.enemies.length - 1;
        initBattle();
        playSfx('menu_select');
        renderActiveTabDock();
        openEnemyPop(selectedEnemyIdx);
    }
    // The + Add menu (sidebar, bottom): what can be added in every editor view
    function edPaletteAction(kind) {
        if (!window.__makerMode) return;
        if (kind === 'enemy') { edAddEnemy(); return; }
        if (!bm.open) {
            // picker view: open the right attack first, then add the object there
            if (!selectedAttackFile) edNewAttack(true);
            else toggleBulletMaker(true);
        }
        if (!bm.open) return;
        if (kind === 'bullet') { kfAddObject('circle'); return; }
        if (kind === 'rect') { kfAddObject('rect'); return; }
        if (kind === 'sprite') { kfAddObject('sprite'); return; }
        if (!bm.kf) return;
        if (!bm.kf.modeData) bm.kf.modeData = kfEmptyModeData();
        if (kind === 'platform') {
            const plats = bm.kf.modeData.blue.platforms;
            const n = plats.length;
            plats.push({ x: Math.round(arena.w / 2 - 35), y: Math.min(arena.h - 24, 70 + n * 18), w: 70, h: 10 });
            bm.edSel = plats.length - 1;
            playSfx('menu_select'); renderActiveTabDock();
        } else if (kind === 'projectile') {
            const tg = bm.kf.modeData.yellow.targets;
            const n = tg.length;
            tg.push({ shape: 'circle', x: Math.min(arena.w - 10, 40 + n * 18), y: Math.min(arena.h - 10, 30 + n * 20), r: 8, w: 20, h: 20, vx: -1.5, vy: 0 });
            bm.edSel = tg.length - 1;
            kfTargetsBake();
            playSfx('menu_select'); renderActiveTabDock();
        } else if (kind === 'track') {
            bm.kf.modeData.orange.rows.push({ y: Math.min(arena.h - 10, 20 + bm.kf.modeData.orange.rows.length * 24), h: 16, speed: -2, segments: [{ x: Math.round(arena.w * 0.6), w: 48, blue: false }] });
            kfTrackBake();
            playSfx('menu_select'); renderActiveTabDock();
        } else if (kind === 'spawner') {
            bm.emitters.push({ x: Math.round(arena.w / 2), y: Math.round(arena.h / 2), pattern: 'spiral', count: 4, speed: 2, interval: 12, spread: 360, color: '#ffffff', assetFile: '', size: 5 });
            bm.selectedEmitter = bm.emitters.length - 1;
            playSfx('menu_select'); renderActiveTabDock();
        }
    }
    function edPalette() {
        const mode = bm.open ? bm.mode : kfDefaultModeForSoul(edCurrentSoul());
        const act = kind => () => edPaletteAction(kind);
        const list = [];
        if (mode === 'keys') {
            list.push(['●', 'BULLET', '#ffffff', act('bullet')]);
            list.push(['■', 'RECT', '#ff8c00', act('rect')]);
            list.push(['▣', 'SPRITE', '#00f0ff', act('sprite')]);
        } else if (mode === 'platforms') list.push(['▬', 'PLATFORM', '#6c8cff', act('platform')]);
        else if (mode === 'targets') list.push(['●', 'PROJECTILE', '#4d6dff', act('projectile')]);
        else if (mode === 'track') list.push(['▬', 'TRACK', '#ff9900', act('track')]);
        else if (mode === 'math') list.push(['✦', 'SPAWNER', '#00ff21', act('spawner')]);
        list.push([`<img src="${SOUL_SPRITE_BASE}red.png" alt="" style="width:16px;height:16px;vertical-align:-3px;image-rendering:pixelated">`, 'ENEMY', '#00ff77', act('enemy')]);
        return list;
    }

    // Floating editor panels (object/tools on the left, attack settings on the right) and the bottom pill
    function toggleFloatPanel(which) {
        if (which === 'left') {
            bm._panelOpen = !bm._panelOpen;
            const p = dockDeck.querySelector('#ed-panel');
            if (p) p.classList.toggle('closed', !bm._panelOpen);
        } else {
            bm._atkOpen = !bm._atkOpen;
            const p = dockDeck.querySelector('#ed-atk-panel');
            if (p) p.classList.toggle('closed', !bm._atkOpen);
        }
        const btn = dockDeck.querySelector(which === 'left' ? '#st-btn-panel' : '#st-btn-attack');
        if (btn) btn.classList.toggle('active', which === 'left' ? !!bm._panelOpen : !!bm._atkOpen);
        const pillTools = dockDeck.querySelector('#pill-tools');
        if (pillTools) pillTools.classList.toggle('active', !!bm._panelOpen);
        playSfx('menu_move');
    }
    function closeFloatPanels() {
        let was = false;
        if (bm._panelOpen) {
            bm._panelOpen = false; was = true;
            const p = dockDeck.querySelector('#ed-panel'); if (p) p.classList.add('closed');
            const b = dockDeck.querySelector('#st-btn-panel'); if (b) b.classList.remove('active');
            const pt = dockDeck.querySelector('#pill-tools'); if (pt) pt.classList.remove('active');
        }
        if (bm._atkOpen) {
            bm._atkOpen = false; was = true;
            const p = dockDeck.querySelector('#ed-atk-panel'); if (p) p.classList.add('closed');
            const b = dockDeck.querySelector('#st-btn-attack'); if (b) b.classList.remove('active');
        }
        return was;
    }
    // The attacks list panel in the picker can fold away, so party members and enemies under it are easy to grab
    function togglePickerPanel() {
        if (bm.open || !dockDeck.classList.contains('attacks')) return;
        bm._pickerOpen = bm._pickerOpen === false;
        const p = dockDeck.querySelector('#ed-picker');
        if (p) p.classList.toggle('closed', !bm._pickerOpen);
        const b = dockDeck.querySelector('#st-btn-picker');
        if (b) b.classList.toggle('active', !!bm._pickerOpen);
        const sb = dockDeck.querySelector('#ed-attacks-btn');
        if (sb) sb.classList.toggle('on', !!bm._pickerOpen);
        playSfx('menu_move');
    }
    // Collapse / expand the bottom pill. The state is kept so it survives every re-render.
    function applyPillCollapsed() {
        const pill = dockDeck.querySelector('#st-pill');
        if (!pill) return;
        pill.classList.toggle('collapsed', !!bm._pillCollapsed);
        const btn = pill.querySelector('#st-pill-collapse');
        if (btn) { btn.textContent = bm._pillCollapsed ? '»' : '«'; btn.title = bm._pillCollapsed ? 'Expand the pill' : 'Collapse the pill'; }
    }
    function togglePillCollapsed() {
        bm._pillCollapsed = !bm._pillCollapsed;
        applyPillCollapsed();
        playSfx(bm._pillCollapsed ? 'menu_back' : 'menu_select');
    }
    // The bars cover the game. While something is dragged near a bar, that bar slides out of the way.
    function stHideChrome(x, y) {
        if (!window.__makerMode) return;
        const pad = 60;
        dockDeck.querySelectorAll('.st-hideable').forEach(el => {
            if (el.classList.contains('closed') || el.classList.contains('away')) return;
            const r = el.getBoundingClientRect();
            if (r.width < 2 || r.height < 2) return;
            if (x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad) { el.classList.add('away'); el.setAttribute('inert', ''); }
        });
    }
    function stShowChrome() {
        const deck = document.getElementById('dtm-dock-deck');
        if (deck) deck.querySelectorAll('.st-hideable.away').forEach(el => { el.classList.remove('away'); el.removeAttribute('inert'); });
    }
    document.addEventListener('pointerdown', e => {
        const t = e.target;
        const cl = t && t.closest ? t : null;
        if (enemyPopOpen() && !(cl && cl.closest('#en-pop'))) closeEnemyPop();
        if (partyPopOpen() && !(cl && cl.closest('#pa-pop'))) closePartyPop();
        if (filesModal.classList.contains('open') && !(cl && (cl.closest('.ed-files-card') || cl.closest('#ed-files-btn')))) closeFilesModal();
        if (!edPopOpen()) return;
        if (cl && (cl.closest('#ed-pop') || cl.closest('#ed-soul-btn') || cl.closest('#ed-bg-btn'))) return;
        closeEdPop();
    }, true);
    window.addEventListener('keydown', e => {
        if (e.key !== 'Escape') return;
        if (addMenu) { e.preventDefault(); e.stopImmediatePropagation(); closeAddMenu(); return; }
        if (edPopOpen() || enemyPopOpen() || partyPopOpen() || filesModal.classList.contains('open')) {
            e.preventDefault(); e.stopImmediatePropagation();
            closeEdPop(); closeEnemyPop(); closePartyPop(); closeFilesModal();
            return;
        }
        if (!window.__makerMode) return;
        const tg = (e.target && e.target.tagName) || '';
        if (tg === 'INPUT' || tg === 'TEXTAREA' || tg === 'SELECT') return;
        if (bm.open && closeFloatPanels()) { e.preventDefault(); e.stopImmediatePropagation(); return; }
        // same as the controller BACK button: attack editor -> attack list -> leave the editor
        if (bm.open) { e.preventDefault(); e.stopImmediatePropagation(); toggleBulletMaker(false); }
        else if (studio()) { e.preventDefault(); e.stopImmediatePropagation(); setMakerMode(false); }
    }, true);
    window.addEventListener('resize', () => { closeEdPop(); if (enemyPopOpen()) placeEnemyPop(); if (partyPopOpen()) placePartyPop(); });

    function kfMakeObject(shape, t, n) {
        const mid = Math.round(arena.w / 2);
        return {
            id: 'o' + Date.now().toString(36) + n,
            name: (shape === 'rect' ? 'Rect ' : shape === 'sprite' ? 'Sprite ' : 'Bullet ') + n,
            shape, color: 'white', r: 6, w: 24, h: 8, sprite: '', fps: 10,
            harm: true, hs: 1, rep: 1, repDt: 0, smooth: false,
            keys: [
                { t, x: mid, y: -24, rot: 0, sx: 1, sy: 1, a: 1, e: 'linear' },
                { t: t + 90, x: mid, y: Math.round(arena.h) + 24, rot: 0, sx: 1, sy: 1, a: 1, e: 'linear' }
            ]
        };
    }
    const kfSeed = () => ({ v: 1, clip: false, objects: [kfMakeObject('circle', 0, 1)], modeData: kfEmptyModeData() });
    // Soul-mode editors: red/blue/purple use keyframes (blue adds platforms), green uses a chart,
    // orange uses the sliding track, yellow places destructible dark-blue projectiles (plus keyframes)
    const kfDefaultModeForSoul = smode => smode === 'green' ? 'chart' : smode === 'orange' ? 'track' : smode === 'yellow' ? 'targets' : 'keys';
    const kfAllowedModesForSoul = smode => smode === 'green' ? ['chart'] : smode === 'orange' ? ['track'] : smode === 'yellow' ? ['targets', 'keys', 'math'] : smode === 'blue' ? ['keys', 'platforms', 'math'] : ['keys', 'math'];

    // Loads the selected attack into the studio (or keeps the work in progress when none is selected)
    function kfLoadForSelection() {
        const cfg = ensureConfig();
        bm.sprites = bm.sprites || {};
        if (selectedAttackFile && selectedAttackFile !== bm._loadedFor) {
            bm._loadedFor = selectedAttackFile;
            bm._pendingSoul = null;
            const meta = cfg.attackMeta[selectedAttackFile.toLowerCase()] || null;
            bm.green8Way = green8WayOf(meta);
            bm.kf = null;
            if (meta && isKfMeta(meta)) {
                try { bm.kf = kfNormalize(kfDeepCopy(meta.kfData || JSON.parse(String(meta.kf || '')))); } catch (_) { bm.kf = null; }
            }
            const loaded = bm.kf;
            const hasData = loaded && (loaded.objects.length
                || (loaded.modeData.green.notes || []).length
                || (loaded.modeData.blue.platforms || []).length
                || (loaded.modeData.orange.rows || []).length
                || (loaded.modeData.yellow.targets || []).length);
            if (!hasData) {
                bm.kf = kfSeed();
                // Green charts, orange tracks and yellow projectile lists do not start with a stray bullet
                if (['green', 'orange', 'yellow'].includes(soulModeOf(meta || {}))) bm.kf.objects = [];
            }
            if (meta) { bm.duration = meta.duration ?? bm.duration; bm.damage = meta.damage ?? bm.damage; }
            bm.sel = 0; bm.t = 0; bm.playing = false;
        } else if (!selectedAttackFile && bm._loadedFor) {
            // Opened from an empty turn: start a new attack instead of reusing the last attack's board and name
            bm._loadedFor = '';
            bm._pendingSoul = null;
            bm._saveName = '';
            bm._modeKey = '';
            bm.kf = kfSeed();
            bm.duration = 360; bm.damage = 18;
            bm.green8Way = undefined;
            bm.edSel = null; bm._trackSel = null; bm._chCol = null;
            bm.sel = 0; bm.t = 0; bm.playing = false;
        } else if (!bm.kf) {
            bm.kf = kfSeed();
        }
        if (!bm.kf.modeData) bm.kf.modeData = kfEmptyModeData();
        if (bm.sel >= bm.kf.objects.length) bm.sel = Math.max(0, bm.kf.objects.length - 1);
        bm.kf.objects.forEach(o => { if (o.track === undefined) o.track = -1; kfEnsureSprite(o.sprite); });
    }

    function kfEnsureSprite(file) {
        if (!file || bm.sprites[file]) return;
        loadAnimatedAsset(file).then(a => {
            if (a) { bm.sprites[file] = a; kfRefreshSpriteInfo(); }
        });
    }
    function kfRefreshSpriteInfo() {
        const el = bm._insp && bm._insp.querySelector('#kf-sprinfo'), o = kfObj();
        if (!el || !o) return;
        const a = bm.sprites[o.sprite];
        el.textContent = !o.sprite ? 'TYPE A FILE NAME' : a ? `LOADED ${a.w}x${a.h}${a.frames.length > 1 ? ' · ' + a.frames.length + ' FRAMES' : ''}` : 'NOT FOUND (BOX SHOWN)';
        el.style.color = a || !o.sprite ? '#00ff21' : '#ff8c00';
    }

    // Value of an object at time t; outside its lifetime we show the nearest key
    function kfPoseAt(o, t) {
        const s = kfSample(o, t);
        if (s) return s;
        const near = t < o.keys[0].t ? o.keys[0] : o.keys[o.keys.length - 1];
        return { x: near.x, y: near.y, rot: near.rot, sx: near.sx, sy: near.sy, a: near.a };
    }

    // Key at time t (made from the current pose if missing: that is the "auto key" behaviour)
    function kfEnsureKey(o, t) {
        let k = o.keys.find(kk => kk.t === t);
        if (k) return k;
        const p = kfPoseAt(o, t);
        k = { t, x: kfRound(p.x), y: kfRound(p.y), rot: kfRound(p.rot), sx: kfRound(p.sx), sy: kfRound(p.sy), a: kfRound(p.a), e: 'linear' };
        o.keys.push(k);
        o.keys.sort((a, b) => a.t - b.t);
        return k;
    }

    function kfRadius(o, st) {
        const m = Math.max(Math.abs(st.sx), Math.abs(st.sy));
        let r;
        if (o.shape === 'circle') r = o.r * m;
        else if (o.shape === 'sprite' && bm.sprites[o.sprite]) r = Math.hypot(bm.sprites[o.sprite].w, bm.sprites[o.sprite].h) / 2 * m;
        else r = Math.hypot(o.w, o.h) / 2 * m;
        return Math.max(7, r);
    }

    const kfToast = msg => {
        const el = dockDeck.querySelector('#kf-status');
        if (el) {
            el.textContent = msg;
            clearTimeout(kfToast._t);
            kfToast._t = setTimeout(() => { if (el.isConnected) el.textContent = ''; }, 3200);
        }
        playSfx('menu_back');
    };

    function kfSetTime(t, light) {
        bm.t = Math.max(0, Math.min(bm.duration, t));
        const shown = Math.round(bm.t);
        const head = dockDeck.querySelector('#kf-head');
        if (head) head.style.left = (KF_LBL_W + KF_PAD + bm.t * bm.zoom) + 'px';
        const lbl = dockDeck.querySelector('#kf-time');
        if (lbl) lbl.textContent = `${shown}f · ${(bm.t / 60).toFixed(2)}s`;
        const o = kfObj();
        const chip = dockDeck.querySelector('#kf-chip');
        if (chip) chip.innerHTML = o ? `<b>${kfEsc(o.name)}</b> · ${o.keys.length}◆` : 'NO BULLET';
        dockDeck.querySelectorAll('.kf-key').forEach(el => {
            const k = o && +el.dataset.o === bm.sel ? o.keys[+el.dataset.k] : null;
            el.classList.toggle('cur', !!k && k.t === shown);
        });
        if (!light || ((bm._valTick = ((bm._valTick || 0) + 1) % 6) === 0)) kfRefreshValues();
    }

    function kfRefreshValues() {
        const o = kfObj(), col = bm._insp;
        if (!col || !o) return;
        const t = Math.round(bm.t);
        const p = kfPoseAt(o, t), k = o.keys.find(kk => kk.t === t);
        ['x', 'y', 'rot', 'sx', 'sy', 'a'].forEach(id => {
            const el = col.querySelector('#kp-' + id);
            if (el && document.activeElement !== el) el.value = kfRound(p[id]);
        });
        const ez = col.querySelector('#kp-e');
        if (ez && document.activeElement !== ez) ez.value = k ? k.e : 'linear';
        const st = col.querySelector('#kp-state');
        if (st) {
            st.textContent = k ? '◆ KEY AT THIS FRAME' : (kfSample(o, t) ? 'BETWEEN KEYS: EDITING ADDS A KEY' : 'OUTSIDE LIFETIME: EDITING ADDS A KEY');
            st.style.color = k ? '#ffff00' : '#888';
        }
    }

    function kfPlaybackStep() {
        if (!bm.playing) return;
        const now = performance.now();
        const dt = Math.min(100, now - (bm.last || now));
        bm.last = now;
        let t = bm.t + dt * 0.06;
        if (t > bm.duration) t = 0;
        kfSetTime(t, true);
        const sc = dockDeck.querySelector('#kf-scroll');
        if (sc) {
            const x = KF_LBL_W + KF_PAD + bm.t * bm.zoom;
            if (x > sc.scrollLeft + sc.clientWidth - 24 || x < sc.scrollLeft + KF_LBL_W) sc.scrollLeft = Math.max(0, x - KF_LBL_W - 40);
        }
        // Green chart: move the yellow playhead column with the music and keep it in view
        if (bm.mode === 'chart') {
            const col = Math.floor(bm.t / 10);
            if (bm._chCol !== col) {
                bm._chCol = col;
                const grid = dockDeck.querySelector('#ch-grid');
                if (grid) {
                    grid.querySelectorAll('.ch-cell').forEach(c => c.classList.toggle('now', Math.floor(+c.dataset.t / 10) === col));
                    const cur = grid.querySelector('.ch-cell.now');
                    if (cur) {
                        const gr = grid.getBoundingClientRect(), cr = cur.getBoundingClientRect();
                        if (cr.left < gr.left + 74 || cr.right > gr.right - 8) grid.scrollLeft += (cr.left - gr.left) - 100;
                    }
                }
            }
        }
    }
    function kfSyncPlayBtn() {
        const b = dockDeck.querySelector('#kf-play');
        if (b) { b.textContent = bm.playing ? '❚❚' : '▶'; b.classList.toggle('active', bm.playing); }
    }
    function kfPlay(on) {
        bm.playing = on;
        if (on) { bm.last = performance.now(); if (bm.t >= bm.duration - 1) kfSetTime(0); }
        else kfSetTime(Math.round(bm.t));
        kfSyncPlayBtn();
    }

    function kfSelect(i) {
        if (i === bm.sel) return;
        bm.sel = i;
        kfRenderTimeline();   // the timeline popup shows only the selected object
        kfRenderInspector();
        kfSetTime(bm.t);
    }
    function kfMarkSelection() {
        dockDeck.querySelectorAll('.kf-row[data-o]').forEach(r => r.classList.toggle('sel', +r.dataset.o === bm.sel));
    }
    function kfRefreshAll() {
        kfRenderTimeline();
        kfRenderInspector();
        kfSetTime(bm.t);
    }

    function kfAddObject(shape) {
        if (bm.kf.objects.length >= 200) { kfToast('MAX 200 OBJECTS'); return; }
        const o = kfMakeObject(shape, Math.round(bm.t), bm.kf.objects.length + 1);
        bm.kf.objects.push(o);
        bm.sel = bm.kf.objects.length - 1;
        playSfx('menu_select');
        kfRefreshAll();
    }

    function kfRenderTimeline() {
        const host = bm._tl;
        const scroll = host && host.querySelector('#kf-scroll');
        if (!scroll || !bm.kf) return;
        const zoom = bm.zoom, W = Math.round(bm.duration * zoom);
        const sx = scroll.scrollLeft, sy = scroll.scrollTop;
        const step = zoom >= 4 ? 15 : zoom >= 2 ? 30 : 60;
        let ticks = '';
        for (let t = 0; t <= bm.duration; t += step) ticks += `<div class="kf-tick" style="left:${KF_PAD + t * zoom}px"><span>${t % 60 ? t + 'f' : (t / 60) + 's'}</span></div>`;
        // Only the tapped / selected bullet gets a timeline row, so the popup stays small
        const selO = bm.kf.objects[bm.sel];
        const rows = selO ? (() => {
            const i = bm.sel, o = selO;
            const first = o.keys[0].t, last = o.keys[o.keys.length - 1].t;
            const keys = o.keys.map((k, ki) =>
                `<div class="kf-key" data-o="${i}" data-k="${ki}" style="left:${KF_PAD + k.t * zoom}px" title="frame ${k.t} · ease ${k.e}"></div>`).join('');
            const rep = o.rep > 1 ? ` ×${o.rep}` : '';
            return `<div class="kf-row sel" data-o="${i}">
                <div class="kf-lbl" data-o="${i}" title="${kfEsc(o.name)}"><i style="background:${KF_COLORS[o.color]}"></i>${kfEsc(o.name)}${rep}</div>
                <div class="kf-lane" data-o="${i}" style="width:${W + KF_PAD * 2}px">
                    <div class="kf-life" style="left:${KF_PAD + first * zoom}px; width:${Math.max(2, (last - first) * zoom)}px; background:${KF_COLORS[o.color]};"></div>${keys}
                </div></div>`;
        })() : '';
        const emptyHint = bm.kf.objects.length ? 'Tap a bullet on the stage to show its timeline here.' : 'No bullets yet. Tap + in the sidebar to add one.';
        // (the timeline popup shows one row: the selected object only)
        scroll.innerHTML = `<div class="kf-content" style="width:${KF_LBL_W + W + KF_PAD * 2}px">
            <div class="kf-row kf-ruler-row"><div class="kf-lbl" style="cursor:default;">TIME</div><div class="kf-lane kf-ruler" style="width:${W + KF_PAD * 2}px">${ticks}</div></div>
            ${rows || `<div style="padding:10px; font-size:11px; color:#888;">${emptyHint}</div>`}
            <div class="kf-head" id="kf-head" style="left:${KF_LBL_W + KF_PAD + bm.t * zoom}px"></div></div>`;
        scroll.scrollLeft = sx; scroll.scrollTop = sy;

        const content = scroll.querySelector('.kf-content');
        const timeAt = e => Math.max(0, Math.min(bm.duration, Math.round((e.clientX - (content.getBoundingClientRect().left + KF_LBL_W + KF_PAD)) / bm.zoom)));
        let drag = null;

        content.onpointerdown = e => {
            if (e.button !== 0) return;
            const keyEl = e.target.closest('.kf-key'), laneEl = e.target.closest('.kf-lane'), lblEl = e.target.closest('.kf-lbl');
            const rowEl = keyEl || laneEl || lblEl;
            const idx = rowEl && rowEl.dataset.o !== undefined ? +rowEl.dataset.o : -1;
            if (bm.playing) kfPlay(false);
            if (keyEl && idx >= 0) {
                const o = bm.kf.objects[idx], k = o.keys[+keyEl.dataset.k];
                kfSelect(idx);
                drag = { type: 'key', o, k, el: keyEl, idx };
                kfSetTime(k.t);
            } else if (e.target.closest('.kf-ruler')) {
                drag = { type: 'scrub' };
                kfSetTime(timeAt(e));
            } else if (laneEl && idx >= 0) {
                kfSelect(idx);
                drag = { type: 'scrub' };
                kfSetTime(timeAt(e));
            } else if (lblEl && idx >= 0) {
                kfSelect(idx);
                return;
            } else return;
            try { content.setPointerCapture(e.pointerId); } catch (_) { /* fine */ }
        };
        content.onpointermove = e => {
            if (!drag) return;
            if (drag.type === 'scrub') { kfSetTime(timeAt(e)); return; }
            const nt = timeAt(e);
            if (nt === drag.k.t || drag.o.keys.some(kk => kk !== drag.k && kk.t === nt)) return;
            drag.k.t = nt;
            drag.o.keys.sort((a, b) => a.t - b.t);
            drag.el.style.left = (KF_PAD + nt * bm.zoom) + 'px';
            const life = content.querySelector(`.kf-row[data-o="${drag.idx}"] .kf-life`);
            if (life) {
                const a = drag.o.keys[0].t, b = drag.o.keys[drag.o.keys.length - 1].t;
                life.style.left = (KF_PAD + a * bm.zoom) + 'px';
                life.style.width = Math.max(2, (b - a) * bm.zoom) + 'px';
            }
            kfFitPill();
            kfSetTime(nt);
        };
        const endDrag = () => {
            if (!drag) return;
            const wasKey = drag.type === 'key';
            drag = null;
            if (wasKey) kfRefreshAll();
        };
        content.onpointerup = endDrag;
        content.onpointercancel = endDrag;
        content.ondblclick = e => {
            // pointer capture on .kf-content can make the dblclick target the content itself, so use the row position
            if (e.target.closest('.kf-key') || e.target.closest('.kf-ruler') || e.target.closest('.kf-lbl')) return;
            const rowEl = content.querySelector('.kf-row[data-o]');
            if (!rowEl) return;
            const rr = rowEl.getBoundingClientRect();
            if (e.clientY < rr.top || e.clientY > rr.bottom) return;
            const o = bm.kf.objects[+rowEl.dataset.o];
            if (!o) return;
            bm.sel = +rowEl.dataset.o;
            const t = timeAt(e);
            kfEnsureKey(o, t);
            bm.t = t;
            playSfx('menu_select');
            kfRefreshAll();
        };
        kfSetTime(bm.t);
        kfFitPill();
    }

    // Resize the bottom pill to the part of the timeline that the selected bullet needs
    function kfFitPill() {
        const strip = dockDeck.querySelector('#kf-strip');
        if (!strip) return;
        const o = kfObj();
        let last = 0;
        if (o && o.keys.length) last = o.keys.reduce((m, k) => Math.max(m, k.t), 0);
        const frames = Math.min(bm.duration, Math.max(45, Math.ceil((last + 15) / 15) * 15));
        const want = KF_LBL_W + KF_PAD * 2 + Math.round(frames * bm.zoom);
        strip.style.flexBasis = want + 'px';
        strip.style.width = want + 'px';
    }

    function kfRenderInspector() {
        const col = bm._insp;
        if (!col || !bm.kf) return;
        edEnsureStyle();
        const o = kfObj();
        const imgs = [...new Set([...modFiles.keys()].filter(k => /\.(png|gif)$/i.test(k)).map(k => k.split('/').pop()))].sort();
        const head = `<div class="dtm-sec-title"><span>OBJECT</span></div>`;
        if (!o) {
            col.innerHTML = head + '<div class="ed-empty">No object yet. Tap + in the sidebar to add one.</div>';
            return;
        }
        const nf = (id, label, val, extra = '') => `<div class="dtm-field"><label>${label}</label><input type="number" id="${id}" value="${val}" ${extra}></div>`;
        col.innerHTML = head + `
            <div class="dtm-field"><label>Name</label><input type="text" id="ko-name" value="${kfEsc(o.name)}" maxlength="24"></div>
            <div class="dtm-field"><label>Shape</label>
                <select id="ko-shape">
                    <option value="circle" ${o.shape === 'circle' ? 'selected' : ''}>Circle</option>
                    <option value="rect" ${o.shape === 'rect' ? 'selected' : ''}>Rectangle</option>
                    <option value="sprite" ${o.shape === 'sprite' ? 'selected' : ''}>Sprite (png / gif)</option>
                </select></div>
            <div class="dtm-field"><label>Colour</label>
                <select id="ko-color">${Object.keys(KF_COLORS).map(c => `<option value="${c}" ${o.color === c ? 'selected' : ''}>${KF_KIND_LABEL[c]}</option>`).join('')}</select></div>
            ${o.shape === 'circle' ? nf('ko-r', 'Radius', o.r, 'min="1" max="300" step="1"') : ''}
            ${o.shape === 'rect' ? `<div class="dtm-field"><label>Width / H</label>
                <input type="number" id="ko-w" value="${o.w}" min="1" max="600"><input type="number" id="ko-h" value="${o.h}" min="1" max="600"></div>` : ''}
            ${o.shape === 'sprite' ? `
                <div class="dtm-field"><label>Image file</label><input type="text" id="ko-spr" list="kf-img-list" value="${kfEsc(o.sprite)}" placeholder="bullet.png">
                    <datalist id="kf-img-list">${imgs.map(n => `<option value="${kfEsc(n)}">`).join('')}</datalist></div>
                <div id="kf-sprinfo" style="font-size:10px; margin:-2px 0 2px 92px;"></div>
                ${nf('ko-fps', 'Anim FPS', o.fps, 'min="1" max="60"')}` : ''}
            <div class="dtm-field"><label>Hurts soul</label>
                <button class="dtm-btn ${o.harm ? 'active' : ''}" id="ko-harm" style="flex:1;">${o.harm ? 'DEADLY: ON' : 'DECORATION'}</button>
                <input type="number" id="ko-hs" value="${o.hs}" min="0.05" max="3" step="0.05" title="Hitbox size (1 = same as the picture)"></div>
            <div class="dtm-field"><label>Repeat ×/every</label>
                <input type="number" id="ko-rep" value="${o.rep}" min="1" max="60" title="How many copies">
                <input type="number" id="ko-repdt" value="${o.repDt}" min="0" max="3600" title="Frames between copies"></div>
            <div class="dtm-field"><label>Curved path</label>
                <button class="dtm-btn ${o.smooth ? 'active' : ''}" id="ko-smooth" style="flex:1;">${o.smooth ? 'SMOOTH CURVE' : 'STRAIGHT LINES'}</button></div>
            ${bm._soulMode === 'purple' ? `<div class="dtm-field" style="flex-direction:column; align-items:stretch; gap:6px; flex:none;"><label style="flex:none;">Purple line</label>
                <div class="ed-row" id="ko-track-pills">
                    <button type="button" class="ed-pill ${!(o.track >= 0) ? 'on' : ''}" data-track="-1">Free</button>
                    ${Array.from({ length: Math.max(1, bm._webLines || 3) }, (_, i) => `<button type="button" class="ed-pill ${o.track === i ? 'on' : ''}" data-track="${i}">Line ${i + 1}</button>`).join('')}
                </div>
                <span class="ed-hint">Tap a line. The object then slides only along that purple web line.</span></div>` : ''}
            <div class="dtm-sec-title" style="margin-top:4px;"><span>AT PLAYHEAD</span><span id="kp-state" style="font-size:10px;"></span></div>
            <div class="dtm-field"><label>X / Y</label><input type="number" id="kp-x" step="1"><input type="number" id="kp-y" step="1"></div>
            <div class="dtm-field"><label>Rot° / Alpha</label><input type="number" id="kp-rot" step="5"><input type="number" id="kp-a" step="0.1" min="0" max="1"></div>
            <div class="dtm-field"><label>Scale X / Y</label><input type="number" id="kp-sx" step="0.1"><input type="number" id="kp-sy" step="0.1"></div>
            <div class="dtm-field"><label>Easing →</label>
                <select id="kp-e"><option value="linear">Linear</option><option value="in">Ease in (speeds up)</option><option value="out">Ease out (slows down)</option>
                <option value="inout">Ease in-out</option><option value="step">Hold (jump at next key)</option></select></div>
            <div class="dtm-field"><label>Duplicate</label>
                <input type="number" id="ko-dupshift" value="${bm._dupShift ?? 30}" step="5" title="Shift copy later by this many frames">
                <button class="dtm-btn" id="ko-dup" style="flex:1;">⧉ COPY +F</button>
                <button class="dtm-btn danger" id="ko-del">DELETE</button></div>
        `;
        const rt = () => kfRenderTimeline();
        col.querySelector('#ko-name').oninput = e => { o.name = e.target.value.slice(0, 24) || 'Object'; rt(); };
        col.querySelector('#ko-shape').onchange = e => { o.shape = e.target.value; kfRenderInspector(); kfSetTime(bm.t); };
        col.querySelector('#ko-color').onchange = e => { o.color = e.target.value; rt(); };
        const r = col.querySelector('#ko-r'); if (r) r.oninput = e => { o.r = kfNum(e.target.value, 1, 300, 6); };
        const w = col.querySelector('#ko-w'); if (w) w.oninput = e => { o.w = kfNum(e.target.value, 1, 600, 16); };
        const h = col.querySelector('#ko-h'); if (h) h.oninput = e => { o.h = kfNum(e.target.value, 1, 600, 16); };
        const spr = col.querySelector('#ko-spr');
        if (spr) spr.onchange = e => { o.sprite = e.target.value.trim(); kfEnsureSprite(o.sprite); kfRefreshSpriteInfo(); };
        const fps = col.querySelector('#ko-fps'); if (fps) fps.oninput = e => { o.fps = kfNum(e.target.value, 1, 60, 10); };
        col.querySelector('#ko-harm').onclick = () => { o.harm = !o.harm; kfRenderInspector(); kfSetTime(bm.t); };
        col.querySelector('#ko-hs').oninput = e => { o.hs = kfNum(e.target.value, 0.05, 3, 1); };
        col.querySelector('#ko-rep').oninput = e => { o.rep = kfInt(e.target.value, 1, 60, 1); rt(); };
        col.querySelector('#ko-repdt').oninput = e => { o.repDt = kfInt(e.target.value, 0, 3600, 0); };
        col.querySelector('#ko-smooth').onclick = () => { o.smooth = !o.smooth; kfRenderInspector(); kfSetTime(bm.t); };
        col.querySelectorAll('[data-track]').forEach(b => b.onclick = () => {
            const val = Number(b.dataset.track);
            o.track = Number.isFinite(val) ? Math.max(-1, Math.min(8, val)) : -1;
            playSfx('menu_move');
            kfRenderInspector(); kfSetTime(bm.t);
        });

        const setPose = (prop, val) => {
            const k = kfEnsureKey(o, Math.round(bm.t));
            k[prop] = val;
            rt();
            kfSetTime(bm.t, true);
        };
        const bindPose = (id, prop, lo, hi) => {
            col.querySelector('#kp-' + id).oninput = e => { if (e.target.value === '') return; setPose(prop, kfNum(e.target.value, lo, hi, 0)); };
        };
        bindPose('x', 'x', -2000, 2000); bindPose('y', 'y', -2000, 2000);
        bindPose('rot', 'rot', -3600, 3600); bindPose('a', 'a', 0, 1);
        bindPose('sx', 'sx', -50, 50); bindPose('sy', 'sy', -50, 50);
        col.querySelector('#kp-e').onchange = e => { setPose('e', e.target.value); };

        col.querySelector('#ko-dupshift').oninput = e => { bm._dupShift = kfInt(e.target.value, -3600, 3600, 30); };
        col.querySelector('#ko-dup').onclick = () => {
            if (bm.kf.objects.length >= 200) { kfToast('MAX 200 OBJECTS'); return; }
            const shift = bm._dupShift ?? 30;
            const c = kfDeepCopy(o);
            c.id = 'o' + Date.now().toString(36) + bm.kf.objects.length;
            c.name = (o.name + ' copy').slice(0, 24);
            c.keys.forEach(k => { k.t = Math.max(0, k.t + shift); });
            bm.kf.objects.splice(bm.sel + 1, 0, c);
            bm.sel++;
            playSfx('menu_select');
            kfRefreshAll();
        };
        col.querySelector('#ko-del').onclick = () => {
            bm.kf.objects.splice(bm.sel, 1);
            bm.sel = Math.max(0, Math.min(bm.sel, bm.kf.objects.length - 1));
            playSfx('menu_back');
            kfRefreshAll();
        };
        kfRefreshSpriteInfo();
        kfRefreshValues();
    }

    // Spawner patterns -> keyframe objects (straight ones are compressed with Repeat)
    function kfFromEmitters(ems, total, w, h) {
        const out = [];
        const kind = c => ({ '#ffffff': 'white', '#00f0ff': 'cyan', '#ff8c00': 'orange', '#0000ff': 'blue', '#0040ff': 'blue', '#00ff00': 'green', '#ff0000': 'warn' })[String(c).toLowerCase()] || 'white';
        for (let idx = 0; idx < ems.length; idx++) {
            const em = ems[idx];
            const spiral = em.pattern === 'spiral', sine = em.pattern === 'sine';
            const bursts = Math.max(1, Math.ceil(total / em.interval));
            for (let b = 0; b < (spiral ? bursts : 1); b++) {
                const t0 = spiral ? b * em.interval : 0;
                const base = em.pattern === 'aimed' ? Math.atan2(h / 2 - em.y, w / 2 - em.x) : (spiral ? t0 * 0.12 + idx : 0);
                for (let c = 0; c < em.count; c++) {
                    let ang = base, sx = em.x, sy = em.y;
                    if (em.pattern === 'radial' || spiral) ang = base + (Math.PI * 2 * c) / em.count;
                    else if (em.pattern === 'aimed') ang = base + (em.count > 1 ? ((c / (em.count - 1)) - 0.5) * 0.55 : 0);
                    else if (em.pattern === 'rain') { sx = ((c + 0.5) / em.count) * w; sy = 4; ang = Math.PI / 2; }
                    else if (sine) ang = base + ((c / Math.max(1, em.count)) * Math.PI * 2);
                    const vx = Math.cos(ang) * em.speed, vy = Math.sin(ang) * em.speed;
                    const pts = [{ t: 0, x: sx, y: sy }];
                    let x = sx, y = sy, tt = 0, gone = false;
                    while (tt < total && !gone) {
                        tt++;
                        if (sine) { x += vx + Math.cos(tt * 0.15) * 1.4; y += vy + Math.sin(tt * 0.15) * 1.4; }
                        else { x += vx; y += vy; }
                        gone = x < -30 || x > w + 30 || y < -30 || y > h + 30;
                        if (gone || (sine && tt % 3 === 0)) pts.push({ t: tt, x, y });
                    }
                    if (pts[pts.length - 1].t !== tt) pts.push({ t: tt, x, y });
                    out.push({
                        id: 'm' + out.length + Date.now().toString(36),
                        name: `Spawner ${idx + 1}${spiral ? ' b' + (b + 1) : ''}.${c + 1}`.slice(0, 24),
                        shape: em.assetFile ? 'sprite' : 'circle', color: kind(em.color),
                        r: em.size, w: 16, h: 16, sprite: em.assetFile || '', fps: 10,
                        harm: true, hs: 1,
                        rep: spiral ? 1 : bursts, repDt: spiral ? 0 : em.interval, smooth: sine,
                        keys: pts.map(p => ({ t: p.t + t0, x: kfRound(p.x), y: kfRound(p.y), rot: kfRound(ang * 180 / Math.PI), sx: 1, sy: 1, a: 1, e: 'linear' }))
                    });
                    if (out.length > 200) return null;
                }
            }
        }
        return out;
    }

    // Orange soul sliding track editor -> keyframe rect objects (white walls, dark-blue destructible pieces)
    function kfTrackBake() {
        if (!bm.kf || !bm.kf.modeData) return;
        const rows = bm.kf.modeData.orange.rows;
        const dur = bm.duration;
        const objs = [];
        rows.forEach((row, r) => row.segments.forEach((s, si) => {
            const x0 = s.x + s.w / 2;
            objs.push({
                id: 'wall' + r + '_' + si,
                name: (`Wall ${r + 1}.${si + 1}`).slice(0, 24),
                shape: 'rect', color: s.blue ? 'blue' : 'white', r: 6, w: s.w, h: row.h, sprite: '', fps: 10,
                harm: true, hs: 1, rep: 1, repDt: 0, smooth: false, track: -1,
                keys: [
                    { t: 0, x: kfRound(x0), y: kfRound(row.y), rot: 0, sx: 1, sy: 1, a: 1, e: 'linear' },
                    { t: dur, x: kfRound(x0 + row.speed * dur), y: kfRound(row.y), rot: 0, sx: 1, sy: 1, a: 1, e: 'linear' }
                ]
            });
        }));
        bm.kf.objects = objs.slice(0, 200);
        bm.sel = 0;
    }

    // Yellow soul destructible projectile editor -> keyframe objects coloured dark blue (#0000ff).
    // Hand-made keyframe objects are kept; only the generated target objects are rebuilt.
    function kfTargetsBake() {
        if (!bm.kf || !bm.kf.modeData) return;
        const targets = bm.kf.modeData.yellow.targets;
        const dur = bm.duration;
        const rest = bm.kf.objects.filter(o => !String(o.id).startsWith('target'));
        const gen = targets.map((t, i) => ({
            id: 'target' + i,
            name: (`Target ${i + 1}`).slice(0, 24),
            shape: t.shape, color: 'blue', r: t.r, w: t.w, h: t.h, sprite: '', fps: 10,
            harm: true, hs: 1, rep: 1, repDt: 0, smooth: false, track: -1,
            keys: [
                { t: 0, x: kfRound(t.x), y: kfRound(t.y), rot: 0, sx: 1, sy: 1, a: 1, e: 'linear' },
                { t: dur, x: kfRound(t.x + t.vx * dur), y: kfRound(t.y + t.vy * dur), rot: 0, sx: 1, sy: 1, a: 1, e: 'linear' }
            ]
        }));
        bm.kf.objects = [...rest, ...gen].slice(0, 200);
        if (bm.sel >= bm.kf.objects.length) bm.sel = 0;
    }

    function renderBulletMakerInPanel() {
        const cfg = ensureConfig();
        const curPhase = cfg.phases[selectedPhaseIdx] || cfg.phases[0];
        const saveDefault = bm._saveName || (selectedAttackFile ? selectedAttackFile.replace(/\.(gif|png|kf)$/i, '') : 'custom_atk_1');
        if (!bm.kf) kfLoadForSelection();
        if (!bm.kf.modeData) bm.kf.modeData = kfEmptyModeData();
        if (selectedAttackFile && !cfg.attackMeta[selectedAttackFile.toLowerCase()]) {
            cfg.attackMeta[selectedAttackFile.toLowerCase()] = { file: selectedAttackFile, damage: 18, duration: 480, boxW: cfg.arena.w || 180, boxH: cfg.arena.h || 150 };
        }
        const selMeta = selectedAttackFile ? (cfg.attackMeta[selectedAttackFile.toLowerCase()] || {}) : {};
        const soulMode = (!selectedAttackFile && SOUL_MODES.includes(bm._pendingSoul)) ? bm._pendingSoul : soulModeOf(selMeta);
        bm._soulMode = soulMode;
        bm._webLines = webLinesOf(selMeta);
        const allowedModes = kfAllowedModesForSoul(soulMode);
        // Start in the right editor when the attack or its soul mode changes; keep the user's tab otherwise
        const modeKey = (selectedAttackFile || '') + '|' + soulMode;
        if (bm._modeKey !== modeKey || !allowedModes.includes(bm.mode)) {
            bm._modeKey = modeKey;
            bm.mode = kfDefaultModeForSoul(soulMode);
            bm._panelOpen = true;
            bm._atkOpen = false;
        }

        edEnsureStyle();
        // Visual editors start their preview by themselves, so the stage is always alive
        const AUTO_MODES = ['platforms', 'chart', 'track', 'targets'];
        if (bm._autoMode !== bm.mode) {
            const leftAuto = AUTO_MODES.includes(bm._autoMode);
            bm._autoMode = bm.mode;
            if (AUTO_MODES.includes(bm.mode)) kfPlay(true);
            else if (leftAuto) bm.playing = false;
        }
        const modeTitle = soulMode === 'green' ? 'CHART STUDIO' : soulMode === 'orange' ? 'SLIDING TRACK STUDIO' : soulMode === 'yellow' ? 'DESTRUCTIBLE PROJECTILE STUDIO' : soulMode === 'blue' ? 'PLATFORM & KEYFRAME STUDIO' : soulMode === 'purple' ? 'TRACK KEYFRAME STUDIO' : 'KEYFRAME STUDIO';
        // The bottom pill is the timeline menu in KEYFRAMES mode; other modes get preview + tools in the pill
        const pillHtml = bm.mode === 'keys'
            ? `<div class="st-pill st-hideable${bm._pillCollapsed ? ' collapsed' : ''}" id="st-pill" data-side="bottom">
                <button type="button" class="dtm-btn pill-btn play" id="kf-play" title="Play / stop">▶</button>
                <button type="button" class="dtm-btn pill-btn cyan pill-expanded-only" id="kf-addkey" title="Add a keyframe at the playhead">＋</button>
                <button type="button" class="dtm-btn pill-btn danger pill-expanded-only" id="kf-delkey" title="Delete the keyframe at the playhead">✕</button>
                <div class="kf-strip pill-expanded-only" id="kf-strip"><div class="kf-scroll" id="kf-scroll"></div></div>
                <span class="kf-time pill-expanded-only" id="kf-time"></span>
                <button type="button" class="dtm-btn pill-btn cyan pill-expanded-only${bm._panelOpen ? ' active' : ''}" id="pill-tools" title="Show or hide the Object panel">⚙</button>
                <button type="button" class="dtm-btn pill-btn small pill-expanded-only pill-zoom" id="kf-zout" title="Zoom out">−</button>
                <button type="button" class="dtm-btn pill-btn small pill-expanded-only pill-zoom" id="kf-zin" title="Zoom in">+</button>
                <span class="pill-chip pill-collapsed-only" id="kf-chip"></span>
                <button type="button" class="dtm-btn pill-btn" id="st-pill-collapse" title="Collapse the pill">${bm._pillCollapsed ? '»' : '«'}</button>
            </div>`
            : `<div class="st-pill st-hideable${bm._pillCollapsed ? ' collapsed' : ''}" id="st-pill" data-side="bottom">
                <button type="button" class="dtm-btn pill-btn play" id="pill-play" title="Preview">${(bm.mode === 'math' ? bm.previewPlaying : bm.playing) ? '■' : '▶'}</button>
                <span class="pill-chip pill-expanded-only">${kfEsc(modeTitle.replace(' STUDIO', ''))}</span>
                <button type="button" class="dtm-btn pill-btn cyan pill-expanded-only${bm._panelOpen ? ' active' : ''}" id="pill-tools" title="Show or hide the tools panel">⚙</button>
                <button type="button" class="dtm-btn pill-btn" id="st-pill-collapse" title="Collapse the pill">${bm._pillCollapsed ? '»' : '«'}</button>
            </div>`;
        dockDeck.classList.add('ed', 'editing');
        dockDeck.classList.remove('attacks');
        dockDeck.dataset.stTitle = `✎ ${selectedAttackFile || 'NEW ATTACK'} · ${modeTitle}`;
        dockDeck.innerHTML = pillHtml;
        bm._insp = null; bm._tl = null;

        // Left sidebar (same in every view): SOUL MODE, BACKGROUND, ATTACKS, FILES, then the editor tools
        const toolNames = [['keys', 'KEYFRAMES'], ['platforms', 'PLATFORMS'], ['chart', 'CHART'], ['track', 'TRACK'], ['targets', 'PROJECTILES'], ['math', 'SPAWNER']]
            .filter(([m]) => allowedModes.includes(m));
        edMountSidebar(dockDeck, { soul: soulMode, tools: toolNames, mode: bm.mode });

        // Floating side panels cover the game and slide away while something is dragged near them
        const leftPanel = document.createElement('aside');
        leftPanel.id = 'ed-panel';
        leftPanel.className = 'st-float left st-hideable' + (bm._panelOpen ? '' : ' closed');
        leftPanel.dataset.side = 'left';
        leftPanel.innerHTML = `<button type="button" class="st-x" aria-label="Close panel">✕</button><div class="st-float-body"></div>`;
        const leftBody = leftPanel.querySelector('.st-float-body');
        leftPanel.querySelector('.st-x').onclick = () => { if (bm._panelOpen) toggleFloatPanel('left'); };
        dockDeck.appendChild(leftPanel);

        const rightPanel = document.createElement('aside');
        rightPanel.id = 'ed-atk-panel';
        rightPanel.className = 'st-float right st-hideable' + (bm._atkOpen ? '' : ' closed');
        rightPanel.dataset.side = 'right';
        rightPanel.innerHTML = `<button type="button" class="st-x" aria-label="Close panel">✕</button><div class="st-float-body"></div>`;
        const rightBody = rightPanel.querySelector('.st-float-body');
        rightPanel.querySelector('.st-x').onclick = () => { if (bm._atkOpen) toggleFloatPanel('right'); };
        dockDeck.appendChild(rightPanel);

        const pill = dockDeck.querySelector('#st-pill');
        const pillCollapse = pill.querySelector('#st-pill-collapse');
        if (pillCollapse) pillCollapse.onclick = () => togglePillCollapsed();
        const pillPlay = pill.querySelector('#pill-play');
        if (pillPlay) pillPlay.onclick = () => {
            if (bm.mode === 'math') { bm.previewPlaying = !bm.previewPlaying; bm.previewTick = 0; renderActiveTabDock(); return; }
            if (bm.mode === 'track') kfTrackBake();
            if (bm.mode === 'targets') kfTargetsBake();
            kfPlay(!bm.playing);
            renderActiveTabDock();
        };
        const pillTools = pill.querySelector('#pill-tools');
        if (pillTools) pillTools.onclick = () => toggleFloatPanel('left');

        if (bm.mode === 'keys') {
            bm._insp = leftBody;
            bm._tl = pill;
            pill.querySelector('#kf-play').onclick = () => kfPlay(!bm.playing);
            pill.querySelector('#kf-addkey').onclick = () => {
                const o = kfObj(); if (!o) return;
                kfEnsureKey(o, Math.round(bm.t)); playSfx('menu_select'); kfRefreshAll();
            };
            pill.querySelector('#kf-delkey').onclick = () => {
                const o = kfObj(); if (!o) return;
                const i = o.keys.findIndex(k => k.t === Math.round(bm.t));
                if (i === -1) { kfToast('NO KEY AT THIS FRAME'); return; }
                if (o.keys.length <= 1) { kfToast('AN OBJECT NEEDS 1 KEY. USE DELETE'); return; }
                o.keys.splice(i, 1); playSfx('menu_back'); kfRefreshAll();
            };
            pill.querySelector('#kf-zin').onclick = () => { bm.zoom = Math.min(8, bm.zoom * 1.5); kfRenderTimeline(); };
            pill.querySelector('#kf-zout').onclick = () => { bm.zoom = Math.max(0.5, bm.zoom / 1.5); kfRenderTimeline(); };

            kfRenderInspector();
            kfRenderTimeline();
            kfSyncPlayBtn();
            applyPillCollapsed();
        } else if (bm.mode === 'math') {
            const colLeft = document.createElement('div');
            colLeft.className = 'dtm-col';
            const em = bm.emitters[bm.selectedEmitter] || bm.emitters[0];
            colLeft.innerHTML = `
                <div style="display:flex; justify-content:space-between; align-items:center;">
                    <div class="dtm-chip-row">
                        ${bm.emitters.map((_, i) => `<button class="dtm-chip ${i===bm.selectedEmitter?'active':''}" data-em="${i}">SPAWNER #${i+1}</button>`).join('')}
                    </div>
                    <button class="dtm-btn ${bm.previewPlaying?'active':''}" id="bm-sim-btn">
                        ${bm.previewPlaying ? '■ STOP' : '▶ PREVIEW'}
                    </button>
                </div>
                <div class="dtm-field"><label>Trajectory</label>
                    <select id="em-pat">
                        <option value="radial" ${em.pattern==='radial'?'selected':''}>Radial Ring</option>
                        <option value="spiral" ${em.pattern==='spiral'?'selected':''}>Spinning Spiral</option>
                        <option value="aimed" ${em.pattern==='aimed'?'selected':''}>Aimed Fan</option>
                        <option value="rain" ${em.pattern==='rain'?'selected':''}>Top-Down Rain</option>
                        <option value="sine" ${em.pattern==='sine'?'selected':''}>Sine Wave</option>
                    </select>
                </div>
                <div class="dtm-field"><label>Count / Rate</label>
                    <input type="number" id="em-cnt" value="${em.count}" min="1" max="36" title="Bullets per burst">
                    <input type="number" id="em-int" value="${em.interval}" min="3" max="120" title="Frames between bursts">
                </div>
                <div class="dtm-field"><label>Speed / Size</label>
                    <input type="number" step="0.2" id="em-spd" value="${em.speed}" min="0.2" max="10">
                    <input type="number" id="em-sz" value="${em.size}" min="2" max="24">
                </div>
                <div style="font-size:10px; color:#888;">Spawners become keyframe objects when you save, so they are exported and can fly outside the box. Use → KEYFRAMES to tweak them by hand.</div>
                <button class="dtm-btn play" id="bm-to-keys">→ KEYFRAMES (EDIT BY HAND)</button>
            `;
            colLeft.querySelectorAll('[data-em]').forEach(b => b.onclick = () => { bm.selectedEmitter = Number(b.dataset.em); renderActiveTabDock(); });
            colLeft.querySelector('#em-pat').onchange = e => em.pattern = e.target.value;
            colLeft.querySelector('#em-cnt').oninput = e => em.count = Math.max(1, Number(e.target.value) || 1);
            colLeft.querySelector('#em-int').oninput = e => em.interval = Math.max(2, Number(e.target.value) || 15);
            colLeft.querySelector('#em-spd').oninput = e => em.speed = Number(e.target.value) || 2;
            colLeft.querySelector('#em-sz').oninput = e => em.size = Number(e.target.value) || 5;
            colLeft.querySelector('#bm-sim-btn').onclick = () => { bm.previewPlaying = !bm.previewPlaying; bm.previewTick = 0; renderActiveTabDock(); };
            colLeft.querySelector('#bm-to-keys').onclick = () => {
                const objs = kfFromEmitters(bm.emitters, bm.duration, arena.w, arena.h);
                if (!objs) { kfToast('TOO MANY BULLETS. RAISE THE RATE'); return; }
                bm.kf.objects.push(...objs.slice(0, Math.max(0, 200 - bm.kf.objects.length)));
                bm.sel = Math.max(0, bm.kf.objects.length - objs.length);
                bm.t = 0; bm.mode = 'keys';
                playSfx('menu_select'); positionDockDeck(); renderActiveTabDock();
            };
            leftBody.appendChild(colLeft);
        } else if (bm.mode === 'platforms') {
            const colLeft = document.createElement('div');
            colLeft.className = 'dtm-col';
            const plats = bm.kf.modeData.blue.platforms;
            if (bm.edSel === undefined || bm.edSel === null || bm.edSel >= plats.length) bm.edSel = null;
            const cards = plats.map((p, i) => `
                <div class="ed-card ${bm.edSel === i ? 'sel' : ''}" data-pcard="${i}">
                    <div class="ed-card-head"><span><i style="display:inline-block;width:10px;height:10px;border-radius:3px;background:#6c8cff;margin-right:6px;"></i>Platform ${i + 1}</span>
                        <button type="button" class="ed-pill danger" data-pdel="${i}">Remove</button></div>
                    <div class="ed-steppers">
                        ${edStep('X', { 'data-pf': 'x', 'data-p': i }, p.x, 5, -600, 1200)}
                        ${edStep('Y', { 'data-pf': 'y', 'data-p': i }, p.y, 5, -600, 1200)}
                    </div>
                    <div class="ed-steppers">
                        ${edStep('W', { 'data-pf': 'w', 'data-p': i }, p.w, 5, 4, 600)}
                        ${edStep('H', { 'data-pf': 'h', 'data-p': i }, p.h, 2, 2, 245)}
                    </div>
                </div>`).join('');
            colLeft.innerHTML = `
                <div class="ed-panel">
                    <div class="ed-hero" style="color:#8fb2ff;">BLUE SOUL · PLATFORMS</div>
                    <div class="ed-row">
                        <button type="button" class="ed-pill big ${bm.playing ? 'on' : ''}" id="pl-play">${bm.playing ? '■ STOP' : '▶ PREVIEW'}</button>
                    </div>
                    <div class="ed-hint">Drag a platform right on the stage to move it. Tap + / − to resize. The soul lands on platforms and jumps from them.</div>
                    <div style="overflow:auto; display:flex; flex-direction:column; gap:6px;">${cards || '<div class="ed-empty">No platforms yet. Tap + in the sidebar to add one, then drag it on the stage.</div>'}</div>
                </div>
            `;
            colLeft.querySelector('#pl-play').onclick = () => { kfPlay(!bm.playing); renderActiveTabDock(); };
            colLeft.querySelectorAll('[data-pf]').forEach(inp => inp.oninput = e => {
                const p = plats[+e.target.dataset.p]; if (!p) return;
                const f = e.target.dataset.pf;
                p[f] = f === 'h' ? kfInt(e.target.value, 2, 245, p.h) : f === 'w' ? kfInt(e.target.value, 4, 600, p.w) : kfInt(e.target.value, -600, 1200, p[f]);
            });
            colLeft.querySelectorAll('[data-pdel]').forEach(b => b.onclick = () => { plats.splice(+b.dataset.pdel, 1); bm.edSel = null; playSfx('menu_back'); renderActiveTabDock(); });
            colLeft.querySelectorAll('[data-pcard]').forEach(c => c.onpointerdown = () => { bm.edSel = +c.dataset.pcard; colLeft.querySelectorAll('[data-pcard]').forEach(x => x.classList.toggle('sel', x === c)); });
            edWireNudges(colLeft);
            leftBody.appendChild(colLeft);
        } else if (bm.mode === 'chart') {
            const colLeft = document.createElement('div');
            colLeft.className = 'dtm-col';
            colLeft.style.flex = '1';
            const g = bm.kf.modeData.green;
            if (bm.green8Way === undefined) bm.green8Way = green8WayOf(selMeta);
            const dirs = bm.green8Way ? SHIELD_DIRS_8 : SHIELD_DIRS_4;
            const step = 10, nCols = Math.max(1, Math.floor(bm.duration / step));
            const noteSet = new Set(g.notes.map(n => n.t + '|' + n.dir));
            const arrow = d => SHIELD_DIR_ARROWS[d] || d;
            const CELL = 28, GAP = 3, CW = CELL + GAP;
            let cells = '';
            for (const dir of dirs) {
                cells += `<div style="display:flex; align-items:center; height:${CELL}px; margin-bottom:${GAP}px;"><div style="width:70px; flex:none; font-size:11px; font-weight:bold; color:#ddd;">${arrow(dir)} ${dir.toUpperCase()}</div>`;
                for (let c = 0; c < nCols; c++) {
                    const t = c * step, on = noteSet.has(t + '|' + dir), now = Math.round(bm.t) >= t && Math.round(bm.t) < t + step;
                    cells += `<div class="ch-cell${on ? ' on' : ''}${now ? ' now' : ''}" data-dir="${dir}" data-t="${t}" title="${dir} @ frame ${t}" style="width:${CELL}px; height:${CELL}px; flex:none; margin-right:${GAP}px; box-sizing:border-box; cursor:pointer; display:flex; align-items:center; justify-content:center;"><span class="ch-arrow">${on ? arrow(dir) : ''}</span></div>`;
                }
                cells += '</div>';
            }
            colLeft.innerHTML = `
                <div class="ed-panel">
                    <div class="ed-hero" style="color:#00ff21;">GREEN SOUL · CHART</div>
                    <div class="ed-row">
                        <button type="button" class="ed-pill big ${bm.playing ? 'on' : ''}" id="ch-play">${bm.playing ? '■ STOP' : '▶ PREVIEW'}</button>
                        <label class="ed-pill ${bm.green8Way ? 'on' : ''}" style="display:flex; align-items:center; gap:6px;"><input type="checkbox" id="ch-g8" ${bm.green8Way ? 'checked' : ''} style="width:18px; height:18px;"> 8-way</label>
                        <button type="button" class="ed-pill danger" id="ch-clear">CLEAR</button>
                    </div>
                    <div class="ed-steppers" style="max-width:240px;">
                        ${edStep('SPD', { id: 'ch-speed' }, g.speed, 5, 10, 300, 'Frames a note takes to cross the box')}
                    </div>
                    <div class="ed-hint">Tap a cell to add or remove a note. Notes slide to the centre. Face the shield toward the arrow when the note arrives to block it.</div>
                    <div id="ch-grid" style="overflow:auto; margin-top:2px; user-select:none; touch-action:pan-x pan-y;">
                        <div style="display:flex; height:16px;"><div style="width:70px; flex:none;"></div>${Array.from({ length: nCols }, (_, c) => c * step % 30 === 0 ? `<div style="width:${CW}px; flex:none; font-size:9px; color:#888; text-align:center;">${c * step}</div>` : `<div style="width:${CW}px; flex:none;"></div>`).join('')}</div>
                        ${cells}
                    </div>
                </div>
            `;
            bm._chCol = Math.floor(bm.t / 10);
            colLeft.querySelector('#ch-play').onclick = () => { kfPlay(!bm.playing); renderActiveTabDock(); };
            colLeft.querySelector('#ch-clear').onclick = () => { g.notes = []; playSfx('menu_back'); renderActiveTabDock(); };
            colLeft.querySelector('#ch-speed').oninput = e => { g.speed = kfInt(e.target.value, 10, 300, g.speed); };
            colLeft.querySelector('#ch-speed').onchange = e => { g.speed = kfInt(e.target.value, 10, 300, g.speed); e.target.value = g.speed; };
            edWireNudges(colLeft);
            colLeft.querySelector('#ch-g8').onchange = e => { bm.green8Way = e.target.checked; playSfx('menu_move'); renderActiveTabDock(); };
            colLeft.querySelector('#ch-grid').addEventListener('click', e => {
                const cell = e.target.closest('.ch-cell');
                if (!cell) return;
                const t = +cell.dataset.t, dir = cell.dataset.dir;
                const idx = g.notes.findIndex(n => n.t === t && n.dir === dir);
                if (idx >= 0) g.notes.splice(idx, 1);
                else g.notes.push({ t, dir });
                g.notes.sort((a, b) => a.t - b.t);
                playSfx(idx >= 0 ? 'menu_back' : 'menu_select');
                renderActiveTabDock();
            });
            leftBody.appendChild(colLeft);
        } else if (bm.mode === 'track') {
            const colLeft = document.createElement('div');
            colLeft.className = 'dtm-col';
            colLeft.style.flex = '1';
            const ow = bm.kf.modeData.orange;
            if (!ow.rows.length) {
                ow.rows.push({ y: Math.round(arena.h / 2), h: 16, speed: -2, segments: [{ x: Math.round(arena.w * 0.6), w: 48, blue: false }] });
            }
            kfTrackBake();
            const rowHtml = ow.rows.map((row, r) => `
                <div class="ed-card">
                    <div class="ed-card-head"><span><i style="display:inline-block;width:10px;height:10px;border-radius:3px;background:#ff9900;margin-right:6px;"></i>Track ${r + 1}</span>
                        <span class="ed-row">
                            <button type="button" class="ed-pill" data-waddle="${r}">+ WALL</button>
                            <button type="button" class="ed-pill danger" data-wdel="${r}">Remove track</button>
                        </span></div>
                    <div class="ed-steppers">
                        ${edStep('Y', { 'data-wf': 'y', 'data-r': r }, row.y, 5, -600, 1200)}
                        ${edStep('H', { 'data-wf': 'h', 'data-r': r }, row.h, 2, 4, 245)}
                        ${edStep('SPD', { 'data-wf': 'speed', 'data-r': r }, row.speed, 0.25, -30, 30, 'Walls per frame. Negative slides left, positive slides right')}
                    </div>
                    ${row.segments.map((s, si) => `
                        <div class="ed-card" style="padding:6px; border-color:${s.blue ? '#3550ff' : '#444'}; background:${s.blue ? 'linear-gradient(160deg,#0b1030,#060818)' : '#0c0c14'};">
                            <div class="ed-card-head"><span>Wall ${r + 1}.${si + 1}</span>
                                <span class="ed-row">
                                    <button type="button" class="ed-pill ${s.blue ? 'dark on' : ''}" data-wblue="${r}:${si}" title="Dark blue walls can be smashed by the orange dash">${s.blue ? 'DARK BLUE' : 'WHITE'}</button>
                                    <button type="button" class="ed-pill danger" data-wsdel="${r}:${si}" aria-label="Remove wall">✕</button>
                                </span></div>
                            <div class="ed-steppers">
                                ${edStep('X', { 'data-wsf': 'x', 'data-r': r, 'data-s': si }, s.x, 5, -1200, 2400, 'Left edge at frame 0')}
                                ${edStep('W', { 'data-wsf': 'w', 'data-r': r, 'data-s': si }, s.w, 5, 4, 600)}
                            </div>
                        </div>`).join('')}
                </div>`).join('');
            colLeft.innerHTML = `
                <div class="ed-panel">
                    <div class="ed-hero" style="color:#ff9900;">ORANGE SOUL · SLIDING TRACK</div>
                    <div class="ed-row">
                        <button type="button" class="ed-pill big ${bm.playing ? 'on' : ''}" id="wl-play">${bm.playing ? '■ STOP' : '▶ PREVIEW'}</button>
                    </div>
                    <div class="ed-hint">Drag a wall on the stage: sideways moves the wall, up and down moves its whole track. WHITE hurts the soul. DARK BLUE also hurts, but the orange dash smashes it.</div>
                    <div style="overflow:auto; display:flex; flex-direction:column; gap:8px;">${rowHtml}</div>
                </div>
            `;
            colLeft.querySelector('#wl-play').onclick = () => { kfTrackBake(); kfPlay(!bm.playing); renderActiveTabDock(); };
            colLeft.querySelectorAll('[data-wdel]').forEach(b => b.onclick = () => { ow.rows.splice(+b.dataset.wdel, 1); kfTrackBake(); playSfx('menu_back'); renderActiveTabDock(); });
            colLeft.querySelectorAll('[data-waddle]').forEach(b => b.onclick = () => { const row = ow.rows[+b.dataset.waddle]; if (row && row.segments.length < 30) row.segments.push({ x: Math.round(arena.w * 0.7), w: 36, blue: false }); kfTrackBake(); renderActiveTabDock(); });
            colLeft.querySelectorAll('[data-wf]').forEach(inp => inp.oninput = e => {
                const row = ow.rows[+e.target.dataset.r]; if (!row) return;
                const f = e.target.dataset.wf;
                row[f] = f === 'h' ? kfInt(e.target.value, 4, 245, row.h) : f === 'speed' ? kfNum(e.target.value, -30, 30, row.speed) : kfInt(e.target.value, -600, 1200, row.y);
                kfTrackBake();
            });
            colLeft.querySelectorAll('[data-wsf]').forEach(inp => inp.oninput = e => {
                const row = ow.rows[+e.target.dataset.r]; const s = row && row.segments[+e.target.dataset.s]; if (!s) return;
                const f = e.target.dataset.wsf;
                s[f] = f === 'w' ? kfInt(e.target.value, 4, 600, s.w) : kfInt(e.target.value, -1200, 2400, s.x);
                kfTrackBake();
            });
            colLeft.querySelectorAll('[data-wblue]').forEach(b => b.onclick = () => { const [r, si] = b.dataset.wblue.split(':').map(Number); const s = ow.rows[r] && ow.rows[r].segments[si]; if (s) s.blue = !s.blue; kfTrackBake(); renderActiveTabDock(); });
            colLeft.querySelectorAll('[data-wsdel]').forEach(b => b.onclick = () => { const [r, si] = b.dataset.wsdel.split(':').map(Number); if (ow.rows[r]) ow.rows[r].segments.splice(si, 1); kfTrackBake(); renderActiveTabDock(); });
            edWireNudges(colLeft);
            leftBody.appendChild(colLeft);
        } else if (bm.mode === 'targets') {
            const colLeft = document.createElement('div');
            colLeft.className = 'dtm-col';
            colLeft.style.flex = '1';
            const tg = bm.kf.modeData.yellow.targets;
            if (!tg.length) tg.push({ shape: 'circle', x: Math.round(arena.w * 0.65), y: Math.round(arena.h * 0.35), r: 8, w: 20, h: 20, vx: -1.5, vy: 0 });
            kfTargetsBake();
            if (bm.edSel === undefined || bm.edSel === null || bm.edSel >= tg.length) bm.edSel = null;
            const cards = tg.map((t, i) => `
                <div class="ed-card ${bm.edSel === i ? 'sel' : ''}" data-tcard="${i}">
                    <div class="ed-card-head"><span><i style="display:inline-block;width:10px;height:10px;border-radius:50%;background:#3350ff;margin-right:6px;"></i>Projectile ${i + 1}</span>
                        <button type="button" class="ed-pill danger" data-tdel="${i}">Remove</button></div>
                    <div class="ed-row">
                        <button type="button" class="ed-pill ${t.shape === 'circle' ? 'on' : ''}" data-tshape="circle" data-i="${i}">● Circle</button>
                        <button type="button" class="ed-pill ${t.shape === 'rect' ? 'on' : ''}" data-tshape="rect" data-i="${i}">■ Rectangle</button>
                    </div>
                    <div class="ed-steppers">
                        ${edStep('X', { 'data-tf': 'x', 'data-i': i }, t.x, 5, -600, 1200)}
                        ${edStep('Y', { 'data-tf': 'y', 'data-i': i }, t.y, 5, -600, 1200)}
                    </div>
                    ${t.shape === 'circle'
                        ? `<div class="ed-steppers">${edStep('R', { 'data-tf': 'r', 'data-i': i }, t.r, 1, 1, 300)}</div>`
                        : `<div class="ed-steppers">${edStep('W', { 'data-tf': 'w', 'data-i': i }, t.w, 2, 4, 600)}${edStep('H', { 'data-tf': 'h', 'data-i': i }, t.h, 2, 4, 600)}</div>`}
                    <div class="ed-steppers">
                        ${edStep('VX', { 'data-tf': 'vx', 'data-i': i }, t.vx, 0.25, -30, 30, 'Horizontal speed per frame')}
                        ${edStep('VY', { 'data-tf': 'vy', 'data-i': i }, t.vy, 0.25, -30, 30, 'Vertical speed per frame')}
                    </div>
                </div>`).join('');
            colLeft.innerHTML = `
                <div class="ed-panel">
                    <div class="ed-hero" style="color:#ffff00;">YELLOW SOUL · DESTRUCTIBLE PROJECTILES</div>
                    <div class="ed-row">
                        <button type="button" class="ed-pill big ${bm.playing ? 'on' : ''}" id="tg-play">${bm.playing ? '■ STOP' : '▶ PREVIEW'}</button>
                    </div>
                    <div class="ed-hint">Drag a dark-blue projectile on the stage to move it. It hurts the soul, but a yellow shot destroys it. Use KEYFRAMES for other bullets.</div>
                    <div style="overflow:auto; display:flex; flex-direction:column; gap:6px;">${cards}</div>
                </div>
            `;
            colLeft.querySelector('#tg-play').onclick = () => { kfTargetsBake(); kfPlay(!bm.playing); renderActiveTabDock(); };
            colLeft.querySelectorAll('[data-tdel]').forEach(b => b.onclick = () => { tg.splice(+b.dataset.tdel, 1); bm.edSel = null; kfTargetsBake(); playSfx('menu_back'); renderActiveTabDock(); });
            colLeft.querySelectorAll('[data-tshape]').forEach(b => b.onclick = () => { const t = tg[+b.dataset.i]; if (!t) return; t.shape = b.dataset.tshape === 'rect' ? 'rect' : 'circle'; kfTargetsBake(); playSfx('menu_move'); renderActiveTabDock(); });
            colLeft.querySelectorAll('[data-tf]').forEach(inp => {
                const handler = e => {
                    const t = tg[+e.target.dataset.i]; if (!t) return;
                    const f = e.target.dataset.tf;
                    const lim = f === 'r' ? [1, 300, t.r] : (f === 'w' || f === 'h') ? [4, 600, t[f]] : (f === 'vx' || f === 'vy') ? [-30, 30, t[f]] : [-600, 1200, t[f]];
                    t[f] = (f === 'vx' || f === 'vy') ? kfNum(e.target.value, lim[0], lim[1], lim[2]) : kfInt(e.target.value, lim[0], lim[1], lim[2]);
                    kfTargetsBake();
                };
                inp.oninput = handler;
                inp.onchange = handler;
            });
            colLeft.querySelectorAll('[data-tcard]').forEach(c => c.onpointerdown = () => { bm.edSel = +c.dataset.tcard; colLeft.querySelectorAll('[data-tcard]').forEach(x => x.classList.toggle('sel', x === c)); });
            edWireNudges(colLeft);
            leftBody.appendChild(colLeft);
        }

        // Right column: attack settings + save
        const colRight = document.createElement('div');
        colRight.className = 'dtm-col';
        colRight.innerHTML = `
            <div class="dtm-field"><label>Attack Name</label><input type="text" id="bm-save-name" value="${kfEsc(saveDefault)}"></div>
            <div class="dtm-field"><label>Dmg / Ticks</label>
                <input type="number" id="bm-dmg" value="${bm.damage}" min="1" title="Damage per hit">
                <input type="number" id="bm-dur" value="${bm.duration}" min="60" max="3600" step="30" title="Attack length in frames (60 = 1s)"></div>
            <div class="dtm-field"><label>Box W × H</label>
                <input type="number" id="bm-bw" value="${Math.round(arena.w)}" min="48" max="580" step="5">
                <input type="number" id="bm-bh" value="${Math.round(arena.h)}" min="48" max="245" step="5"></div>
            ${bm.mode !== 'math' ? `<div class="dtm-field"><label>Outside box</label>
                <button class="dtm-btn ${bm.kf.clip ? '' : 'active'}" id="bm-clip" style="flex:1;">${bm.kf.clip ? 'HIDDEN (CLIPPED)' : 'VISIBLE'}</button></div>` : ''}
            <div class="dtm-field"><label>Dialogue</label><input type="text" id="bm-dlg" value="${kfEsc(selMeta.dialogue || '')}" placeholder="Optional line before this attack"></div>
            ${soulMode === 'blue' ? `<div class="dtm-field"><label>Gravity</label><select id="bm-grav" title="Gravity direction">${Object.keys(GRAVITY_DIRS).map(g => `<option value="${g}" ${gravityOf(selMeta) === g ? 'selected' : ''}>${g}</option>`).join('')}</select></div>` : ''}
            ${soulMode === 'purple' ? `<div class="dtm-field"><label>Web Lines</label><input type="number" id="bm-web" min="1" max="9" step="1" value="${webLinesOf(selMeta)}" title="Horizontal web lines"></div>` : ''}
            ${selectedAttackFile ? `<button class="dtm-btn danger" id="bm-remove-atk">✕ REMOVE THIS ATTACK</button>` : ''}
            <div style="display:flex; gap:6px; margin-top:auto; position:sticky; bottom:0; background:#0b0b11; padding:4px 0 2px;">
                <button class="dtm-btn" id="bm-save-only" style="flex:1;">SAVE TO T${selectedTurn}</button>
                <button class="dtm-btn play" id="bm-bake-test" style="flex:1;">▶ SAVE & PLAYTEST</button>
            </div>
        `;

        colRight.querySelector('#bm-save-name').oninput = e => { bm._saveName = e.target.value; };
        colRight.querySelector('#bm-dmg').oninput = e => { bm.damage = Math.max(1, Number(e.target.value) || 18); };
        colRight.querySelector('#bm-dur').onchange = e => {
            bm.duration = kfInt(e.target.value, 60, 3600, 360);
            e.target.value = bm.duration;
            if (bm.t > bm.duration) bm.t = bm.duration;
            if (bm.mode === 'track') kfTrackBake();
            if (bm.mode === 'targets') kfTargetsBake();
            if (bm.mode === 'chart' || bm.mode === 'track' || bm.mode === 'targets') { e.target.value = bm.duration; renderActiveTabDock(); return; }
            kfRenderTimeline();
        };
        colRight.querySelector('#bm-bw').oninput = e => { cfg.arena.w = kfInt(e.target.value, 48, 580, 180); syncRuntimeToConfig(); };
        colRight.querySelector('#bm-bh').oninput = e => { cfg.arena.h = kfInt(e.target.value, 48, 245, 150); syncRuntimeToConfig(); };
        const clipBtn = colRight.querySelector('#bm-clip');
        if (clipBtn) clipBtn.onclick = () => {
            bm.kf.clip = !bm.kf.clip;
            clipBtn.textContent = bm.kf.clip ? 'HIDDEN (CLIPPED)' : 'VISIBLE';
            clipBtn.classList.toggle('active', !bm.kf.clip);
        };
        colRight.querySelector('#bm-dlg').oninput = e => { selMeta.dialogue = e.target.value; };
        const gravSel = colRight.querySelector('#bm-grav');
        if (gravSel) gravSel.onchange = e => { selMeta.gravity = e.target.value; };
        const webInp = colRight.querySelector('#bm-web');
        if (webInp) webInp.oninput = e => { selMeta.webLines = webLinesOf({ webLines: e.target.value }); };
        const rmAtkBtn = colRight.querySelector('#bm-remove-atk');
        if (rmAtkBtn) rmAtkBtn.onclick = () => {
            const curP = cfg.phases[selectedPhaseIdx] || cfg.phases[0];
            const list = (curP.attacks.turns[selectedTurn] = curP.attacks.turns[selectedTurn] || []);
            const idx = list.indexOf(selectedAttackFile);
            if (idx !== -1) list.splice(idx, 1);
            selectedAttackFile = list[0] || '';
            bm.open = false; bm.playing = false; bm.previewPlaying = false;
            playSfx('menu_back');
            renderActiveTabDock();
        };

        const bakeAttack = async (andPlaytest) => {
            const rawName = colRight.querySelector('#bm-save-name').value.trim() || 'custom_atk';
            const base = rawName.replace(/\.(gif|png|kf)$/i, '') || 'custom_atk';
            const fileName = `${base}.kf`;

            let data;
            if (bm.mode === 'math') {
                const objs = kfFromEmitters(bm.emitters, bm.duration, arena.w, arena.h);
                if (!objs) { kfToast('TOO MANY BULLETS. RAISE THE RATE'); return; }
                data = { v: 1, clip: false, objects: objs };
            } else {
                if (bm.mode === 'track') kfTrackBake();
                if (bm.mode === 'targets') kfTargetsBake();
                data = kfPlain(bm.kf);
            }
            data = kfNormalize(data);
            const hasChart = data.modeData.green.notes.length > 0;
            const hasPlats = data.modeData.blue.platforms.length > 0;
            if (!data.objects.length && !hasChart && !hasPlats) { kfToast('ADD AN OBJECT OR A TRACK / NOTE / PLATFORM FIRST'); return; }

            const key = fileName.toLowerCase();
            const prevKey = selectedAttackFile ? selectedAttackFile.toLowerCase() : key;
            const prev = cfg.attackMeta[prevKey] || cfg.attackMeta[key] || {};
            const meta = {
                ...prev, file: fileName, mode: 'keyframe', kfData: data,
                damage: bm.damage, duration: bm.duration, boxW: Math.round(arena.w), boxH: Math.round(arena.h),
                soulMode
            };
            if (soulMode === 'green') {
                if (bm.green8Way) meta.green8Way = true; else delete meta.green8Way;
            } else {
                delete meta.green8Way;
            }
            delete meta.kf; delete meta.fps;
            cfg.attackMeta[key] = meta;

            const phaseAttacks = curPhase.attacks;
            const list = (phaseAttacks.turns[selectedTurn] = phaseAttacks.turns[selectedTurn] || []);
            const selIdx = selectedAttackFile ? list.indexOf(selectedAttackFile) : -1;
            if (selIdx !== -1 && selectedAttackFile !== fileName && selectedAttackFile.replace(/\.(gif|png|kf)$/i, '').toLowerCase() === base.toLowerCase()) {
                list[selIdx] = fileName;   // same name, so it replaces the old GIF in place
            } else if (!list.includes(fileName)) {
                list.push(fileName);
            }
            phaseAttacks.maxTurn = Math.max(phaseAttacks.maxTurn, selectedTurn);
            // Drop the old attack entry when the new .kf name replaced it and nothing else uses it
            if (prevKey !== key && cfg.attackMeta[prevKey] === prev) {
                const used = [cfg.attacks, ...cfg.phases.map(p => p.attacks)].some(seq => seq && Object.values(seq.turns).some(pool => pool.some(f => String(f).toLowerCase() === prevKey)));
                if (!used) delete cfg.attackMeta[prevKey];
            }
            selectedAttackFile = fileName;
            bm._loadedFor = fileName;

            if (andPlaytest) {
                playtestSingleAttack(fileName);
            } else {
                playSfx('spare');
                toggleBulletMaker(false);
            }
        };

        colRight.querySelector('#bm-save-only').onclick = () => bakeAttack(false);
        colRight.querySelector('#bm-bake-test').onclick = () => bakeAttack(true);

        rightBody.appendChild(colRight);
        if (bm.mode === 'keys') kfSetTime(bm.t);
    }

    // Stage: pick up and drag pieces of the visual editors (platforms, projectiles, track walls)
    function edStageDown(pt) {
        if (!bm.kf || !bm.kf.modeData) return false;
        const relX = pt.x - arena.x, relY = pt.y - arena.y;
        const grab = isMobileMaker() ? 16 : 8;
        if (bm.mode === 'platforms') {
            const plats = bm.kf.modeData.blue.platforms;
            for (let i = plats.length - 1; i >= 0; i--) {
                const p = plats[i];
                if (relX >= p.x - grab && relX <= p.x + p.w + grab && relY >= p.y - grab && relY <= p.y + p.h + grab) {
                    bm.edSel = i;
                    dragTarget = { type: 'ed-platform', idx: i, dx: relX - p.x, dy: relY - p.y };
                    playSfx('menu_select');
                    renderActiveTabDock();
                    return true;
                }
            }
        } else if (bm.mode === 'targets') {
            const tg = bm.kf.modeData.yellow.targets;
            for (let i = tg.length - 1; i >= 0; i--) {
                const t = tg[i];
                // hit-test where the projectile is right now in the preview, not only at frame 0
                const ob = bm.kf.objects.find(ob => ob.id === 'target' + i);
                const st = ob && kfSample(ob, bm.t);
                const px = st ? st.x : t.x, py = st ? st.y : t.y;
                const rad = t.shape === 'rect' ? Math.max(t.w, t.h) / 2 : t.r;
                if (Math.hypot(relX - px, relY - py) <= Math.max(grab, rad + 4)) {
                    if (bm.playing) kfPlay(false);
                    bm.edSel = i;
                    dragTarget = { type: 'ed-target', idx: i, dx: relX - px, dy: relY - py, baseX: t.x, baseY: t.y, poseX: px, poseY: py };
                    playSfx('menu_select');
                    renderActiveTabDock();
                    return true;
                }
            }
        } else if (bm.mode === 'track') {
            const ow = bm.kf.modeData.orange;
            for (let r = ow.rows.length - 1; r >= 0; r--) {
                const row = ow.rows[r];
                for (let si = row.segments.length - 1; si >= 0; si--) {
                    const s = row.segments[si];
                    const ob = bm.kf.objects.find(ob => ob.id === 'wall' + r + '_' + si);
                    const st = ob && kfSample(ob, bm.t);
                    const cx = st ? st.x : s.x + s.w / 2, cy = st ? st.y : row.y;
                    if (Math.abs(relY - cy) > row.h / 2 + grab) continue;
                    if (relX >= cx - s.w / 2 - grab && relX <= cx + s.w / 2 + grab) {
                        if (bm.playing) kfPlay(false);
                        bm._trackSel = { r, si };
                        dragTarget = { type: 'ed-track', r, si, dx: relX - cx, dy: relY - cy, baseX: s.x, baseY: row.y, poseX: cx, poseY: cy };
                        playSfx('menu_select');
                        renderActiveTabDock();
                        return true;
                    }
                }
            }
        }
        return false;
    }

    // Stage: pick up and drag objects / path dots directly on the battlefield
    // y of an object in the editor: purple-track objects are shown on their web line
    const kfTrackY = (o, y) => {
        if (!o || !(o.track >= 0) || bm._soulMode !== 'purple') return y;
        const n = Math.max(1, bm._webLines || 3);
        const lo = soul.radius + 4, hi = arena.h - soul.radius - 4;
        return n === 1 ? (lo + hi) / 2 : lo + (hi - lo) * Math.min(o.track, n - 1) / (n - 1);
    };
    function kfStageDown(pt) {
        if (!bm.kf) return false;
        const o = kfObj();
        const grab = isMobileMaker() ? Math.max(9, 18 / scale) : 9;
        if (o) {
            for (let i = o.keys.length - 1; i >= 0; i--) {
                const k = o.keys[i];
                if (Math.hypot(pt.x - (arena.x + k.x), pt.y - (arena.y + kfTrackY(o, k.y))) <= grab) {
                    if (bm.playing) kfPlay(false);
                    dragTarget = { type: 'kf-key', key: k };
                    kfSetTime(k.t);
                    return true;
                }
            }
        }
        const t = Math.round(bm.t);
        for (let i = bm.kf.objects.length - 1; i >= 0; i--) {
            const ob = bm.kf.objects[i], st = kfSample(ob, bm.t);
            if (!st) continue;
            const cx = arena.x + st.x, cy = arena.y + kfTrackY(ob, st.y);
            if (Math.hypot(pt.x - cx, pt.y - cy) <= Math.max(grab, kfRadius(ob, st) + 3)) {
                if (bm.playing) kfPlay(false);
                bm.t = t;
                kfSelect(i);
                dragTarget = { type: 'kf-obj', obj: ob, key: null, dx: cx - pt.x, dy: cy - pt.y };
                return true;
            }
        }
        return false;
    }
    function kfStageMove(pt) {
        const d = dragTarget;
        if (d.type === 'kf-obj' && !d.key) {      // the key is only made once the object actually moves
            d.key = kfEnsureKey(d.obj, Math.round(bm.t));
            kfRenderTimeline();
        }
        d.key.x = Math.round(snapVal(pt.x + (d.dx || 0) - arena.x));
        if (!(d.obj && d.obj.track >= 0)) d.key.y = Math.round(snapVal(pt.y + (d.dy || 0) - arena.y));
        kfRefreshValues();
    }

    function drawKfStage() {
        if (!bm.kf) return;
        kfPlaybackStep();
        const t = bm.t, o = kfObj();
        ctx.save();
        if (bm.kf.clip) { ctx.beginPath(); ctx.rect(arena.x, arena.y, arena.w, arena.h); ctx.clip(); }
        ctx.translate(arena.x, arena.y);
        kfDrawScene(ctx, bm.kf, t, { editor: true, sprites: bm.sprites, boxW: arena.w, boxH: arena.h, purple: bm._soulMode === 'purple', webLines: bm._webLines || 3 });
        ctx.restore();

        // Visual editors: pulsing grab ring around the selected piece, so direct touch drag is easy to find
        if (bm.open && (bm.mode === 'platforms' || bm.mode === 'targets' || bm.mode === 'track')) {
            const pulse = 0.45 + 0.45 * Math.sin(performance.now() / 160);
            ctx.save();
            ctx.translate(arena.x, arena.y);
            ctx.lineWidth = 2;
            ctx.setLineDash([6, 4]);
            ctx.strokeStyle = `rgba(255,255,0,${pulse})`;
            if (bm.mode === 'platforms') {
                const p = bm.kf.modeData.blue.platforms[bm.edSel];
                if (p) ctx.strokeRect(p.x - 4, p.y - 4, p.w + 8, p.h + 8);
            } else if (bm.mode === 'targets') {
                const tg = bm.kf.modeData.yellow.targets[bm.edSel];
                if (tg) {
                    const ob = bm.kf.objects.find(ob => ob.id === 'target' + bm.edSel);
                    const st = ob && kfSample(ob, bm.t);
                    const cx = st ? st.x : tg.x, cy = st ? st.y : tg.y;
                    const rad = (tg.shape === 'rect' ? Math.max(tg.w, tg.h) / 2 : tg.r) + 5;
                    ctx.beginPath(); ctx.arc(cx, cy, rad, 0, Math.PI * 2); ctx.stroke();
                }
            } else if (bm.mode === 'track' && bm._trackSel) {
                const { r, si } = bm._trackSel;
                const row = bm.kf.modeData.orange.rows[r], s = row && row.segments[si];
                if (s) {
                    const ob = bm.kf.objects.find(ob => ob.id === 'wall' + r + '_' + si);
                    const st = ob && kfSample(ob, bm.t);
                    const cx = st ? st.x : s.x + s.w / 2;
                    ctx.strokeRect(cx - s.w / 2 - 4, row.y - row.h / 2 - 4, s.w + 8, row.h + 8);
                }
            }
            ctx.restore();
        }

        // The visual editors show only the scene; trajectories and key dots belong to KEYFRAMES mode
        if (!o || bm.mode !== 'keys') return;
        ctx.save();
        ctx.translate(arena.x, arena.y);
        // trajectory
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = 'rgba(0, 240, 255, 0.75)';
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        const t0 = o.keys[0].t, t1 = o.keys[o.keys.length - 1].t;
        for (let tt = t0; tt <= t1; tt += 2) {
            const s = kfSample(o, tt);
            if (s) { if (tt === t0) ctx.moveTo(s.x, kfTrackY(o, s.y)); else ctx.lineTo(s.x, kfTrackY(o, s.y)); }
        }
        const sl = kfSample(o, t1);
        if (sl) ctx.lineTo(sl.x, kfTrackY(o, sl.y));
        ctx.stroke();
        ctx.setLineDash([]);
        // keyframe dots
        const now = Math.round(t);
        o.keys.forEach(k => {
            const here = k.t === now;
            const ky = kfTrackY(o, k.y);
            ctx.fillStyle = here ? '#ffff00' : '#00f0ff';
            ctx.strokeStyle = '#000';
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            ctx.moveTo(k.x, ky - 6); ctx.lineTo(k.x + 6, ky); ctx.lineTo(k.x, ky + 6); ctx.lineTo(k.x - 6, ky); ctx.closePath();
            ctx.fill(); ctx.stroke();
        });
        // selection ring (or a ghost where the object will appear when it does not exist right now)
        const st = kfSample(o, t);
        const p = st || kfPoseAt(o, t);
        ctx.strokeStyle = '#ffff00';
        ctx.lineWidth = 1.5;
        ctx.setLineDash([3, 3]);
        ctx.globalAlpha = st ? 1 : 0.5;
        ctx.beginPath();
        ctx.arc(p.x, kfTrackY(o, p.y), kfRadius(o, p) + 4, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
    }

    // ========================================================================
    // RENDER DOCKED EDITOR CONTENT FOR THE ACTIVE PARTY PANEL TAB
    // ========================================================================
    function renderTabDockBase() {
        const cfg = ensureConfig();
        positionDockDeck();
        if (bm.open) {
            renderBulletMakerInPanel();
            return;
        }
        renderAttacksPanel();
    }

    // ATTACKS view: phases, turns and attacks on the left; the battlefield stays on the right
    function renderAttacksPanel() {
        const cfg = ensureConfig();
        if (selectedPhaseIdx >= cfg.phases.length) selectedPhaseIdx = Math.max(0, cfg.phases.length - 1);
        const curPhase = cfg.phases[selectedPhaseIdx];
        const phaseAttacks = curPhase.attacks;
        const turns = Object.keys(phaseAttacks.turns).map(Number).sort((a, b) => a - b);
        if (!turns.includes(selectedTurn)) selectedTurn = turns[0] || 1;
        const pool = phaseAttacks.turns[selectedTurn] || [];
        if (pool.length > 0 && !pool.includes(selectedAttackFile)) selectedAttackFile = pool[0];
        else if (pool.length === 0) selectedAttackFile = '';
        pool.forEach(f => {
            const k = String(f).toLowerCase();
            if (!cfg.attackMeta[k]) cfg.attackMeta[k] = { file: f, damage: 18, duration: 480, boxW: cfg.arena.w || 180, boxH: cfg.arena.h || 150 };
        });
        const selSoul = edCurrentSoul();

        edEnsureStyle();
        dockDeck.classList.add('ed', 'attacks');
        dockDeck.classList.remove('editing');
        dockDeck.dataset.stTitle = `⚔ ATTACKS · PHASE ${curPhase.num} · TURN ${selectedTurn}`;
        dockDeck.innerHTML = '';
        edMountSidebar(dockDeck, { soul: selSoul, tools: [], mode: 'attacks' });

        const col = document.createElement('div');
        col.className = 'dtm-col';
        col.innerHTML = `
            <div class="ed-panel">
                <div class="ed-row">
                    <button type="button" class="ed-pill big" id="t1-test-turn" style="flex:1;">▶ TEST TURN ${selectedTurn}</button>
                </div>
                <div class="dtm-sec-title"><span>PHASE</span></div>
                <div class="ed-row">
                    ${cfg.phases.map((p, i) => `<button type="button" class="ed-pill ${i === selectedPhaseIdx ? 'on' : ''}" data-ph="${i}" title="${kfEsc(p.trigger || 'Start of battle')}">Phase ${p.num}</button>`).join('')}
                    <button type="button" class="ed-pill" id="t1-add-ph" title="Add a phase">＋ Phase</button>
                </div>
                <div class="dtm-sec-title"><span>TURN ${selectedTurn}</span></div>
                <div class="ed-row">
                    ${turns.map(t => `<button type="button" class="ed-pill ${t === selectedTurn ? 'on' : ''}" data-turn="${t}">Turn ${t}</button>`).join('')}
                    <button type="button" class="ed-pill" id="t1-add-turn">＋ Turn</button>
                    ${turns.length > 1 ? `<button type="button" class="ed-pill danger" id="t1-del-turn">Remove turn</button>` : ''}
                </div>
                <div class="dtm-sec-title"><span>ATTACKS · TAP ONE TO EDIT IT</span></div>
                <div class="ed-atk-list" id="ed-atk-list">
                    ${pool.map((fname, idx) => {
                        const m = cfg.attackMeta[fname.toLowerCase()] || {};
                        const sm = soulModeOf(m);
                        return `<button type="button" class="ed-atk" data-atk="${kfEsc(fname)}">
                            <span class="ed-atk-ico" style="--c:${SOUL_COLORS[sm]}"><img src="${SOUL_SPRITE_BASE}${sm}.png" alt=""></span>
                            <span class="ed-atk-txt"><b>${idx + 1}. ${kfEsc(fname)}</b><small>${sm.toUpperCase()} SOUL · DMG ${m.damage ?? 18} · ${m.duration ?? 480} TICKS</small></span>
                            <span class="ed-atk-go">✎</span>
                        </button>`;
                    }).join('')}
                    <button type="button" class="ed-atk add" id="t1-add-atk-card">
                        <span class="ed-atk-ico">＋</span>
                        <span class="ed-atk-txt"><b>New attack</b><small>TAP TO OPEN THE ATTACK EDITOR</small></span>
                    </button>
                </div>
                <details class="ed-details">
                    <summary>PHASE ${curPhase.num} SETTINGS</summary>
                    <div class="dtm-field">
                        <label>Trigger</label>
                        <input type="text" id="ph-trig" value="${kfEsc(curPhase.trigger || '')}" placeholder="${selectedPhaseIdx === 0 ? 'Auto-starts (Base)' : 'hp_below:50% / turn:3'}" ${selectedPhaseIdx === 0 ? 'disabled style="opacity:0.55;"' : ''}>
                    </div>
                    <div class="dtm-field"><label>Dialogue</label><input type="text" id="ph-dlg" value="${kfEsc(curPhase.dialogue || '')}" placeholder="Boss speech on phase start..."></div>
                    <div class="dtm-field">
                        <label>Music / Loop</label>
                        <input type="text" id="ph-mus" value="${kfEsc(curPhase.music || '')}" placeholder="phase${curPhase.num}.ogg">
                        <input type="text" id="ph-loop" value="${kfEsc(phaseAttacks.loop ?? 'last')}" style="max-width:62px;" title="Turn loop ('last' or turn #)">
                    </div>
                    <div class="dtm-field"><label>Boss Anim</label><input type="text" id="ph-anim" value="${kfEsc(curPhase.boss_anim || '')}" placeholder="optional anim name"></div>
                    ${cfg.phases.length > 1 ? `<button type="button" class="ed-pill danger" id="t1-del-ph">Remove phase</button>` : ''}
                </details>
            </div>
        `;
        const pkPanel = document.createElement('aside');
        pkPanel.id = 'ed-picker';
        pkPanel.className = 'st-float left pk st-hideable' + (bm._pickerOpen === false ? ' closed' : '');
        pkPanel.dataset.side = 'left';
        pkPanel.innerHTML = `<button type="button" class="st-x" aria-label="Hide the attack list">✕</button>`;
        pkPanel.querySelector('.st-x').onclick = () => { if (bm._pickerOpen !== false) togglePickerPanel(); };
        pkPanel.appendChild(col);
        dockDeck.appendChild(pkPanel);

        col.querySelectorAll('[data-ph]').forEach(b => b.onclick = () => {
            selectedPhaseIdx = Number(b.dataset.ph);
            selectedTurn = 1; selectedAttackFile = '';
            playSfx('menu_select'); renderActiveTabDock();
        });
        col.querySelector('#t1-add-ph').onclick = () => {
            cfg.phases.push({ num: cfg.phases.length + 1, trigger: 'hp_below:50%', dialogue: '', music: '',
                boss_anim: '', flavor: [], attacks: { turns: { 1: [] }, loop: 'last', maxTurn: 1 } });
            selectedPhaseIdx = cfg.phases.length - 1;
            selectedTurn = 1; selectedAttackFile = '';
            playSfx('menu_select'); renderActiveTabDock();
        };
        col.querySelectorAll('[data-turn]').forEach(b => b.onclick = () => {
            selectedTurn = Number(b.dataset.turn);
            selectedAttackFile = '';
            renderActiveTabDock();
        });
        col.querySelector('#t1-add-turn').onclick = () => {
            const next = turns.length + 1;
            phaseAttacks.turns[next] = [];
            phaseAttacks.maxTurn = next;
            selectedTurn = next; selectedAttackFile = '';
            playSfx('menu_select'); renderActiveTabDock();
        };
        const delTurnBtn = col.querySelector('#t1-del-turn');
        if (delTurnBtn) delTurnBtn.onclick = () => {
            if (turns.length <= 1) return;
            const remaining = turns.filter(t => t !== selectedTurn);
            const reindexed = {};
            remaining.forEach((oldT, idx) => { reindexed[idx + 1] = phaseAttacks.turns[oldT] || []; });
            phaseAttacks.turns = reindexed;
            phaseAttacks.maxTurn = remaining.length;
            selectedTurn = Math.min(selectedTurn, remaining.length);
            selectedAttackFile = '';
            playSfx('menu_back'); renderActiveTabDock();
        };
        col.querySelectorAll('[data-atk]').forEach(card => card.onclick = () => {
            selectedAttackFile = card.dataset.atk;
            playSfx('menu_select');
            toggleBulletMaker(true);
        });
        col.querySelector('#t1-add-atk-card').onclick = () => { edNewAttack(); };
        col.querySelector('#t1-test-turn').onclick = () => {
            const atk = selectedAttackFile || pool[0];
            if (!atk) { kfToast('ADD AN ATTACK FIRST'); return; }
            playtestSingleAttack(atk);
        };
        col.querySelector('#ph-trig').oninput = e => { curPhase.trigger = e.target.value; };
        col.querySelector('#ph-dlg').oninput = e => { curPhase.dialogue = e.target.value; };
        col.querySelector('#ph-mus').oninput = e => {
            curPhase.music = e.target.value;
            if (selectedPhaseIdx === 0) cfg.audio.music = e.target.value;
        };
        col.querySelector('#ph-loop').oninput = e => {
            const v = e.target.value.trim();
            phaseAttacks.loop = (v === 'last' || isNaN(Number(v))) ? 'last' : Number(v);
        };
        col.querySelector('#ph-anim').oninput = e => { curPhase.boss_anim = e.target.value; };
        const delPh = col.querySelector('#t1-del-ph');
        if (delPh) delPh.onclick = () => {
            if (cfg.phases.length <= 1) return;
            cfg.phases.splice(selectedPhaseIdx, 1);
            cfg.phases.forEach((p, idx) => p.num = idx + 1);
            cfg.attacks = cfg.phases[0].attacks;
            selectedPhaseIdx = Math.max(0, selectedPhaseIdx - 1);
            selectedTurn = 1; selectedAttackFile = '';
            playSfx('menu_back'); renderActiveTabDock();
        };
    }


    // --- Coordinate Helpers ---
    function screenToVirtual(clientX, clientY) {
        return {
            x: (clientX - offsetX) / scale,
            y: (clientY - offsetY) / scale
        };
    }
    const snapVal = v => snapToGrid ? Math.round(v / 5) * 5 : Math.round(v);
    const pointInRect = (px, py, rx, ry, rw, rh) => px >= rx && px <= rx + rw && py >= ry && py <= ry + rh;

    // --- Canvas Pointer Interactions (Switch Party Panel Tabs / Paint / Drag Enemies) ---
    canvas.addEventListener('pointerdown', (e) => {
        if (!window.__makerMode) return;
        if (enemyPopOpen() && e.button !== 2) closeEnemyPop();
        if (e.button !== 0) return;
        const pt = screenToVirtual(e.clientX, e.clientY);

        // 1. Arena bottom-right resize handle (larger 18px touch radius)
        const brX = arena.x + arena.w, brY = arena.y + arena.h;
        if (Math.hypot(pt.x - brX, pt.y - brY) <= 18) {
            dragTarget = { type: 'arena-br', startX: pt.x, startY: pt.y, origW: arena.w, origH: arena.h };
            playSfx('menu_select');
            return;
        }

        // 2. Keyframe stage: grab objects and path dots anywhere on screen, not only inside the box
        if (bm.open && bm.mode === 'keys' && kfStageDown(pt)) return;
        // 2a. Visual editors: grab a platform, projectile or track wall straight on the stage
        if (bm.open && (bm.mode === 'platforms' || bm.mode === 'targets' || bm.mode === 'track') && edStageDown(pt)) return;

        // 2b. Inside the bullet maker arena
        if (bm.open && pointInRect(pt.x, pt.y, arena.x, arena.y, arena.w, arena.h)) {
            if (bm.mode === 'math') {
                for (let i = bm.emitters.length - 1; i >= 0; i--) {
                    const em = bm.emitters[i];
                    if (Math.hypot(pt.x - (arena.x + em.x), pt.y - (arena.y + em.y)) <= 18) {
                        bm.selectedEmitter = i; dragTarget = { type: 'emitter', idx: i }; renderActiveTabDock(); return;
                    }
                }
            }
        }

        // 3. Party members on stage: click / tap = edit, drag = move
        for (let i = party.length - 1; i >= 0; i--) {
            const m = party[i];
            const { x: px, y: fy } = partyPos(m, i);
            if (pointInRect(pt.x, pt.y, px - 38, fy - 84, 76, 90)) {
                dragTarget = { type: 'party', idx: i, id: m.id, startX: pt.x, startY: pt.y, origX: px, origY: fy, moved: false, downT: performance.now() };
                startPartyHold(i);
                playSfx('menu_select');
                return;
            }
        }

        // 4. Drag Enemies on Stage
        for (let i = enemies.length - 1; i >= 0; i--) {
            const en = enemies[i];
            if (en.spared) continue;
            const w = en.asset ? en.asset.w * (en.scale || 2) : 44;
            const h = en.asset ? en.asset.h * (en.scale || 2) : 44;
            if (pointInRect(pt.x, pt.y, en.x - 6, en.y - 6, w + 12, h + 12)) {
                dragTarget = { type: 'enemy', idx: i, startX: pt.x, startY: pt.y, origX: en.x, origY: en.y, moved: false };
                selectedEnemyIdx = i;
                startEnemyHold(i);
                playSfx('menu_select');
                return;
            }
        }
    });

    // Right-click an enemy on the stage: open its settings popup
    canvas.addEventListener('contextmenu', (e) => {
        if (!window.__makerMode) return;
        e.preventDefault();
        const pt = screenToVirtual(e.clientX, e.clientY);
        for (let i = enemies.length - 1; i >= 0; i--) {
            const en = enemies[i];
            if (en.spared) continue;
            const w = en.asset ? en.asset.w * (en.scale || 2) : 44;
            const h = en.asset ? en.asset.h * (en.scale || 2) : 44;
            if (pointInRect(pt.x, pt.y, en.x - 6, en.y - 6, w + 12, h + 12)) { openEnemyPop(i); return; }
        }
        for (let i = party.length - 1; i >= 0; i--) {
            const m = party[i];
            const { x: px, y: fy } = partyPos(m, i);
            if (pointInRect(pt.x, pt.y, px - 38, fy - 84, 76, 90)) { openPartyPop(i); return; }
        }
        closeEnemyPop();
        closePartyPop();
    });

    window.addEventListener('pointermove', (e) => {
        if (!window.__makerMode) return;
        const pt = screenToVirtual(e.clientX, e.clientY);
        const cfg = ensureConfig();
        if (!dragTarget) return;
        if (dragTarget.type === 'kf-obj' || dragTarget.type === 'kf-key') { kfStageMove(pt); stHideChrome(e.clientX, e.clientY); return; }
        if (dragTarget.type === 'ed-platform' || dragTarget.type === 'ed-target' || dragTarget.type === 'ed-track') {
            const relX = pt.x - arena.x, relY = pt.y - arena.y, d = dragTarget;
            if (d.type === 'ed-platform') {
                const p = bm.kf.modeData.blue.platforms[d.idx];
                if (p) { p.x = Math.max(-600, Math.min(1200, Math.round(snapVal(relX - d.dx)))); p.y = Math.max(-600, Math.min(1200, Math.round(snapVal(relY - d.dy)))); }
            } else if (d.type === 'ed-target') {
                const t = bm.kf.modeData.yellow.targets[d.idx];
                if (t) {
                    // drag from the current pose; the change is applied to the frame-0 base position
                    t.x = Math.max(-600, Math.min(1200, Math.round(snapVal(d.baseX + (relX - d.dx) - d.poseX))));
                    t.y = Math.max(-600, Math.min(1200, Math.round(snapVal(d.baseY + (relY - d.dy) - d.poseY))));
                    kfTargetsBake();
                }
            } else if (d.type === 'ed-track') {
                const row = bm.kf.modeData.orange.rows[d.r], s = row && row.segments[d.si];
                if (s) {
                    s.x = Math.max(-1200, Math.min(2400, Math.round(snapVal(d.baseX + (relX - d.dx) - d.poseX))));
                    row.y = Math.max(-600, Math.min(1200, Math.round(snapVal(d.baseY + (relY - d.dy) - d.poseY))));
                    kfTrackBake();
                }
            }
            stHideChrome(e.clientX, e.clientY);
            return;
        }

        if (dragTarget.type === 'emitter') {
            const em = bm.emitters[dragTarget.idx];
            em.x = Math.max(4, Math.min(arena.w - 4, snapVal(pt.x - arena.x)));
            em.y = Math.max(4, Math.min(arena.h - 4, snapVal(pt.y - arena.y)));
            stHideChrome(e.clientX, e.clientY);
        } else if (dragTarget.type === 'enemy') {
            if (!dragTarget.moved) {
                if (Math.hypot(pt.x - dragTarget.startX, pt.y - dragTarget.startY) <= 4) return;
                dragTarget.moved = true;
                clearEnemyHold();
            }
            const en = enemies[dragTarget.idx];
            // No widescreen mode yet: keep the whole enemy sprite inside the game screen
            const cl = clampEnemyPos(en, snapVal(dragTarget.origX + (pt.x - dragTarget.startX)), snapVal(dragTarget.origY + (pt.y - dragTarget.startY)));
            if (en) { en.x = cl.x; en.y = cl.y; }
            if (cfg.enemies[dragTarget.idx]) { cfg.enemies[dragTarget.idx].x = cl.x; cfg.enemies[dragTarget.idx].y = cl.y; }
            stHideChrome(e.clientX, e.clientY);
        } else if (dragTarget.type === 'party') {
            if (!dragTarget.moved) {
                if (Math.hypot(pt.x - dragTarget.startX, pt.y - dragTarget.startY) <= 4) return;
                dragTarget.moved = true;
                clearPartyHold();
            }
            const nx = Math.max(8, Math.min(632, snapVal(dragTarget.origX + (pt.x - dragTarget.startX))));
            const ny = Math.max(24, Math.min(352, snapVal(dragTarget.origY + (pt.y - dragTarget.startY))));
            const m = party[dragTarget.idx];
            if (m) { m.x = nx; m.y = ny; }
            const pp = (cfg.party[dragTarget.id] = cfg.party[dragTarget.id] || {});
            pp.x = nx; pp.y = ny;
            stHideChrome(e.clientX, e.clientY);
        } else if (dragTarget.type === 'arena-br') {
            stHideChrome(e.clientX, e.clientY);
            const dx = (pt.x - dragTarget.startX) * 2;
            const dy = (pt.y - dragTarget.startY) * 2;
            cfg.arena.w = Math.max(60, Math.min(560, snapVal(dragTarget.origW + dx)));
            cfg.arena.h = Math.max(60, Math.min(240, snapVal(dragTarget.origH + dy)));
            targetArena.w = cfg.arena.w;
            targetArena.h = cfg.arena.h;
            snapArenaToTarget();
            if (!bm.open) renderActiveTabDock();
        }
    });

    window.addEventListener('pointerup', () => {
        clearEnemyHold();
        clearPartyHold();
        stShowChrome();
        const d = dragTarget;
        dragTarget = null;
        // a quick click / tap on a party member (no drag) opens its settings popup
        if (d && d.type === 'party' && !d.moved && performance.now() - d.downT < 450) openPartyPop(d.idx);
        const wasKf = d && String(d.type).startsWith('kf-');
        const wasEd = d && String(d.type).startsWith('ed-');
        if (wasKf) { kfRenderTimeline(); kfRenderInspector(); }
        if (wasEd) renderActiveTabDock();
    });
    window.addEventListener('pointercancel', () => { clearEnemyHold(); clearPartyHold(); stShowChrome(); dragTarget = null; });
    window.addEventListener('keydown', (e) => {
        if (!window.__makerMode || !bm.open || bm.mode !== 'keys') return;
        const tag = (e.target && e.target.tagName) || '';
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
        if (e.key === 'Delete' || e.key === 'Backspace') {
            const btn = dockDeck.querySelector('#kf-delkey');
            if (btn) { e.preventDefault(); btn.click(); }
        }
    });

    // --- Render Live In-Arena Canvas Overlays ---
    const origRender = render;
    render = function () {
        origRender();
        if (!window.__makerMode) return;

        ctx.save();

        if (isMobileMaker()) window.__drawMakerPartyTabs(true);

        if (currentState !== STATES.ENEMY_TURN) {
            ctx.fillStyle = bm.open ? 'rgba(0, 0, 0, 0.85)' : 'rgba(0, 0, 0, 0.35)';
            ctx.fillRect(arena.x, arena.y, arena.w, arena.h);
            ctx.strokeStyle = '#00ff00';
            ctx.lineWidth = bm.open ? 4 : 2;
            if (!bm.open) ctx.setLineDash([4, 4]);
            ctx.strokeRect(arena.x, arena.y, arena.w, arena.h);
            ctx.setLineDash([]);
        }

        if (bm.open) {
            ctx.save();
            ctx.beginPath();
            ctx.rect(arena.x, arena.y, arena.w, arena.h);
            ctx.clip();

            if (bm.mode === 'math') {
                if (bm.previewPlaying) {
                    bm.previewTick++;
                    bm.emitters.forEach((em, idx) => {
                        const baseAng = em.pattern === 'spiral' ? bm.previewTick * 0.12 + idx : 0;
                        for (let c = 0; c < em.count; c++) {
                            const ang = baseAng + (Math.PI * 2 * c) / em.count;
                            const dist = (bm.previewTick * em.speed) % Math.max(arena.w, arena.h);
                            ctx.fillStyle = em.color;
                            ctx.beginPath();
                            ctx.arc(arena.x + em.x + Math.cos(ang) * dist, arena.y + em.y + Math.sin(ang) * dist, em.size, 0, Math.PI * 2);
                            ctx.fill();
                        }
                    });
                }
                bm.emitters.forEach((em, i) => {
                    const sx = arena.x + em.x, sy = arena.y + em.y;
                    ctx.strokeStyle = i === bm.selectedEmitter ? '#ffff00' : '#00ffff';
                    ctx.lineWidth = 2;
                    ctx.beginPath();
                    ctx.arc(sx, sy, 9, 0, Math.PI * 2);
                    ctx.moveTo(sx - 14, sy); ctx.lineTo(sx + 14, sy);
                    ctx.moveTo(sx, sy - 14); ctx.lineTo(sx, sy + 14);
                    ctx.stroke();
                });
            }
            ctx.restore();
        }

        if (bm.open && bm.mode !== 'math') drawKfStage();

        // Larger corner resize handle on the bullet box
        const hx = arena.x + arena.w, hy = arena.y + arena.h;
        ctx.fillStyle = '#00ff21';
        ctx.fillRect(hx - 7, hy - 7, 14, 14);
        ctx.strokeStyle = '#000';
        ctx.lineWidth = 1.5;
        ctx.strokeRect(hx - 7, hy - 7, 14, 14);

        // Dashed outlines around draggable party members and enemies
        party.forEach((m, i) => {
            const { x: px, y: fy } = partyPos(m, i);
            const picked = partyPopOpen() && paPopIdx === i;
            ctx.strokeStyle = picked ? '#ffff00' : 'rgba(0, 255, 255, 0.45)';
            ctx.setLineDash([3, 3]);
            ctx.lineWidth = picked ? 3 : 1.5;
            ctx.strokeRect(px - 36, fy - 82, 72, 86);
            ctx.setLineDash([]);
        });
        enemies.forEach((en, idx) => {
            if (en.spared) return;
            const w = en.asset ? en.asset.w * (en.scale || 2) : 40;
            const h = en.asset ? en.asset.h * (en.scale || 2) : 40;
            const picked = enemyPopOpen() && enPopIdx === idx;
            ctx.strokeStyle = picked ? '#ffff00' : 'rgba(255, 255, 0, 0.45)';
            ctx.setLineDash([3, 3]);
            ctx.lineWidth = picked ? 3 : 1.5;
            ctx.strokeRect(en.x - 2, en.y - 2, w + 4, h + 4);
            ctx.setLineDash([]);
        });

        ctx.restore();
    };

    // --- Instant Playtest ---
    async function playtestSingleAttack(atkName) {
        const cfg = ensureConfig();
        setMakerMode(false);

        if (!atkName) {
            activeAttack = null;
            targetArena.w = cfg.arena.w || 180;
            targetArena.h = cfg.arena.h || 150;
            snapArenaToTarget();
            beginEnemyTurnBullets();
            return;
        }

        const meta = cfg.attackMeta[atkName.toLowerCase()] || { file: atkName };
        let asset = null, kfAttack = null, kfErr = '';
        if (isKfMeta(meta)) {
            const r = await kfLoadFromMeta(meta);
            kfAttack = r.kf; kfErr = r.error;
        } else {
            asset = await loadAnimatedAsset(meta.file || atkName);
        }
        const autoW = asset ? asset.w : (cfg.arena.w || 180);
        const autoH = asset ? asset.h : (cfg.arena.h || 150);

        activeAttack = {
            name: atkName, asset, kf: kfAttack, kfTick: 0, error: kfErr,
            damage: meta.damage ?? 18,
            duration: meta.duration ?? 480,
            fps: meta.fps || null,
            boxW: Math.max(48, Math.min(580, meta.boxW ?? autoW)),
            boxH: Math.max(48, Math.min(245, meta.boxH ?? autoH)),
            advanced: String(meta.mode || '').toLowerCase() === 'advanced',
            freeSoul: false, warn: true, redShowing: false,
            sound: meta.sound || '', bossAnim: meta.boss_anim || '',
            dialogue: meta.dialogue || '', swoon: meta.swoon === true,
            soulMode: soulModeOf(meta), green8Way: green8WayOf(meta), gravity: gravityOf(meta), webLines: webLinesOf(meta)
        };
        targetArena.w = activeAttack.boxW;
        targetArena.h = activeAttack.boxH;
        snapArenaToTarget();
        beginEnemyTurnBullets();
    }

    // --- INI Serializer ---
    function serializeIni(cfg) {
        const out = ['[BATTLE]'];
        if (cfg.background) out.push(`background = ${cfg.background}`);
        if (cfg.victoryText) out.push(`victoryText = ${cfg.victoryText}`);
        if (cfg.gameOverText) out.push(`gameOverText = ${cfg.gameOverText}`);
        out.push(`\n[ARENA]\nw = ${cfg.arena.w || 180}\nh = ${cfg.arena.h || 150}`);
        if (cfg.audio && cfg.audio.music) {
            out.push(`\n[AUDIO]\nmusic = ${cfg.audio.music}\nmusicVolume = ${cfg.audio.musicvolume ?? 0.45}\nsfxVolume = ${cfg.audio.sfxvolume ?? 0.7}`);
        }
        ['kris', 'susie', 'ralsei'].forEach(id => {
            const p = cfg.party[id];
            if (!p) return;
            const keys = ['name', 'maxHp', 'power', 'def', 'magic', 'x', 'y'];
            if (!keys.some(k => p[k] !== undefined)) return;
            out.push(`\n[PARTY_${id.toUpperCase()}]`);
            keys.forEach(k => { if (p[k] !== undefined) out.push(`${k} = ${p[k]}`); });
        });
        cfg.enemies.forEach(en => {
            out.push(`\n[ENEMY]\nname = ${en.name}\nhp = ${en.hp}\ndef = ${en.def || 0}\nx = ${en.x}\ny = ${en.y}\nscale = ${en.scale || 2}`);
            if (en.sprite) out.push(`sprite = ${en.sprite}`);
            if (en.frameW) out.push(`frameW = ${en.frameW}`);
            if (en.frameH) out.push(`frameH = ${en.frameH}`);
            if (en.acts?.length) out.push(`acts = ${en.acts.join(', ')}`);
            if (en.flavor?.length) en.flavor.forEach(f => out.push(`flavor = ${f}`));
        });
        Object.values(cfg.acts).forEach(a => {
            out.push(`\n[ACT:${a.name}]\nmercy = ${a.mercy || 0}\ntired = ${Boolean(a.tired)}`);
            if (a.text) out.push(`text = ${a.text}`);
        });

        const basePhase = cfg.phases[0];
        if (basePhase && (basePhase.dialogue || basePhase.music || basePhase.boss_anim)) {
            out.push(`\n[PHASE_1]`);
            if (basePhase.dialogue) out.push(`dialogue = ${basePhase.dialogue}`);
            if (basePhase.music) out.push(`music = ${basePhase.music}`);
            if (basePhase.boss_anim) out.push(`boss_anim = ${basePhase.boss_anim}`);
        }
        const baseAttacks = basePhase ? basePhase.attacks : cfg.attacks;
        out.push(`\n[ATTACKS]\nloop = ${baseAttacks.loop ?? 'last'}`);
        Object.entries(baseAttacks.turns).forEach(([t, list]) => {
            if (list.length) out.push(`${t} = ${list.join(', ')}`);
        });

        cfg.phases.slice(1).forEach((ph, i) => {
            const pNum = i + 2;
            out.push(`\n[PHASE_${pNum}]`);
            if (ph.trigger) out.push(`trigger = ${ph.trigger}`);
            if (ph.dialogue) out.push(`dialogue = ${ph.dialogue}`);
            if (ph.music) out.push(`music = ${ph.music}`);
            if (ph.boss_anim) out.push(`boss_anim = ${ph.boss_anim}`);
            if (ph.attacks && ph.attacks.turns) {
                out.push(`\n[PHASE_${pNum}_ATTACKS]\nloop = ${ph.attacks.loop ?? 'last'}`);
                Object.entries(ph.attacks.turns).forEach(([t, list]) => {
                    if (list.length) out.push(`${t} = ${list.join(', ')}`);
                });
            }
        });

        Object.values(cfg.attackMeta).forEach(m => {
            out.push(`\n[ATTACK:${m.file}]`);
            if (m.damage !== undefined) out.push(`damage = ${m.damage}`);
            if (m.duration !== undefined) out.push(`duration = ${m.duration}`);
            if (m.fps) out.push(`fps = ${m.fps}`);
            if (m.boxW) out.push(`boxW = ${m.boxW}`);
            if (m.boxH) out.push(`boxH = ${m.boxH}`);
            if (m.dialogue) out.push(`dialogue = ${m.dialogue}`);
            if (m.mode) out.push(`mode = ${m.mode}`);
            if (m.soul) out.push(`soul = ${m.soul}`);
            if (m.soulMode && m.soulMode !== 'red') out.push(`soulMode = ${m.soulMode}`);
            if (m.soulMode === 'green' && green8WayOf(m)) out.push(`green8Way = true`);
            if (m.soulMode === 'blue' && m.gravity && m.gravity !== 'down') out.push(`gravity = ${m.gravity}`);
            if (m.soulMode === 'purple') out.push(`webLines = ${webLinesOf(m)}`);
            if (m.warn !== undefined) out.push(`warn = ${m.warn}`);
            if (m.sound) out.push(`sound = ${m.sound}`);
            if (m.boss_anim) out.push(`boss_anim = ${m.boss_anim}`);
            if (m.swoon !== undefined) out.push(`swoon = ${m.swoon}`);
            if (isKfMeta(m)) {
                let data = '';
                try { data = m.kfData ? JSON.stringify(kfPlain(m.kfData)) : String(m.kf || ''); } catch (_) { /* skip broken data */ }
                if (data) out.push(`kf = ${data}`);
            }
        });
        return out.join('\n');
    }
})();

// ============================================================================
// CONTROLLER + TOUCH LAYER
//
//   PLAY MODE                          MAKE MODE (maker / F2)
//   left stick / d-pad  move soul      left stick   soul cursor
//                       + menus        d-pad        menu navigation (hides the cursor)
//   A / cross           Z (confirm)    A / cross    select   (A held + left stick = drag / paint)
//   B / circle          X (back, slow) B / circle   back (close sub-menu / stop editing)
//   X / square          C              LB / RB      cycle the 3 party-panel tabs
//   Y / triangle        mute (M)       right stick  scroll the panel under the cursor
//   View / Share        toggle PLAY <-> MAKE (same as Tab / F2)
//
// Touch: command / sub-menu buttons are big and tappable (shown whenever the last
// input was touch; keyboard, mouse and controllers keep the classic look).
// Everything here wraps existing functions, so nothing above has to change.
// ============================================================================
(function initControllerAndTouchSupport() {
    'use strict';
    const $q = (s, r = document) => r.querySelector(s);
    const $qa = (s, r = document) => Array.from(r.querySelectorAll(s));
    const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

    // ------------------------------------------------------------------ 1. last-used device
    // 'classic' (keyboard / mouse) | 'touch' | 'pad'
    let inputMode = (window.matchMedia && matchMedia('(pointer: coarse)').matches) ? 'touch' : 'classic';
    window.addEventListener('keydown', e => { if (e.isTrusted) inputMode = 'classic'; }, true);
    window.addEventListener('pointerdown', e => {
        if (!e.isTrusted) return;
        inputMode = e.pointerType === 'mouse' ? 'classic' : 'touch';
        setNav('mouse');
    }, true);
    window.addEventListener('pointermove', e => {
        if (!e.isTrusted || e.pointerType !== 'mouse') return;
        cur.x = e.clientX; cur.y = e.clientY;
        if (navMode !== 'mouse') setNav('mouse');
    }, true);
    const bigMenus = () => inputMode === 'touch' && !window.__makerMode;   // controllers keep the classic menus

    // ------------------------------------------------------------------ 2. styles
    const css = document.createElement('style');
    css.textContent = `
        #pad-cursor { position: fixed; left: 0; top: 0; z-index: 3000; pointer-events: none; display: none;
            width: 28px; height: 28px; transform: translate(-50%, -50%);
            filter: drop-shadow(0 0 1px #fff) drop-shadow(0 0 4px #000); }
        #pad-cursor img { width: 28px; height: 28px; display: block; image-rendering: pixelated; }
        body.pad-cursor-on, body.pad-cursor-on * { cursor: none !important; }
        body.padnav #dtm-ui :focus { outline: 3px solid #ffff00 !important; outline-offset: 2px; }
        body.padnav #dtm-ui .pad-edit:focus { outline-color: #00ff21 !important; }
        #dtm-ui .dtm-phase-card, #dtm-ui .dtm-atk-card, #dtm-ui .dtm-chip, #dtm-ui .dtm-swatch { scroll-margin: 12px; }

        @media (pointer: coarse) {
            .dtm-btn   { min-height: 48px; font-size: 15px; padding: 10px 16px; }
            .dtm-chip  { min-height: 46px; font-size: 15px; padding: 10px 14px; }
            .dtm-field { min-height: 46px; font-size: 14px; }
            .dtm-field label { flex-basis: 96px; }
            .dtm-field input, .dtm-field select, .dtm-field textarea { min-height: 44px; font-size: 16px; }
            .dtm-swatch { width: 40px; height: 40px; }
            .dtm-sec-title { font-size: 14px; }
            .dtm-phase-card { flex-basis: 220px; min-height: 92px; }
            .dtm-phase-card .ph-title { font-size: 17px; }
            .dtm-phase-card .ph-meta  { font-size: 13px; }
            .dtm-atk-card  { flex-basis: 170px; min-height: 80px; }
            .dtm-atk-card .atk-name { font-size: 14px; }
        }
    `;
    document.head.appendChild(css);

    // ------------------------------------------------------------------ 3. PLAY MODE: pad -> virtual keys
    const owns = {};
    function vkey(name, down) {
        const k = name.toLowerCase();
        if (Boolean(keys[k]) === down) return;
        keys[k] = down;
        window.dispatchEvent(new KeyboardEvent(down ? 'keydown' : 'keyup', { key: name, bubbles: true }));
    }
    function hold(name, want) {
        if (want && !owns[name]) { owns[name] = true; vkey(name, true); }
        else if (!want && owns[name]) { owns[name] = false; vkey(name, false); }
    }
    const tapKey = name => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true }));
        window.dispatchEvent(new KeyboardEvent('keyup', { key: name, bubbles: true }));
    };
    function releaseAll() { for (const n of Object.keys(owns)) hold(n, false); }

    const ARROWS = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];
    const rep = {};
    function playPad(h, edge, sx, sy, now) {
        hold('z', h[0]);
        hold('x', h[1]);          // held B = half-speed soul, exactly like holding X
        hold('c', h[2]);
        if (edge[3]) tapKey('m'); // mute

        const T = 0.45;
        const want = {
            ArrowUp: h[12] || sy < -T, ArrowDown: h[13] || sy > T,
            ArrowLeft: h[14] || sx < -T, ArrowRight: h[15] || sx > T
        };
        const inTurn = currentState === STATES.ENEMY_TURN;
        for (const k of ARROWS) {
            if (want[k] && !owns[k]) { rep[k] = now + 380; hold(k, true); }
            else if (want[k] && owns[k] && !inTurn && now >= rep[k]) {
                rep[k] = now + 110; // key-repeat in menus
                window.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));
            } else if (!want[k] && owns[k]) hold(k, false);
        }
    }

    // ------------------------------------------------------------------ 4. MAKE MODE: soul cursor, d-pad focus nav
    const cur = { x: window.innerWidth / 2, y: window.innerHeight / 2 };
    const heart = document.createElement('div');
    heart.id = 'pad-cursor';
    heart.innerHTML = `<img src="${SOUL_SPRITE_BASE}red.png" alt="">`;
    document.body.appendChild(heart);

    let navMode = 'mouse';            // 'cursor' (stick) | 'focus' (d-pad) | 'mouse'
    function setNav(m) {
        if (navMode === m) return;
        navMode = m;
        document.body.classList.toggle('padnav', m === 'focus');
        document.body.classList.toggle('pad-cursor-on', m === 'cursor');
        heart.style.display = (m === 'cursor' && window.__makerMode) ? 'block' : 'none';
        if (m !== 'focus') stopEdit();
    }
    function placeHeart() { heart.style.left = cur.x + 'px'; heart.style.top = cur.y + 'px'; }

    const dock = () => $q('#dtm-ui');
    const FOCUSABLE = '#dtm-ui button, #dtm-ui input, #dtm-ui select, #dtm-ui textarea, ' +
        '#dtm-ui .dtm-chip, #dtm-ui .dtm-phase-card, #dtm-ui .dtm-atk-card, #dtm-ui .dtm-swatch, #dtm-ui [tabindex="0"]';
    function candidates() {
        return $qa(FOCUSABLE).filter(el => {
            if (el.disabled || el.type === 'hidden' || el.type === 'file') return false;
            const r = el.getBoundingClientRect();
            return r.width > 4 && r.height > 4 && el.getClientRects().length > 0;
        });
    }
    const center = r => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
    const sigOf = el => [el.tagName, el.id, Object.values(el.dataset).join(','), (el.textContent || '').trim().slice(0, 24)].join('|');
    let lastSig = '', lastPos = { x: cur.x, y: cur.y };

    function focusEl(el) {
        if (!el) return;
        el.focus({ preventScroll: true });
        el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        lastSig = sigOf(el);
        lastPos = center(el.getBoundingClientRect());
    }
    function focusNearest(x, y) {
        let best = null, bd = 1e9;
        for (const el of candidates()) {
            const c = center(el.getBoundingClientRect());
            const d = Math.hypot(c.x - x, c.y - y);
            if (d < bd) { bd = d; best = el; }
        }
        focusEl(best);
    }
    function validFocus() {
        const ae = document.activeElement;
        return ae && ae !== document.body && dock() && dock().contains(ae) && ae.getClientRects().length > 0;
    }
    function navigate(dx, dy) {
        const ae = document.activeElement, from = center(ae.getBoundingClientRect());
        let best = null, bs = 1e9;
        for (const el of candidates()) {
            if (el === ae) continue;
            const c = center(el.getBoundingClientRect()), vx = c.x - from.x, vy = c.y - from.y;
            const along = vx * dx + vy * dy;
            if (along <= 2) continue;
            const across = Math.abs(vx) * Math.abs(dy) + Math.abs(vy) * Math.abs(dx);
            const s = along + across * 2.2;
            if (s < bs) { bs = s; best = el; }
        }
        if (best) { focusEl(best); playSfx('menu_move'); }
        else scrollNear(ae, dx * 160, dy * 160);
    }

    // --- number "edit mode": A on a number field, then d-pad changes it (L/R = 1, U/D = 10), B/A exits
    let editing = null;
    function startEdit(el) { editing = el; el.classList.add('pad-edit'); el.focus({ preventScroll: true }); playSfx('menu_select'); }
    function stopEdit() { if (editing) { editing.classList.remove('pad-edit'); editing = null; } }
    function nudge(el, amount) {
        const step = parseFloat(el.step) || 1;
        const base = parseFloat(el.value);
        const v = (Number.isNaN(base) ? (parseFloat(el.placeholder) || 0) : base) + amount * step;
        el.value = String(+v.toFixed(4));
        el.dispatchEvent(new Event('input', { bubbles: true }));
        playSfx('menu_move');
    }

    function activate(el) {
        let t = el.closest('button, select, input, textarea, label, .dtm-chip, .dtm-phase-card, .dtm-atk-card, .dtm-swatch, [tabindex="0"]') || el;
        if (t.tagName === 'LABEL' && t.control) t = t.control;
        const tag = t.tagName;
        if (tag === 'INPUT' && t.type === 'number') { startEdit(t); return; }
        if (tag === 'INPUT' && t.type === 'text') { t.focus(); try { t.select(); } catch (_) {} return; }
        if (tag === 'TEXTAREA') { t.focus(); return; }
        if (tag === 'SELECT') {
            t.selectedIndex = (t.selectedIndex + 1) % t.options.length;
            t.dispatchEvent(new Event('change', { bubbles: true }));
            t.dispatchEvent(new Event('input', { bubbles: true }));
            playSfx('menu_move');
            return;
        }
        t.click();
    }

    function back() {
        if (editing) { stopEdit(); playSfx('menu_back'); return; }
        if (window.__makerClosePopups && window.__makerClosePopups()) { playSfx('menu_back'); return; }   // close a popup first
        const close = $q('#bm-close-panel');   // go back to the attack list / leave the editor
        if (close && close.getClientRects().length) { close.click(); return; }
        const ae = document.activeElement;
        if (ae && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName)) { ae.blur(); lastPos = center(ae.getBoundingClientRect()); }
    }
    function cycleTab(dir) {
        if (window.__makerCycleTab) window.__makerCycleTab(dir);
        if (navMode === 'focus') setTimeout(() => { const c = candidates(); if (c.length) focusEl(c.find(el => el.closest('#dtm-dock-deck')) || c[0]); }, 40);
    }

    function dirPress(dx, dy) {
        if (editing) { nudge(editing, dx !== 0 ? dx : -dy * 10); return; }
        const was = navMode;
        setNav('focus');
        if (was === 'cursor' || !validFocus()) { focusNearest(was === 'cursor' ? cur.x : lastPos.x, was === 'cursor' ? cur.y : lastPos.y); return; }
        navigate(dx, dy);
    }

    function scrollable(el, horizontal) {
        for (; el && el !== document.body; el = el.parentElement) {
            const cs = getComputedStyle(el);
            if (horizontal ? (el.scrollWidth > el.clientWidth + 2 && /auto|scroll/.test(cs.overflowX))
                           : (el.scrollHeight > el.clientHeight + 2 && /auto|scroll/.test(cs.overflowY))) return el;
        }
        return null;
    }
    function scrollNear(el, dx, dy) {
        const v = dy && scrollable(el, false), h = dx && scrollable(el, true);
        if (v) v.scrollTop += dy;
        if (h) h.scrollLeft += dx;
    }

    // synthetic pointer events -> the maker's own canvas handlers (paint, drag enemies / emitters / arena handle)
    function firePtr(target, type) {
        target.dispatchEvent(new PointerEvent(type, {
            bubbles: true, cancelable: true, composed: true, clientX: cur.x, clientY: cur.y,
            pointerId: 77, pointerType: 'mouse', isPrimary: true, button: 0,
            buttons: type === 'pointerup' ? 0 : 1, view: window
        }));
    }
    let dragging = false;

    function makerPad(h, edge, sx, sy, rx, ry, dt, now) {
        if (edge[4]) cycleTab(-1);
        if (edge[5]) cycleTab(1);

        if (sx || sy) {   // left stick: soul cursor (hides the d-pad focus ring)
            if (navMode !== 'cursor') { setNav('cursor'); }
            const mag = Math.hypot(sx, sy);
            cur.x = clamp(cur.x + sx * mag * 620 * dt, 0, window.innerWidth - 1);
            cur.y = clamp(cur.y + sy * mag * 620 * dt, 0, window.innerHeight - 1);
            if (dragging) firePtr(canvas, 'pointermove');
        }

        if (edge[0]) {
            if (navMode === 'focus' && validFocus()) activate(document.activeElement);
            else if (navMode !== 'cursor') { setNav('cursor'); }          // first press just brings the heart back
            else {
                const el = document.elementFromPoint(cur.x, cur.y);
                if (el === canvas) { dragging = true; firePtr(canvas, 'pointerdown'); }   // A + left stick drags
                else if (el) { focusEl(el.closest(FOCUSABLE) || el); activate(el); }
            }
        }
        if (!h[0] && dragging) { dragging = false; firePtr(canvas, 'pointerup'); }

        const dirs = [[12, 0, -1], [13, 0, 1], [14, -1, 0], [15, 1, 0]];
        for (const [b, dx, dy] of dirs) {
            if (edge[b]) { rep[b] = now + 380; dirPress(dx, dy); }
            else if (h[b] && now >= rep[b]) { rep[b] = now + 110; dirPress(dx, dy); }
        }
        if (edge[1]) back();

        if (rx || ry) {   // right stick scrolls whatever panel the cursor / focus is over
            const at = navMode === 'focus' && validFocus() ? document.activeElement : document.elementFromPoint(cur.x, cur.y);
            scrollNear(at, rx * 700 * dt, ry * 700 * dt);
        }
        placeHeart();
    }

    // keep d-pad focus alive when the maker rebuilds its panel (it re-renders via innerHTML)
    function decorate() {
        $qa('.dtm-phase-card, .dtm-atk-card, .dtm-chip, .dtm-swatch', dock() || document).forEach(el => { if (el.tabIndex < 0) el.tabIndex = 0; });
        if (navMode === 'focus' && !validFocus() && lastSig) {
            const c = candidates();
            focusEl(c.find(el => sigOf(el) === lastSig) || (c.length ? c.reduce((a, b) => {
                const da = Math.hypot(center(a.getBoundingClientRect()).x - lastPos.x, center(a.getBoundingClientRect()).y - lastPos.y);
                const db = Math.hypot(center(b.getBoundingClientRect()).x - lastPos.x, center(b.getBoundingClientRect()).y - lastPos.y);
                return da <= db ? a : b;
            }) : null));
        }
    }
    const deck = $q('#dtm-dock-deck');
    if (deck) new MutationObserver(decorate).observe(deck, { childList: true, subtree: true });

    // ------------------------------------------------------------------ 5. gamepad poll loop
    const prev = {};
    let wasMaker = false, last = performance.now(), padSeen = false;
    function findPad() {
        const list = navigator.getGamepads ? navigator.getGamepads() : [];
        for (const p of list) if (p && p.connected) return p;
        return null;
    }
    function dz(x, y) {
        const m = Math.hypot(x, y);
        if (m < 0.2) return [0, 0];
        const k = (Math.min(1, m) - 0.2) / 0.8 / m;
        return [x * k, y * k];
    }
    function syncTouchOverlays() {
        const ui = window.__mobileUI;
        if (!ui) return;
        const maker = !!window.__makerMode;
        // the floating joystick only exists to dodge; elsewhere it must not swallow taps meant for the canvas
        ui.joyZone.style.pointerEvents = (!maker && window.__appMode === 'play' && currentState === STATES.ENEMY_TURN) ? 'auto' : 'none';
        // Z / X / C thumb buttons: only while dodging (X = slow soul). In menus the big buttons replace them,
        // and controller users don't need them at all.
        ui.btnContainer.style.display = (!maker && window.__appMode === 'play' && currentState === STATES.ENEMY_TURN && inputMode === 'touch') ? 'flex' : 'none';
    }
    function tick(now) {
        requestAnimationFrame(tick);
        const dt = Math.min(0.05, (now - last) / 1000);
        last = now;
        syncTouchOverlays();

        const gp = findPad();
        if (!gp) { if (padSeen) { releaseAll(); padSeen = false; } return; }
        padSeen = true;

        const h = {}, edge = {};
        for (const i of [0, 1, 2, 3, 4, 5, 8, 12, 13, 14, 15]) {
            h[i] = !!(gp.buttons[i] && gp.buttons[i].pressed);
            edge[i] = h[i] && !prev[i];
            prev[i] = h[i];
        }
        const [sx, sy] = dz(gp.axes[0] || 0, gp.axes[1] || 0);
        const [rx, ry] = dz(gp.axes[2] || 0, gp.axes[3] || 0);
        if (Object.values(h).some(Boolean) || sx || sy) inputMode = 'pad';

        if (edge[8]) tapKey('F2');                      // View / Share: PLAY <-> MAKE

        const maker = !!window.__makerMode;
        if (maker !== wasMaker) {
            wasMaker = maker;
            releaseAll();
            dragging = false;
            if (maker) { setNav(navMode === 'mouse' ? 'mouse' : navMode); }
            else { heart.style.display = 'none'; document.body.classList.remove('padnav', 'pad-cursor-on'); navMode = 'mouse'; stopEdit(); }
            return;
        }
        if (maker) makerPad(h, edge, sx, sy, rx, ry, dt, now);
        else if (window.__appMode === 'play') playPad(h, edge, sx, sy, now);
    }
    window.addEventListener('blur', () => { releaseAll(); dragging = false; });
    requestAnimationFrame(tick);

    // ------------------------------------------------------------------ 6. big, tappable menus (touch + controller)
    const uiTaps = [];
    const inRect = (p, r) => p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
    const toVirtual = e => ({ x: (e.clientX - offsetX) / scale, y: (e.clientY - offsetY) / scale });
    canvas.addEventListener('pointerdown', e => {
        if (!e.isTrusted || window.__makerMode || window.__appMode !== 'play' || e.button !== 0) return;
        const p = toVirtual(e);
        for (let i = uiTaps.length - 1; i >= 0; i--) {
            if (inRect(p, uiTaps[i])) { if (uiTaps[i].enabled) uiTaps[i].onTap(); return; }
        }
        // anywhere else: tap = Z (hit the FIGHT bar, advance dialogue, restart)
        if ([STATES.ATTACK_BAR, STATES.ENEMY_DIALOGUE, STATES.VICTORY, STATES.GAME_OVER].includes(currentState)) tapKey('z');
    });

    function drawBtn(x, y, w, h, label, o = {}) {
        const on = o.enabled !== false;
        ctx.fillStyle = o.selected ? '#331100' : '#0a0a0a';
        ctx.fillRect(x, y, w, h);
        ctx.strokeStyle = !on ? '#333333' : (o.selected ? '#ffff00' : (o.border || '#d16000'));
        ctx.lineWidth = 3;
        ctx.strokeRect(x + 1.5, y + 1.5, w - 3, h - 3);
        ctx.fillStyle = !on ? '#555555' : (o.selected ? '#ffff00' : (o.color || '#ff9900'));
        ctx.font = `bold ${o.size || 18}px ${FONT_FAMILY}`;
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(label, x + w / 2, y + h / 2 + 1);
        ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
        if (o.onTap) uiTaps.push({ x, y, w, h, enabled: on, onTap: o.onTap });
    }

    function drawBigActionBar() {
        const y = 370;
        ctx.fillStyle = '#000000';
        ctx.fillRect(0, y, V_WIDTH, V_HEIGHT - y);
        ctx.font = `bold 18px ${FONT_FAMILY}`;
        ctx.fillStyle = '#ffffff';
        drawWrapped(flavorText, 20, y + 24, 500, 22);
        const acts = currentActions(), gap = 6;
        const bw = Math.floor((V_WIDTH - 16 - gap * (acts.length - 1)) / acts.length);
        acts.forEach((a, i) => {
            const disabled = a === 'ITEM' && !items.some(it => it.count > 0);
            drawBtn(8 + i * (bw + gap), 432, bw, 40, a, {
                selected: i === selectedAction, enabled: !disabled,
                onTap: () => { selectedAction = i; confirmActionSelect(); }
            });
        });
        if (queuedCommands.length > 0) {
            drawBtn(526, 376, 106, 40, '◀ UNDO', { size: 16, border: '#888888', color: '#cccccc', onTap: cancelPreviousCommand });
        }
    }

    function crumb() {
        const a = menu.action;
        switch (menu.stage) {
            case 'TARGET':     return menu.spell ? `${menu.spell.name} › Target` : `${a} › Choose target`;
            case 'ACT_LIST':   return `ACT › ${menu.target ? menu.target.name : ''}`;
            case 'MAGIC_LIST': return 'MAGIC › Choose spell';
            case 'ITEM_LIST':  return 'ITEM › Choose item';
            case 'PARTY':      return `${menu.item ? menu.item.name : (menu.spell ? menu.spell.name : a)} › Choose who`;
        }
        return a;
    }

    // Sub-menus take over the whole lower screen: 4 big rows + scroll / back column
    function drawBigSubMenu() {
        const top = 280, actor = party[currentPartyIndex], opts = menuOptions();
        ctx.fillStyle = '#000000';
        ctx.fillRect(0, top, V_WIDTH, V_HEIGHT - top);
        ctx.fillStyle = actor.color;
        ctx.fillRect(0, top, V_WIDTH, 3);
        ctx.font = `bold 16px ${FONT_FAMILY}`;
        ctx.fillText(`${actor.name}  ›  ${crumb()}`, 14, top + 24);

        const rowH = 40, vis = 4, listY = top + 34;
        menu.scroll = menu.scroll || 0;
        if (menu.index < menu.scroll) menu.scroll = menu.index;
        if (menu.index >= menu.scroll + vis) menu.scroll = menu.index - vis + 1;
        menu.scroll = clamp(menu.scroll, 0, Math.max(0, opts.length - vis));

        for (let r = 0; r < vis; r++) {
            const idx = menu.scroll + r, opt = opts[idx];
            if (!opt) break;
            const ry = listY + r * rowH, sel = idx === menu.index, off = opt.enabled === false;
            ctx.fillStyle = sel ? '#331100' : '#0a0a0a';
            ctx.fillRect(12, ry, 516, rowH - 4);
            ctx.strokeStyle = sel ? '#ffff00' : '#5a3000';
            ctx.lineWidth = 2;
            ctx.strokeRect(13, ry + 1, 514, rowH - 6);
            if (sel) drawMenuSoul('bigsub', 30, ry + 17, 15);
            ctx.font = `bold 22px ${FONT_FAMILY}`;
            ctx.fillStyle = off ? '#666666' : (opt.enemy ? enemyNameColor(opt.enemy) : '#ffffff');
            ctx.fillText(opt.label, 48, ry + 26);
            if (opt.extra) {
                ctx.font = `15px ${FONT_FAMILY}`;
                ctx.fillStyle = off ? '#666666' : '#cccccc';
                ctx.textAlign = 'right';
                ctx.fillText(opt.extra, 518, ry + 25);
                ctx.textAlign = 'left';
            }
            uiTaps.push({ x: 12, y: ry, w: 516, h: rowH - 4, enabled: true, onTap: () => { menu.index = idx; confirmSubMenu(); } });
        }
        if (opts.length > vis) {
            ctx.fillStyle = '#888888';
            ctx.font = `12px ${FONT_FAMILY}`;
            ctx.textAlign = 'right';
            ctx.fillText(`${menu.index + 1}/${opts.length}`, 528, top + 24);
            ctx.textAlign = 'left';
        }
        const sx = 540, sw = 92;
        drawBtn(sx, listY, sw, 46, '▲', { enabled: menu.index > 0, onTap: () => { menu.index--; playSfx('menu_move'); } });
        drawBtn(sx, listY + 52, sw, 46, '▼', { enabled: menu.index < opts.length - 1, onTap: () => { menu.index++; playSfx('menu_move'); } });
        drawBtn(sx, listY + 104, sw, 52, '◀ BACK', { size: 16, border: '#888888', color: '#cccccc', onTap: backOutOfSubMenu });
    }

    // --- hook into the existing draw pipeline (same pattern the maker uses for render) ---
    const _drawDialogueArea = drawDialogueArea;
    drawDialogueArea = function () {
        if (bigMenus()) {
            if (currentState === STATES.ACTION_SELECT) return drawBigActionBar();
            if (currentState === STATES.SUB_MENU && menu) return drawBigSubMenu();
        }
        return _drawDialogueArea();
    };

    // the small 32x28 sprite buttons inside the party panel are replaced by the big bar
    const _drawActionButtonSprite = drawActionButtonSprite;
    drawActionButtonSprite = function (...args) { return bigMenus() ? true : _drawActionButtonSprite(...args); };

    const _drawPartyUI = drawPartyUI;
    drawPartyUI = function () {
        _drawPartyUI();
        if (!bigMenus() || currentState !== STATES.ACTION_SELECT) return;
        const m = party[currentPartyIndex];
        const t = m ? (m.panelT ?? 0) : 0;
        if (t < 0.5) return;
        const top = Math.round(PANEL_BOTTOM - (PANEL_HALF_H + (PANEL_FULL_H - PANEL_HALF_H) * t));
        ctx.font = `bold 20px ${FONT_FAMILY}`;
        ctx.fillStyle = m.color;
        ctx.fillText('▶ ' + currentActions()[selectedAction], 4 + currentPartyIndex * 214 + 14, top + 66);
    };

    const _render = render;
    render = function () { uiTaps.length = 0; _render(); };
})();

// ============================================================================
// DFM FRONT END: TITLE SEQUENCE, LOGIN GATE, FIGHT BROWSER, DIFFICULTY, LEVEL EXPORT
// ----------------------------------------------------------------------------
// window.__appMode:  'title' = a front-end screen is up (demo battle runs behind it)
//                    'play'  = normal battle           'make' = the encounter maker
// Everything here is client-side. Server features switch on when DFM_CONFIG.apiBase is set.
//   GET  {api}/fights                 -> { levels: [...] }   (falls back to fights_manifest.json)
//   GET  {api}/leaderboard            -> { builders: [{ id, name, cp, levels }] }
//   GET  {api}/auth/github|discord?return=<page url>   -> redirects back with #token=<jwt>
//   POST {api}/levels  (multipart: meta + level.zip)   -> publish
//   POST {api}/levels/:id/runs  (json)                 -> play results (clear / fail)
// ============================================================================
const DFM_CONFIG = {
    apiBase: '',                           // e.g. 'https://dfm-api.YOURNAME.workers.dev'. Empty = no login, no publishing.
    manifestUrl: 'fights_manifest.json',   // static community index, used when there is no server (or it is down)
    maxLevelBytes: 8 * 1024 * 1024,
    sessionKey: 'dfm.session.v1'
};

const DFM = (function () {
    'use strict';
    const W = V_WIDTH, H = V_HEIGHT;
    const clamp01 = v => Math.max(0, Math.min(1, v));
    const rand = n => Math.floor(Math.random() * n);

    // ------------------------------------------------------------------------
    // Difficulty tiers and Creator Points
    // ------------------------------------------------------------------------
    const TIERS = [
        { id: 'auto',   label: 'AUTO',   max: 8,   color: '#ffe14d' },
        { id: 'easy',   label: 'EASY',   max: 22,  color: '#4de1ff' },
        { id: 'normal', label: 'NORMAL', max: 38,  color: '#4dff7a' },
        { id: 'hard',   label: 'HARD',   max: 54,  color: '#ffa31a' },
        { id: 'harder', label: 'HARDER', max: 70,  color: '#ff6a6a' },
        { id: 'insane', label: 'INSANE', max: 86,  color: '#ff4de1' },
        { id: 'demon',  label: 'DEMON',  max: 101, color: '#ff1a1a' }
    ];
    const tierFor = score => TIERS.find(t => score < t.max) || TIERS[TIERS.length - 1];
    const tierById = id => TIERS.find(t => t.id === id) || null;
    // Placeholder rules. Once the server exists its numbers win; this only powers the offline leaderboard.
    const CP_RULES = { rated: 1, featured: 1, epic: 1 };
    const computeCP = lv => (lv.stars > 0 ? CP_RULES.rated : 0) + (lv.featured ? CP_RULES.featured : 0) + (lv.epic ? CP_RULES.epic : 0);

    // ------------------------------------------------------------------------
    // Session (the token is issued by the Worker; the client only stores and shows it)
    // ------------------------------------------------------------------------
    function readSession() {
        try {
            const s = JSON.parse(localStorage.getItem(DFM_CONFIG.sessionKey));
            if (!s || !s.token) return null;
            if (s.exp && s.exp * 1000 < Date.now()) { localStorage.removeItem(DFM_CONFIG.sessionKey); return null; }
            return s;
        } catch (_) { return null; }
    }
    function writeSession(s) {
        try {
            if (s) localStorage.setItem(DFM_CONFIG.sessionKey, JSON.stringify(s));
            else localStorage.removeItem(DFM_CONFIG.sessionKey);
        } catch (_) { /* storage blocked: the session just lasts until the page closes */ }
    }
    let session = readSession();
    let authError = '';

    // Display-only decode. The server never trusts anything the client says about who it is.
    function decodeJwt(token) {
        try {
            const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
            const bytes = Uint8Array.from(atob(part), c => c.charCodeAt(0));
            return JSON.parse(new TextDecoder().decode(bytes));
        } catch (_) { return null; }
    }

    // The Worker sends the browser back to us as  page#token=<jwt>  (or  #auth_error=<text>).
    function consumeAuthRedirect() {
        if (!location.hash || location.hash.length < 2) return false;
        const q = new URLSearchParams(location.hash.slice(1));
        const token = q.get('token'), err = q.get('auth_error');
        if (!token && !err) return false;
        history.replaceState(null, '', location.pathname + location.search);
        if (err) { authError = err.slice(0, 80).toUpperCase(); return true; }
        const c = decodeJwt(token);
        if (!c || !c.sub) { authError = 'BAD LOGIN RESPONSE'; return true; }
        session = { token, exp: c.exp || 0, user: { id: String(c.sub), name: String(c.name || c.sub).slice(0, 32), provider: String(c.provider || '') } };
        writeSession(session);
        return true;
    }

    const apiUrl = p => DFM_CONFIG.apiBase.replace(/\/+$/, '') + p;
    async function timedFetch(url, opts = {}, ms = 10000) {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), ms);
        try { return await fetch(url, { ...opts, signal: ac.signal }); }
        finally { clearTimeout(timer); }
    }
    async function apiFetch(path, opts = {}) {
        const { timeout, ...rest } = opts;
        const headers = { ...(rest.headers || {}) };
        if (session) headers.Authorization = 'Bearer ' + session.token;
        const res = await timedFetch(apiUrl(path), { ...rest, headers }, timeout || 15000);
        if (res.status === 401) { session = null; writeSession(null); throw new Error('SESSION EXPIRED. LOG IN AGAIN'); }
        if (!res.ok) {
            let msg = 'HTTP ' + res.status;
            try { const j = await res.json(); if (j && j.error) msg = String(j.error).slice(0, 80); } catch (_) { /* no body */ }
            throw new Error(msg);
        }
        return res;
    }
    function startLogin(provider) {
        const back = location.origin + location.pathname;
        location.href = apiUrl('/auth/' + provider + '?return=' + encodeURIComponent(back));
    }

    // ------------------------------------------------------------------------
    // Community index and leaderboard
    // ------------------------------------------------------------------------
    const community = { status: 'idle', levels: [], source: '', base: '' };
    function normLevel(r) {
        if (!r || typeof r !== 'object' || !r.url) return null;
        const s = (v, n) => String(v == null ? '' : v).slice(0, n);
        const n = v => Math.max(0, Number(v) || 0);
        const d = r.difficulty && typeof r.difficulty === 'object' ? r.difficulty : null;
        const tier = d ? (tierById(d.tier) || (d.score != null ? tierFor(Number(d.score)) : null)) : null;
        return {
            id: s(r.id || r.url, 64),
            name: s(r.name || 'UNTITLED', 40),
            creator: { id: s(r.creator && r.creator.id, 64), name: s((r.creator && r.creator.name) || 'UNKNOWN', 32) },
            url: s(r.url, 300),
            stars: n(r.stars), featured: !!r.featured, epic: !!r.epic,
            plays: n(r.plays), clears: n(r.clears),
            created: Date.parse(r.created) || 0,
            tier, diffScore: d && d.score != null ? Number(d.score) : (tier ? tier.max - 5 : -1)
        };
    }
    let communityP = null;
    function loadCommunity(force) {
        if (communityP) return communityP;
        if (community.status === 'ok' && !force) return Promise.resolve();
        community.status = 'loading';
        communityP = (async () => {
            const attempts = [];
            if (DFM_CONFIG.apiBase) attempts.push({ url: apiUrl('/fights'), base: apiUrl('/'), source: 'LIVE' });
            attempts.push({ url: DFM_CONFIG.manifestUrl, base: new URL(DFM_CONFIG.manifestUrl, location.href).href, source: 'LOCAL INDEX' });
            for (const a of attempts) {
                try {
                    const res = await timedFetch(a.url, { cache: 'no-cache' }, 8000);
                    if (!res.ok) continue;
                    const data = await res.json();
                    const list = Array.isArray(data) ? data : data.levels;
                    if (!Array.isArray(list)) continue;
                    community.levels = list.map(normLevel).filter(Boolean);
                    community.source = a.source;
                    community.base = a.base;
                    community.status = 'ok';
                    return;
                } catch (_) { /* try the next source */ }
            }
            community.status = 'offline';
        })().finally(() => { communityP = null; });
        return communityP;
    }
    function levelUrl(lv) {
        const href = new URL(lv.url, community.base || location.href).href;
        if (!/^https?:/i.test(href)) throw new Error('BAD FIGHT URL');
        return href;
    }

    const board = { status: 'idle', rows: [], source: '' };
    async function loadBoard(force) {
        if (board.status === 'loading') return;
        if (board.status === 'ok' && !force) return;
        board.status = 'loading';
        if (DFM_CONFIG.apiBase) {
            try {
                const res = await timedFetch(apiUrl('/leaderboard'), { cache: 'no-cache' }, 8000);
                if (res.ok) {
                    const j = await res.json();
                    const list = Array.isArray(j) ? j : j.builders;
                    if (Array.isArray(list)) {
                        board.rows = list.map(b => ({
                            key: String(b.id || b.name).slice(0, 64), name: String(b.name || 'UNKNOWN').slice(0, 32),
                            cp: Math.max(0, Number(b.cp) || 0), levels: Math.max(0, Number(b.levels) || 0)
                        })).sort((a, b) => b.cp - a.cp);
                        board.source = 'LIVE';
                        board.status = 'ok';
                        return;
                    }
                }
            } catch (_) { /* fall through to the local index */ }
        }
        await loadCommunity();
        if (community.status !== 'ok') { board.status = 'offline'; return; }
        const by = new Map();
        for (const lv of community.levels) {
            const key = lv.creator.id || lv.creator.name;
            const r = by.get(key) || { key, name: lv.creator.name, cp: 0, levels: 0 };
            r.cp += computeCP(lv);
            r.levels++;
            by.set(key, r);
        }
        board.rows = [...by.values()].sort((a, b) => b.cp - a.cp || b.levels - a.levels || a.name.localeCompare(b.name));
        board.source = 'LOCAL INDEX';
        board.status = 'ok';
    }

    // ------------------------------------------------------------------------
    // Difficulty estimate (static: reads the attack art the same way the engine's hit test does)
    // ------------------------------------------------------------------------
    const isDanger = (r, g, b) =>
        (r > 230 && g > 230 && b > 230) ||                 // white
        (r < 80 && g > 200 && b > 220) ||                  // cyan
        (r > 220 && g > 100 && g < 190 && b < 80);         // orange

    function attackFilesOf(cfg) {
        const set = new Set();
        const scan = a => { if (a && a.turns) Object.values(a.turns).forEach(l => (l || []).forEach(f => { if (f) set.add(String(f).trim()); })); };
        scan(cfg.attacks);
        (cfg.phases || []).forEach(p => scan(p.attacks));
        return [...set].filter(Boolean);
    }
    const findMeta = (cfg, file) => (cfg.attackMeta && cfg.attackMeta[file.toLowerCase()]) || {};

    async function analyzeDifficulty(cfg) {
        cfg = cfg || window.__dfmMaker.ensureConfig();
        const arenaW = (cfg.arena && cfg.arena.w) || 180, arenaH = (cfg.arena && cfg.arena.h) || 150;
        const cv = document.createElement('canvas');
        const cx = cv.getContext('2d', { willReadFrequently: true });
        const out = [];
        for (const file of attackFilesOf(cfg)) {
            const meta = findMeta(cfg, file);
            let asset = null, kfc = null;
            if (isKfMeta(meta)) {
                kfc = (await kfLoadFromMeta(meta)).kf;
                if (!kfc || !kfc.objects.length) continue;
            } else {
                try { asset = await loadAnimatedAsset(meta.file || file); } catch (_) { /* skip unreadable art */ }
                if (!asset || !asset.frames.length) continue;
            }
            const bw = Math.max(40, Math.min(400, meta.boxW || arenaW));
            const bh = Math.max(40, Math.min(400, meta.boxH || arenaH));
            cv.width = bw; cv.height = bh;
            const n = kfc ? Math.max(1, Number(meta.duration ?? 480)) : asset.frames.length, samples = Math.min(n, 24);
            let sum = 0, peak = 0, delta = 0, dn = 0, prev = null;
            try {
                for (let i = 0; i < samples; i++) {
                    cx.imageSmoothingEnabled = false;
                    cx.clearRect(0, 0, bw, bh);
                    if (kfc) kfDrawScene(cx, kfc, Math.floor(i * n / samples), { hit: true, boxW: bw, boxH: bh, purple: String(meta.soulMode || '').toLowerCase() === 'purple', webLines: webLinesOf(meta) });
                    else cx.drawImage(asset.frames[Math.floor(i * n / samples)].canvas, 0, 0, bw, bh);
                    const d = cx.getImageData(0, 0, bw, bh).data;
                    const mask = new Uint8Array(bw * bh);
                    let c = 0;
                    for (let p = 0, q = 0; q < mask.length; p += 4, q++) {
                        if (d[p + 3] >= 128 && isDanger(d[p], d[p + 1], d[p + 2])) { mask[q] = 1; c++; }
                    }
                    const cov = c / mask.length;
                    sum += cov; peak = Math.max(peak, cov);
                    if (prev) {
                        let diff = 0;
                        for (let q = 0; q < mask.length; q++) if (mask[q] !== prev[q]) diff++;
                        delta += diff / mask.length; dn++;
                    }
                    prev = mask;
                }
            } catch (_) { continue; }   // tainted or unreadable canvas
            const mean = sum / samples, motion = dn ? delta / dn : 0;
            const seconds = (meta.duration != null ? meta.duration : 480) / 60;
            const dmg = meta.damage != null ? meta.damage : 18;
            const I  = clamp01((0.6 * mean + 0.4 * peak) / 0.40);    // how much of the box is deadly
            const M  = clamp01(motion / 0.20);                        // how fast the pattern changes
            const A  = clamp01(1 - (bw * bh) / (320 * 240));          // smaller box = harder
            const Dm = clamp01((dmg - 10) / 40);                      // how hard a hit hurts
            const score = 100 * (0.50 * I + 0.22 * M + 0.13 * A + 0.15 * Dm) * (0.75 + 0.25 * clamp01(seconds / 10));
            out.push({ file, score, mean, peak, motion, seconds });
        }
        if (!out.length) return { score: 0, tier: TIERS[0], attacks: [], note: 'NO ATTACK ART FOUND' };
        const avg = out.reduce((s, a) => s + a.score, 0) / out.length;
        const top = Math.max(...out.map(a => a.score));
        const hp = ['kris', 'susie', 'ralsei'].reduce((s, id, i) => s + ((cfg.party && cfg.party[id] && cfg.party[id].maxHp) || [90, 110, 70][i]), 0);
        const hpBonus = clamp01((270 - hp) / 150) * 8;               // low party HP makes everything harder
        const score = Math.round(Math.min(100, 0.6 * avg + 0.4 * top + hpBonus));
        return { score, tier: tierFor(score), attacks: out, note: '' };
    }

    // ------------------------------------------------------------------------
    // Level export: a store-only ZIP writer (the loader above already reads these)
    // ------------------------------------------------------------------------
    const CRC_TABLE = (() => {
        const t = new Uint32Array(256);
        for (let n = 0; n < 256; n++) {
            let c = n;
            for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
            t[n] = c >>> 0;
        }
        return t;
    })();
    function crc32(u8) {
        let c = 0xFFFFFFFF;
        for (let i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 255] ^ (c >>> 8);
        return (c ^ 0xFFFFFFFF) >>> 0;
    }
    function buildZip(entries) {
        const enc = new TextEncoder(), parts = [], central = [];
        const d = new Date();
        const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
        const dosDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
        let offset = 0;
        for (const e of entries) {
            const name = enc.encode(e.name), crc = crc32(e.data), size = e.data.length;
            const lh = new DataView(new ArrayBuffer(30));
            lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true); lh.setUint16(8, 0, true);
            lh.setUint16(10, dosTime, true); lh.setUint16(12, dosDate, true);
            lh.setUint32(14, crc, true); lh.setUint32(18, size, true); lh.setUint32(22, size, true);
            lh.setUint16(26, name.length, true); lh.setUint16(28, 0, true);
            parts.push(new Uint8Array(lh.buffer), name, e.data);

            const ch = new DataView(new ArrayBuffer(46));
            ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true);
            ch.setUint16(8, 0x0800, true); ch.setUint16(10, 0, true);
            ch.setUint16(12, dosTime, true); ch.setUint16(14, dosDate, true);
            ch.setUint32(16, crc, true); ch.setUint32(20, size, true); ch.setUint32(24, size, true);
            ch.setUint16(28, name.length, true);
            ch.setUint32(42, offset, true);
            central.push(new Uint8Array(ch.buffer), name);
            offset += 30 + name.length + size;
        }
        const cdSize = central.reduce((s, p) => s + p.length, 0);
        const end = new DataView(new ArrayBuffer(22));
        end.setUint32(0, 0x06054b50, true);
        end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true);
        end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
        return new Blob([...parts, ...central, new Uint8Array(end.buffer)], { type: 'application/zip' });
    }

    const ASSET_EXT = /\.(png|gif|jpe?g|webp|ogg|mp3|wav)$/i;
    function refsOf(cfg) {
        const r = [];
        (cfg.enemies || []).forEach(e => { if (e.sprite) r.push({ path: e.sprite, kind: 'enemy' }); });
        if (cfg.background) r.push({ path: cfg.background, kind: 'bg' });
        if (cfg.audio && cfg.audio.music) r.push({ path: cfg.audio.music, kind: 'audio' });
        (cfg.phases || []).forEach(p => { if (p.music) r.push({ path: p.music, kind: 'audio' }); });
        attackFilesOf(cfg).forEach(f => {
            const m = findMeta(cfg, f);
            if (isKfMeta(m)) kfSpritesOf(m).forEach(sp => r.push({ path: sp, kind: 'attack' }));
            else r.push({ path: m.file || f, kind: 'attack' });
        });
        return r;
    }

    // encounter.ini from the live editor config + every asset the fight uses
    async function collectLevel() {
        const maker = window.__dfmMaker;
        if (!maker) throw new Error('EDITOR NOT READY');
        const cfg = maker.ensureConfig();
        const entries = [{ name: 'encounter.ini', data: new TextEncoder().encode(maker.serializeIni(cfg)) }];
        const used = new Set(['encounter.ini']);
        let total = entries[0].data.length;
        const add = (name, data) => {
            const k = name.toLowerCase();
            if (used.has(k)) return;
            used.add(k);
            entries.push({ name, data });
            total += data.length;
            if (total > DFM_CONFIG.maxLevelBytes) throw new Error('FIGHT TOO BIG (MAX ' + (DFM_CONFIG.maxLevelBytes >> 20) + ' MB)');
        };
        // 1. files loaded or dropped from disk. modFiles indexes each file under its path and its bare name, keep the longer key.
        const best = new Map();
        for (const [key, file] of modFiles) {
            if (!ASSET_EXT.test(key)) continue;
            const prev = best.get(file);
            if (!prev || key.length > prev.length) best.set(file, key);
        }
        for (const [file, key] of best) add(key, new Uint8Array(await file.arrayBuffer()));
        // 2. assets the page serves from MOD/ (never loaded from disk)
        for (const ref of refsOf(cfg)) {
            if (isAbsoluteUrl(ref.path) || findModFile(ref.path)) continue;
            try {
                const buf = await fetchModBuffer(ref.path, ref.kind);
                const norm = normalizeModPath(ref.path);
                add(norm.includes('/') ? norm : (MOD_SUBDIRS[ref.kind] || '').toLowerCase() + norm, new Uint8Array(buf));
            } catch (_) { /* missing asset: the ini still exports, the game falls back */ }
        }
        const blob = buildZip(entries);
        return { blob, cfg, files: entries.length };
    }
    async function downloadZip() {
        const r = await collectLevel();
        const a = document.createElement('a');
        a.href = URL.createObjectURL(r.blob);
        a.download = 'level.zip';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 10000);
        return r;
    }
    async function publish(report) {
        if (!DFM_CONFIG.apiBase) throw new Error('PUBLISH SERVER NOT SET UP YET. USE .ZIP');
        if (!session) throw new Error('LOG IN FIRST (TITLE > PLAY)');
        const name = (prompt('NAME YOUR FIGHT (max 40 chars):', 'My Fight') || '').trim().slice(0, 40);
        if (!name) throw new Error('CANCELLED');
        report('ANALYZING...');
        const { blob, cfg } = await collectLevel();
        const diff = await analyzeDifficulty(cfg);
        report('UPLOADING...');
        const fd = new FormData();
        fd.append('meta', JSON.stringify({ name, difficulty: { score: diff.score, tier: diff.tier.id }, attacks: diff.attacks.length }));
        fd.append('level', blob, 'level.zip');
        const res = await apiFetch('/levels', { method: 'POST', body: fd, timeout: 60000 });
        return res.json().catch(() => ({}));
    }

    // ------------------------------------------------------------------------
    // Front-end state
    // ------------------------------------------------------------------------
    const ui = {
        active: true, scene: 'title', returnTo: 'title',
        t: 0, sel: 0, fcount: 0, tab: 0, scroll: 0, sort: 0, creator: null,
        exit: null, toast: null, busy: false, hover: false, currentLevel: null
    };
    window.__appMode = 'title';
    let hits = [], actions = [], autoIdx = 0, untrusted = false;
    const SORTS = ['NEWEST', 'TOP RATED', 'HARDEST', 'MOST PLAYED'];

    const _playSfx = playSfx, _playFileSfx = playFileSfx, _playMusic = playMusic, _isAbsoluteUrl = isAbsoluteUrl;
    const sfx = n => { try { _playSfx(n); } catch (_) { /* audio not ready */ } };
    const toast = (msg, frames = 180) => { ui.toast = { msg, t: frames }; };
    const releaseKeys = () => { for (const k in keys) keys[k] = false; };

    // Settings page (own screen, same style as the fight browser).
    const isFull = () => !!(document.fullscreenElement || document.webkitFullscreenElement);
    function toggleFull() {
        try {
            if (isFull()) (document.exitFullscreen || document.webkitExitFullscreen).call(document);
            else { const el = document.documentElement; (el.requestFullscreen || el.webkitRequestFullscreen).call(el); }
        } catch (_) {}
    }
    const SETTINGS_ROWS = [
        { id: 'sound', label: 'SOUND', value: () => (audioPrefs.muted ? 'OFF' : 'ON'),
          onTap: () => toggleMute() },
        { id: 'music', label: 'MUSIC VOLUME', value: () => Math.round(audioPrefs.music * 100) + '%',
          onTap: () => setMusicVolume(audioPrefs.music >= 0.99 ? 0 : Math.round(audioPrefs.music * 10 + 1) / 10),
          adjust: d => setMusicVolume(audioPrefs.music + d / 10) },
        { id: 'sfx', label: 'SFX VOLUME', value: () => Math.round(audioPrefs.sfx * 100) + '%',
          onTap: () => setSfxVolume(audioPrefs.sfx >= 0.99 ? 0 : Math.round(audioPrefs.sfx * 10 + 1) / 10),
          adjust: d => setSfxVolume(audioPrefs.sfx + d / 10) },
        { id: 'fullscreen', label: 'FULLSCREEN', value: () => (isFull() ? 'ON' : 'OFF'),
          onTap: () => toggleFull() },
        { id: 'back', label: 'BACK', value: null, onTap: () => back() }
    ];
    const DISCORD_URL = 'https://discord.gg/DUsK7XzwkX';
    function settingActivate(i) {
        const r = SETTINGS_ROWS[i];
        if (!r) return;
        r.onTap();
        if (r.id !== 'back') sfx('menu_select');
    }

    // ------------------------------------------------------------------------
    // Navigation and actions
    // ------------------------------------------------------------------------
    function setTab(n) {
        ui.tab = (n + 3) % 3; ui.sel = 0; ui.scroll = 0;
        if (ui.tab === 1) loadCommunity();
        if (ui.tab === 2) loadBoard();
    }
    function openLevels(from) {
        ui.scene = 'levels'; ui.returnTo = from; ui.active = true; ui.exit = null;
        window.__appMode = 'title';
        ui.tab = 0; ui.sel = 0; ui.scroll = 0;
        releaseKeys(); syncBody();
    }
    function openSettings(from) {
        ui.scene = 'settings'; ui.returnTo = from || 'play'; ui.active = true; ui.exit = null;
        window.__appMode = 'title';
        ui.sel = 0;
        releaseKeys(); syncBody();
    }
    function closeOverlay() {
        ui.active = false; ui.exit = null;
        window.__appMode = 'play';
        releaseKeys(); syncBody();
    }
    function beginPlay() {
        closeOverlay();
        initBattle();
    }
    function onPlay() {
        sfx('menu_select');
        if (DFM_CONFIG.apiBase && !session) { ui.scene = 'login'; ui.sel = 0; return; }
        ui.scene = 'levels'; ui.returnTo = 'title'; ui.tab = 0; ui.sel = 0; ui.scroll = 0;
    }
    function onMake() {
        if (ui.exit) return;
        sfx('menu_select');
        ui.exit = { to: 'make', t: 0 };       // the demo freezes while the banner flies away
    }
    function finishMake() {
        ui.exit = null; ui.active = false;
        window.__appMode = 'make';
        releaseKeys(); syncBody();
        initBattle();                          // clean slate for the editor
        if (window.__dfmMaker) window.__dfmMaker.setMakerMode(true);
        else window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true }));
    }
    function toggleAccount() {
        if (!DFM_CONFIG.apiBase) return;
        if (session) { session = null; writeSession(null); toast('LOGGED OUT'); sfx('menu_select'); }
        else { ui.scene = 'login'; ui.sel = 0; }
    }
    function back() {
        sfx('menu_move');
        if (ui.scene === 'settings') {
            if (ui.returnTo === 'play') { closeOverlay(); return; }
            ui.scene = 'title'; ui.sel = 0; return;
        }
        if (ui.scene === 'levels') {
            if (ui.tab === 1 && ui.creator) { ui.creator = null; ui.sel = 0; ui.scroll = 0; return; }
            if (ui.returnTo === 'play') { closeOverlay(); return; }
        }
        ui.scene = 'title'; ui.sel = 0;
    }
    function activate() {
        const f = actions[ui.sel];
        if (f) f(); else sfx('menu_denied');
    }
    function nav(a) {
        if (ui.exit || ui.busy) return;
        if (a === 'ok') { activate(); return; }
        if (a === 'back') { back(); return; }
        const n = Math.max(1, ui.fcount);
        if (ui.scene === 'settings') {
            if (a === 'up') { ui.sel = (ui.sel + n - 1) % n; sfx('menu_move'); }
            else if (a === 'down') { ui.sel = (ui.sel + 1) % n; sfx('menu_move'); }
            else if (a === 'left' || a === 'right') {
                const r = SETTINGS_ROWS[ui.sel];
                if (r && r.adjust) { r.adjust(a === 'right' ? 1 : -1); sfx('menu_move'); }
            }
            return;
        }
        if (ui.scene === 'levels') {
            if (a === 'up') { if (ui.sel > 0) { ui.sel--; sfx('menu_move'); } }
            else if (a === 'down') { if (ui.sel < n - 1) { ui.sel++; sfx('menu_move'); } }
            else if (a === 'left' || a === 'tabL') { sfx('menu_move'); setTab(ui.tab - 1); }
            else if (a === 'right' || a === 'tabR') { sfx('menu_move'); setTab(ui.tab + 1); }
            else if (a === 'sort' && ui.tab === 1) { ui.sort = (ui.sort + 1) % SORTS.length; ui.sel = 0; ui.scroll = 0; sfx('menu_move'); }
            else if (a === 'creator' && ui.tab === 1) {
                const row = buildRows()[ui.sel];
                if (row && row.level) filterCreator(row.level);
            }
            else if (a === 'account') toggleAccount();
        } else {
            if (a === 'left' || a === 'up') { ui.sel = (ui.sel + n - 1) % n; sfx('menu_move'); }
            else if (a === 'right' || a === 'down') { ui.sel = (ui.sel + 1) % n; sfx('menu_move'); }
        }
    }
    function filterCreator(lv) {
        ui.creator = { key: lv.creator.id || lv.creator.name, name: lv.creator.name };
        ui.tab = 1; ui.sel = 0; ui.scroll = 0; sfx('menu_select');
        loadCommunity();
    }

    // ------------------------------------------------------------------------
    // Loading fights
    // ------------------------------------------------------------------------
    async function loadFromFiles(files) {
        const ini = registerModFileList(files);
        if (!ini) throw new Error('NO encounter.ini FOUND');
        loadedModConfig = parseEncounterIni(await ini.text());
    }
    function pick(kind) {
        sfx('menu_select');
        const input = document.createElement('input');
        input.type = 'file';
        if (kind === 'zip') input.accept = '.zip,application/zip';
        else { input.webkitdirectory = true; input.multiple = true; }
        input.style.display = 'none';
        document.body.appendChild(input);
        input.onchange = async () => {
            try {
                if (!input.files.length) return;
                untrusted = false; ui.currentLevel = null;
                await loadFromFiles(kind === 'zip' ? await zipToFiles(await input.files[0].arrayBuffer()) : input.files);
                beginPlay();
            } catch (err) { toast('FAILED: ' + String(err.message || err).slice(0, 60).toUpperCase()); }
            finally { input.remove(); }
        };
        input.click();
    }
    async function playMain() {
        if (ui.busy) return;
        sfx('menu_select'); ui.busy = true;
        try {
            modFiles.clear(); assetCache.clear(); audioCache.clear(); stopMusic();
            loadedModConfig = null; untrusted = false; ui.currentLevel = null;
            await tryAutoLoadDefaultIni();
            beginPlay();
        } catch (err) { toast('FAILED: ' + String(err.message || err).slice(0, 60).toUpperCase()); }
        finally { ui.busy = false; }
    }
    async function playCommunity(lv) {
        if (ui.busy) return;
        sfx('menu_select'); ui.busy = true; toast('DOWNLOADING...', 600);
        try {
            const res = await timedFetch(levelUrl(lv), {}, 20000);
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const buf = await res.arrayBuffer();
            if (buf.byteLength > DFM_CONFIG.maxLevelBytes) throw new Error('FIGHT TOO BIG');
            untrusted = true;                   // downloaded content may never make the game fetch outside URLs
            await loadFromFiles(await zipToFiles(buf));
            ui.currentLevel = lv; ui.toast = null;
            beginPlay();
        } catch (err) { untrusted = false; toast('FAILED: ' + String(err.message || err).slice(0, 60).toUpperCase()); }
        finally { ui.busy = false; }
    }

    // ------------------------------------------------------------------------
    // Play results (survival metrics for the server's difficulty tiers)
    // ------------------------------------------------------------------------
    let run = null;
    function trackRun() {
        if (!ui.currentLevel) { run = null; return; }
        if (!run || run.epoch !== battleEpoch) run = { epoch: battleEpoch, t0: performance.now(), done: false };
        if (!run.done && (currentState === STATES.VICTORY || currentState === STATES.GAME_OVER)) {
            run.done = true;
            reportRun(currentState === STATES.VICTORY);
        }
    }
    function reportRun(won) {
        if (!DFM_CONFIG.apiBase || !session || !ui.currentLevel) return;
        const body = JSON.stringify({
            result: won ? 'clear' : 'fail', turns: totalTurn, ms: Math.round(performance.now() - run.t0),
            hp: party.reduce((s, p) => s + Math.max(0, p.hp), 0), maxHp: party.reduce((s, p) => s + p.maxHp, 0)
        });
        apiFetch('/levels/' + encodeURIComponent(ui.currentLevel.id) + '/runs',
            { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }).catch(() => { /* best effort */ });
    }

    // ------------------------------------------------------------------------
    // Demo AI: plays the real battle behind the title screen
    // ------------------------------------------------------------------------
    const demo = { wait: 30, stuck: 0, lastState: '', dir: [0, 0], dirT: 0, tol: 8, warned: false };
    const DIRS = [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];

    function setSoulKeys(dx, dy) {
        keys['arrowleft'] = dx < 0; keys['arrowright'] = dx > 0;
        keys['arrowup'] = dy < 0;   keys['arrowdown'] = dy > 0;
    }
    function dangerAt(px, py, look) {
        let d = 0;
        const ax = soul.x, ay = soul.y;
        if (activeAttack && activeAttack.kf) {
            hitCtx.setTransform(1, 0, 0, 1, 0, 0);
            hitCtx.clearRect(0, 0, hitCanvas.width, hitCanvas.height);
            kfDrawScene(hitCtx, activeAttack.kf, activeAttack.kfTick + look, { hit: true, boxW: hitCanvas.width, boxH: hitCanvas.height, purple: activeAttack.soulMode === 'purple', webLines: activeAttack.webLines });
            soul.x = px; soul.y = py;
            const res = scanHitCanvas();
            soul.x = ax; soul.y = ay;
            if (res.hit) d -= 100; else if (res.graze) d += 0.4;
        } else if (activeAttack && activeAttack.asset && activeAttack.asset.frames.length) {
            const frames = activeAttack.asset.frames;
            const f = frames[(activeAttack.frameIdx + (look > 4 ? 1 : 0)) % frames.length];
            soul.x = px; soul.y = py;
            const res = checkAttackPixels(f.canvas);
            soul.x = ax; soul.y = ay;
            if (res.hit) d -= 100; else if (res.graze) d += 0.4;     // grazing looks cool, so it gets a small bonus
        } else {
            for (const b of bullets) {
                const dist = Math.hypot(px - (b.x + b.vx * look), py - (b.y + b.vy * look));
                if (dist < soul.radius + b.size + 6) d -= 100;
                else if (dist < 34) d -= (34 - dist) * 0.25;
            }
        }
        return d;
    }
    function demoSteer() {
        if (demo.dirT-- > 0) { setSoulKeys(demo.dir[0], demo.dir[1]); return; }
        demo.dirT = 3 + rand(4);
        const area = activeAttack && activeAttack.freeSoul ? attackArea() : arena;
        const minX = area.x + soul.radius + 4, maxX = area.x + area.w - soul.radius - 4;
        const minY = area.y + soul.radius + 4, maxY = area.y + area.h - soul.radius - 4;
        const cx = area.x + area.w / 2, cy = area.y + area.h / 2;
        let best = DIRS[0], bestScore = -Infinity;
        for (const [dx, dy] of DIRS) {
            const k = (dx && dy) ? 0.7071 : 1;
            let score = 0;
            for (const look of [2, 8]) {
                const px = Math.max(minX, Math.min(maxX, soul.x + dx * k * soul.speed * look));
                const py = Math.max(minY, Math.min(maxY, soul.y + dy * k * soul.speed * look));
                score += dangerAt(px, py, look) * (look === 2 ? 1 : 0.6);
            }
            score -= Math.hypot(soul.x - cx, soul.y - cy) * 0.01 * (dx || dy ? 0 : 1);   // standing far from the middle is mildly bad
            score += (dx || dy) ? 0.25 : 0;                                              // keep weaving
            score += Math.random() * 0.6;
            if (score > bestScore) { bestScore = score; best = [dx, dy]; }
        }
        demo.dir = best;
        setSoulKeys(best[0], best[1]);
    }
    function demoAI() {
        try {
            if (currentState !== demo.lastState) { demo.lastState = currentState; demo.stuck = 0; demo.wait = 25 + rand(25); }
            else demo.stuck++;
            if (currentState !== STATES.ENEMY_TURN) setSoulKeys(0, 0);
            if (demo.stuck > 1800) { demo.stuck = 0; initBattle(); return; }    // watchdog: never stay wedged
            switch (currentState) {
                case STATES.ACTION_SELECT:
                    if (--demo.wait > 0) break;
                    demo.wait = 40 + rand(40);
                    selectedAction = rand(currentActions().length);
                    confirmActionSelect();
                    break;
                case STATES.SUB_MENU:
                    if (demo.stuck > 400) { demo.stuck = 0; backOutOfSubMenu(); break; }
                    if (--demo.wait > 0) break;
                    demo.wait = 25 + rand(25);
                    menu.index = rand(Math.max(1, menuOptions().length));
                    confirmSubMenu();
                    break;
                case STATES.ATTACK_BAR: {
                    const t = attackTracks.filter(a => a.active).sort((a, b) => a.x - b.x)[0];
                    if (t && Math.abs(t.x - TARGET_LINE_X) < demo.tol) { hitLeftmostReticle(); demo.tol = 3 + rand(14); }
                    break;
                }
                case STATES.ENEMY_DIALOGUE:
                    if (pendingDialogue && dialogueCharCount >= pendingDialogue.text.length && --demo.wait <= 0) {
                        demo.wait = 45;
                        const done = pendingDialogue.onDone;
                        pendingDialogue = null;
                        if (done) done();
                    }
                    break;
                case STATES.ENEMY_TURN:
                    demoSteer();
                    break;
                case STATES.VICTORY:
                case STATES.GAME_OVER:
                    if (demo.stuck > 150) { demo.stuck = 0; initBattle(); }
                    break;
            }
        } catch (err) {
            if (!demo.warned) { demo.warned = true; console.warn('Demo AI hiccup, restarting the demo battle:', err); }
            demo.stuck = 0; setSoulKeys(0, 0);
            try { initBattle(); } catch (_) { /* nothing more to do */ }
        }
    }

    // ------------------------------------------------------------------------
    // Drawing
    // ------------------------------------------------------------------------
    const setFont = (size, bold = true) => { ctx.font = `${bold ? 'bold ' : ''}${size}px ${FONT_FAMILY}`; };
    function text(str, x, y, size, color, align = 'left', bold = true) {
        setFont(size, bold);
        ctx.fillStyle = color; ctx.textAlign = align; ctx.textBaseline = 'alphabetic';
        ctx.fillText(str, x, y);
        ctx.textAlign = 'left';
    }
    function fit(str, maxW, size, bold = true) {
        setFont(size, bold);
        if (ctx.measureText(str).width <= maxW) return str;
        while (str.length > 1 && ctx.measureText(str + '…').width > maxW) str = str.slice(0, -1);
        return str + '…';
    }
    function reg(x, y, w, h, onTap, idx) {
        hits.push({ x, y, w, h, onTap, idx });
        if (idx >= 0) actions[idx] = onTap;
    }
    // Universal UI texture (btn.png): 1 image pixel = 2 screen pixels.
    // Canvas twin of the CSS 9-slice: slice 6 -> 12px border, slice 3 -> 6px for small controls.
    const uiTex = { img: new Image(), ready: false, cache: {} };
    uiTex.img.onload = () => { uiTex.ready = true; uiTex.cache = {}; };
    uiTex.img.src = ASSET_BASE + 'btn.png';
    function uiTint(mode) {
        // 'n' = original (white edge), 'y' = yellow edge, 'd' = dim grey edge
        if (mode === 'n') return uiTex.img;
        if (uiTex.cache[mode]) return uiTex.cache[mode];
        const c = document.createElement('canvas'); c.width = 32; c.height = 32;
        const g = c.getContext('2d');
        g.drawImage(uiTex.img, 0, 0);
        const d = g.getImageData(0, 0, 32, 32), a = d.data;
        for (let i = 0; i < a.length; i += 4) {
            if (!a[i + 3]) continue;
            const r = a[i], gg = a[i + 1], b = a[i + 2];
            if (mode === 'y') {
                if (r > 40 || gg > 40 || b > 40) { a[i] = 255; a[i + 1] = r > 180 ? 255 : 150; a[i + 2] = 0; }
            } else if (mode === 'd') {
                const lo = Math.round((r + gg + b) / 3 * 0.42);
                a[i] = lo; a[i + 1] = lo; a[i + 2] = lo;
            }
        }
        g.putImageData(d, 0, 0);
        return (uiTex.cache[mode] = c);
    }
    function uiPatterns(src, S, mode) {
        const key = 'p' + mode + S;
        if (uiTex.cache[key]) return uiTex.cache[key];
        const T = 32 - S * 2;
        const mk = (sx, sy, sw, sh) => {
            const c = document.createElement('canvas');
            c.width = sw * 2; c.height = sh * 2;
            const g = c.getContext('2d'); g.imageSmoothingEnabled = false;
            g.drawImage(src, sx, sy, sw, sh, 0, 0, c.width, c.height);
            return ctx.createPattern(c, 'repeat');
        };
        return (uiTex.cache[key] = {
            top: mk(S, 0, T, S), bot: mk(S, 32 - S, T, S),
            lef: mk(0, S, S, T), rig: mk(32 - S, S, S, T),
            mid: mk(S, S, T, T)
        });
    }
    function nine(x, y, w, h, mode = 'n', small = false) {
        x = Math.round(x); y = Math.round(y); w = Math.round(w); h = Math.round(h);
        if (!uiTex.ready) { ctx.fillStyle = '#000'; ctx.fillRect(x, y, w, h); return; }
        const src = uiTint(mode);
        const S = small ? 3 : 6, B = S * 2;
        const bx = Math.min(B, Math.floor(w / 2)), by = Math.min(B, Math.floor(h / 2));
        ctx.save();
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(src, 0, 0, S, S, x, y, bx, by);
        ctx.drawImage(src, 32 - S, 0, S, S, x + w - bx, y, bx, by);
        ctx.drawImage(src, 0, 32 - S, S, S, x, y + h - by, bx, by);
        ctx.drawImage(src, 32 - S, 32 - S, S, S, x + w - bx, y + h - by, bx, by);
        const P = uiPatterns(src, S, mode);
        const mw = w - bx * 2, mh = h - by * 2;
        if (mw > 0) {
            for (const [py, pat] of [[y, P.top], [y + h - by, P.bot]]) {
                ctx.save(); ctx.beginPath(); ctx.rect(x + bx, py, mw, by); ctx.clip();
                ctx.translate(x + bx, py); ctx.fillStyle = pat; ctx.fillRect(0, 0, mw, by); ctx.restore();
            }
        }
        if (mh > 0) {
            for (const [px, pat] of [[x, P.lef], [x + w - bx, P.rig]]) {
                ctx.save(); ctx.beginPath(); ctx.rect(px, y + by, bx, mh); ctx.clip();
                ctx.translate(px, y + by); ctx.fillStyle = pat; ctx.fillRect(0, 0, bx, mh); ctx.restore();
            }
        }
        if (mw > 0 && mh > 0) {
            ctx.save(); ctx.beginPath(); ctx.rect(x + bx, y + by, mw, mh); ctx.clip();
            ctx.translate(x + bx, y + by); ctx.fillStyle = P.mid; ctx.fillRect(0, 0, mw, mh); ctx.restore();
        }
        ctx.restore();
    }
    function btn(x, y, w, h, label, o = {}) {
        const idx = o.disabled ? -1 : (o.idx != null ? o.idx : autoIdx++);
        reg(x, y, w, h, o.disabled ? null : o.onTap, idx);
        const sel = idx >= 0 && idx === ui.sel;
        const size = o.size || 20;
        nine(x, y, w, h, sel ? 'y' : (o.disabled ? 'd' : 'n'), h < 32);
        text(label, x + w / 2, y + h / 2 + size * 0.35, size, o.disabled ? '#555' : sel ? '#ffff00' : (o.color || '#ff9900'), 'center');
        if (sel) drawMenuSoul('btn:' + ui.scene, x - 16, y + h / 2, 14);
    }
    function bouncyText(str, cx, y, size, fill, shadow, amp, phaseStep, bounce) {
        setFont(size);
        ctx.textBaseline = 'alphabetic'; ctx.textAlign = 'left';
        const chars = [...str];
        const widths = chars.map(ch => ctx.measureText(ch).width + 1);
        let x = cx - widths.reduce((a, b) => a + b, 0) / 2;
        chars.forEach((ch, i) => {
            const yy = y - bounce - Math.sin(ui.t * 0.12 + i * phaseStep) * amp;
            ctx.fillStyle = shadow; ctx.fillText(ch, x + 3, yy + 3);
            ctx.fillStyle = fill;   ctx.fillText(ch, x, yy);
            x += widths[i];
        });
    }
    function panel(x, y, w, h) {
        nine(x, y, w, h, 'n', false);
    }

    // Title logo (DFM.png). Falls back to the old text banner if the file can't be loaded.
    const logo = { img: new Image(), ok: false, sx: 35, sy: 33, sw: 1010, sh: 217 };
    logo.img.onload = () => { logo.ok = true; };
    logo.img.onerror = () => console.warn('Title logo not found, using the text banner. Put DFM.png in', ASSET_BASE);
    logo.img.src = ASSET_BASE + 'DFM.png';

    // Title icon buttons: 32x32 sprite sheets with 3 frames (normal, highlighted, pressed). Drawn at 1.5x so they stay small.
    const ICON_SIZE = 48;
    const titleIcons = {};
    [['settings', 'settingsbtn.png'], ['discord', 'discordbtn.png']].forEach(([k, f]) => {
        const img = new Image();
        img.src = ASSET_BASE + f;
        titleIcons[k] = img;
    });
    function iconBtn(key, x, y, o = {}) {
        const idx = o.disabled ? -1 : (o.idx != null ? o.idx : autoIdx++);
        const hit = { x, y, w: ICON_SIZE, h: ICON_SIZE, onTap: o.disabled ? null : o.onTap, idx, press: true };
        hits.push(hit);
        if (idx >= 0) actions[idx] = () => iconRelease(hit, 0);
        const sel = idx >= 0 && idx === ui.sel;
        const pressed = (ui.held && ui.held.idx === idx) || (ui.press && ui.press.idx === idx && ui.t < ui.press.until);
        const img = titleIcons[key];
        if (img && img.complete && img.naturalWidth) {
            ctx.save(); ctx.imageSmoothingEnabled = false;
            ctx.drawImage(img, (pressed ? 2 : sel ? 1 : 0) * 32, 0, 32, 32, x, y, ICON_SIZE, ICON_SIZE);
            ctx.restore();
        } else {
            nine(x, y, ICON_SIZE, ICON_SIZE, sel ? 'y' : (o.disabled ? 'd' : 'n'), false);
        }
    }
    // Runs a pressed icon's action after the press is released and the pressed frame has shown.
    function iconRelease(hit, heldFrames) {
        if (ui.pending || !hit.onTap) return;
        if (hit.idx >= 0) ui.sel = hit.idx;
        if (heldFrames >= 4) { ui.press = null; hit.onTap(); return; }
        ui.press = { idx: hit.idx, until: ui.t + 4 };
        ui.pending = { until: ui.t + 4, fn: hit.onTap };
    }

    // Title screen splash texts: Deltarune lore, community shout-outs and meta jokes. One is picked at random each visit.
    // Community members can add their own lines in GAME/ASSETS/splashes.ini; this list is the fallback if that file can't load.
    const TITLE_SPLASHES_BUILTIN = [
        // lore
        "WELCOME TO THE DARK WORLD!",
        "KRIS, WHERE ARE WE?!",
        "IT'S JUST A GAME... OR IS IT?",
        "DON'T FORGET THE RULES!",
        "SUSIE EATS CHALK FOR BREAKFAST",
        "RALSEI IS THE PRINCE OF DARK",
        "KRIS IS QUIET ON PURPOSE",
        "LANCER'S BIKE HAS NO BRAKES",
        "THE KNIGHT IS LISTENING...",
        "GASTER IS WATCHING (PROBABLY)",
        "ENTRY NUMBER SEVENTEEN",
        "FRIEND INSIDE ME",
        "QUEEN'S MANSION HAS A BASEMENT",
        "SPAMTON KNOWS A GOOD DEAL",
        "NO [KROMER] REQUIRED",
        "BERDLY'S ARMS HAVE MUSCLES!",
        "NOELLE REMEMBERS EVERYTHING",
        "THE THIRD SANCTUARY AWAITS",
        "ASGORE'S FAVORITE FLOWER IS GOLD",
        "TORIEL'S PIE IS WORTH THE WAIT",
        "TEM FLAK IS NOT A FOOD GROUP",
        "THE LAKE IS DEEPER THAN IT LOOKS",
        "ALPHYS' CLASSROOM IS DARK",
        "UNDERTALE WAS ONLY THE BEGINNING",
        "THE ANOMALY IS IN CONTROL",
        "HEY! THAT'S DESS'S TRUCK!",
        "THE WORLD WAS COVERED IN DARKNESS",
        "DELTARUNE CHAPTER 5 WHEN?",
        // community
        "VISIT DELTARUNESIM.COM!",
        "PUSKEVIT MADE DELTARUNESIM.COM!",
        "THANKS PUSKEVIT!",
        "GO PLAY DELTARUNESIM.COM AFTER THIS!",
        "MADE BY FANS, FOR FANS",
        "COMMUNITY FIGHTS ARE OPEN!",
        "UPLOAD YOUR OWN FIGHT!",
        "PRESS MAKE TO BUILD A FIGHT",
        "THE EDITOR LIVES INSIDE THIS PAGE",
        "FAN-MADE, NOT BY TOBY FOX",
        // meta
        "NOW WITH REAL SPRITES!",
        "THE SOUL LEAVES KRIS'S BODY",
        "THE BOX SPINS IN!",
        "THE BOX SPINS OUT!",
        "GRAZE FOR TP!",
        "HOLD Z TO CHARGE!",
        "YELLOW SOUL: Z FOR SHOTS",
        "ORANGE SOUL: Z TO DASH",
        "GREEN SOUL: BLOCK THE NOTES",
        "BLUE SOUL: GRAVITY WORKS",
        "PURPLE SOUL: FOLLOW THE LINES",
        "DON'T GET HIT!",
        "THE SOUL ALWAYS RETURNS TO KRIS",
        "SPLASH TEXT #42",
        "THIS SPLASH TEXT IS RANDOM",
        "100% CERTIFIED SPLASH TEXT",
        "THE TEXT IS NOT A BUG",
        "YOU ARE READING A SPLASH TEXT",
        "LOOK BEHIND YOU",
        "TAB OPENS THE EDITOR",
        "NOW IN 640x480!",
        "Z CONFIRMS EVERYTHING",
        "PRESS X TO SLOW THE SOUL",
        "THIS BOX IS SMALLER THAN IT LOOKS"
    ];
    let titleSplashes = TITLE_SPLASHES_BUILTIN.slice();

    // Reads "N = TEXT" lines from the [SPLASHES] INI (lines starting with ; or # are comments)
    function parseSplashIni(text) {
        const out = [];
        String(text || '').split(/\r?\n/).forEach(line => {
            const s = line.trim();
            if (!s || s[0] === ';' || s[0] === '#' || s[0] === '[') return;
            const eq = s.indexOf('=');
            const val = (eq >= 0 ? s.slice(eq + 1) : s).trim().replace(/^"(.*)"$/, '$1');
            if (val) out.push(val);
        });
        return out;
    }
    fetch(ASSET_BASE + 'splashes.ini')
        .then(res => res.ok ? res.text() : '')
        .then(text => {
            const list = [...new Set(parseSplashIni(text))];
            if (list.length) titleSplashes = list;
        })
        .catch(() => { /* keep the built-in list */ });

    function drawTitle() {
        const ex = ui.exit, p = ex ? Math.min(1, ex.t / 24) : 0;
        // the middle of the screen stays clear so you can watch the SOUL weave through the demo attacks
        ctx.fillStyle = `rgba(0,0,0,${0.22 * (1 - p)})`; ctx.fillRect(0, 0, W, H);
        // banner: the whole thing bounces like a ball, letters ripple on top
        const bounce = Math.abs(Math.sin(ui.t * 0.05)) * 10;
        ctx.save();
        ctx.translate(0, -p * p * 200);
        const g = ctx.createLinearGradient(0, 0, 0, 130);
        g.addColorStop(0, 'rgba(0,0,0,0.65)'); g.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = g; ctx.fillRect(0, 0, W, 130);
        if (logo.ok) {
            // custom logo: crop to the visible pixels, centre it, keep it crisp, bob with the same bounce
            const lw = 330, lh = lw * logo.sh / logo.sw;
            ctx.imageSmoothingEnabled = false;
            ctx.drawImage(logo.img, logo.sx, logo.sy, logo.sw, logo.sh, Math.round(W / 2 - lw / 2), Math.round(14 - bounce), lw, Math.round(lh));
        } else {
            bouncyText('DELTARUNE', W / 2, 76, 46, '#ffe14d', '#a3002e', 2.5, 0.55, bounce);
            bouncyText('FIGHT MAKER', W / 2, 106, 24, '#4de1ff', '#0b2f8a', 2, 0.7, bounce);
        }
        // splash text: slanted yellow line next to the logo (steady: no pulsing)
        const splash = ui.splashText || '';
        if (splash) {
            ctx.save();
            ctx.translate(W / 2 + 252, 62 - bounce * 0.5);
            ctx.rotate(-0.22);
            ctx.font = `bold 15px ${FONT_FAMILY}`;
            ctx.textAlign = 'right'; ctx.textBaseline = 'alphabetic';
            ctx.fillStyle = '#3a2c00'; ctx.fillText(splash, 2, 2, 240);
            ctx.fillStyle = '#ffff00'; ctx.fillText(splash, 0, 0, 240);
            ctx.restore();
        }
        // icon buttons: settings page (wrench) and the community Discord server
        iconBtn('settings', 10, 10, { idx: 2, disabled: !!ex, onTap: () => openSettings('title') });
        iconBtn('discord', 10 + ICON_SIZE + 6, 10, { idx: 3, disabled: !!ex, onTap: () => window.open(DISCORD_URL, '_blank', 'noopener') });
        ctx.restore();
        // buttons live on a band along the bottom
        ctx.save();
        ctx.translate(0, p * p * 100);
        ctx.globalAlpha = 1 - p;
        ctx.fillStyle = 'rgba(0,0,0,0.85)'; ctx.fillRect(0, 392, W, 88);
        const bw = 170, bh = 40, gap = 40, x0 = (W - (bw * 2 + gap)) / 2, by = 400;
        btn(x0, by, bw, bh, '[ ▶ PLAY ]', { onTap: onPlay, disabled: !!ex, idx: 0 });
        btn(x0 + bw + gap, by, bw, bh, '[ ✎ MAKE ]', { onTap: onMake, disabled: !!ex, idx: 1 });
        autoIdx = 4;
        if (ex) {   // keep the highlight on the chosen button while it slides away
            ctx.strokeStyle = '#ffff00'; ctx.lineWidth = 3; ctx.strokeRect(x0 + bw + gap + 1.5, by + 1.5, bw - 3, bh - 3);
        }
        const touch = !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
        text(touch ? 'TAP A BUTTON' : '←→ CHOOSE     Z / ENTER CONFIRM     TAB: EDITOR', W / 2, 460, 11, '#cfcfcf', 'center', false);
        text('FAN-MADE · NOT AFFILIATED WITH TOBY FOX OR DELTARUNE', W / 2, 474, 9, '#7a7a7a', 'center', false);
        ctx.restore();
        if (session) text('LOGGED IN: ' + fit(session.user.name, 220, 12), W - 10, 20, 12, '#4de1ff', 'right');
    }

    function drawLogin() {
        ctx.fillStyle = 'rgba(0,0,0,0.6)'; ctx.fillRect(0, 0, W, H);
        panel(110, 90, 420, 300);
        text('LOG IN', W / 2, 138, 28, '#ffff00', 'center');
        setFont(13, false); ctx.fillStyle = '#cccccc'; ctx.textAlign = 'center';
        drawWrapped('SIGN IN TO BROWSE, PLAY, RATE AND PUBLISH COMMUNITY FIGHTS.', W / 2, 168, 360, 18);
        ctx.textAlign = 'left';
        btn(190, 204, 260, 40, 'GITHUB', { onTap: () => { sfx('menu_select'); startLogin('github'); } });
        btn(190, 254, 260, 40, 'DISCORD', { onTap: () => { sfx('menu_select'); startLogin('discord'); } });
        btn(190, 316, 260, 40, 'SKIP (OFFLINE)', { size: 16, border: '#555', color: '#bbbbbb',
            onTap: () => { sfx('menu_select'); ui.scene = 'levels'; ui.returnTo = 'title'; ui.tab = 0; ui.sel = 0; ui.scroll = 0; } });
        if (authError) text(fit(authError, 380, 12), W / 2, 376, 12, '#ff6a6a', 'center');
        ui.fcount = autoIdx;
    }

    function sortedLevels() {
        let list = community.levels.slice();
        if (ui.creator) list = list.filter(l => (l.creator.id || l.creator.name) === ui.creator.key);
        const by = [
            (a, b) => b.created - a.created,
            (a, b) => b.stars - a.stars || b.plays - a.plays,
            (a, b) => b.diffScore - a.diffScore,
            (a, b) => b.plays - a.plays
        ][ui.sort];
        return list.sort(by);
    }
    function buildRows() {
        if (ui.tab === 0) return [
            { title: 'MAIN FIGHT', sub: 'THE FIGHT THAT SHIPS WITH THIS PAGE', onTap: playMain },
            { title: 'LOAD ZIP...', sub: 'PLAY A FIGHT FROM A .ZIP FILE ON YOUR COMPUTER', onTap: () => pick('zip') },
            { title: 'LOAD FOLDER...', sub: 'PLAY A FIGHT FROM A MOD FOLDER', onTap: () => pick('folder') }
        ];
        const dots = '.'.repeat(1 + ((ui.t >> 4) % 3));
        if (ui.tab === 1) {
            if (community.status === 'idle') loadCommunity();
            if (community.status === 'idle' || community.status === 'loading') return [{ title: 'LOADING' + dots, sub: 'CONTACTING THE FIGHT ARCHIVE' }];
            if (community.status === 'offline') return [{ title: 'ARCHIVE OFFLINE', sub: 'NO SERVER AND NO ' + DFM_CONFIG.manifestUrl.toUpperCase() + '. PRESS Z TO RETRY', onTap: () => loadCommunity(true) }];
            const list = sortedLevels();
            if (!list.length) return [{ title: ui.creator ? 'NO FIGHTS BY ' + ui.creator.name : 'NO FIGHTS YET', sub: 'BE THE FIRST: HIT MAKE, THEN PUBLISH' }];
            return list.map(lv => ({ level: lv, onTap: () => playCommunity(lv) }));
        }
        if (board.status === 'idle') loadBoard();
        if (board.status === 'idle' || board.status === 'loading') return [{ title: 'LOADING' + dots, sub: 'COUNTING CREATOR POINTS' }];
        if (board.status === 'offline') return [{ title: 'LEADERBOARD OFFLINE', sub: 'PRESS Z TO RETRY', onTap: () => loadBoard(true) }];
        if (!board.rows.length) return [{ title: 'NO BUILDERS YET', sub: 'PUBLISH A FIGHT TO GET ON THE BOARD' }];
        return board.rows.map(b => ({ builder: b, onTap: () => { ui.creator = { key: b.key, name: b.name }; setTab(1); sfx('menu_select'); } }));
    }
    function drawRow(r, i, x, y, w, h) {
        const sel = i === ui.sel;
        reg(x, y, w, h, r.onTap, i);
        nine(x, y, w, h, sel ? 'y' : 'n', true);
        if (sel) drawMenuSoul('row:' + ui.tab, x + 14, y + h / 2, 12);
        const tx = x + 30, right = x + w - 12;
        if (r.level) {
            const lv = r.level, tierW = 84, tierX = right - 62 - tierW;
            text(fit((lv.featured ? '✦ ' : '') + lv.name, tierX - tx - 10, 18), tx, y + 17, 18, lv.featured ? '#4de1ff' : '#ffffff');
            text('BY ' + fit(lv.creator.name, 200, 11, false), tx, y + 30, 11, '#8a8a8a', 'left', false);
            reg(tx, y + 19, 170, 14, () => filterCreator(lv), -1);   // tap the creator name to see their library
            if (lv.tier) {
                ctx.strokeStyle = lv.tier.color; ctx.lineWidth = 2; ctx.strokeRect(tierX, y + 8, tierW, 22);
                text(lv.tier.label, tierX + tierW / 2, y + 24, 12, lv.tier.color, 'center');
            } else text('UNRATED', tierX + tierW / 2, y + 24, 11, '#666666', 'center');
            text('★ ' + lv.stars, right, y + 20, 15, '#ffe14d', 'right');
            text('▶ ' + lv.plays, right, y + 31, 10, '#777777', 'right', false);
        } else if (r.builder) {
            const b = r.builder;
            text('#' + (i + 1), tx, y + 23, 16, i === 0 ? '#ffe14d' : '#aaaaaa');
            text(fit(b.name, 300, 18), tx + 52, y + 23, 18, '#ffffff');
            text(b.cp + ' CP', right, y + 19, 16, '#4dff7a', 'right');
            text(b.levels + (b.levels === 1 ? ' FIGHT' : ' FIGHTS'), right, y + 31, 10, '#777777', 'right', false);
        } else {
            text(r.title, tx, y + 17, 18, '#ffffff');
            text(fit(r.sub, w - 60, 11, false), tx, y + 30, 11, '#8a8a8a', 'left', false);
        }
    }
    function drawLevels() {
        ctx.fillStyle = 'rgba(0,0,0,0.6)'; ctx.fillRect(0, 0, W, H);
        panel(26, 26, 588, 428);
        text('SELECT A FIGHT', 44, 62, 24, '#ffff00');
        if (DFM_CONFIG.apiBase) {
            if (session) text(fit(session.user.name, 150, 12), 470, 58, 12, '#4de1ff', 'right');
            btn(480, 40, 116, 26, session ? 'LOG OUT [L]' : 'LOG IN [L]', { idx: -1, size: 12, border: '#555', color: '#bbbbbb', onTap: toggleAccount });
        }
        ['BUILT-IN', 'COMMUNITY', 'TOP BUILDERS'].forEach((lab, i) => {
            const x = 44 + i * 136, on = ui.tab === i;
            nine(x, 76, 130, 26, on ? 'y' : 'n', true);
            text(lab, x + 65, 95, 14, on ? '#ffff00' : '#888888', 'center');
            reg(x, 76, 130, 26, () => { sfx('menu_move'); setTab(i); }, -1);
        });
        if (ui.tab === 1) {
            btn(456, 76, 140, 26, 'SORT: ' + SORTS[ui.sort] + ' [S]', { idx: -1, size: 10, border: '#555', color: '#bbbbbb',
                onTap: () => { ui.sort = (ui.sort + 1) % SORTS.length; ui.sel = 0; ui.scroll = 0; sfx('menu_move'); } });
        }
        const rows = buildRows();
        const y0 = 112, rowH = 42, vis = 7;
        ui.sel = Math.max(0, Math.min(ui.sel, rows.length - 1));
        if (ui.sel < ui.scroll) ui.scroll = ui.sel;
        if (ui.sel >= ui.scroll + vis) ui.scroll = ui.sel - vis + 1;
        ui.scroll = Math.max(0, Math.min(ui.scroll, Math.max(0, rows.length - vis)));
        rows.forEach((r, i) => { actions[i] = r.onTap; });
        for (let k = 0; k < vis && ui.scroll + k < rows.length; k++) drawRow(rows[ui.scroll + k], ui.scroll + k, 40, y0 + k * rowH, 560, rowH - 4);
        ui.fcount = rows.length;
        if (ui.scroll > 0) text('▲', 604, y0 + 10, 12, '#ffff00', 'right');
        if (ui.scroll + vis < rows.length) text('▼', 604, y0 + vis * rowH - 6, 12, '#ffff00', 'right');
        let foot = '';
        if (ui.tab === 1 && community.status === 'ok') {
            foot = `${rows.filter(r => r.level).length} FIGHTS · ${community.source}` + (ui.creator ? ` · BY ${ui.creator.name} [X: CLEAR]` : '');
        } else if (ui.tab === 2 && board.status === 'ok') foot = `${board.rows.length} BUILDERS · ${board.source}`;
        text(fit(foot, 540, 11, false), 44, 419, 11, '#4de1ff', 'left', false);
        text('Z: SELECT   X: BACK   ←→ / Q E: TABS' + (ui.tab === 1 ? '   C: BUILDER' : ''), 44, 434, 11, '#777777', 'left', false);
    }
    function drawSettings() {
        ctx.fillStyle = 'rgba(0,0,0,0.6)'; ctx.fillRect(0, 0, W, H);
        panel(100, 60, 440, 372);
        text('SETTINGS', W / 2, 108, 26, '#ffff00', 'center');
        const rowH = 44, gap = 8, x = 132, w = 376, y0 = 134;
        SETTINGS_ROWS.forEach((r, i) => {
            const sel = i === ui.sel, y = y0 + i * (rowH + gap);
            reg(x, y, w, rowH, () => settingActivate(i), i);
            nine(x, y, w, rowH, sel ? 'y' : 'n', true);
            if (sel) drawMenuSoul('set', x + 16, y + rowH / 2, 14);
            text(r.label, x + 34, y + rowH / 2 + 6, 18, sel ? '#ffff00' : '#ffffff');
            if (r.value) text(r.value(), x + w - 18, y + rowH / 2 + 6, 18, sel ? '#ffff00' : '#4de1ff', 'right');
        });
        ui.fcount = SETTINGS_ROWS.length;
        text('↑↓ MOVE   ←→ / Z CHANGE   X BACK', W / 2, 412, 11, '#8a8a8a', 'center', false);
    }
    function drawToast() {
        if (!ui.toast) return;
        setFont(14);
        const w = Math.min(600, ctx.measureText(ui.toast.msg).width + 28), x = (W - w) / 2;
        nine(x, 440, w, 28, 'n', true);
        text(ui.toast.msg, W / 2, 459, 14, '#ffff00', 'center');
    }
    function drawFrontEnd() {
        hits = []; actions = []; autoIdx = 0;
        applyViewTransform();
        ctx.save();
        if (ui.scene === 'title') {
            if (!ui.splashOn) { ui.splashOn = true; ui.splashText = titleSplashes[Math.floor(Math.random() * titleSplashes.length)] || ''; }
            drawTitle();
        } else {
            ui.splashOn = false;
            if (ui.scene === 'login') drawLogin();
            else if (ui.scene === 'settings') drawSettings();
            else drawLevels();
        }
        if (ui.scene === 'title') ui.fcount = autoIdx || 2;
        drawToast();
        ctx.restore();
        canvas.style.cursor = ui.hover ? 'pointer' : '';
    }

    // ------------------------------------------------------------------------
    // Input: keyboard, pointer, gamepad
    // ------------------------------------------------------------------------
    const KEYMAP = { arrowup: 'up', arrowdown: 'down', arrowleft: 'left', arrowright: 'right', z: 'ok', enter: 'ok', ' ': 'ok',
        x: 'back', escape: 'back', backspace: 'back', q: 'tabL', e: 'tabR', s: 'sort', c: 'creator', l: 'account' };
    window.addEventListener('keydown', e => {
        const tag = document.activeElement && document.activeElement.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
        if (!ui.active) {
            if (e.key === 'Escape' && window.__appMode === 'play' && !e.repeat) { if (window.__pauseMenu) window.__pauseMenu.open(); else openLevels('play'); }
            return;
        }
        const a = KEYMAP[e.key.toLowerCase()];
        if (!a) return;
        e.preventDefault();
        if (e.repeat && (a === 'ok' || a === 'back')) return;
        nav(a);
    });
    const toV = e => ({ x: (e.clientX - offsetX) / scale, y: (e.clientY - offsetY) / scale });
    const hitAt = p => {
        for (let i = hits.length - 1; i >= 0; i--) {
            const h = hits[i];
            if (p.x >= h.x && p.x <= h.x + h.w && p.y >= h.y && p.y <= h.y + h.h) return h;
        }
        return null;
    };
    canvas.addEventListener('pointermove', e => {
        if (!ui.active || ui.held) return;
        const h = hitAt(toV(e));
        ui.hover = !!(h && h.onTap);
        if (h && h.idx >= 0 && !ui.exit) ui.sel = h.idx;
    });
    canvas.addEventListener('pointerdown', e => {
        if (!ui.active || e.button !== 0 || ui.exit || ui.busy) return;
        const h = hitAt(toV(e));
        if (h && h.press && h.onTap) {          // press down now, open the action on release
            if (h.idx >= 0) ui.sel = h.idx;
            ui.held = { idx: h.idx, frames: ui.t };
            try { canvas.setPointerCapture(e.pointerId); } catch (_) { /* not supported */ }
            return;
        }
        if (h && h.onTap) { if (h.idx >= 0) ui.sel = h.idx; h.onTap(); }
    });
    canvas.addEventListener('pointerup', e => {
        if (!ui.held) return;
        const held = ui.held; ui.held = null;
        if (!ui.active || ui.exit || ui.busy) return;
        const h = hitAt(toV(e));
        if (!h || !h.press || h.idx !== held.idx) return;   // released outside the same button
        iconRelease(h, ui.t - held.frames);
    });
    canvas.addEventListener('pointercancel', () => { ui.held = null; });
    canvas.addEventListener('wheel', e => {
        if (!ui.active || ui.scene !== 'levels') return;
        e.preventDefault();
        nav(e.deltaY > 0 ? 'down' : 'up');
    }, { passive: false });
    const padPrev = {};
    function pollPad() {
        const list = navigator.getGamepads ? navigator.getGamepads() : [];
        let gp = null;
        for (const p of list) if (p && p.connected) { gp = p; break; }
        if (!gp) return;
        const b = i => !!(gp.buttons[i] && gp.buttons[i].pressed);
        const ax = gp.axes[0] || 0, ay = gp.axes[1] || 0;
        const cur = { ok: b(0), back: b(1), tabL: b(4), tabR: b(5),
            up: b(12) || ay < -0.6, down: b(13) || ay > 0.6, left: b(14) || ax < -0.6, right: b(15) || ax > 0.6 };
        for (const k in cur) { if (cur[k] && !padPrev[k]) nav(k); padPrev[k] = cur[k]; }
    }

    // ------------------------------------------------------------------------
    // Hooks into the game loop
    // ------------------------------------------------------------------------
    const isDemo = () => ui.active && ui.returnTo === 'title';
    playSfx = function () { return isDemo() ? undefined : _playSfx.apply(this, arguments); };
    playFileSfx = function () { return isDemo() ? Promise.resolve() : _playFileSfx.apply(this, arguments); };
    playMusic = function () { return isDemo() ? Promise.resolve() : _playMusic.apply(this, arguments); };
    isAbsoluteUrl = function (p) { return untrusted ? false : _isAbsoluteUrl(p); };

    const css = document.createElement('style');
    css.textContent = 'body.dfm-overlay .dtm-btn.play, body.dfm-overlay #pm-btn, body.dfm-overlay #pm-wrap { display: none !important; }';
    document.head.appendChild(css);
    function syncBody() {
        document.body.classList.toggle('dfm-overlay', ui.active);
    }

    // Tab / F2 / the controller's View button flip the maker directly: follow along.
    function watchMode() {
        const m = window.__appMode;
        if (window.__makerMode) {
            if (m !== 'make') {
                const fromOverlay = ui.active;
                window.__appMode = 'make'; ui.active = false; ui.exit = null;
                if (fromOverlay) { releaseKeys(); if (ui.returnTo === 'title') initBattle(); }
            }
        } else if (m === 'make') window.__appMode = 'play';
        syncBody();
    }

    const _update = update;
    update = function () {
        watchMode();
        if (ui.active) {
            ui.t++;
            if (ui.toast && --ui.toast.t <= 0) ui.toast = null;
            pollPad();
            if (ui.pending && ui.t >= ui.pending.until) {
                const fn = ui.pending.fn; ui.pending = null; ui.press = null;
                try { fn(); } catch (err) { console.error('[menu]', err); }
            }
            if (ui.exit && ++ui.exit.t >= 24) { finishMake(); return; }
            if (ui.returnTo === 'title' && !ui.exit) { demoAI(); _update(); }   // exiting = frozen demo
            return;                                                             // opened from play = battle paused
        }
        _update();
        if (window.__appMode === 'play') trackRun();
    };
    const _render = render;
    render = function () {
        _render();
        if (ui.active) drawFrontEnd(); else if (canvas.style.cursor) canvas.style.cursor = '';
    };

    // ------------------------------------------------------------------------
    // Boot
    // ------------------------------------------------------------------------
    if (consumeAuthRedirect()) {
        ui.returnTo = 'title';
        if (session) { ui.scene = 'levels'; ui.tab = 1; loadCommunity(); }
        else ui.scene = 'login';
    }
    syncBody();

    return {
        config: DFM_CONFIG, TIERS, tierFor, computeCP,
        analyze: analyzeDifficulty, downloadZip, publish,
        openMenu: () => openLevels('play'), openSettings: () => openSettings('play'), getSession: () => session,
        _buildZip: buildZip, _crc32: crc32
    };
})();
window.DFM = DFM;

// ============================================================================
// PAUSE MENU — one pause button (top-right) that slides in the Dark Fountain sidebar (from the right, transparent background).
//
// ADDING FEATURES (from anywhere, any time):
//   __pauseMenu.addItem({ id: 'sound', label: () => 'SOUND: ' + (muted ? 'OFF' : 'ON'),
//                         onClick: () => toggleMute(), keepOpen: true });
//   __pauseMenu.addItem({ id: 'cheats', label: 'CHEATS', when: () => debugOn, onClick: () => {...} });
//   __pauseMenu.removeItem('readme');
//   __pauseMenu.body   // a <div> under the buttons: append any custom DOM (sliders, stats, ...)
// Item fields: id, label (string or function), onClick, when (optional visibility test),
//              keepOpen (optional, stay paused after click), order (optional, lower = higher up).
// Also: __pauseMenu.open() / .close() / .toggle() / .isOpen()
// ============================================================================
(function () {
    const ICON = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAANCAYAAACgu+4kAAAAUUlEQVR4AeySQQoAIAgErf//uZxgQUIIjG4JixrtIGU3j1EMt1rH24qBd00AqaoUABkJSo3Ux5wC4oVT/QFmb95Ae6Uf2Hudk+8ngM6SVIR3AgAA///t/BYfAAAABklEQVQDAMPRh+MTEMjPAAAAAElFTkSuQmCC';
    const FOUNTAIN = 'data:image/gif;base64,R0lGODlhZADwAPcAAP//AP///zXH4lDO5mLV6X3c7QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQJIQAAACwAAAAAZADwAAAI/gABCBxIUGAAAQgTKlzIsKFDhAEiRlQ4oOKAhxgzMizIEcBBjSA1SpSI0GLFkCgbduT4MaVLASNJmjz50uXKgi1rYiRAAOJImDNp6gx5k2DOoQx7JoxZMUBQpESLGoTaUKnPkU2fUs0odeBRpDwFmGTa1KnJrVy7ekSrdCzZrGfRPlS79upXjAfbupU406xFuXPVtvyZUq/FmH7h/gWskqMAlktJouwZdABitzMZN+46WDJIykEvj82seaPgoaBDY4Wb+GLphXTvhiRQ2fJbvnFfK1RLQLbGArVFlyWte/dA4wIJ1HU5ADjpy7gXF4d9POFA5csb3m1eGSbi1kKn/iMHgBy774fOE3tf3V28aYHGsWcP6fzs9/bu33OUP18j971v5ZYfdfvh5FJ9Zd0n4IAEEsTfVCgVgOB3ERHHoH7XQRbhaAqGdyGGyWkIUl8USvehQx09eN5CiVGonkIrileggSEBGKBrJ6JYkIoxlmRjdB7m2GCIRqH0Y4UWCjkkAMo9BmFGqgnnlJKBOUieQTFGyd6CVFq345X9MaRlRAia2OV4yTkZJkVjBlBmkGeqeZ2aK5KI2Js4xumllV5B1JCdTL2pJ4j8nXekWYIOiiaTRTKEZIJMOVWmokvK59thHVY0KaV7ZvikmLYJZxGCnC5qqUOQbllSfaWa2uef/iWepamZnBa1XayVOdfqojFpl+lMrO6KEEuEwfirScEKKyeWntkFZK5wlkrsRJEdi2y00q7UmajQ5qmsmst+VKJYQUlYwJTfGrdsXQqSey2t3950ELfI0gZvvNoea266GsnLrYT38tspTmSZS6rAGOUrEU8Au4VwWgRHFFZt3j4MokcLgxewxcNGvCWXHC/Zq8YVh4wmYkCBDJPJA/eacsks64fyyjFHxaxkPdYsZ0xr5aUzxBhHBKHPP+t489ACWFV0gyMhnfTSMkvktNJQ7yw1uwlRvbRRV4urkNY/cy001llX3fHRZCMEts5iB+B02VW37bbXX68N48Nypw33/tZeNT3vV3bjJazHQVcVt9zUGl40jy4r/jBPkEce7syOCxt5WDS7O8C0zS4UeJeSL0Tx5h4nnlRxSWqEueijV8S56Z6DlHNCrQe8eksUI9YR5bEzVvvoDY/u4tWvO/T5S7/XFnxlw+sulWy9dc5c8srnjmTzxMtrfLEp/Q7qu6ph2rxlpMPXKfTc+0f9YsDau1equJpF0Hi+pe/o+r+XyRf2j9p20vznQ8r6yEWyUWGGf/0jH00AeDZ28Y92+PNR686FQHo9qoEKq+CzaidB5klIgxv0H/ue9zcQWot9oYoJBStovcxYxF83M6EM2zQ+4RWwfAQLmgx3uMPfPYpk/trS4Y1CBT8eYi95IazM7oS4pSQeiodPYV4Ca/e6ALkJfzQ0Ir04uK65KahCEzoMFscYpNFpzkJVFJpTkIQnMiIxdWeEWcJK5zZmjaqNZoyjpvCoFc1UkWsGNFftptQaNy2Pi6WZHxP7Br7m8BFHd3wkfhJZOkAaEFiHFIojJakySlbSIB65ZBwNJqHItZFNnfRk3kCJqJMgUo8Vg2Nxdtc0VjoyeayDYypfQ8tazu0/tcFIH/WUQTViiWJQ2piSitk1ZMquVf7iWSiHaTJb6a41RbPmd1IyuzORkEKH0ybvwsaZbUKNLkwMJzrXFLN1Nopv7mRnNeMpz5DRs54c/rtnN/mlT3WiszfGgh3e3KmcnNgPYfEsaED3SamEZuegAnMoPgfathS9KpuEm9FEEZrR4zDqUyFh6IU4p9GNRvSf7yQnXQrlKJatk6Xw5E1K2YbSi6pUpjal6UpnWjO1ZI2n7exK1k4V05t8Lac9FepPQZpUqRyVqUGtqUn5+VKkRrWmIh0cQaHq0q1ONV30VGhRd5rVXd2TnWWl0lnTmi16srVW/RwrOt/aULf6c64PgahZO7IuGvlKoMqK61/pOlK7OkSv0DSsXDljNsUu9nmNjSdh6+rOySoqNojt6jeld9NeNu6c0RwnRj3rN7P1daF1tOxlHVOt1Jr2tNWy/upNnWQsoHa2oly9bd/GJk/Vnii0SN0lWIvJVOHii7QglSVHkZudYfo2P6FVIwSVm5HnDiW6kpnkUihK2okEM5etoywzRyJISA5wtdj9DilJ+co4ldOEe4zgMgXDwzKtl5SXg9yA5lpE7K3whjDT73Q66pUsUui/U8QWTC5H3ZQQ2CChuWSLyIsr77kreGh58DSr1yYEb7F2BtuKhg9CMUmSycNDpN7qdIJX4CERxSfM3QBWbJPTfGxW1IPx8HCZtONtBrKr6WAmS2wwBO7RYN99SWzWg65Rljc4mNTxiVvzZGoCzVZMRmWu7svl+9YwylVW8AulwpNLuRGJR9wy/v66ItYanVmK/NvykIPC5q/C0jVkNLLykKxEMttZghfsIJQBFWfFRDI9OLQoYEeEzDdrcIJj5iuj0tpeHxo4xZH0s2xmx2NBo/nRdC5Km4fyZizOMNEFmqzwSn1pCmk6pG4eI4CDU8FXv4bVpnaRrcWDa8t4Gs68Xcmo3XNm8CZv1x/CorF/h2whdfrOCgy1+c427HSNkYFqip7Frl0daluX11jE9nXS+m31uTLJGNxPudGr6NZGVtjLyaw9b9JmeecT3vHmbFNntO5B4fvP99Zov4lp0dyCVuCvXZKnBu5eyCZ8YLt75lW19XCIi+jhjK241YJt0Nfi1uAxrSXIEEerQ9ve9eIJz3jFHa7xgAAAIfkECSEAAAAsAAAAAGQA8ACH//8A////NcfiUM7mfdztYtXpa9XqmOPxAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACP4AAQgcCCBAAAEIEypMOKChwYcNGy6cSLGixYsYLxIceDCjw4cQI2YcSbJkxo0CO14cALJlxAEmY8osidIgxpY4Yc7cybNizYo4g0rsSbToz4UhgwZ4WbQpz6MIkwp9qdOpVZobc35sSYDq0KtgMdYEGVFpV6ph02rMSnYryLNeRaqdK2CsVJdw41alG3asgKUscxLIG5evWpQF//7VSriw4b5+pw6ACxjtY8h1CR7UOrlrSLmXIdtt21nv3tBXU7IlPbkyU9SHEXMe7Bh2WtkuOze2TRf3w8G0a/MWzfFtY8vDiacMANy13uS3NTMnYLCg6aEgoRuV/jDldZ3Ztf73XF3dunPQ4cXvJK9Z+GKb6tcPpN6dI/L4qeeDzHoaf34ABbSUlX9zDRRgfZoRGBuA+0GloFUCFXAgghw9CFaEBTWYoIUQApghhRVy2BSGLSE0oIjbFfBhdZmFiOJ4AE4YQEEA/OXii/Ix2N2MJqaEI4zLVcfijT/GxN2MNLaYWJEyHbnciUya5KRqUEY50pFIlkeklWsFqaWWS3J5UnEUfinmlWSCSaOPMaVnIUcr1sSmSW4+yJ6cKpVUp4LkISldmCTtSWCfVAZ5plhY+indoV2mqWhxjFo02qNbRtpjohtFZSlFvqmpKUYFcNkpmJ9WJKGYiK2oaKkThXpmqv44sUWRq6+O+ih8CtFaq62L5mqpbKoqalNHuh6aqpflPZRQscYeGyuNgOUV6bHIzpglYdMSpGSwfu5mmErf5eisgABQ5xVf37lHErWOzmjufTylm65SWnHKbrAEWAfvSLheR69k34Wk0L1e0uecTC8Bp3Bz/zYc0cLAfVQVwSsavG9CeSLUkMKBBaVww/S+a5qG9xpk8MEjcdwxyNOx7PDIFLubG2gWBeeWy0vZvDLOBulFsUD52kdzqzbzfN7Gx+0Msldzbjsff19hrFBZLJeVrsqTUYVzRAMNjFjQQvc3tdKSfSZv1gGz3HVCqYLtndgCUP2yQ2fXHVfDa19KkP7bTTMkN70vmW334DeTTK2KVcb9t1JaH0041Wc/ey/iGzYOeOA9z/t43YanSnl7lgNMN+fPKb4505PLhvnlgQc2uroWnU4VwZ+Hzbrcdce7eeqqk31e5nY7ZTfvNfn+9+NWDc9u7d4x7vrmYCl/uK05AX82XfI6jRLz3DqX9MXQgUgQ884/nC5qGVsk/vh9Wo+2aRyubyDlAOs8dPxqZnpW/Syd+yO1SNqY0h6WNCYRbGOCsd/9XnRAlpxMgQvEUcw4A74iEax8UWsWuzAINyuVLFYoyxYAyRVCRn2wQSXU4LgQlMJdrfBLFYwSYpREwhjKcIMstKEBcQjD1/yKh/5Z0uEOR7gjIVoQiNYy4v+QqK8MivCFn9mU15DYMylOkYjAsyLbBHLFNDlxU3nTHlm0OMUuQi2CuzJj2NCIqp+dR4s/ayIbReVGMi4kjumDYx3tuMWY8bGPJfsjIDcoSL0RUiaC4pMfEaksBl5wJ4kcFKxm9kWgNBJFk6RkB03oNNHxMZOs2aQK2/VGO44qMUq8IaFKScZOve06YByNHOH3Q/Z4D3Z0tCVVjhNLXZaFl7VM1C79F8xq3dKHxeSWV6QlRTxpkjJWdCYl4aJHzRjTfJV0YaEk45lqwomUAszjKIPUPWQmUzUv82bvWHZO0PkuAAaIZyQd6azV4SSeBv6QmwcB6BV65XN1Q4SVXvz5T6ppzJzx4efIlILPhrpvjrZR6EIZ2lADCA6ioZGovyiKz/6FSzsaTVtQOvq8j/ImpCIdKT7hGU+tITSj2nJnwBbnEouytKW4fEymZMq5f7kOp8SMaD3rlpeqDaCiL9XpUIkauqlUtKCiXFDv7NYYnz61oBcR53a81DeSHKdhV+0oaqak1ZVA8F/yDCtMuQqokhDwXGgNq0MMQ9adEDBiNG3JVTFKFADqbpcQU9gBBkvYwh4glU1y1l/nRdB4Epak0YHVX13juLji87HZfIpiFysvsDZ0sDj9j2x6QrilNNaxJIVJWde1WdLaDWSfTf5tVMck2eR1tnAPiS1QZ9uo0frKrpHL600NcADZAqm2CJnQTF4LmLiC9p9L0axfk3vJmDBXuAYhbnFLh5XpyoizacMuPEHLXTR5d54j6Wlz/TlYWppXscyyrUhxO97vsdav8RXeuQbas5E6jrcXzK9+mctBIQYYeyPbKGdMl9RBKmlZqy3K6QocQ2pB+DGbu11Q73is5CoGw4Nbbyg3rMa1hSrC8i0tBa0GN96hOMX7vZvokupi2DyOwl9cXqUMo+IVl2UiOt4xj2+L2/IacnsbGk6IfZy+IHeVN+odMZCnJ2TbRG7FUz7W514M4s5SMMueS1xyZkrf+zn5yVCOcv4UOaxlMSuZwC4BM2LIp54e4+RTxEOzje1cokHO2c1WvvGd4ZPnDNVZ0CWyCe0AHWg+w4dSf06yeDLcZ+1FWs+8+e9Ew0OxLSvI0UduM6ahM1CP5tXSYW4rfpacnTgijst7VnP+DqciWMfay+S6V2a++2k4z5rW1V21ryG9vGALW81+dtaBLBTi9yRbywKedPDSg8doa+du8KP2HjlEZE0R+5Aiuh7Gvj3dF5k0KuRurRXTjVx1LnJTKoljla0Ub3Z18pPyVvW4cRXQbU8EvW/Kt1YBbieBq8/YEpQ3v6Op8D8aHN8EK2SoUyVxVKOk4j/DOB4F2XCHu9HWqnykIAIDAgAh+QQJIQAAACwAAAAAZADwAIf//wD///81x+Ji1elQzuZ93O0AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAI/gABCBxIsKDAAAISKlzIsKHDhxAjSpy40KBFgggpatzIsWPDixYDZPRIsqRJhSALjjzJsiXFlANFupxJ0yFMADJr6qx5c+XOnyUR9gRKlGRGmD6LzhzAtOmAhgSiEviYMqnSk00hSo0aYOtUAUh1WnX5lKHXs2jBVr1K1uzWrmjPqgU5li3FrArj6vUawGDFunYlls2rV6Thw4j9ogQc+OFgAYURS05c8C/jxgqZLkQ7uTNlghVxYp74mIBh055THx46GuJgvqoP651Lt7Xjs7El76V9EfDjq29zwxW5Nyrv3q7twk4dvLjx4yGTExU5wDRX1XydS014U3TS32IF/gQoYJ057rdxu6LsaRW8S6ldCxD3zBmu9tCsF7o/iZs86sn12eccQ92JxtB+DV2GVgH+/SfbVuIRp912BBa4EoIdxeUffdedNqFxSRVoYEIYarRXg9hBZt2HEIk4UokUnQifbhCeN5tELmbGn4wzPrjdhByJKBqMERUnX48+TrXibgpdJmQARGrFo4NJAunRk1E6ZGRwNFpJkpAAZLmZcyjqJuCNJ3U3l5gJaVcmYkumRZOQA1zm1pYdPtjVmV/xVOAAI8boZp4e8vmcTiICGmiRg1I5355eEZXoQSYauSGHEBYFEncCKbroQ3vF92aVfSq16ZoYRYTQhwDKZdef/ipJFCqXHsplZ0uwpsqoc61GGlh3nsYkK6+9ZvrqTcFSumtkcMr5K7KhKcisnlKRNxqw0Q7L1XKkWnsttOsxFmqzW3n7LUyPCavluKQSUIBt0BmUrLJ3pkfuiu/CaxFv836aHqESlgsvp+hGN+a0tUql2cAAEGxRvz6hR2vCxrH5U8PxDjRvxPbeW/HA6wEb68HcUjyVxUBNqithJQd8KMoXJ+rpSi0nrB/I+Kks2sRdlioAzDHTGVOPSLoMIdBB0wlolcVuhXTSYDKIW89e5Ytzzk8C0CDARpd767NP9uVyZ3qR9/WxLoqNE9ddV3vo1Q5311dMmJ4l9dtwp60S/tkLbu3z1XofVPe2fv8NuNxz48T3gs7CHTddgjdd7d2+Oh4yUopL7i7llVv+eEiZw8ng6KOj6fnldA2+beOnox7SZAd52XqFr3c2tOmz21Q77LcbnntEu0umEt4Pna2vQZ4hb/zv0PGOPPNXKr8actAHKb1htVW/0fVqU6/9SzGF3j1Gn37f4t7YJ46TuuZPxP36BrePI0bTq7+y/OfTjT38z+MPPP37sx/7/Kc7/YlEcPEjIFUMSLcEKhBr08vcyB64wMglToDloyD6LuhACsYtghhcXvU2GL7+nUSEpgLgAfl3Pw9+sH4HaaELN3jAELqQdhYM4ARvyBve2Q+F/syj4QpNyEOViK+DMxQiEj0YPAECMYhNDN8Tf9cb500xd1UUnuJ4iDUVriYnXMyY+GoYRtd58TBlxOEZwZjGjEmmjV30YoLCaCE4gumKVMyRHfXYxifBUYxELOO+mtcm2WlvkCH5EPFI8xS8NOZJxTnTRhyZmYWxBZKKpJBDKOkYS0rKRcSqG+cWiRlM2otdo+zcJjXFHuF4bHMmi8smn5Y/I47RlZPxW9skZixPzqQquAwm0TIZlQJw0iSpC6YyNbfLch0zems8k8lEIp9lak6WVkGIcB4nPAHtyVBbs6bqIhlLiUVxbTPiS+kQJk6qtStAIaSMfQJGunKyq51U/utYBL3YO1EVjpjsxKdw3jc00gH0oGwTqBYNOMR5Dmhq9tycdhSqG4Ki01DGMpaKGqXIdl6nhJ+BFO44oiFeEtOVUbke/YBStnUiVJEqHaBO3EQ5jBZmQjE1jFEExRm7ubSnPv3nVsinRTwua0KkS6pSf7oXospzIUY1yUuLwz00Om6qTa0qG1tHzIc0caunK872vvrHz5Evg1w8VYRQGNVLXuQvZc0YXMuqVrC0FYtyiytosvfHOtI1r3/Nzx4F20fA9vWtc7nr7E4l0zT69bCEdSziAhtZOj62sIbFbGXTelnJZtazmy0ixsISEV/KTyBmbWwlf/ZAPurnaYpF/qZrTdtaPdJWgy66LRP/REsoomtpkAXJzIIrr2DF1nKgqWQgLYtaEnmveLVtLlOeK8iBkChex3WcvPgK2jCtZbDe/a5m+yVDznYKKdk93HlJC1ryJha85C3vDQkSX9XOl77srS5+uctcjYlXv/tdYhK3K+DdPqzAuL3IdOU7YAXvsL8KXnB6cTapCYNMaeCV2zMTDEh6Afiz5u1siEPbYBIbWDEEs/CFEZti4ia3xRl+8XtjnDoX8/fD/1UVAS0kyf4mT0BKdcqGoZfDcWqUtacVJu50u9hlyrIhTqmeFbGjSij3tigLZeg15XRloHwGI47KZ3p+1mWaaHOfsSval5Z7GWW4oTnNPBPzkSs5ZLa8GZzV9EwhWTdLIbfZNXVW1f7oVrYwv1KTJPGzkFuC5mbeLTeual2jb7o5swXTzh6ZdMfcZmhcYkY1YFbkoylq5mXe70MupaiqlelhlnEUoquOdf2kRFNWydrTTZqMtsiUSnLe+iVv5ClNl0rsXisSmcGuVEeRytSXQuUsFiTJsjOZVKwWJyAAOwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    const SIDE_W = 200;                 // virtual px: the 100x240 fountain gif drawn at 2x, full battle height

    const css = document.createElement('style');
    css.textContent = `
    #pm-btn{position:fixed;top:8px;right:8px;z-index:2600;width:56px;height:46px;padding:0;border:0;
        background:#000 url(${ICON}) center/48px 39px no-repeat;image-rendering:pixelated;cursor:pointer;
        touch-action:manipulation;display:none;outline:2px solid transparent;outline-offset:0}
    #pm-btn:hover,#pm-btn:focus-visible{outline-color:#ffff00}
    #pm-wrap{position:fixed;z-index:2700;overflow:hidden;pointer-events:none;visibility:hidden;
        transition:visibility 0s linear .32s}
    #pm-wrap.open{pointer-events:auto;visibility:visible;transition:visibility 0s}
    #pm-dim{position:absolute;inset:0;background:rgba(0,0,0,.25);opacity:0;transition:opacity .3s ease}
    #pm-wrap.open #pm-dim{opacity:1}
    #pm-side{position:absolute;right:0;top:0;bottom:0;box-sizing:border-box;display:flex;flex-direction:column;
        background:transparent url(${FOUNTAIN}) 0 0/100% 100% no-repeat;image-rendering:pixelated;
        border-left:2px solid #000;transform:translateX(100%);
        transition:transform .32s cubic-bezier(.2,.8,.2,1);font-family:${FONT_FAMILY};color:#fff;user-select:none}
    #pm-wrap.open #pm-side{transform:none}
    #pm-title{text-align:center;background:#000;border:6px solid transparent;border-image:url("GAME/ASSETS/btn.png") 3 fill repeat;image-rendering:pixelated;box-sizing:border-box;letter-spacing:.2em}
    #pm-list{display:flex;flex-direction:column;overflow-y:auto;flex:1 1 auto;min-height:0;position:relative}
    .pm-item{display:block;width:100%;text-align:left;font-family:inherit;color:#fff;background:#000;
        border:6px solid transparent;border-image:url("GAME/ASSETS/btn.png") 3 fill repeat;image-rendering:pixelated;
        cursor:pointer;touch-action:manipulation;box-sizing:border-box}
    .pm-item.sel{color:#ffff00;filter:sepia(1) saturate(20)}
    #pm-soul{position:absolute;left:0;top:0;pointer-events:none;image-rendering:pixelated;z-index:2;
        transition:transform .14s cubic-bezier(.45,0,.55,1);will-change:transform}
    #pm-body:empty{display:none}
    #pm-body{background:#000;border:6px solid transparent;border-image:url("GAME/ASSETS/btn.png") 3 fill repeat;image-rendering:pixelated;box-sizing:border-box}
    #pm-title{text-shadow:0 0 3px #000}
    #pm-hint{color:#9fe;text-align:center;text-shadow:0 0 3px #000,0 0 3px #000}
    `;
    document.head.appendChild(css);

    const btn = document.createElement('button');
    btn.id = 'pm-btn'; btn.type = 'button'; btn.title = 'Pause [ESC]'; btn.setAttribute('aria-label', 'Pause');
    const wrap = document.createElement('div'); wrap.id = 'pm-wrap';
    wrap.innerHTML = '<div id="pm-dim"></div><div id="pm-side"><div id="pm-title">PAUSE</div>' +
        '<div id="pm-list"></div><div id="pm-body"></div><div id="pm-hint">&#8593;&#8595; MOVE &nbsp; Z SELECT &nbsp; X BACK</div></div>';
    document.body.append(btn, wrap);
    const side = wrap.querySelector('#pm-side'), list = wrap.querySelector('#pm-list'),
        title = wrap.querySelector('#pm-title'), hint = wrap.querySelector('#pm-hint');

    let paused = false, sel = 0, shown = [], audioT = 0;
    const items = [];
    const txt = v => (typeof v === 'function' ? v() : v);
    // selected-item soul pointer: the red soul sprite, sliding between items with an ease-in-out tween
    const soul = document.createElement('img');
    soul.id = 'pm-soul'; soul.alt = ''; soul.src = SOUL_SPRITE_BASE + 'red.png';

    function layout() {
        const u = scale;
        Object.assign(wrap.style, { left: `${offsetX}px`, top: `${offsetY}px`,
            width: `${V_WIDTH * u}px`, height: `${V_HEIGHT * u}px` });
        const px = n => `${Math.max(1, Math.round(n * u))}px`, fs = n => `${Math.max(11, Math.round(n * u))}px`;
        side.style.width = `${SIDE_W * u}px`;
        side.style.padding = px(14);
        side.style.gap = px(8);
        title.style.fontSize = fs(16); title.style.padding = `${px(6)} 0`;
        hint.style.fontSize = fs(9);
        list.style.gap = px(6);
        const ss = Math.max(10, Math.round(14 * u));
        soul.style.width = `${ss}px`; soul.style.height = `${ss}px`;
        list.querySelectorAll('.pm-item').forEach(b => { b.style.fontSize = fs(14); b.style.padding = `${px(7)} ${px(9)} ${px(7)} ${px(28)}`; });
    }

    function placeSoul(animate) {
        const b = list.querySelectorAll('.pm-item')[sel];
        if (!b) { soul.style.display = 'none'; return; }
        soul.style.display = 'block';
        const u = scale;
        const ss = Math.max(10, Math.round(14 * u));
        const x = Math.max(2, Math.round(7 * u));
        const y = b.offsetTop + Math.round((b.offsetHeight - ss) / 2);
        // keep the chosen row visible when the list scrolls (small screens)
        if (b.offsetTop < list.scrollTop + 4) list.scrollTop = Math.max(0, b.offsetTop - 4);
        else if (b.offsetTop + b.offsetHeight > list.scrollTop + list.clientHeight - 4)
            list.scrollTop = b.offsetTop + b.offsetHeight - list.clientHeight + 4;
        if (!animate) soul.style.transition = 'none';
        soul.style.transform = `translate(${x}px, ${y}px)`;
        if (!animate) { void soul.offsetWidth; soul.style.transition = ''; }
    }

    function render() {
        shown = items.filter(i => !i.when || i.when()).sort((a, b) => (a.order || 0) - (b.order || 0));
        sel = Math.min(sel, Math.max(0, shown.length - 1));
        list.textContent = '';
        shown.forEach((it, idx) => {
            const b = document.createElement('button');
            b.type = 'button'; b.className = 'pm-item' + (idx === sel ? ' sel' : '');
            b.textContent = txt(it.label);
            b.onmouseenter = () => { sel = idx; mark(); };
            b.onclick = () => activate(idx);
            list.appendChild(b);
        });
        list.appendChild(soul);
        layout();
        placeSoul(false);
    }
    function mark() {
        list.querySelectorAll('.pm-item').forEach((b, i) => b.classList.toggle('sel', i === sel));
        placeSoul(true);
    }

    function activate(idx) {
        const it = shown[idx];
        if (!it) return;
        if (!it.keepOpen) close();
        try { it.onClick && it.onClick(); } catch (err) { console.error('[pause menu]', err); }
        if (it.keepOpen && paused) render();
    }

    function sfxSafe(n) { try { playSfx(n); } catch (_) { /* audio not ready */ } }

    function open() {
        if (paused || window.__makerMode || window.__appMode !== 'play') return;
        paused = true; sel = 0;
        for (const k in keys) keys[k] = false;
        render();
        wrap.classList.add('open');
        sfxSafe('menu_select');
        clearTimeout(audioT);
        audioT = setTimeout(() => { try { if (paused && audioCtx) audioCtx.suspend(); } catch (_) {} }, 150);
    }
    function close() {
        if (!paused) return;
        paused = false;
        clearTimeout(audioT);
        try { if (audioCtx) audioCtx.resume(); } catch (_) {}
        wrap.classList.remove('open');
        sfxSafe('menu_back');
    }
    const api = {
        open, close, toggle: () => (paused ? close() : open()), isOpen: () => paused,
        body: wrap.querySelector('#pm-body'),
        addItem(o) {
            const i = items.findIndex(x => x.id === o.id);
            if (i >= 0) items[i] = o; else items.push(o);
            if (paused) render();
            return api;
        },
        removeItem(id) {
            const i = items.findIndex(x => x.id === id);
            if (i >= 0) items.splice(i, 1);
            if (paused) render();
            return api;
        },
        refresh: () => paused && render()
    };
    window.__pauseMenu = api;

    // ---- built-in entries (these replace the old corner buttons) ----
    api.addItem({ id: 'resume', label: 'RESUME', order: 0, onClick() {} })
       .addItem({ id: 'settings', label: 'SETTINGS', order: 5, onClick() { if (window.DFM && window.DFM.openSettings) window.DFM.openSettings(); } })
       .addItem({ id: 'edit', label: 'EDIT MODE [TAB]', order: 10, onClick() { window.__dfmMaker && window.__dfmMaker.setMakerMode(true); } })
       .addItem({ id: 'levels', label: 'LEVEL MENU', order: 20, when: () => !!window.DFM, onClick() { window.DFM.openMenu(); } })
       .addItem({ id: 'loadzip', label: 'LOAD ZIP', order: 30, when: () => !!window.__modLoaderActions, onClick() { window.__modLoaderActions.loadZip(); } })
       .addItem({ id: 'loadmod', label: 'LOAD MOD', order: 31, when: () => !!window.__modLoaderActions, onClick() { window.__modLoaderActions.loadMod(); } })
       .addItem({ id: 'readme', label: 'README', order: 40, onClick() { window.open(README_URL, '_blank', 'noopener'); } })
       .addItem({ id: 'editor', label: 'EDITOR', order: 41, onClick() { window.open(EDITOR_URL, '_blank', 'noopener'); } });

    // ---- freeze the battle while paused ----
    const _update = update;
    update = function () { if (paused) return; return _update.apply(this, arguments); };

    // ---- input ----
    btn.onclick = () => api.open();
    wrap.querySelector('#pm-dim').onclick = close;
    [btn, wrap].forEach(el => el.addEventListener('pointerdown', e => e.stopPropagation()));
    window.addEventListener('keydown', e => {
        if (!paused) return;
        const k = e.key.toLowerCase();
        const tag = document.activeElement && document.activeElement.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
        if (k === 'tab') return;                           // lets the maker hotkey through (it closes the pause)
        e.preventDefault(); e.stopImmediatePropagation();
        if (e.repeat && !['arrowup', 'arrowdown'].includes(k)) return;
        if (k === 'arrowup') { sel = (sel - 1 + shown.length) % shown.length; mark(); sfxSafe('menu_move'); }
        else if (k === 'arrowdown') { sel = (sel + 1) % shown.length; mark(); sfxSafe('menu_move'); }
        else if (k === 'z' || k === 'enter' || k === ' ') activate(sel);
        else if (k === 'x' || k === 'escape' || k === 'backspace') close();
    }, true);
    window.addEventListener('resize', () => paused && layout());

    // the button only shows while playing a battle (not in the editor or the level menu)
    setInterval(() => {
        const play = window.__appMode === 'play' && !window.__makerMode;
        btn.style.display = play ? 'block' : 'none';
        if (!play && paused) close();
        if (paused) layout();
    }, 100);
})();
