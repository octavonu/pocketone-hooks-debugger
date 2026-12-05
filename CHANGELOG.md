# Changelog

Notable changes to the PocketOne Hooks Debugger. There are no version numbers yet, so entries are grouped by date.

## 2026-12-05

### Added

- **A filter for the file tree, and links that open a file.** Above the Files tree, a filter shows only the paths that contain the text (case ignored), with their folders open; × or Esc clears it. Another page can link to the debugger with `/debug/?filter=<text>&open=<file>&line=<n>` (`open`: a path under `pb_hooks` as the tree shows it, or `pb_pages/…`); the link survives the sign-in (`/debug/login?next=`, only back to the debugger page). Folders now start closed, except `pb_hooks`, `pb_pages` and the folders of the open file. Two new checks in `tests/browsers.mjs` (Chrome and Firefox 32/32, Safari 31/31 + 1 known).
- **The empty Recordings list says when recording starts**: "Recording starts when this page opens: earlier runs aren't recorded."

### Fixed

- **Hooks registered from a folder listing replay.** A hook file that walks a folder at load time (`$os.readDir(`${__hooks}/flows`)`, then `require()`s each file and registers its hooks) failed in the replay with "entries is not iterable", so its hooks were missing ("No onRecordAfterUpdateSuccess(…) in the hook files any more"). While the hook files load, `$os.readDir` now lists the replay's copy of `pb_hooks` (code files only), with `name()`, `isDir()` and `info()` as on the server. The replay's `__hooks` is now the server's real folder, so paths built from it in a handler match the recording.
- **`JSON.stringify(record)` in the replay.** It gave `undefined` (so `JSON.parse(JSON.stringify(e.record))` threw), because every Go value was a function in the replay. Now a Go object or list is an object or an array there, as on the server: `JSON.stringify` (through the recorded `toJSON()`), `Object.keys`, `typeof` and `Array.isArray` give the same. The recorder also saves the keys of plain objects it hands out (the snapshot may be cut), so make a new recording after updating.

## 2026-11-29

### Fixed

- **The call stack can be resized.** The handle under the status (between the call stack and the Variables / Breakpoints / Evaluate / Recorded tabs) only worked while a response box was open; while paused, dragging it did nothing, and the call stack was cut at a fixed height (25% of the window). Now the handle sizes the whole top part (state, call stack, response) in every state: paused, finished, or nothing loaded. The call stack and the response share that height and scroll by themselves. The tabs keep at least 120 px, the top part at least 60 px; in a smaller window the top part gives up room so nothing is cut off. The size is kept in this browser (the old saved response-box size is dropped), and a double-click resets it. New check in `tests/browsers.mjs` (Chrome and Firefox 30/30, Safari 29/29 + 1 known).

## 2026-11-28

### Added

- **WASM modules in the file tree.** `pb_hooks/<name>.pb.wasm` files are listed (not replayed: they are binary). Clicking one shows what the module says about itself, from `$wasm.modules()`: whether it can run (or why not), its size, description, language, functions and examples. Calls to a module (`$wasm.run.async`) were already recorded and replayed.
- **Steps inside arrow callbacks.** An arrow with an expression body (`(r) => r.id`) is now a step each time it runs, and a line can have one step per function. So a breakpoint on `const items = records.map((r) => …)` stops at the statement, then once in the callback for each element; Step Over skips the callbacks. New demo route `GET /api/notes/stats` and a check in `tests/browsers.mjs` (Chrome and Firefox 23/23, Safari 22/22 + 1 known).

- **More tests for the dry run**, on demo routes shaped like a real app's (`pb_hooks/notes_more.pb.js`): a global `routerUse(new Middleware(…))`, a route behind `requireSuperuserAuth()`, an `async` route, a backup with an HTTP call and file changes, `PATCH` / `DELETE`. `tests/browsers.mjs` checks each with the note count (29 checks), and passes on PocketOne alpha.13 and alpha.14 (the version PocketHost runs). It found a bug at once (below).
- **Drag handles in the right panel**: between the status / response box and the tabs, and between the tabs and "Send a request". The sizes are kept in this browser; a double-click resets one. "Send a request" now gets up to half the panel by default.
- **A real run asks first.** With "dry run" unticked, a POST, PUT, PATCH or DELETE opens a dialog in the page ("Run for real?", the method and path, Cancel with the focus so Enter or Esc never runs it, and a red "Run for real"). Under the response, the page shows the outcome: rolled back (green), refused or not a dry run (amber), ran for real (red). After a dry run it lists what the rollback didn't undo, from the recording: HTTP calls, emails, file changes (file storage and `$os.writeFile`, `remove`, `rename`, …), commands (`$os.cmd` / `exec`) and `$os.exit`.

### Fixed

- **Route replays failed with "Middleware is not defined"** when any hook file had `routerUse(new Middleware(…))` at the top level: the replay loads every hook file, and the browser has no `Middleware`. The replay now has stand-ins for `Middleware` and the error classes (`ApiError`, `BadRequestError`, `NotFoundError`, …; a thrown one gives the same text as on the server, e.g. "Text is required."), and a hook file that fails to load in the browser is skipped with a note instead of stopping the replay.
- **"Not run" after a 401 could still be red**: the page compared with the first recording in the list, but the list is in the order runs finish, and a hook inside a run (e.g. `onRecordCreate`) gets a higher id and finishes first. So after a request with a nested hook, the next 401 looked like it had made a recording. Now it compares with the highest id.
- **A 401 before the handler was shown as a possible real run.** With "dry run" ticked, an answer from a middleware (e.g. `$apis.requireSuperuserAuth()`) has no dry-run header; the page said in red that changes may have been saved. When no recording was made, the handler didn't run: the page now says so (amber, "Not run: … nothing was run or saved").
- **Safety: a dry run never runs for real.** If the server didn't know the tab's token (idle for more than 90 s, or the app restarted), the request ran normally and its changes were saved, without a word. Now nothing runs when a dry run can't be done: 409 with `X-Dbg-Dry: refused: …` for an unknown tab, an `async` handler, or a page POST/PATCH/DELETE (pages have no dry run yet); the page doesn't send a dry-run write to a built-in route (`/api/collections/…`), and it sends a heartbeat right before Send. A GET to a page or a built-in route runs, and the page says it wasn't a dry run.
- **Security: tokens are masked in the whole recording.** A token the handler read from a cookie was hidden only on screen in the Recorded tab: the recording kept it, also in later calls that got it (e.g. `findAuthRecordByToken("<the JWT>", "auth")`). Now what a handler reads from a cookie or an `Authorization`, `Cookie` or `X-Dbg` header, and every JWT anywhere in a recording, become `‹token 1 masked›`, `‹token 2 masked›`, … everywhere: answers, keys, snapshots, the response, errors. The same text is used in every place, so the replay still matches; for `Bearer …` only the token part is masked. Checked on PocketOne alpha.14 (a real app's Messages API: 4 recordings, no token left, all "same as on the server").
- **Array methods on lists from Go** (`records.map(fn)`, `filter`, `reduce`, `forEach`, `find`, …) were recorded as one call, `….map(undefined)`, with the callback run inside the real method, so nothing in it was recorded and a page's replay differed from the server. Now they run on a JS copy read by length and index, in the recorder and in the replay, so every element is recorded and the callback runs in your code. Older recordings keep the old way.
- **`new Date()` and `Date()` without arguments** are recorded: they take their time from `Date.now()`, which is recorded. The recorder's own timestamps use the real `Date`, so a nested recording doesn't add an answer to the outer one.
- **More of PocketOne's globals** are recorded and faked in the replay: `toBytes` (a replay said "toBytes is not defined"), `unmarshal`, `nullString()` and the other `null*()`, `DateTime`, `Timezone`, `Cookie`, `MailerMessage` and the field classes. Not the error classes (`BadRequestError`, …) or `Middleware`, whose objects go back to Go; the replay doesn't know these yet.
- **The right panel fits the window.** A big response filled the panel and pushed the tabs off the screen, and the Recorded tab made the page grow. Now the panel is a column of the window's height: the response (one line, or opened by default, pretty-printed with a Copy button, max 30% of the height), the tab's content (the rest) and "Send a request" (it folds) each scroll by themselves; the fold states are remembered. In the Recorded tab, long keys and answers show 3 lines (all on click), and a list from Go shows as `‹[]*core.Record›`.
- **A narrow panel no longer scrolls sideways.** At the default 380 px the tab row was wider than the panel, and clicking "Recorded" cut the left side off everything in the panel. Now the tab names fit (normal case under 470 px, counts as small badges), the header's buttons wrap, and the panel never scrolls sideways.

## 2026-11-27

### Added

- **Debugging pages (`pb_pages`)**: breakpoints, stepping, Variables and Evaluate in the `.ts` code of pages and endpoints, the `+middleware` files and the modules in `_private/` folders, like in hooks. A new `pb_pages/+middleware.ts` hands each page run to the recorder (`__dbg.page(middleware)`); the app's own global middleware moves to `pb_pages/_private/middleware.ts`, and is recorded and replayed with the page. Pages gives the same `ctx` to every step, so the recorder swaps `ctx.req`, `ctx.res`, `ctx.app`, … for recording Proxies in place and puts them back at the end. The replay builds a fake `ctx`, runs the middlewares (root first), then `load` and the method's handler, finds modules in `_private/` folders like Pages, and reads `import` / `export` (as CommonJS, on the same lines). For a page with a template, the recorder marks where the template starts (the first read of `ctx.meta` from Pages' `render()`): the code before it is replayed, and the template's answers are reported, not counted as differences. Templates aren't replayed yet, and `.ts` files with type annotations can't be. New demo pages in `pb_pages/demo/` and `pb_pages/test/`. `tests/browsers.mjs` has 4 new checks (Chrome and Firefox 22/22, Safari 21/21 + 1 known), and `tests/engine.cjs` replays page recordings too ("same as on the server").
- **The file tree shows `pb_hooks` and `pb_pages` side by side**, like on disk, and the debugger's own page `pb_pages/debug/` as a locked folder (closed at first; `acorn.js` is listed as a short note instead of its 246 KB). A folder whose files are all read-only gets a lock.
- **A GIF in the README** (`docs/demo.gif`): a breakpoint in a hook and in a page.

### Fixed

- A module loaded with `require` now resolves paths from its own folder. Inside the replay's `with` sandbox, the sandbox's `require` (which resolved from `pb_hooks/`) won over the module's own, so a relative `require` in `lib/…` could load the wrong file.

### Changed

- **Needs PocketOne 0.0.1-alpha.13 or newer.** Its PocketPages 0.2.0 no longer runs `+page.js` and `+api.js` (it logs "unknown framework file" and ignores them, so sign-in did nothing and the API answered 404). The route files have the new names: `login/+page.js` → `login/index.ts`, `logout/+api.js` → `logout.ts`, `api/<name>/+api.js` → `api/<name>.ts` (files, presence, recordings, suggest). The code inside is unchanged, and so are the URLs. Tested on alpha.13: `tests/browsers.mjs` 18/18 in Chrome, `tests/engine.cjs` all recordings "same as on the server", and on a PocketHost instance (alpha.13) the sign-in works again.

- **Suggest examples uses `$llm`** (the llm extension) instead of `$agent`, which alpha.13 no longer has (it said "This PocketOne has no $agent"). `$llm` has no default model, so the panel has a model list: the text models of the providers in Settings → LLM, those that promise JSON in a schema first; the page remembers your pick. The server takes only a model from that list. The call counts for the signed-in superuser (`$llm.for(ctx)`), so the limits in Settings → LLM apply, and it gives up after 2 minutes. Tested on alpha.13 without a provider (the panel says to add one, Ask is off; a model not in the list is refused); not yet with a real model.

## 2026-11-24

### Added

- **Secrets are masked in recordings.** Before a recording is shown, private keys in PEM and the values of secret-looking environment variables (names with `KEY`, `SECRET`, `TOKEN` or `PASSWORD`, e.g. a master key for encrypted fields) are replaced with `‹private key masked›` / `‹NAME masked›`, everywhere in it: answers, call arguments (such as a `$wasm` call's input), the event's snapshot, errors. Found while building sealed AS2 keys in an app: the recorder wrote the master key and the private key into recordings. The replay gets the mask instead of the value (see Security in the README). Tested on PocketOne locally (8 recordings, "Everyone") and on a PocketHost instance (signing with a sealed key, a refused key): no key material and no master key left, the masks there.

## 2026-11-21

### Added

- **Dry run**: a checkbox next to Send, on by default. The route's handler runs inside a database transaction that is always rolled back, so nothing is saved; you still get the response (with an `X-Dbg-Dry: rolled back` header) and the recording. Only for `routerAdd` handlers that aren't `async`; the page says when a request wasn't a dry run. `tests/browsers.mjs` checks it.
- **Suggest examples…**: the app's language model (PocketOne's `$agent`) reads a route's hook file and suggests example requests; you pick which ones to save (as dry runs, checked like an import). Runs in the background, so a slow model isn't cut off by the 30 s request limit. New `pb_pages/debug/api/suggest`, and `__dbg.routes()` in the recorder. Tested with a fake model, with qwen3-0.6b (PocketOne's built-in model: it works, about 30 s, but its suggestions are weak), and without a model (the panel says how to set one up). Duplicate names in an answer are numbered, so saving keeps them all.
- **Saved examples** of requests, above the request runner: Save, pick one to fill in the form, Delete, and **Export** / **Import** as `requests.json`. Kept in the browser (localStorage), never on the server. `tests/browsers.mjs` checks them.

### Fixed

- The request runner sends only to this server: a path like `//other.site/x` used to send the request there, with the superuser token when "as superuser" was ticked. Now every path is checked (typed or imported): only `/…` paths or full addresses on this server; no other sites, no path without `/`, no backslashes, spaces or control characters.
- In a narrow right column, the examples row and the Suggest panel stuck out past the edge (Export and Import were cut off): the runner's grid items now shrink.
- A new README screenshot: a dry run, saved examples and Suggest examples (the suggestions in it come from a stand-in model, as no model was set up).
- After a request that wasn't a dry run but failed (e.g. 404), the page no longer says "its changes were saved".
- A hook that runs inside a transaction (e.g. inside `$app.runInTransaction()`) now gets the transaction's `$app` while it's recorded, as without the debugger. Before, it got the app's normal `$app`, and a write through it would wait for the transaction's lock.
- **`$wasm` works while recording.** Every handler that used `$wasm` failed with `TypeError: proxy: inconsistent get` while a debugger tab was open: `$wasm` is frozen, and a Proxy may not answer a frozen property with a wrapped method. An object with frozen properties now gets an empty stand-in as the Proxy's target.
- **Promises from Go are recorded** (e.g. `$wasm.run.async`): what a promise gives is logged under `<call>.await`, and the replay gives it back when it's awaited. A method's own methods (`$wasm.run.async`) are recorded too, and `.then` reads (what `await` looks for) are no longer logged.
- **Errors keep their fields**: the replay throws an error with the same `name`, `message` and fields (e.g. a `WasmError`'s `code`, `retryable`, `module`), so a `catch` that reads them takes the same path.
- **Go values inside the handler's own objects** (e.g. `e.json(200, { limits: $wasm.limits() })`): Go now gets the real values, not the recorder's Proxies, so it no longer reads through them (one such response logged 552 answers instead of 3). Both sides write them in the call's key as `"@<path>"`.
- **Middleware arguments no longer stop the replay**: `$apis.requireSuperuserAuth()` passed to `routerAdd` failed with "not in the recording". What top-level code gets from Go while the hook files load is now a stand-in that does nothing.
- Tested on a PocketHost instance that runs PocketOne: async routes with `$wasm` replay "same as on the server". `tests/browsers.mjs`: 18/18 in Chrome.

## 2026-11-20: first release

The successor of [pb-hooks-debugger](https://github.com/octavonu/pb-hooks-debugger) (v1, for plain PocketBase, now archived; its history is there). It's for [PocketOne](https://github.com/pockethost/pocketone) only, and works differently: nothing is rewritten and nothing pauses on the server.

### Added

- `pb_hooks/00_dbg.pb.js` records each run of a handler (routes, `on*()` hooks, cron jobs) while a debugger tab is open: every answer it gets from Go, in order. **Record for: Only me / Everyone** decides whose requests, as Pause for did.
- The browser replays a recording against those answers, instrumented in memory, and steps through its trace.
- **Step Back** (Shift+F6), **Replay from the start** (Shift+F8), a **Recordings** list, a **Recorded** tab (what Go answered, up to the current step), and "Finished: same as on the server" with the response at the end.
- A hook that runs inside another handler (e.g. `onRecordCreate` inside `$app.save()`) gets its own recording.
- Quick start with the PocketOne release binary (unzip only `pocketone`, it's in `.gitignore`), and a **Tested with** table in the README: PocketOne 0.0.1-alpha.9 (PocketBase 0.42.3), Chrome 157, acorn 8.19.0, Node 24.22.1. The hook files reference `../types.d.ts`, where PocketOne alpha.9 writes the JS types (with a `tsconfig.json`; both are in `.gitignore`).

### Changed

- The UI is a PocketPages folder, `pb_pages/debug/`, with its own superuser sign-in (`/debug/login`). It no longer uses the PocketBase JS SDK or realtime.
- Breakpoints are kept in the browser (localStorage), not in a collection.
- The demo app is now `pb_hooks/main.pb.js` and `pb_hooks/lib/greet.js` with a `notes` collection, instead of the message board.

### Removed

- v1: **Enable debug** / **Disable debug** (rewriting hook files), pausing on the server with `sleep()`, `pb_public/debug/`, `dbg.pb.js`, `_dbg_runtime.js`, `_dbg_server.js`, the `dbg_breakpoints` and `dbg_sessions` collections and their migrations, the message board demo, and `.pockethostconfig`. v1 still works on plain PocketBase and PocketHost, in the archived pb-hooks-debugger repo.

### Changed (later the same day)

- acorn 8.19.0 is included (`pb_pages/debug/_private/acorn.js`, unchanged, with its MIT license in `acorn.LICENSE`) instead of loaded from jsDelivr. The page works offline, and `tests/engine.cjs` uses the same file: no `npm i acorn` or `ACORN=` anymore.
- README **Security**: what the recorder records and where it keeps it, why the replay uses `eval` and `with`, and how to check that `acorn.js` is the original (SHA-256).
- `tests/browsers.mjs`: tests the whole flow in Chrome, Firefox or Safari, with real key presses, using the browser's built-in WebDriver.

### Fixed

- **Shift+F6** (Step Back) and **Shift+F8** (Replay from the start) did nothing in Safari: with Shift, Safari gives function keys the key `"\u0010"`. The page now reads `e.code` for F keys.
- The debugger's code (`replay.js`, `debugger.js`, `debugger.css`) was served to anyone at `/debug/assets/`: PocketPages serves static files without running `+middleware.js`. They are now in `pb_pages/debug/_private/` (never served) and written into the page, so only a signed-in superuser gets them. The login page has its own small style.

### Upgrading

From v1: remove `pb_hooks/dbg.pb.js`, `pb_hooks/_dbg_runtime.js`, `pb_hooks/_dbg_server.js` and `pb_public/debug/`, and delete the `dbg_breakpoints` and `dbg_sessions` collections. Then add `pb_hooks/00_dbg.pb.js` and `pb_pages/debug/` to a PocketOne app.
