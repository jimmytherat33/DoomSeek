# DoomSeek

![DoomSeek thumbnail](thumbnail.png)

**Can an AI escape Hell?**

Doom runs in your browser. No install, no server, no build step — just load your `.wad` and play.

[![GitHub release](https://img.shields.io/github/v/release/jimmytherat33/DoomSeek?include_prereleases&label=release)](https://github.com/jimmytherat33/DoomSeek/releases/tag/v1.0-alpha)
[![Alpha](https://img.shields.io/badge/status-alpha-red)](https://github.com/jimmytherat33/DoomSeek/releases/tag/v1.0-alpha)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

---

## Download

**[Download DoomSeek.zip (v1.0 Alpha)](https://github.com/jimmytherat33/DoomSeek/releases/download/v1.0-alpha/DoomSeek.zip)**

The zip (~40 MB) contains everything you need to run DoomSeek — just unzip it and launch.

> **No `.wad` file is included.** Bring your own WAD (Doom, Doom II, Freedoom, etc.). Doom and its game data remain the property of their rights holders.

---

## Install from the Zip

1. **Download** `DoomSeek.zip` from the link above.
2. **Unzip** it anywhere on your computer.
3. **Open the unzipped folder.**
4. **Launch the GUI:**
   - **Windows:** double-click `DOOM_Server.bat`
   - **Any platform:** open a terminal in the folder and run:
     ```bash
     python devserver.py --root doom-js/website
     ```
5. The GUI opens. Click **Open in browser** (it may open automatically) to load `http://127.0.0.1:8080/`.

---

## Screenshots

![DoomSeek gameplay](screenshot1.png)

![DoomSeek minimap panel](screenshot2.png)

---

## Demo Footage

[**Watch the gameplay footage**](footage.mp4)

[**Watch the DoomSeek ad**](DoomSeekAD.mp4)

---

## How to Play

### 1. Add a WAD

No game data ships with DoomSeek — you bring your own WAD. Click **Add a WAD file › Local file** and pick your `.wad`.

### Where to place the .wad file

Put your `.wad` file anywhere your browser's file picker can reach it. The simplest spots:

- The folder next to `DOOM_Server.bat` (the project root)
- Inside `doom-js/website`

### 2. Start a Game

Select the WAD, then **New game → episode → skill**, and play.

---

## Best with Doom 1, Episode 1

DoomSeek plays best with the first episode of Doom 1. The opening levels were built for the original engine and run especially smoothly here.

---

## How to Use

### Minimap Panel

The minimap is a plan of the level, always on screen: whole level geometry, the player with its look vector, living monsters, items, drops and other players.

- **Click** the minimap to set a navigation target — the player will pathfind there on its own (doors, platforms, traps included).
- **Drag** the panel to move it.
- Drag its **edges** to resize it.
- Use the **zoom buttons** or **reset zoom** to change the scale.

### Checkboxes (on the minimap panel)

| Checkbox | What it does |
|----------|--------------|
| **kill** | Prioritise killing enemies while navigating. |
| **god** | The player takes no damage while navigating. |
| **exit** | After killing, go to the exit and press the lever. |
| **weps+BFG** | Give all weapons and infinite ammo (BFG preselected). |
| **smooth pathing** | Compute paths in the background so pathing never hitches the game. |

### Controls

| Key / Button | Action |
|--------------|--------|
| WASD / left stick | Move / strafe |
| Mouse / right stick | Look around |
| Left click / right trigger | Fire |
| E / button 3 | Interact (open doors, triggers, switches) |
| F / G | Previous / next weapon |
| Tab | Show / hide the automap |
| ESC | Pause menu |

---

## Alpha

This is an alpha release. Some features are rough or incomplete.

---

## Notes

- Doom and its game data remain the property of their rights holders. Use WADs you own or a free WAD such as Freedoom.
- Made by **Evan Zim**.

---

## Tested Successfully

DoomSeek has been tested successfully with the **first episode of Doom 1**. The opening levels load cleanly, run smoothly, and play through from start to finish — doors, platforms, traps, monster pathfinding, and enemy AI all respond as expected.

