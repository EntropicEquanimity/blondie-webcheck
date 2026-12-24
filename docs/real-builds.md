# Results on real builds

Recorded 2026-12-24 with headless Chrome and software rendering on one busy Windows 10 PC (8-core CPU).
These are one PC's results: times will differ elsewhere.

| Build | Files | Size | Result | Time |
|---|---|---|---|---|
| Canvas game | 194 | 21.0 MB | 11 ok | 18.7 s |
| three.js game | 2 | 0.6 MB | 9 ok, 2 WARN (1) | 29.9 s |
| Unity 6 game (`.unityweb`), loaded after 10.9 s | 7 | 46.6 MB | 11 ok | 31.4 s |
| Web game with many files | 124 | 11.0 MB | 11 ok | 22.1 s |

1. Both warnings were confirmed in the game's code: it never stops Space or the wheel.

Copies of the three.js game, broken on purpose:

| Change | Result |
|---|---|
| A file's letter case changed | FAIL `path-case`, naming the file |
| An absolute path | FAIL `path-absolute`, naming it |
| `index.html` removed | FAIL `index`, in 0.1 s |

The file list, sizes and times of every build were the same before and after the runs.
