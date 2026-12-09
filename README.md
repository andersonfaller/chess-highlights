# chess-highlights

A minimalist move heatmap for chess. Stockfish scores **every legal move** of a position
right in the browser, and the board lights up the origin and destination squares of each
move: the better the move, the brighter its squares. The worst legal move stays visible,
only faint.

![Move heatmap of a Ruy Lopez position](docs/screenshot.png)

## Use it

It is a static page with no build step. Serve the folder over HTTP (web workers and
WASM do not run from `file://`):

```sh
python3 -m http.server 8000
# open http://localhost:8000
```

Works as-is on GitHub Pages or any static host. No special headers are needed.

- **Move pieces** by dragging or clicking. Only legal moves are accepted; pawns promote via a small picker.
- **Paste a FEN** into the field (or anywhere on the page). Partial FENs (board only, or without counters) are accepted.
- **Hover or select a piece** to see only its moves, with their scores. Hover an empty square to see the moves that land there.
- `←` / `→` undo and redo, `F` flips the board. The position is kept in the URL hash, so links are shareable.

Sliders, top to bottom:

| Icon | Setting |
| --- | --- |
| layers | Search depth (6–24) |
| drop | Heat hue |
| flame | Heat strength (max opacity) |
| half circle | Contrast: how quickly the heat fades as moves get worse |
| checker | Board tone: from flat stone to high contrast |

Settings are remembered in `localStorage`.

## How it works

- `js/engine.js` runs a small pool of Stockfish workers (up to 4, one per spare CPU core).
  The legal moves are split between them with `go depth N searchmoves …`, each worker using
  `MultiPV` equal to its share, so every move gets its own score at the same depth.
  The progress bar models each extra ply as costing a measured multiple of the previous one.
- `js/main.js` turns scores into intensities. Each score is converted to an expected result
  (win probability). Intensity falls off exponentially with the loss against the best move,
  then is rescaled so the best move is at full strength and the worst sits at a visible floor.
- `js/board.js` is a dependency-free board: pieces, drag and click moves, promotion,
  and the heat layer. Each square takes the strongest move that starts or ends on it.

## Third-party code

| Component | Version | License |
| --- | --- | --- |
| [Stockfish.js](https://github.com/nmrugg/stockfish.js) (`vendor/stockfish`), lite single-threaded WASM build of [Stockfish](https://github.com/official-stockfish/Stockfish) | 19.0.1 | GPL-3.0 (see `vendor/stockfish/COPYING.txt`) |
| [chess.js](https://github.com/jhlywa/chess.js) (`vendor/chess.js`) | 1.4.0 | BSD-2-Clause |
| Piece set "cburnett" by Colin M.L. Burnett (`assets/pieces`, recoloured) | — | GPL-2.0+ / CC BY-SA 3.0 |

Stockfish's source code is available from the links above.
