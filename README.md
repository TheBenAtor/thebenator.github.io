# Battle Engine — Mod & Fight Creation Guide

frick, this is old. i need to make an e-manual...

A canvas-based, turn-based battle engine in the style of Deltarune. A fight is built from **one text file** (`encounter.ini`) plus **image/GIF assets** and optional **audio files**. You don't need to touch `GAME/script.js` to make a fight.

The player controls **Kris, Susie and Ralsei**. Enemies attack by playing a **GIF (or image) inside the battle box**. Any pixel of the right color in the current frame hurts the player's soul, so you can draw bullet patterns in any animation program. **The battle box automatically resizes to match each attack's GIF**, so the size you draw is the size you fight in. For bigger ideas, [advanced attacks](#advanced-attacks-full-screen) can cover the whole screen.

---

## Table of contents

1. [Quick start](#1-quick-start)
2. [Project and mod layout](#2-project-and-mod-layout)
3. [How a battle plays out](#3-how-a-battle-plays-out)
4. [INI syntax rules](#4-ini-syntax-rules)
5. [Section reference](#5-section-reference)
   - [`[ARENA]`](#arena)
   - [`[BATTLE]`](#battle) (text and background)
   - [`[AUDIO]`](#audio)
   - [`[PARTY_*]`](#party_name)
   - [`[ENEMY]` / `[BOSS]`](#enemy--boss)
   - [`[ENEMY_ANIM:name]`](#enemy_animname)
   - [`[ACT:Name]`](#actname)
   - [`[PHASE_n]`](#phase_n)
   - [`[ATTACKS]` and `[PHASE_n_ATTACKS]`](#attacks-and-phase_n_attacks)
   - [`[ATTACK:name]` / `[GIF:name]`](#attackname--gifname)
6. [Making attack GIFs](#6-making-attack-gifs) (including [advanced attacks](#advanced-attacks-full-screen))
7. [Audio](#7-audio)
8. [Backgrounds](#8-backgrounds)
9. [Making enemy sprites](#9-making-enemy-sprites)
10. [Phases and dialogue](#10-phases-and-dialogue)
11. [Combat rules cheat-sheet](#11-combat-rules-cheat-sheet)
12. [Full example encounter](#12-full-example-encounter)
13. [Testing and debugging](#13-testing-and-debugging)
14. [Troubleshooting](#14-troubleshooting)
15. [Limits and what's hard-coded](#15-limits-and-whats-hard-coded)

---

## 1. Quick start

### Repository layout

```
root/
├─ index.html
├─ README.md
├─ MOD.zip                  <- optional: a zipped mod, used when MOD/encounter.ini is missing
├─ editor/
│  └─ index.html            <- the web fight editor (thebenator.github.io/editor)
├─ GAME/                    <- the engine (you don't edit this to make a fight)
│  ├─ script.js
│  └─ ASSETS/               <- base game assets
│     ├─ kris-sheet.jpg
│     ├─ rals-sheet.png
│     ├─ susie-sheet.png
│     ├─ background.gif     <- default battle background
│     ├─ music.ogg          <- optional base battle music (.wav / .ogg / .mp3)
│     ├─ menu_move.wav      <- optional base sound effects (see Audio)
│     ├─ ...
│     └─ fonts/             <- optional font files (e.g. Determination.ttf)
└─ MOD/                     <- the fight (the only folder you change)
   ├─ encounter.ini
   ├─ ENEMY/                <- enemy sprites
   ├─ ATTACKS/              <- attack GIFs and _stripN.png files
   ├─ BG/                   <- optional battle backgrounds
   └─ AUDIO/                <- music and sound effects for this fight
```

- **`GAME/`** is the engine and its base assets. It contains the party sprite sheets, fonts, the default background and the default sounds and music. A mod can't replace the files on disk, but it can override the background, the music and any sound from its own INI.
- **`MOD/`** is your fight. To make a new fight you only ever edit or replace this folder.

### Host page

`index.html` sits in the root and needs a canvas with the id `gameCanvas`, loading `GAME/script.js` at the end of the body:

```html
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Battle</title>
  <style>
    /* Optional font: put the file in GAME/ASSETS/fonts/ and uncomment.
    @font-face {
      font-family: "Determination";
      src: url("GAME/ASSETS/fonts/Determination.ttf") format("truetype");
    }
    */
    html, body { margin: 0; height: 100%; background: #000; overflow: hidden; }
    canvas { display: block; }
  </style>
</head>
<body>
  <canvas id="gameCanvas"></canvas>
  <script src="GAME/script.js"></script>
</body>
</html>
```

All engine paths are relative to `index.html`, so keep it in the root.

The party sprite sheets (`kris-sheet.jpg`, `rals-sheet.png`, `susie-sheet.png`) go in `GAME/ASSETS/`. Party sprites are **not** loaded from the mod folder. If a sheet is missing, that member is drawn as a colored rectangle and the game still works.

The engine uses the font `Determination` and falls back to `monospace`. For the real look, add the font file under `GAME/ASSETS/fonts/` and enable the `@font-face` block above.

### Ways to load a fight

| Method | How |
|---|---|
| **Auto-load** | Put `encounter.ini` (or `encounter.txt`) in the `MOD` folder and serve the site. It is loaded at startup. This is how you publish a fight. |
| **Auto-load a ZIP** | If there is no `MOD/encounter.ini`, the engine looks for a **`MOD.zip`** next to `index.html` and loads the fight from it. |
| **LOAD MOD button** | Click the small `LOAD MOD` button (top-right) and pick a mod folder (the folder that **contains** `encounter.ini`, such as `MOD`). |
| **LOAD ZIP button** | Click `LOAD ZIP` (top-right) and pick a zipped mod. |
| **Drag and drop** | Drag a mod folder, or a `.zip`, onto the game window. |

The top-right corner has four small buttons: **README** (opens this guide on GitHub in a new tab), **EDITOR** (opens the [fight editor](#fight-editor) in a new tab), **LOAD ZIP** and **LOAD MOD**. **If a mod is auto-loaded (from `MOD/` or from `MOD.zip`), all four buttons are hidden**, so a published fight shows only the game. Drag-and-drop still works either way, which is handy for testing a different mod over a published one.

**Browsers block `fetch` and pixel reads on `file://` pages.** Opening `index.html` by double-clicking won't auto-load `MOD/`, and attack-GIF collision will fail (the canvas becomes tainted). Either use LOAD MOD / LOAD ZIP or drag-and-drop (these always work), or run a local server from the project root:

```bash
python3 -m http.server 8000
# then open http://localhost:8000
```

### ZIP mods

A zipped mod works exactly like a mod folder: case-insensitive paths, file-name fallback, and the same `ENEMY/`, `ATTACKS/`, `BG/` and `AUDIO/` folders.

- **Where the mod root is:** the engine finds the folder that holds `encounter.ini` (or `encounter.txt`) inside the ZIP and treats it as the mod root. So it doesn't matter whether you zip the `MOD` folder itself or just its contents.
- **Compression:** both "stored" (no compression) and normal deflate ZIPs are supported. Deflate needs a modern browser (it uses the built-in `DecompressionStream`). If a browser can't unpack it, you get an alert telling you to update or re-save the ZIP with no compression.
- **Not supported:** ZIP64 archives and other compression methods. Junk files (`__MACOSX/`, `.DS_Store`, `Thumbs.db`) are ignored.
- A bad or empty ZIP shows an alert: *"Could not read ZIP: …"*.

### Fight editor

Don't want to write the INI by hand? Use the web editor at **[thebenator.github.io/editor](https://thebenator.github.io/editor)**, or click **EDITOR** in the game's top-right corner. It is one self-contained page (`editor/index.html`) with a form for most sections in this guide (enemies, animations, ACTs, phases, attack sequences and attack settings) and a live `encounter.ini` preview.

- **Open folder (edit)** (Chrome / Edge): pick your `MOD` folder (or the project root) and allow access. The editor loads `encounter.ini`, previews your sprites and attack images, and **Save to folder** (or `Ctrl`/`Cmd`+`S`) writes `encounter.ini` straight back. The first save of a session keeps the old file as `encounter.ini.bak`, because the editor rewrites the whole file and drops hand-written comments. There is an optional auto-save, and **Reopen last folder** brings back the previous one.
- **Load mod folder / Import INI / Download** work in any browser if you'd rather not grant write access. You can also drop an `.ini` / `.txt` file on the page.
- **Assets tab:** import enemy sprites (into `ENEMY/`) and attack files (into `ATTACKS/`), see previews and file sizes, and spot files that nothing uses. With a folder open, imports are also written straight into it.
- **Download ZIP:** bundles `encounter.ini` plus the images in `ENEMY/`, `ATTACKS/` and `BG/` as `MOD.zip`, ready to unzip into your project root or to drop on the game. **It only includes images, so add your `AUDIO/` files to the ZIP yourself.**
- **Checks as you type:** it flags invalid phase triggers, empty attack turns, missing asset files, attack images outside the 48–580 × 48–245 box limits, sprite frames past the end of a sheet, dialogue over about 70 characters and the other pitfalls listed in [Troubleshooting](#14-troubleshooting).
- Drag an enemy on the preview screen to set its `x` / `y`, and play each named animation before you test in the game.
- **Example**, **New**, **Copy INI** and a **Reference** tab (hit colors, trigger formats, gotchas) are there too.

The editor does not draw attack GIFs. Make those in your animation program (see [Making attack GIFs](#6-making-attack-gifs)) and the editor will preview them and check their size.

> **What the editor doesn't know yet:** it has no fields for `[AUDIO]`, a phase's `music`, `background`, `bg` and `bgFps` keys, a `background` line in `[BATTLE]`, or an attack's `sound`, `warn`, `mode` and `soul` keys. It only writes the sections and keys it knows, so **saving or downloading from the editor drops those lines**. Add them by hand after your last editor save, or keep a copy of them. The editor also warns that a 640×480 [advanced attack](#advanced-attacks-full-screen) GIF is outside the box limits; for those attacks you can ignore that warning.

If there is no `MOD/encounter.ini` (and no `MOD.zip`) and you load nothing, the engine runs a built-in demo with two enemies (Rudinn and Hathy) and simple aimed bullets.

The shipped `MOD/encounter.ini` is a minimal starter fight (one Test Dummy, no extra assets). Replace it with your own.

---

## 2. Project and mod layout

A mod is the `MOD` folder (or a ZIP of it), laid out like this:

```
MOD/
├─ encounter.ini          <- required (or encounter.txt)
├─ ENEMY/
│  └─ warden_sheet.png    <- enemy sprite (sheet or GIF)
├─ ATTACKS/
│  ├─ rain.gif            <- attack animations
│  ├─ sweep.gif
│  ├─ storm.gif
│  └─ spiral_strip8.png   <- strip PNG attack
├─ BG/
│  └─ glitch_bg.gif       <- battle background
└─ AUDIO/
   ├─ boss_theme.ogg      <- music
   └─ crash.wav           <- sound effects
```

Enemy sprites go in `ENEMY/`, everything that plays inside the battle box (GIFs, `_stripN.png`, still images) goes in `ATTACKS/`, backgrounds go in `BG/`, and music and sound effects go in `AUDIO/`.

### How the engine finds your config

- **Auto-load:** the engine fetches `MOD/encounter.ini`, then `MOD/encounter.txt`, then falls back to `MOD.zip`.
- **LOAD MOD / LOAD ZIP / drag-and-drop:** it uses `encounter.ini` or `encounter.txt` if present. Otherwise it uses the first `.ini` / `.txt` file it finds.
- If a folder you load has no such file, you get an alert: *"No encounter.ini or encounter.txt found…"*

### How asset paths are resolved

Paths in the INI are relative to the **`MOD` folder**:

```ini
sprite     = ENEMY/warden_sheet.png
file       = ATTACKS/storm.gif
music      = AUDIO/boss_theme.ogg
background = BG/glitch_bg.gif
```

You can also **leave out the folder name**. A bare file name is looked up in `ENEMY/` for enemy sprites, in `ATTACKS/` for attacks, in `BG/` for backgrounds and in `AUDIO/` for music and sounds:

```ini
# same as ENEMY/warden_sheet.png
sprite = warden_sheet.png

# same as ATTACKS/rain.gif
1 = rain.gif

# same as BG/glitch_bg.gif
background = glitch_bg.gif

# same as AUDIO/boss_theme.ogg
music = boss_theme.ogg
```

Sub-folders work too (`ATTACKS/phase2/storm.gif`). A full web address (`https://…`) is also accepted and used as is.

Other rules:

- **Folder pick / drag-and-drop / ZIP:** matching is **case-insensitive** and slash-insensitive. If the full path isn't found, the engine tries the **file name alone**, so `ATTACKS/rain.gif`, `rain.gif` and `RAIN.GIF` all work if there's only one `rain.gif` in the mod.
- Give files **unique names**, because the first file with a given name wins the fallback.
- **Auto-load over HTTP is case-sensitive on most hosts, including GitHub Pages.** Use the exact folder names `ENEMY`, `ATTACKS`, `BG` and `AUDIO` (upper case) and match your file names exactly.

---

## 3. How a battle plays out

Each round has two halves.

**1. Player turn.** Each conscious party member picks a command in order (Kris, Susie, Ralsei). `X` / `Shift` cancels the previous member's command. Once everyone has chosen, commands run in this order:

1. DEFEND
2. ACT (including Susie's S-Action and Ralsei's R-Action)
3. MAGIC, SPARE, ITEM
4. FIGHT (the timing-bar minigame)

**2. Enemy turn.**

1. **Phase check.** The engine checks whether a [phase](#phase_n) should trigger.
2. **Attack pick.** It picks the attack for this turn from `[ATTACKS]` (or the active phase's attacks).
3. **Dialogue.** Any phase dialogue, then any attack dialogue, appears in a speech bubble while the battle box resizes.
4. **Dodge.** The attack GIF plays inside the box (or across the screen, for an advanced attack) for `duration` frames while the player dodges.

Then the next round begins with a flavor line picked from the current flavor pool.

Music loops for the whole fight, and sound effects play on menu moves, commands, hits, phase changes and so on (see [Audio](#7-audio)).

**Winning:** every enemy is spared or reduced to 0 HP. **Losing:** all three party members are down.
Press `Z` / `Enter` on the victory or game-over screen to restart.

**Controls**

| Key | Action |
|---|---|
| `Z` / `Enter` | Confirm, advance dialogue, hit the FIGHT bar |
| `X` / `Shift` | Cancel; skip dialogue typing; **slow the soul to half speed** during attacks |
| Arrows / `WASD` | Move the menu cursor / move the soul |
| `M` | Mute or unmute all sound (the choice is remembered in the browser) |

**Touch controls.** On touch devices the game shows on-screen controls automatically:

- A **floating joystick**: touch and drag anywhere in the left 55% of the screen. It gives 8-way movement (with a small dead zone) and works as the arrow keys, for both menus and the soul.
- **Z**, **X** and **C** buttons at the bottom-right. `Z` confirms and `X` cancels / slows the soul, exactly like the keyboard keys. `C` is shown but currently does nothing.
- There is no on-screen mute button, so mute is keyboard-only (`M`).

---

## 4. INI syntax rules

```ini
# Comment (a line that starts with # or ;)
; Also a comment

[SECTION_NAME]
key = value
```

- `[Section]` names are **case-insensitive**.
- Keys are mostly **case-sensitive**. Write them exactly as in this guide (`frameW`, `boss_anim`, `maxHp`, `bgFps`). The exceptions are `loop`, `acts`, keys starting with `flavor`, and everything in `[AUDIO]`, which are case-insensitive.
- Values are trimmed. **Don't use quotes.** They would be shown literally.
- Only the first `=` splits a line, so values may contain `=`.
- Comments must be on their own line. There are **no inline comments**. `hp = 100 # boss` makes the value the string `100 # boss`.
- Values become `true`/`false`, a number, or a string automatically.
  - Don't make text that is *only* digits (for example `dialogue = 404`). It becomes a number and can break the text box. Add any non-digit character.
- Colors need the `#`: `color = #ff00ff`.
- Unknown sections and keys are silently ignored, so check the console if something has no effect.
- Sections can appear in any order, **except** that `[ENEMY_ANIM:…]` must come **after** the `[ENEMY]` it belongs to.
- Lines before the first section header are read as if they were in `[BATTLE]`.

---

## 5. Section reference

### `[ARENA]`

The *fallback* size of the battle box (the green-bordered square where the soul moves). This section is optional.

| Key | Default | Meaning |
|---|---|---|
| `w` | `180` | Width in pixels |
| `h` | `150` | Height in pixels |

You normally never need this. During an attack the box **automatically takes the size of that attack's GIF** (see [Making attack GIFs](#6-making-attack-gifs)). `[ARENA]` is used when an attack has no image (the built-in fallback bullets, or an image that failed to load), and as the box size for [advanced attacks](#advanced-attacks-full-screen), whose GIF is the whole screen.

The box is always centered horizontally on the 640×480 screen and vertically around y = 190.

> **Tip:** keep your GIF height at **180 or less**. Taller boxes overlap the party panel at the bottom. The box is clamped to 48–580 wide and 48–245 tall, and GIFs outside that range are scaled to fit.

---

### `[BATTLE]`

General fight settings. The headers `[BACKGROUND]` and `[BG]` are accepted as aliases, and any line before the first header also lands here.

| Key | Default | Meaning |
|---|---|---|
| `victoryText` | `* YOU WON! Got 0 EXP and … D$. (Z to restart)` | Shown on victory |
| `gameOverText` | `* THE WORLD WAS COVERED IN DARKNESS. (Z to retry)` | Shown on game over |
| `background` | base game background | Battle background image or GIF (see [Backgrounds](#8-backgrounds)). `bg` works as a short name |
| `bgFps` | the file's own timing | Force the background's playback speed. `backgroundFps` works as a long name |

Include `(Z to restart)` in custom text so players know how to continue.

```ini
[BATTLE]
victoryText = * The Warden powers down. (Z to restart)
background = BG/glitch_bg.gif
bgFps = 10
```

---

### `[AUDIO]`

Optional. Sets the fight's music and overrides sound effects. `[SOUND]` is accepted as an alias. Keys are case-insensitive. Files are looked up in `MOD/AUDIO/` (see [asset paths](#how-asset-paths-are-resolved)).

| Key | Default | Meaning |
|---|---|---|
| `music` | base game music | Battle music file, which loops. `none` (also `off` or `false`) means silence |
| `musicVolume` | `0.45` | Music volume, `0` to `1` |
| `sfxVolume` | `0.7` | Sound effect volume, `0` to `1` |
| *sound name* | base game sound | A file that replaces that sound effect, or `none` to silence it. All names are in the [sound effect list](#sound-effect-names) |

```ini
[AUDIO]
music = boss_theme.ogg
musicVolume = 0.5
sfxVolume = 0.8
hurt = ouch.wav
graze = none
victory = fanfare.ogg
rude_buster_swing = swing.wav
rude_buster_hit = boom.wav
```

Notes:

- Supported formats are whatever the browser can decode, normally `.ogg`, `.mp3` and `.wav`.
- If a file is missing or fails to decode, the engine logs `Could not load audio: <path>` in the console and falls back to the base game sound (or the base game music).
- Don't use quotes around file names.
- Full details, including every sound name, are in [Audio](#7-audio).

---

### `[PARTY_<name>]`

Override a party member's stats. Valid names are `PARTY_KRIS`, `PARTY_SUSIE` and `PARTY_RALSEI`.

| Key | Kris | Susie | Ralsei | Meaning |
|---|---|---|---|---|
| `maxHp` | 90 | 110 | 70 | Maximum HP |
| `hp` | = maxHp | = maxHp | = maxHp | Starting HP |
| `power` | 35 | 50 | 25 | Attack stat (FIGHT and Rude Buster damage) |
| `def` | 0 | 0 | 0 | Subtracted from incoming damage (minimum 1) |
| `magic` | 0 | 10 | 20 | Scales Rude Buster (Susie) and Heal Prayer (Ralsei) |
| `color` | `#00ffff` | `#ff00ff` | `#00ff21` | UI color, hex with `#` |
| `name` | KRIS | SUSIE | RALSEI | Display name |

```ini
[PARTY_SUSIE]
maxHp = 130
power = 60
magic = 14
```

---

### `[ENEMY]` / `[BOSS]`

Both names are identical. **Repeat the section** to add several enemies. Each defines one enemy.

| Key | Default | Meaning |
|---|---|---|
| `name` | `Enemy` | Name shown above the sprite and in menus |
| `hp` | `100` | Max HP |
| `def` | `0` | Subtracted from damage dealt to it |
| `x`, `y` | `470`, `80` | **Top-left** of the sprite in the 640×480 screen |
| `scale` | `2` | Sprite scale multiplier |
| `sprite` | none | Path to a `.gif`, a sprite sheet, or a single image, relative to `MOD/` (a bare file name is looked up in `ENEMY/`) |
| `frameW`, `frameH` | whole image | Frame size for sprite sheets (see [Enemy sprites](#9-making-enemy-sprites)) |
| `fps` | `8` | Speed of the default idle loop for sheets |
| `canTire` | `true` | `false` makes this enemy **unable to become TIRED**: low HP no longer tires it and ACTs with `tired = true` have no tiring effect. Ralsei's Pacify then can't spare it, so it must be spared with mercy or beaten |
| `acts` | `Check, Flatter` | Comma-separated list shown in Kris's ACT menu |
| `flavor` | `* An enemy draws near!` | Battle text lines. **Repeatable.** Any key starting with `flavor` works (`flavor1`, `flavor2`, …) |

The **first** `flavor` line is shown at the very start of the fight (use it as your intro). Afterwards a random line from the pool appears at the start of each player turn. Your own `flavor` lines replace the default one.

If you give no `sprite`, the enemy is drawn as a plain colored square (green normally, blue when tired, yellow when merciable).

Enemy name colors: **white** normal, **blue** tired, **yellow** mercy is 100%.

---

### `[ENEMY_ANIM:name]`

Defines a named animation for the **most recently declared** enemy. Put it right after that enemy's section.

| Key | Default | Meaning |
|---|---|---|
| `frames` | `0` | Which frames to play (see below) |
| `ticks` | `8` | Game ticks per frame. The game runs at 60 ticks/sec, so `ticks = 6` is 10 fps |
| `loop` | `true` | `false` plays once, then returns to `idle` |

`frames` accepts:

- a single number: `frames = 3`
- a list: `frames = 0,1,2,1`
- a range: `frames = 4-7`
- a mix: `frames = 0-3,5`

Frame numbers are **0-based**. Sprite sheets count left-to-right, then top-to-bottom. Out-of-range numbers are dropped.

Rules:

- **`idle` is special.** It plays by default. If you don't define it, the engine loops every frame.
- Any other name (`angry`, `attack`, `hurt` …) only plays when a phase or attack asks for it with `boss_anim`.
- A looping animation keeps looping until something replaces it. At the **end of every enemy turn** all enemies are reset to `idle`, so a looping `boss_anim` lasts for one turn at most.
- Use `loop = false` for one-shot animations like a swing or a flinch.

```ini
[ENEMY_ANIM:idle]
frames = 0-3
ticks = 10

[ENEMY_ANIM:angry]
frames = 4-7
ticks = 6
loop = false
```

---

### `[ACT:Name]`

Defines what an ACT does. The name is matched **case-insensitively** against the enemy's `acts` list. Only listed acts appear in the menu.

| Key | Default | Meaning |
|---|---|---|
| `mercy` | `50` | Mercy % added to the target. Use `0` for none. **Don't use negatives** |
| `tired` | `false` | `true` makes the enemy TIRED (blue name, which enables Pacify). Ignored by enemies with `canTire = false` |
| `text` | empty | Text shown while the action plays |

Details:

- An ACT with **no** `[ACT:]` section gives **+50 mercy**, except `Check`, which gives nothing.
- ACT definitions are **global**. Two enemies with an act named `Calm` share one definition.
- The text stays on screen about as long as the character's ACT animation (roughly one second), so keep it short. About 100 characters (two lines) is safe.
- Susie's **S-Action** and Ralsei's **R-Action** are built in and always give +25 mercy to an enemy.

```ini
[ACT:Check]
mercy = 0
text = * WARDEN - ATK 12 DEF 2. Hates loud noises.

[ACT:Calm]
mercy = 30
text = * You hum quietly. The flicker steadies.

[ACT:Taunt]
mercy = 0
tired = true
text = * You mock the Warden. It slumps, exhausted.
```

---

### `[PHASE_n]`

Boss phases. `n` is a whole number. Phase 1 is the starting phase. Higher phases fire from a trigger. Full details are in [Phases and dialogue](#10-phases-and-dialogue).

| Key | Meaning |
|---|---|
| `trigger` | When the phase starts (see below). Omit for phase 1 |
| `dialogue` | A line the boss says when the phase starts |
| `boss_anim` | Enemy animation to play when the phase starts |
| `music` | Music file for this phase (a file in `AUDIO/`, or `none`). It starts when the phase fires and replaces the current track. On phase 1 it replaces the `[AUDIO]` `music` at the start of the fight |
| `background` | Background image or GIF to switch to when the phase starts (`bg` also works) |
| `bgFps` | Playback speed for that background (`backgroundFps` also works) |
| `flavor` | Repeatable. **Replaces** the enemy's flavor pool while this phase is active |

Trigger formats (case-insensitive):

| Trigger | Fires when |
|---|---|
| `hp_below:50%` | The enemy's HP is at or below 50% of max |
| `hp_below:120` | The enemy's HP is at or below 120 |
| `mercy_above:60` | The enemy's mercy is at or above 60% |
| `turn:4` | Four enemy turns have started |

Each phase fires once.

> **Phase 1 is special.** It is already active when the fight starts, so it never "fires". Its `flavor` pool and `[PHASE_1_ATTACKS]` work, and its `music` plays from the start, but its `dialogue`, `boss_anim`, `background` and the `phase` sound do not play. Use `[BATTLE]` `background` for the starting background.

---

### `[ATTACKS]` and `[PHASE_n_ATTACKS]`

Define which attack plays on which enemy turn. `[ATTACKS]` is the global sequence, and `[PHASE_n_ATTACKS]` belongs to a phase and overrides the global one while that phase is active.

```ini
[PHASE_1_ATTACKS]
1 = rain.gif
2 = rain.gif, sweep.gif
3 = sweep.gif
loop = 2
```

- Each numbered key is a **turn number**. The value is a **comma-separated pool** and one entry is chosen at random. Curly braces are optional (`2 = {rain.gif, sweep.gif}`).
- Turn numbers count from the start of the current phase. The counter **resets to 1 every time a phase triggers**.
- `loop` says what happens after the last defined turn:
  - `loop = last` (default) repeats the final turn forever.
  - `loop = N` cycles turns N through the last one. With turns 1–3 and `loop = 2`, the order is 1, 2, 3, 2, 3, 2, 3…
- **Gaps:** a turn with no entry gets the built-in fallback aimed bullets. Define every turn from 1 to your last.
- A phase with no attacks section uses the global `[ATTACKS]`. If neither exists, the engine uses the built-in fallback bullets.
- Names are file paths or aliases (see below). Names can't contain commas.

---

### `[ATTACK:name]` / `[GIF:name]`

Optional settings for one attack. Both headers are identical. `name` is exactly what you write in the attack lists (matching is case-insensitive).

| Key | Default | Meaning |
|---|---|---|
| `file` | the name itself | Actual file path, relative to `MOD/` (a bare file name is looked up in `ATTACKS/`). Lets you use short aliases |
| `damage` | `18` | Damage per hit to the targeted party member |
| `duration` | `480` | Length in **frames at 60 fps** (480 = 8 seconds) |
| `fps` | the GIF's own timing | Force a playback speed |
| `boxW`, `boxH` | the GIF's own size | **Optional override.** Normally leave these out, because the box matches the GIF automatically |
| `mode` | normal | `advanced` makes the attack a full-screen 640×480 GIF (see [Advanced attacks](#advanced-attacks-full-screen)) |
| `soul` | `box` | With `mode = advanced`, `screen` lets the soul roam the whole screen with no box |
| `boss_anim` | none | Enemy animation when the attack begins |
| `dialogue` | none | A line the boss says before the attack begins |
| `sound` | none | A sound file (in `AUDIO/`) played once when the attack begins, on top of the built-in `attack_start` sound |
| `warn` | `true` | Plays the `warning` sound when pure red pixels appear in the GIF (see [Warning sound](#warning-sound-red-pixels)). `false` turns it off for this attack |

An attack **without** an `[ATTACK:]` section still works with the defaults.

```ini
[ATTACK:storm]
file = ATTACKS/storm.gif
damage = 20
duration = 600
boss_anim = angry
dialogue = HOLD STILL!
sound = crash.wav
```

With that, `3 = storm` in an attack list plays `ATTACKS/storm.gif`.

---

## 6. Making attack GIFs

This is the core of making a fight. The engine **draws the current GIF frame over the battle box and uses its pixels as the hitboxes.**

### Size

**The battle box automatically matches your GIF.** If `storm.gif` is `240×150`, the box becomes `240×150` for that attack, and it smoothly resizes while the boss talks before the attack starts. Different attacks can therefore have different box shapes with no extra settings. Just draw each GIF at the size you want the arena to be.

1 GIF pixel = 1 screen pixel, so what you draw is exactly what hits. Good sizes:

| Box | Size |
|---|---|
| Classic square | `150×150` |
| Wide | `260×130` |
| Tall and narrow | `100×170` |

Limits: the box is clamped to **48–580 wide** and **48–245 tall** (keep height at 180 or less so it doesn't cover the party panel). A GIF outside those limits is scaled (nearest-neighbor) to fit, which makes its hitboxes slightly off, so stay inside them.

If you want to force a different box than the GIF, `[ATTACK:…]` still accepts optional `boxW` / `boxH`, but the GIF is then stretched to that size, so most mods should leave them out.

### Hit colors

The soul's hitbox is a circle of radius 6 around the heart's center. The engine checks every pixel of the **current frame** under it.

| Color | Rule of thumb | Detection |
|---|---|---|
| **White** | Always hurts | R, G, B all above 230 |
| **Cyan** | Hurts only if the player **is moving** ("stay still") | R < 80, G > 200, B > 220 |
| **Orange** | Hurts only if the player **is NOT moving** ("keep moving") | R > 220, 100 < G < 190, B < 80 |
| **Pure red** `#FF0000` | Never hurts, but plays the [warning sound](#warning-sound-red-pixels) when it appears | R = 255, G = 0, B = 0 |
| *Anything else* | Decoration only, never hurts | |

Recommended exact colors: `#FFFFFF`, `#00FFFF`, `#FF9900`.

Pixels with alpha below 50% are ignored, so transparent GIFs work.

### Rules for clean results

- **No anti-aliasing and no dithering.** Soft edges create in-between colors that don't count as hurtful, so the bullet looks solid but doesn't hit. Use hard-edged pixel art and turn off dithering on export.
- **Keep the center clear on frame 1.** The soul starts at the middle of the box with no invulnerability, so a bullet there hurts instantly.
- **Leave dodging room.** The heart is about 14 px wide, so leave gaps of at least 20 px. Holding `X`/`Shift` halves the soul speed, which also helps in tight patterns.
- **Frames play in order and loop** until `duration` runs out. Each frame is evaluated by itself, with no interpolation, so animate bullets by moving them between frames.
- **Graze:** a hurt-color pixel within 22 px of the soul (but not touching it) gives bonus TP, about 7.5 TP per second.
- **Invulnerability:** after a hit the soul is protected for 90 frames (1.5 s) and flashes.

### Other accepted formats

| Format | Notes |
|---|---|
| `.gif` | Full support: transparency, local color tables, interlacing, frame delays, disposal modes 2 and 3 |
| `name_stripN.png` | A horizontal strip of `N` equal-width frames, e.g. `spiral_strip8.png`. Default timing is 80 ms per frame. Use `fps` to change it |
| any other `.png`/`.jpg` | Treated as a single still frame |

GIF frame delays shorter than 20 ms are raised to 20 ms, and a delay of 0 is treated as 60 ms. Use `fps` in `[ATTACK:…]` if you need exact timing.

**Performance:** each GIF frame is stored uncompressed. Keep GIFs at box size (not larger) and under roughly 100–150 frames.

### Advanced attacks (full screen)

A normal attack lives inside the battle box. An **advanced attack** is a GIF the size of the whole screen, so bullets can fly in from anywhere, across the party panel and the boss. Turn it on with `mode = advanced`:

```ini
[ATTACK:sweep_all]
file = ATTACKS/sweep_all.gif
mode = advanced
damage = 22
duration = 600
```

Rules:

- The file must be a **`.gif` that is exactly 640×480**. One pixel of the GIF is one pixel of the screen.
- The GIF is drawn over the whole screen (on top of the party panel and dialogue area), and **hit detection uses the whole frame**, not just the part inside the box. The [hit colors](#hit-colors) and the red warning pixels work the same as in normal attacks.
- By default the soul is still kept inside the battle box. The box keeps the `[ARENA]` size (180×150 unless you set `[ARENA]` or `boxW` / `boxH`), because the GIF's size no longer decides it. So bullets outside the box are decoration until they fly into it.
- Add **`soul = screen`** and the box disappears: the soul starts in the middle of the screen and can move **anywhere** on the 640×480 screen. Make sure your pattern leaves room to dodge everywhere.
- If the file is missing, isn't a `.gif`, or isn't 640×480, the attack doesn't run. The engine shows a yellow `ADVANCED ATTACK ERROR: …` message, logs the same problem to the console, and plays the built-in aimed bullets instead.
- Strip PNGs and still images can't be used for advanced attacks.

---

## 7. Audio

The engine has looping music, sound effects and a mute toggle. Every sound is optional: a sound with no file is simply silent, and the game works fine with no audio at all.

### Where sounds come from

Each sound is picked in this order:

1. The file you set in the mod's [`[AUDIO]`](#audio) section (or the `music` / `sound` keys), loaded from `MOD/AUDIO/`.
2. The base game file `GAME/ASSETS/<name>.wav`, then `.ogg`, then `.mp3`.
3. Otherwise the sound is silent.

Base music is `GAME/ASSETS/music.wav` / `.ogg` / `.mp3`. It plays when a mod gives no `music`, or when the mod's track can't be loaded.

### Music

- Set the fight's track with `music` in `[AUDIO]`.
- Change it mid-fight with `music` in a [`[PHASE_n]`](#phase_n) section. A phase track starts when that phase fires and replaces the current one. A phase without `music` keeps whatever is playing.
- Music loops until the fight ends. It stops on victory and on game over, and restarting the fight restarts it.
- Use `music = none` for silence.

### Sound effect names

These are the names you can use as keys in `[AUDIO]` and as base files in `GAME/ASSETS/` (for example `GAME/ASSETS/hurt.wav`).

| Name | Plays when |
|---|---|
| `menu_move` | The menu cursor moves |
| `menu_select` | A menu choice is confirmed, or a dialogue line is advanced |
| `menu_back` | The player backs out of a menu |
| `menu_denied` | A choice can't be used (not enough TP, no items), or Pacify is used on an enemy that isn't tired |
| `text` | A speech bubble line is being typed |
| `attack` | A GOOD hit on the FIGHT bar |
| `attack_critical` | A PERFECT hit on the FIGHT bar |
| `attack_miss` | A MISS on the FIGHT bar |
| `enemy_hit` | An enemy takes damage from a FIGHT hit |
| `magic` | S-Action or R-Action is used |
| `rude_buster_swing` | Susie swings to cast Rude Buster. Falls back to `magic` if it has no file |
| `rude_buster_hit` | The Rude Buster wave lands on the enemy. Falls back to `enemy_hit` if it has no file |
| `heal` | Heal Prayer is cast |
| `item` | An item is used |
| `act` | An ACT is used, or SPARE adds mercy without ending the fight |
| `spare` | An enemy is spared (SPARE at 100% mercy, or Pacify on a tired enemy) |
| `defend` | DEFEND is run |
| `attack_start` | An enemy attack begins |
| `warning` | Red pixels appear in an attack GIF (see below) |
| `graze` | The soul starts grazing a bullet |
| `hurt` | A party member takes damage |
| `down` | A party member drops to 0 HP |
| `phase` | A new [phase](#phase_n) starts |
| `victory` | The fight is won |
| `gameover` | All party members are down |

`rude_buster_swing` and `rude_buster_hit` are the only sounds with a fallback. If neither your `[AUDIO]` section nor `GAME/ASSETS/` has a file for one, the engine plays the older sound named in the table (`magic` or `enemy_hit`), so fights made before these existed sound the same as before. Setting one to `none` silences it with no fallback.

Sounds only play once the browser has unlocked audio, so nothing is heard until the first key press, click or tap. Audio also pauses while the browser tab is hidden.

### Attack sounds

An attack can play one extra sound when it starts, set with `sound = file` in its [`[ATTACK:name]`](#attackname--gifname) section. It plays alongside the `attack_start` sound.

```ini
[ATTACK:storm]
file = ATTACKS/storm.gif
sound = crash.wav
```

### Warning sound (red pixels)

If a GIF frame contains pure red (`#FF0000`) pixels (alpha 50% or more), the engine plays the `warning` sound the moment red **appears**. Red kept on screen across several frames sounds once, and it sounds again after the red goes away and comes back. It also works on the very first frame. Red is not a hit color, so it never hurts, which makes it a good telegraph for an incoming bullet.

Use exact `#FF0000`, with no anti-aliasing. Set `warn = false` in `[ATTACK:name]` to turn this off for an attack that uses red as decoration.

### Mute

Press `M` at any time to mute or unmute. A short `SOUND ON (M)` / `SOUND OFF (M)` notice appears at the top of the screen. The choice is saved in the browser (`localStorage`), so it persists between visits. There is no touch button for it.

### Tips

- Use short `.ogg` or `.wav` files for effects and `.ogg` or `.mp3` for music. Large `.wav` files slow the first load.
- Trim silence from the start of effects so they feel instant.
- Music restarts from the very beginning of the file when it loops, so trim leading and trailing silence off your track for a clean loop.
- Mod audio is preloaded when the fight starts, so there is no delay mid-battle.

---

## 8. Backgrounds

The battle is drawn over a full-screen background.

- **Default:** `GAME/ASSETS/background.gif`.
- **Mod background:** set `background` (or `bg`) in `[BATTLE]`. The file is looked up in `MOD/BG/` (a bare name works) and can be a **GIF**, a **`_stripN.png`** animated strip (80 ms per frame by default) or a **single image**.
- **Speed:** `bgFps` (or `backgroundFps`) forces the playback speed. Without it, the file's own timing is used.
- **Switching mid-fight:** a [`[PHASE_n]`](#phase_n) section accepts `background` / `bg` and `bgFps` / `backgroundFps`. The new background appears when that phase fires (not for phase 1).
- **Size:** the image is stretched to the 640×480 screen, so draw it at 640×480 for crisp results.
- **Fallback:** if the mod's background can't be loaded, the default one is shown. If that is missing too, the background is plain black.
- Backgrounds draw **behind** everything. They never hurt the soul.

```ini
[BATTLE]
background = BG/glitch_bg.gif

[PHASE_2]
trigger = hp_below:50%
background = BG/glitch_bg_red.gif
bgFps = 15
```

---

## 9. Making enemy sprites

Three options:

**A. GIF.** `sprite = ENEMY/boss.gif`. All frames are used, with the GIF's own timing for the default idle loop.

**B. Sprite sheet.** Set `frameW` and `frameH`. The image is cut into a grid and numbered left-to-right, top-to-bottom, starting at 0.

```
sheet 256×160, frameW = 64, frameH = 80
┌────┬────┬────┬────┐
│ 0  │ 1  │ 2  │ 3  │
├────┼────┼────┼────┤
│ 4  │ 5  │ 6  │ 7  │
└────┴────┴────┴────┘
```

**C. Single image.** Give no `frameW`/`frameH`, and the whole image is one frame.

Then use [`[ENEMY_ANIM:…]`](#enemy_animname) to build `idle`, `angry` and so on out of those frame numbers.

Placement:

- `x`, `y` is the sprite's **top-left**. The drawn size is `frame size × scale`.
- Keep `x + width × scale` within 640 and `y + height × scale` within about 280 so the sprite stays visible above the party panel.
- Use a transparent background. The engine does not remove background colors from enemy sprites.
- Susie's Rude Buster flies toward the **center** of the sprite.

---

## 10. Phases and dialogue

### When phases are checked

Triggers are evaluated once at the **start of each enemy turn** (after the player's commands finish), against the **first enemy still in the fight**. At most one phase fires per turn. If two would match, the first (lowest number) fires now and the next one can fire on a later turn.

When a phase fires:

1. The turn counter for attack lists resets to 1.
2. The `phase` sound effect plays, and the phase's `music` (if any) starts.
3. The phase's `boss_anim` plays.
4. The phase's `background` (if any) replaces the battle background.
5. The phase's `dialogue` is shown.
6. The phase's `flavor` pool replaces the enemy's.
7. The phase's `[PHASE_n_ATTACKS]` replaces the global attack list.

### Dialogue

Speech appears in a white bubble to the left of the enemy. Phase dialogue comes first, then any dialogue from the chosen attack, shown one line after another. While it's on screen, the battle box smoothly resizes to the coming attack's size.

- `Z` / `Enter`: finish typing the line; press again for the next one.
- `X` / `Shift`: skip the typing animation.
- The bubble is about 175×86 px. Keep each line to **roughly 70 characters or fewer** (about four lines of ~19 characters). Longer text can overflow the bubble.
- The bubble sits at `x = max(180, enemy.x − 193)` and `y = max(20, enemy.y)`. Its tail points right near the top of the bubble, so a mouth or head near the top of the sprite looks best.
- One line per `dialogue` key. For longer speeches, spread lines across several attacks or phases.
- While a line types out, the `text` sound effect plays.

### Design tips

- Use **`hp_below`** for dramatic mid-fight changes, and **`mercy_above`** to reward peaceful play with a calmer phase.
- Set a final low-HP phase (for example `hp_below:25%`) with a faster, harder pattern, a strong line of dialogue, a new background and a more intense `music` track.
- Remember that **reducing an enemy to 0 HP ends the fight just like sparing it**. The two endings share one victory text.

---

## 11. Combat rules cheat-sheet

### Commands

| Command | Who | Effect |
|---|---|---|
| FIGHT | All | Timing-bar minigame; damage depends on accuracy |
| ACT | **Kris only** | Runs one of the enemy's `acts` |
| MAGIC | Susie, Ralsei | Spell menu (below) |
| ITEM | All | Heal a party member |
| SPARE | All | +10 mercy; if mercy is already 100%, the enemy is spared |
| DEFEND | All | +16 TP, and damage taken is reduced to 60% this turn |

### Spells

| Spell | Who | TP | Effect |
|---|---|---|---|
| Rude Buster | Susie | 50 | Damage = `power × (2.5 + max(0, magic−10)×0.05) − enemy def` |
| S-Action | Susie | 0 | +25 mercy |
| Pacify | Ralsei | 16 | Spares an enemy **only if it is TIRED** |
| Heal Prayer | Ralsei | 32 | Heals one party member for `20 + magic` HP |
| R-Action | Ralsei | 0 | +25 mercy |

### FIGHT bar

| Hit distance from the red line | Result | Damage | TP gained |
|---|---|---|---|
| ≤ 4 px | PERFECT | `power × 1.5 − def` | +6 |
| ≤ 75 px | GOOD | `power × (1 − distance/100) − def` | +2 to +4 |
| further, or the bar passes | MISS | none (unless enemy `def` is negative) | 0 |

Damage is rounded down with a minimum of 1.

### Other rules

- **TP** starts at 16 and caps at 100.
- **TIRED:** an enemy below 50% HP becomes tired, or when an ACT with `tired = true` is used. An enemy with `canTire = false` never becomes tired.
- **Mercy** caps at 100%. At 100% the name turns yellow, and SPARE ends that enemy's part in the fight.
- **Downed allies:** a member at 0 HP is DOWN. They recover a little HP each round and stand back up when positive. Healing also revives. If all three are down, it's game over.
- **Damage to the party:** `attack damage − member def` (minimum 1); DEFEND reduces it to 60%. Each enemy picks a random conscious target at the start of its attack, shown by a `TARGET` marker above that member.
- **Items:** Dark Candy ×3 (+40 HP) and Revive Mint ×1 (+90 HP).

---

## 12. Full example encounter

A two-phase boss with three ACTs, GIF attacks, an advanced attack, dialogue, music and backgrounds. Save it as `MOD/encounter.ini`, with the sprite in `MOD/ENEMY/`, the attacks in `MOD/ATTACKS/`, the backgrounds in `MOD/BG/` and the audio in `MOD/AUDIO/`.

```ini
# ===== The Glitch Warden — example encounter =====

[ARENA]
w = 180
h = 150

[BATTLE]
victoryText = * The Warden powers down. Got 0 EXP and 200 D$. (Z to restart)
gameOverText = * YOUR SIGNAL WAS LOST. (Z to retry)
background = BG/glitch_bg.gif

[AUDIO]
music = boss_theme.ogg
musicVolume = 0.5
hurt = ouch.wav

[PARTY_KRIS]
maxHp = 100

[PARTY_SUSIE]
power = 55
magic = 14

# ---------- Enemy ----------
[ENEMY]
name = Glitch Warden
hp = 400
def = 2
x = 440
y = 40
scale = 2
sprite = ENEMY/warden_sheet.png
frameW = 64
frameH = 80
acts = Check, Calm, Taunt
flavor = * The Warden's outline flickers into view.
flavor = * Static crawls across the floor.
flavor = * The Warden hums a broken tune.

[ENEMY_ANIM:idle]
frames = 0-3
ticks = 10

[ENEMY_ANIM:angry]
frames = 4-7
ticks = 6
loop = false

# ---------- ACTs ----------
[ACT:Check]
mercy = 0
text = * WARDEN - ATK 12 DEF 2. Hates loud noises.

[ACT:Calm]
mercy = 30
text = * You hum quietly. The flicker steadies.

[ACT:Taunt]
mercy = 0
tired = true
text = * You mock the Warden. It slumps, exhausted.

# ---------- Phase 1 ----------
[PHASE_1]
flavor = * The Warden's outline flickers.
flavor = * Static hisses from the walls.

[PHASE_1_ATTACKS]
1 = rain
2 = rain, sweep
3 = sweep
loop = 2

# ---------- Phase 2 (below half HP) ----------
[PHASE_2]
trigger = hp_below:50%
dialogue = Y-YOU... CAN'T... DELETE ME!
boss_anim = angry
music = boss_theme_hard.ogg
background = BG/glitch_bg_red.gif
flavor = * The Warden's outline tears apart.
flavor = * The air buzzes with static.

[PHASE_2_ATTACKS]
1 = storm
2 = storm, spiral
3 = blackout
loop = 1

# ---------- Attack settings ----------
[ATTACK:rain]
file = ATTACKS/rain.gif
damage = 14
duration = 420

[ATTACK:sweep]
file = ATTACKS/sweep.gif
damage = 16
duration = 480

[ATTACK:storm]
file = ATTACKS/storm.gif
damage = 20
duration = 600
boss_anim = angry
dialogue = HOLD STILL!
sound = crash.wav

[ATTACK:spiral]
file = ATTACKS/spiral_strip8.png
damage = 18
duration = 540
fps = 12

[ATTACK:blackout]
file = ATTACKS/blackout.gif
mode = advanced
soul = screen
damage = 24
duration = 600
```

In this example `rain.gif` is 180×150, `sweep.gif` is 220×140 and `storm.gif` is 240×150, so the box changes shape for each one without any `boxW` / `boxH` lines. `blackout.gif` is 640×480 because it is an advanced attack.

What happens in this fight:

- **Turns 1–3:** `rain`, `rain` or `sweep`, `sweep`. After turn 3 it cycles turns 2 and 3.
- `boss_theme.ogg` loops from the start over `glitch_bg.gif`, and the party's hurt sound is replaced by `ouch.wav`.
- When the Warden drops to 50% HP, the `phase` sound plays, the music switches to `boss_theme_hard.ogg`, the background switches to `glitch_bg_red.gif`, it says its line, plays `angry`, and the counter resets. It then plays phase 2's attacks in order, looping from turn 1.
- The `storm` attack also plays `crash.wav` when it begins, and `blackout` takes over the whole screen with no battle box.
- Sparing path: `Calm` raises mercy by 30%, `Taunt` makes the Warden tired so Ralsei's Pacify works, and a SPARE at 100% mercy ends the fight.

---

## 13. Testing and debugging

- **Open the browser console** (F12). Missing or failed assets log `Could not load mod asset: <path>`, failed audio logs `Could not load audio: <path>`, and a broken advanced attack logs `Advanced attack "<name>": …`.
- **Inspect the parsed config.** Type `loadedModConfig` in the console to see exactly how your INI was read: enemies, phases, attacks, audio and so on. If a value is missing, the key name is probably misspelled or in the wrong section.
- **Reload a mod:** refresh the page (for auto-load), or use LOAD MOD / LOAD ZIP / drag the folder or ZIP in again. Each load restarts the battle and clears the asset cache.
- **Restart a fight:** win or lose and press `Z`.
- **Test one thing at a time:**
  - Put the attack you're building at `1 = myattack` so it plays on the very first enemy turn.
  - Use a low `hp` (like 40) on the enemy to reach later phases quickly.
  - Use a `turn:2` trigger on a phase to test it quickly, including its `music` and `background`.
- **Test the hitbox.** Add a small white square in the middle of the GIF on one frame and confirm it hurts. Then check that your cyan and orange colors behave as expected.
- **Test audio.** Press a key first so the browser unlocks sound, make sure it isn't muted (`M`), and watch the console for `Could not load audio` messages.
- **Test on a phone.** Open the hosted page on a touch device to try the joystick and Z / X buttons.

---

## 14. Troubleshooting

| Symptom | Likely cause and fix |
|---|---|
| Alert "No encounter.ini… found" | The folder you selected has no `encounter.ini` / `encounter.txt`. Select the folder that **contains** the INI (usually `MOD`) |
| Alert "Could not read ZIP: …" | The file isn't a valid ZIP, is empty, is ZIP64, or uses an unsupported compression. Re-zip it normally (or with "store"/no compression) |
| ZIP says it can't unpack compressed files | The browser is too old for deflate ZIPs. Update it, or re-save the ZIP with no compression |
| Enemy is a green square | `sprite` path is wrong, or the file failed to load. Check the console |
| Works with LOAD MOD but not when hosted | Auto-load is case-sensitive. Use the exact folder names `ENEMY` / `ATTACKS` / `BG` / `AUDIO` and exact file-name case, and serve the site over HTTP |
| Party members are colored rectangles | The sprite sheets aren't in `GAME/ASSETS/`, or the page isn't served over HTTP. Check the console |
| Auto-load does nothing | `MOD/encounter.ini` (or `MOD.zip`) is missing, misnamed, or the page was opened from `file://` |
| Enemy is cut off or off-screen | `x` too large or `scale` too big. Keep `x + width×scale ≤ 640` |
| Attack GIF shows but never hurts | Colors aren't exactly white / cyan / orange, or edges are anti-aliased. Check the [hit color table](#hit-colors) |
| Attack hurts when it looks safe | The GIF is outside the 48–580 × 48–245 limits and was scaled, or you set a `boxW`/`boxH` override that stretches it. Resize the GIF into range and remove the override |
| Box is the wrong size | The box follows the GIF's pixel size. Check the GIF's real dimensions. If the attack image failed to load, the box falls back to `[ARENA]` |
| Built-in white bullets appear instead of my attack | The turn has no entry, the name doesn't match, or the file didn't load. Check the console |
| Yellow `ADVANCED ATTACK ERROR` on screen | The advanced attack's file is missing, isn't a `.gif`, or isn't exactly 640×480. Fix the file; the built-in bullets play until you do |
| Advanced attack hurts outside the box | That's expected: its hitboxes cover the whole screen. With `soul = screen` the soul can go there too |
| Advanced attack uses the wrong box size | The box uses `[ARENA]` (or `boxW`/`boxH`), not the GIF's size |
| Same attack every turn | You only defined turn 1 and `loop = last` repeats it. Add more turns or set `loop = N` |
| Phase never triggers | Wrong trigger syntax (use `hp_below:50%`, no spaces around the colon), or it's already fired. Test with `turn:2` |
| Phase 1 dialogue, `boss_anim` or `background` never plays | Phase 1 is already active at the start, so it never fires. Use `[BATTLE]` `background`, or move the dialogue to an attack or a later phase |
| Phase 2 attacks appear on turn 1 | Make sure phase 2 has a `trigger`. Phase 1 should have none |
| ACT text barely visible | It is only shown during the action animation. Keep it short |
| Dialogue is cut off | The line is too long for the bubble. Aim for 70 characters or fewer |
| Text turns into a number / crashes | A value made only of digits was parsed as a number. Add a letter or punctuation |
| Colors look wrong | Missing `#` in `color = ...` |
| `bgfps` or `bgFPS` does nothing | Keys are case-sensitive outside `[AUDIO]`. Write `bgFps` exactly |
| Background doesn't change | The path is wrong or the file failed to load (the default background shows instead). Check the console and the `BG/` folder name |
| Everything stops working from `file://` | Use LOAD MOD / LOAD ZIP / drag-and-drop, or run `python3 -m http.server` |
| Mod files not found when dropped | Make sure file names are unique; the engine matches by name if the path doesn't match |
| No sound at all | Browsers keep audio locked until the first key press, click or tap. Press a key, and check the sound isn't muted (`M`). With no files in `AUDIO/` or `GAME/ASSETS/`, the game is silent by design |
| Console shows `Could not load audio: <path>` | The file is missing, misnamed, or in a format the browser can't decode. The base game sound plays instead. Check the path in `[AUDIO]` |
| A sound effect is silent | `[AUDIO]` has `name = none` for it, or there is no base file at `GAME/ASSETS/<name>.wav` / `.ogg` / `.mp3` |
| Wrong music after a phase | A phase `music` replaces the track when it fires, and later phases without `music` keep the current one. Set `music` on each phase, or `music = none` to cut it |
| Warning sound plays on decoration | The GIF has pure `#FF0000` pixels. Use a slightly different red (like `#E00000`) or set `warn = false` |
| Warning sound never plays | The red isn't exactly `#FF0000`, is anti-aliased, or the attack has `warn = false` |
| Audio, background or advanced-attack lines vanished from `encounter.ini` | You saved from the editor, which doesn't know those keys. Add them back by hand (see [Fight editor](#fight-editor)) |
| Editor's ZIP has no audio | The editor only bundles images. Add your `AUDIO/` folder to the ZIP yourself |
| No touch controls on my phone | They only appear on devices that report touch support. The `C` button is shown but does nothing |

---

## 15. Limits and what's hard-coded

These live in `GAME/script.js`, not in the INI:

- **Party:** exactly Kris, Susie and Ralsei. Their sprite sheets live in `GAME/ASSETS/`, and their animations are built into `GAME/script.js`, so a mod can't replace them.
- **Spells and TP costs** (Rude Buster, Pacify, Heal Prayer, S-/R-Action) and **items** (Dark Candy ×3, +40 HP; Revive Mint ×1, +90 HP) are fixed. To change them, edit the `SPELLS` table and the `items` array in `initBattle()` in `GAME/script.js`.
- **ACTs are global**, not per enemy.
- **Multi-enemy fights:** every enemy shares the same attack sequence. Phase triggers read the first enemy still in the fight. Single-boss fights work best.
- **Win condition:** killing and sparing are treated the same.
- **Spoken text:** one line per `dialogue` key, and no inline formatting or colors.
- **Battle box size:** taken from each attack's GIF and clamped to 48–580 × 48–245. Its position is fixed (centered horizontally, around y = 190).
- **Advanced attacks:** the GIF must be a 640×480 `.gif`. Strips and still images aren't supported in that mode.
- **Resolution:** the game is fixed at 640×480 and scales to fit the window with letterboxing. All coordinates (`x`, `y`, arena sizes) are in that 640×480 space.
- **Backgrounds:** one background at a time, stretched to 640×480, with no transitions between them.
- **Sound names:** the list of sound effects is fixed in `GAME/script.js` (`SOUND_NAMES`). A mod can replace or silence any of them but can't add new named events. For one-off sounds, use an attack's `sound` key.
- **Music:** one looping track at a time. A phase `music` switches tracks with no crossfade.
- **Volume:** two settings only (`musicVolume`, `sfxVolume`), set per mod. The player can only mute or unmute with `M`.
- **Base audio files** live in `GAME/ASSETS/` and are looked up as `.wav`, then `.ogg`, then `.mp3`.
- **Touch controls:** fixed layout (joystick plus Z / X / C). They can't be configured from the INI.
- **ZIP loading:** no ZIP64, and only stored or deflate compression.
