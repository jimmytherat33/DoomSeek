# DoomSeek

**Can an AI escape Hell?**

DoomSeek is an alpha release that runs Doom in the browser. It converts any Doom-format WAD on the fly, entirely in the browser — no server-side conversion, no build step.

---

## Screenshots

![DoomSeek gameplay](screenshot1.png)

![DoomSeek minimap panel](screenshot2.png)

---

## Demo Footage

[Watch the gameplay footage](footage.mp4)

[Watch the DoomSeek ad](DoomSeekAD.mp4)

---

## Play

1. **Launch the GUI.** Run `DOOM_Server.bat` (Windows) or `python devserver.py --root doom-js/website` from a terminal, then open the browser page it opens.
2. **Add a WAD.** Place your `.wad` file next to the GUI (the `doom-js/website` folder works too), then use *Add a WAD file › Local file* to load it. No game data ships with DoomSeek — you bring your own WAD.
3. **Start.** Select the WAD, then *New game* → episode → skill, and play.

### Where to place the .wad file

Put your `.wad` file anywhere you can point the browser's file picker at. The simplest spot is the folder next to `DOOM_Server.bat` (the project root) or inside `doom-js/website`. Load it with *Add a WAD file › Local file*.

## Best with Doom 1, Episode 1

DoomSeek plays best with the first episode of Doom 1. The opening levels were built for the original engine and run especially smoothly here.

## Alpha

This is an alpha release. Some features are rough or incomplete.

## How to Use

### Minimap Panel

The minimap is a plan of the level, always on screen: whole level geometry, the player with its look vector, living monsters, items, drops and other players. Click it to set a navigation target; the player will pathfind there on its own (doors, platforms, traps included). Drag the panel to move it, its edges to resize it, and use the zoom buttons / reset zoom to change the scale.

### Checkboxes

- **kill** — prioritise killing enemies while navigating.
- **god** — the player takes no damage while navigating.
- **exit** — after killing, go to the exit and press the lever.
- **weps+BFG** — give all weapons and infinite ammo (BFG preselected).
- **smooth pathing** — compute paths in the background so pathing never hitches the game.

## Notes

- Doom and its game data remain the property of their rights holders. Use WADs you own or a free WAD such as Freedoom.
- Made by Evan Zim.
