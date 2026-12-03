# Maia Game Review

A Chess.com-style **game review** that runs entirely in your browser and installs as an app (PWA).
Paste a Chess.com game link, pick one of your recent Chess.com games, or paste a PGN. Every move is
graded **Brilliant · Great · Best · Excellent · Good · Book · Inaccuracy · Mistake · Miss · Blunder · Forced**,
with accuracy scores, an evaluation graph, the best move drawn on the board, and an estimated
"game rating" for each player.

There's no Stockfish. Every judgement comes from **[Maia-3](https://www.maiachess.com)**, a neural
network from the University of Toronto's CSSLab that is trained on human games to play and evaluate like
people of a given rating. Chess.com's own Game Review uses "Torch Human", a human-tuned version of its
Torch engine; Maia-3 is the open-source network closest to that idea.

## How the review works

This follows Chess.com's published description of Game Review.

1. **Expected points.** Each position gets an *expected score* for the side to move
   (win = 1, draw = ½, loss = 0). The score comes from Maia-3's value head (P(win) + ½·P(draw)),
   sharpened by a small search guided by Maia's policy. Maia picks its top candidate moves and
   evaluates where they lead: depth 1 / 2 / 3 for Fast / Standard / Deep. Checkmates, stalemates
   and dead draws are scored exactly.
2. **Move classification**, by expected points lost against the best move. These are the
   thresholds Chess.com publishes:

   | Class | Points lost |
   |---|---|
   | Best | 0 |
   | Excellent | < 0.02 |
   | Good | < 0.05 |
   | Inaccuracy | < 0.10 |
   | Mistake | < 0.20 |
   | Blunder | ≥ 0.20 |

   Special labels:
   * **Brilliant**: the best (or nearly best) move, and it leaves a piece en prise. That's checked
     with a static exchange evaluation. It can't leave you worse off, and it doesn't count if you were
     already completely winning, unless the sacrifice forces mate.
   * **Great**: the only good move. The second-best move scores ≥ 0.15 worse, the move isn't a plain
     recapture, and most humans at the player's rating wouldn't find it (Maia's policy).
   * **Miss**: the opponent just made a mistake or blunder, and this move gave the advantage back.
   * **Book**: the position is in the opening list (Lichess `chess-openings`, CC0).
   * **Forced**: the only legal move.
3. **Accuracy** uses the published Lichess formula on win percentages. Chess.com's CAPS2 formula
   isn't public.
4. **Game rating** is Maia's own idea. The player's moves are compared with Maia-3's predictions at
   ratings 600–2600, and the review reports the rating whose moves look most like them.
5. **Human insight.** For every move the panel shows how often players at that rating play it, and
   what they most often play instead.

## Running it

It's a static site with no build step. Serve the folder over HTTP(S), for example:

```sh
python3 -m http.server 8000   # then open http://localhost:8000
```

To deploy it, enable **GitHub Pages** for the repository (Settings → Pages → deploy from branch, root),
or use any static host. The service worker:

* caches the app, so it installs and runs offline;
* stores the Maia-3 model (46 MB) and ONNX Runtime (22 MB) after the first review;
* adds the cross-origin-isolation headers that let ONNX Runtime use several CPU threads.
  The page reloads once on the first visit to turn this on.

**Speed.** Maia runs on the GPU through WebGPU when the device supports it (fp16 shaders) and
passes a self-test against known outputs; otherwise it runs on the CPU. On a laptop CPU, a Fast
review of a 40-move game takes about 20 s. Phones are several times slower on the CPU, which is why
Fast is the default on phones without WebGPU.

**Interruptions.** Every evaluated position is stored in IndexedDB, and the review in progress is
remembered. If the app is closed, reloaded or killed in the background, it resumes on the next
launch and skips the positions it has already done. Finished reviews are saved under "Your reviews".
The screen is kept awake during analysis.

### Loading Chess.com games

* **Game link**: the game is looked up in the players' monthly archives on Chess.com's public API.
  Chess.com's game-page endpoint usually blocks other websites, so enter your username next to the link.
* **My recent games**: lists your games from the last two months. Pick one to review it.
* **PGN**: paste any PGN. Chess.com's *Share → PGN* output works as-is.

## Project layout

```
index.html, styles.css, sw.js, manifest.webmanifest   app shell + PWA
js/app.js        UI: import, progress, board, coach panel, graph, summary
js/board.js      chessboard renderer and classification icons
js/import.js     PGN parsing, Chess.com API, TCN decoding
js/worker.js     Web Worker: ONNX Runtime (WebGPU or WASM) + Maia-3 + the review
js/store.js      IndexedDB: cached evaluations and saved reviews
js/maia.js       Maia-3 encoding/decoding and request batching
js/analysis.js   search, classification, accuracy, rating estimate
models/          maia3_webgpu.onnx: Maia-3 (CSSLab), with one 257-input Concat split
                 into a tree of small Concats so it fits WebGPU's binding limits
vendor/          chess.js (BSD-2), onnxruntime-web (MIT)
data/            Maia move vocabulary, opening names
pieces/          cburnett piece set (CC BY-SA 3.0, Colin M.L. Burnett)
```

## Licence and credits

* The Maia-3 model, move vocabulary and encoding come from
  [CSSLab/maia-platform-frontend](https://github.com/CSSLab/maia-platform-frontend) (GPL-3.0).
  This project is therefore GPL-3.0 too; see `LICENSE`.
* [chess.js](https://github.com/jhlywa/chess.js) is BSD-2-Clause, and
  [ONNX Runtime Web](https://github.com/microsoft/onnxruntime) is MIT.
* The opening names come from [lichess-org/chess-openings](https://github.com/lichess-org/chess-openings)
  (CC0), and the cburnett pieces are by Colin M.L. Burnett (CC BY-SA 3.0).
* This project isn't affiliated with Chess.com. "Brilliant", "Great" and the other labels describe
  Chess.com's review categories, and the icons are original.
