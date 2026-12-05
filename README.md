# PocketOne Hooks Debugger

A breakpoint debugger for the JS hooks (`pb_hooks`) and the page code (`pb_pages`, the `.ts` files) of a
[PocketOne](https://github.com/pocketonehq/pocketone) app. A file tree, tabs, breakpoints on line numbers, a call
stack, Variables / Breakpoints / Evaluate and a request runner, like a debugger in an IDE. But **nothing is
rewritten and nothing pauses on the server**: requests are recorded, and the browser replays them, so you can also
step back.

![A breakpoint in a hook (main.pb.js), Step Into lib/greet.js, then a breakpoint in a page (pb_pages/demo/summary.ts), Step Into its _private/fmt.js module, and Continue: same as on the server](docs/demo.gif)

## How it works

1. **Record.** While a debugger tab is open, `pb_hooks/00_dbg.pb.js` records each run of a handler: every answer
   it gets from Go (`e`, `$app`, `Record`, `$security`, `toBytes()`, …, `Date.now()` and `new Date()`,
   `Math.random()`), in order. Page runs come in through `pb_pages/+middleware.ts`, and for them it records what
   `ctx` answers (`ctx.req`, `ctx.res`, `ctx.app`, …) the same way. With **dry run**, a route's handler runs inside a database transaction that is then
   rolled back, so nothing is saved.
2. **Replay.** You pick a recording. The browser runs the same hook or page files against fakes that give back
   exactly those answers, so the code takes the same path. Nothing reaches the server, so no write happens twice.
3. **Step.** The replay is instrumented in the browser, in memory, and gives its trace: every line it ran, with the
   call stack. Continue and Step Into / Over / Out move through the trace, and so does **Step Back**. To show the
   variables at a step, or evaluate an expression there, the replay runs again up to that step. That takes a few
   milliseconds, and the result is the same each time.

### The parts

The server records, the browser replays. They share nothing but your code files and the recordings.

```mermaid
flowchart LR
  subgraph B["Your browser: the debugger page /debug/"]
    UI["debugger.js<br/>files, breakpoints, step keys,<br/>Variables, Evaluate"]
    RUN["Request runner<br/>(Send, dry run)"]
    RP["replay.js + acorn<br/>runs your hook and page files<br/>again, against fakes"]
  end

  subgraph S["PocketOne server: one JS VM"]
    REC["00_dbg.pb.js<br/>the recorder"]
    MW["pb_pages/+middleware.ts<br/>hands each page run<br/>to the recorder"]
    H["Your hooks<br/>pb_hooks/*.pb.js"]
    P["Your pages<br/>pb_pages/**/*.ts"]
    MEM[("Recordings<br/>in memory, last 50")]
    API["pb_pages/debug/api/<br/>files, recordings, presence, suggest"]
  end

  DB[("Database")]

  UI -- "heartbeat every 5 s<br/>(I'm here, my token)" --> API
  RUN -- "1a. a request to a hook route<br/>+ dbg cookie / X-Dbg-Dry" --> REC
  RUN -- "1b. a request to a page" --> MW
  MW --> REC
  REC -- "2. runs your code,<br/>logs every answer from Go" --> H
  REC -- "2." --> P
  H -- "reads and writes<br/>(rolled back in a dry run)" --> DB
  P -- "reads and writes" --> DB
  REC -- "3. saves the log" --> MEM
  API -- "reads" --> MEM
  UI -- "4. gets the hook and page files<br/>and the recording" --> API
  UI -- "5. replay, step, look" --> RP
```

### One Send, step by step

```mermaid
sequenceDiagram
  autonumber
  participant P as Debugger page (browser)
  participant R as Recorder (00_dbg.pb.js)
  participant H as Your handler
  participant G as Go ($app, e, the database)

  loop every 5 seconds
    P->>R: heartbeat: tab open, token
  end
  P->>R: POST /api/notes (dbg cookie, X-Dbg-Dry)
  R->>R: record this request? (a tab is open and the token matches)
  R->>G: dry run: start a transaction
  R->>H: run it, with $app and e wrapped in Proxies
  H->>G: $app.save(record)
  G-->>H: answer (the Proxy writes it to the log)
  H->>G: $app.countRecords("notes")
  G-->>H: 18 (logged too)
  H-->>P: response 201 (sent for real)
  R->>G: dry run: roll the transaction back
  R->>R: keep the log in memory
  P->>R: GET the hook files and the recording
  Note over P: From here on, the server isn't involved.
  P->>P: replay: run the same hook files with fakes<br/>that answer from the log, and record a trace
  P->>P: Step Into / Over / Out / Back: move through the trace
  P->>P: Variables, Evaluate: replay again up to that step
```

A page works the same way, with `ctx` instead of `e`: `pb_pages/+middleware.ts` runs first for every page and
endpoint, and its `__dbg.page(...)` starts the recording. Then your middleware, the page's `load` and its `get` /
`post` / … run, with `ctx.req`, `ctx.res`, `ctx.app` and the other parts of `ctx` wrapped in Proxies. Pages gives
the same `ctx` object to each step, so the recorder swaps its parts in place and puts them back at the end. The
replay runs the same files in the same order: your middleware, `load`, then the method's handler.

### Where things are

**The recordings are on the server, in memory.** `pb_hooks/00_dbg.pb.js` keeps the last 50 in PocketOne's JS VM
(`globalThis.__dbg`). They're never written to disk or to the database, and a restart or a hooks reload clears them.
The page loads one when you click it in the list, from `/debug/api/recordings?id=N`. Open that address in the same
browser (signed in) to see a recording's raw JSON.

**A recording holds only what Go answered**, in order: each call as text (`k`) and its answer (`v`), e.g.
`{ "k": "ctx.app.countRecords(\"notes\")", "v": 23 }`. For a Go object, there's a snapshot to show instead of a
value.

**The replay gives those answers back, in the browser.** In `replay.js`, `replayer(log)` puts the answers into one
queue per call. `e`, `ctx.app`, `$app` and the other Go values become fakes (JavaScript Proxies, `fake()`). When
your code calls `ctx.app.countRecords("notes")`, the fake builds that same key, and `take(key)` gives back the next
answer from its queue: `23`. **The backend isn't called**: stepping, Step Back, Variables and Evaluate never send
a request, so a `POST` that saves a record can be stepped through a hundred times without saving twice. The page
talks to the server only for **Send** (a real request, which is recorded), the heartbeat every 5 s, loading the
files and recordings, and **Ask** in Suggest examples. If the code asks for something the recording doesn't have
(e.g. the file changed since), the replay stops with "not in the recording: …" and says it differs from the server.

**Variables aren't stored anywhere.** Your local variables (`name`, `count`, …) exist only while your code runs.
To show them at step N, the browser replays from the start up to step N (a few milliseconds) and reads them there,
in the paused function. Evaluate runs your expression there too, and Step Back is "replay up to step N−1". Only the
snapshots of Go objects (a record, `e`, `ctx.req`) come from the recording.

**Look inside yourself.** On `/debug/`, pick a recording, open the browser's console (Cmd+Option+J in Chrome,
Cmd+Option+K in Firefox) and type `state.rec` (the whole recording), `state.rec.log` (the answers), or
`console.table(state.rec.log)`. The **Recorded** tab shows the same list, highlighted up to the current step.

**What the browser keeps** between visits (localStorage, only in that browser):

| Key | What |
|---|---|
| `dbg2.breakpoints` | Your breakpoints (file and line) |
| `dbg2.examples` | Saved examples for the request runner |
| `dbg2.suggestModel` | The model you picked last in Suggest examples |
| `dbg.layout` | The panel sizes |
| `dbg.pauseFor` | Record for: Only me or Everyone |

And two cookies: `dbg_auth` (your sign-in for `/debug`, HttpOnly, 7 days) and `dbg` (the tab's token, so the
recorder knows a request is yours with **Only me**).

## Features

![Paused at a breakpoint in POST /api/notes after a dry run, with the variables, the recordings list, saved examples and the Suggest examples panel](docs/screenshot.jpg)

- A file tree with `pb_hooks` and `pb_pages` side by side, editor tabs with syntax highlighting, breakpoints on line
  numbers, a call stack (click a frame to see its variables), the Variables tree (`record`, `auth` and `request`
  first, secret headers masked), Evaluate in the selected frame, and a request runner. The debugger's own files
  (`00_dbg.pb.js`, `pb_pages/+middleware.ts`, `pb_pages/debug/`) are shown with a lock: you can read them, but they
  have no breakpoints. WASM modules (`pb_hooks/<name>.pb.wasm`) are listed too: clicking one shows what the module
  says about itself (`$wasm.modules()`: whether it can run, its description, functions and examples), not its bytes.
- **Filter** above the file tree: only the paths that contain the text (case ignored), with their folders open; ×
  or Esc clears it. Folders start closed, except `pb_hooks`, `pb_pages` and the folders of an open file.
- **Links from other pages**: `/debug/?filter=order-obi&open=flows/aza/order-obi.flow.js&line=29` fills the filter
  and opens the file (a path under `pb_hooks` as the tree shows it, or `pb_pages/…`) at the line. A file that isn't
  there is ignored. If you aren't signed in, the link still works after the sign-in.
- **Pages (`pb_pages`)**: the `.ts` code of pages and endpoints, the `+middleware` files and the modules in
  `_private/` folders. Breakpoints, stepping (also into a `_private/` module), Variables and Evaluate work as for
  hooks. `import` / `export` are fine (plain JavaScript, no type annotations yet). For a page with a template, the
  code before the template is replayed; the template isn't yet: the result says how many answers it read on the
  server, and they don't count as differences.
- **Record for: Only me / Everyone** (top right). **Only me**, the default, records only your own requests: from the
  debugger's browser (a `dbg` cookie), with its `X-Dbg` header (the copy button next to it; for curl or an app on
  another origin), or from a superuser. **Everyone** records every handler run on the server. You need it for runs
  that can't carry your cookie or header: requests from other people or services (a mobile app, a webhook), and
  handlers without a request (`cronAdd` jobs, hooks not started by a request), unless they run inside a recorded
  request. On a server with real users, Everyone records their requests and data, so switch back when you're done.
- Idle mode: after 2 minutes without input the tab stops its heartbeats, so nothing is recorded and a hosted
  instance can hibernate.
- **Recordings** list: every handler run while the tab is open (routes, `on*()` hooks, cron jobs), with its file and
  line. A hook that runs inside another handler (e.g. `onRecordCreate` inside `$app.save()`) gets its own recording.
- **Dry run** (a checkbox next to Send, on by default): a `routerAdd` handler runs inside a database transaction
  that is rolled back at the end, so a POST, PATCH or DELETE changes nothing. You still get the response and a
  recording to step through. Sent as an `X-Dbg-Dry` header with the tab's token, so only you can ask for it (runs
  recorded through Everyone are never dry). Not undone: anything outside the database (`$http` calls, emails,
  files). Built-in routes (`/api/collections/…`) and `async` handlers
  aren't supported yet: the page says so, and an `async` handler isn't run at all.
  **A dry run never runs for real.** If it can't be done, nothing runs: the server answers 409 with
  `X-Dbg-Dry: refused: …` when it doesn't know the tab (idle for more than 90 s, or the app restarted; the page sends
  a heartbeat right before Send, so this is rare) or the handler is `async`; a page POST, PATCH or DELETE (pages
  have no dry run yet) gets the same; and the page doesn't send a write to an `/api/…` path that isn't one of your
  `routerAdd` routes (a built-in route). A GET to a page or a built-in route runs normally, and the page says it
  wasn't a dry run. Under the response, the page shows the outcome: rolled back (green), refused or not a dry run
  (amber), ran for real (red). After a dry run, it also lists what the rollback didn't undo, from the recording:
  HTTP calls (`$http.send`), emails (`newMailClient().send`, `$mails.…`), file changes (the app's file storage through
  `newFilesystem()`, and `$os.writeFile`, `remove`, `rename`, `mkdir`, …), commands (`$os.cmd`, `$os.exec`) and
  `$os.exit`. (On PocketHost, `$os.cmd`, `exec` and `exit` are blocked, and `$os` file calls work only inside the
  instance's folder.) Files in a record's file field aren't listed: PocketBase deletes new uploads itself when the
  transaction is rolled back.
- **A real run asks first.** With "dry run" unticked, a POST, PUT, PATCH or DELETE opens a dialog in the page:
  "This request runs for real: it can change the database, and it can't be undone." with the method and path,
  Cancel (it has the focus, so Enter or Esc never runs it by accident) and a red **Run for real**.
- **Saved examples** of requests, above the request runner: **Save** the request (with a name, "as superuser" and
  "dry run"), pick one to fill in the form. Kept in this browser only (localStorage, like breakpoints): nothing is
  written to the server or the app folder. **Export** downloads them as `requests.json`, **Import** loads such a
  file (same names are replaced), so you can share them or keep them in git yourself.
- **Suggest examples…** (needs PocketOne's `$llm`, the llm extension, with a provider set up in the dashboard under
  Settings → LLM): pick a route and one of the app's text models (those that promise JSON in a schema come first;
  the page remembers your pick), and the model reads the route's hook file (and the hook files it `require`s) and
  suggests example requests: the normal case, the error cases, edge cases. You see them first and save the ones
  you want; they're checked like an import and saved as dry runs. The question runs in the background, and the
  call counts for you, so the limits in Settings → LLM apply.
- **Only this server.** The request runner sends only to paths on this server (`/api/notes`, or a full address on
  this server). It refuses other sites (`https://…`, `//site/…`), a path without `/` (`www.site.de/…`),
  backslashes, spaces and control characters, so an imported file can't send your requests (or your superuser
  token) somewhere else. Imported examples with such a path are skipped.
- **Step Back** (Shift+F6) and **Replay from the start** (Shift+F8).
- **Recorded** tab: what Go answered during the run, highlighted up to the current step.
- **Async handlers and `$wasm`**: a promise from Go (e.g. `await $wasm.run.async("summary", input)`) is recorded
  with what it gave, or its error with the error's fields (a `WasmError`'s `code`, `retryable`, `module`). So you can
  stop on the line after the `await` and see the result in Variables. Frozen globals like `$wasm` are recorded too.
- At the end: **Finished: same as on the server** and the response, or what differs (e.g. the file changed since the
  recording).
- Your hook files are never changed, the hooks never restart, a pause has no time limit, and the debugger needs no
  collections or migrations.

## Quick start

1. Download PocketOne **0.0.1-alpha.13 or newer** (its Pages 0.2.0 runs the debugger's `.ts` route files; older
   releases need the `+page.js` / `+api.js` names, see the changelog) from its
   [releases](https://github.com/pocketonehq/pocketone/releases): the zip for your system, e.g.
   `pocketone_0.0.1-alpha.13_darwin_arm64.zip` (Mac with Apple silicon), `…_darwin_amd64.zip` (Intel Mac),
   `…_linux_amd64.zip` or `…_windows_amd64.zip`. Put it in this folder.
2. Unzip **only the binary**. The zip also has a `CHANGELOG.md`, which would overwrite this project's:

   ```sh
   unzip pocketone_0.0.1-alpha.13_darwin_amd64.zip pocketone     # pocketone.exe on Windows
   ```

   The binary, the zip and its other files are in `.gitignore`. On macOS, if you downloaded the zip with a browser
   and macOS refuses to open the binary, remove the download flag: `xattr -d com.apple.quarantine pocketone`.
3. Create a superuser and start the server. `pocketone.yaml` sets the port (8094) and the folders:

   ```sh
   ./pocketone superuser upsert you@example.com your-password
   ./pocketone serve
   ```

4. Open http://127.0.0.1:8094/debug/ and sign in with the superuser.
5. Open `main.pb.js` and click line 17. In **Send a request**, press **Send**. The request is recorded, and the
   replay stops at the line. F8 Continue · F5 Into · F6 Over · F7 Out · Shift+F6 Back · Shift+F8 Replay.
6. A page: open `pb_pages/demo/summary.ts`, click line 10, and send `GET /demo/summary?t=my%20notes`. F5 steps into
   `pb_pages/demo/_private/fmt.js`.

The demo app has `GET /api/hello/{name}` (with a helper in `lib/greet.js`), `POST /api/notes` (writes a record),
`GET /api/notes/summary` and `GET /api/notes/stats` (`map`, `filter`, `reduce` on records), plus an `onRecordCreate`
hook for `notes`. `pb_hooks/notes_more.pb.js` has routes shaped like a real app's, for the dry run: a global
`routerUse(new Middleware(…))`, `POST /api/notes/secure` (behind `$apis.requireSuperuserAuth()`), an `async`
`POST /api/notes/slow`, `POST /api/notes/backup` (an HTTP call to `DEMO_PING_URL`, and a file written and removed:
what a rollback can't undo), and `PATCH` / `DELETE /api/notes/{id}`. Its pages: the endpoints `/demo/notes?q=milk` and `/demo/summary?t=…` (`import`/`export`, `load` +
`get`, a `_private/` module), the page `/test/test?name=Ana` (`test.ts` with `load`, and the template `test.ejs`), and
a global middleware in `pb_pages/_private/middleware.ts`.

### Adding it to an existing PocketOne app

For hooks you only need:

- `pb_hooks/00_dbg.pb.js`: the recorder. It must load before your other hook files (they load in name order), since
  it wraps the functions they register their handlers with.
- `pb_pages/debug/`: the debugger, served by PocketOne's PocketPages at `/debug/`. It needs nothing from your own
  `pb_pages` (no `+config.js`, auth plugin or layout changes): it signs superusers in with its own cookie
  (`dbg_auth`, HttpOnly, path `/debug`).

For pages, also `pb_pages/+middleware.ts`. It runs first for every page and hands each run to the recorder. A
folder can have only one `+middleware`, so if your app already has a root `+middleware.js` / `.ts`, move its code
to `pb_pages/_private/middleware.ts` (a default export, `(ctx, next) => …`): the debugger's `+middleware.ts` runs it,
and it's recorded and replayed with the page. With no middleware of your own, that file is just
`export default (ctx, next) => next()`. Without the debugger, `+middleware.ts` just runs your middleware:

```ts
import middleware from "./_private/middleware"

export default typeof __dbg === "object" ? __dbg.page(middleware) : middleware
```

Remove these again to turn the debugger off completely (and put your middleware back as `pb_pages/+middleware.ts`).

## Files

| Path | What |
|---|---|
| `pb_hooks/00_dbg.pb.js` | The recorder. Wraps `routerAdd`, `cronAdd` and every `on*()`. Records only while a debugger tab sends heartbeats; with **Only me**, only requests with the tab's `dbg` cookie or `X-Dbg` header, or from a superuser. Keeps the last 50 recordings in memory and exposes them to the pages as `globalThis.__dbg` (pages run in the same JS VM). Runs a dry run in a transaction that is rolled back. |
| `pb_pages/+middleware.ts` | Runs first for every page and endpoint: `__dbg.page(middleware)` records the run (your middleware, `load`, the method's handler, the template). Read-only in the debugger, but replayed, since it runs your middleware. |
| `pb_pages/debug/+middleware.js` | Superusers only (the `dbg_auth` cookie or an `Authorization` header), no layouts, `no-store`. |
| `pb_pages/debug/login/index.ts`, `logout.ts` | Sign in and out (`login/index.ejs` is the form). |
| `pb_pages/debug/index.ejs` | The page. |
| `pb_pages/debug/api/files.ts`, `recordings.ts`, `presence.ts` | JSON for the page: the hook and page files with their sources, the recordings, the heartbeat. |
| `pb_pages/debug/api/suggest.ts` | Suggest examples: the routes, the app's text models, and the question to the model you pick with `$llm` (in the background). |
| `pb_pages/debug/_private/replay.js` | The replay engine: the fakes, the instrumentation (acorn), the tracer, and the inspector for variables and Evaluate. For pages also a fake `ctx`, Pages' `require` (`_private/` folders), and `import` / `export` as CommonJS (on the same lines). |
| `pb_pages/debug/_private/debugger.js`, `debugger.css` | The UI. `index.ejs` writes these three files into the page, so only a signed-in superuser gets them (`_private/` is never served). |
| `pb_pages/debug/_private/acorn.js`, `acorn.LICENSE` | [acorn](https://github.com/acornjs/acorn) 8.19.0, the JavaScript parser the replay and the syntax highlighting use: `dist/acorn.js` from the npm package, unchanged, and its MIT license. Included so there's nothing to install and the debugger works offline. |
| `tests/engine.cjs` | Replays every recording of a running app in Node: `EMAIL=… PASSWORD=… node tests/engine.cjs`. Uses the same `acorn.js`, so there's nothing to install. |
| `tests/browsers.mjs` | Tests the whole flow in Chrome, Firefox or Safari on macOS, with real key presses: `BROWSER=chrome` (or `firefox`, `safari`) `EMAIL=… PASSWORD=… node tests/browsers.mjs`. Nothing to install: it uses the browser's built-in WebDriver (for Safari, turn it on once with `sudo safaridriver --enable`). It clears the recordings and creates a note, so use it on the demo app. It covers the dry run on each kind of demo route (rolled back, refused, a 401 before the handler, what wasn't undone, the real-run dialog). It listens on 127.0.0.1:8099 for the backup route's HTTP call. `URL=…` for another server, e.g. PocketOne alpha.14 (`pockethost serve --http 127.0.0.1:8096 --dir <a copy of pb_data>`). |
| `pb_hooks/main.pb.js`, `pb_hooks/notes_more.pb.js`, `pb_hooks/lib/greet.js`, `pb_migrations/` | The demo app. |
| `pb_pages/_private/middleware.ts`, `pb_pages/demo/`, `pb_pages/test/` | The demo app's pages: a global middleware, two endpoints, and a page with a template. |
| `docs/demo.gif`, `docs/screenshot.jpg` | The pictures in this README. |

## Tested with

| | Version |
|---|---|
| PocketOne | **0.0.1-alpha.13** (PocketBase 0.42.3, PocketPages 0.2.0), the release binary for macOS (darwin/amd64), and **0.0.1-alpha.14** (`pockethost` 5.0.0-alpha.12 from Homebrew, the version PocketHost runs): in both, `tests/browsers.mjs` 29/29 in Chrome 158 and Firefox 145, 28/28 + 1 known in Safari 26.6.2; `tests/engine.cjs` all recordings, hooks and pages, "same as on the server" (2026-11-28). Before: 0.0.1-alpha.9 |
| Browsers | **Google Chrome 158** (158.0.8127.37, V8), **Firefox 145.0** (SpiderMonkey), **Safari 26.6.2** (JavaScriptCore), on macOS. The replay runs in the browser's JS engine, not in PocketOne's QuickJS |
| acorn | 8.19.0, included |
| Node | 24.22.1, for `tests/engine.cjs` |
| PocketHost | an instance on PocketHost's PocketOne (`X-Powered-By: Pocker 0.0.1-dev+7da9aa9f`), 2026-11-21, in Chrome: async routes with `$wasm` (Go, Rust and WAT modules, an error, a module's examples) recorded, paused after the `await`, and replayed "same as on the server" |

In each browser: sign-in, recording (also a hook inside a hook), replay "same as on the server", breakpoints, all
the step keys (F5, F6, F7, F8, Shift+F6, Shift+F8), Evaluate, a dry run, saved examples (save, import, delete; not Export's download), pages (a breakpoint in `summary.ts`, Step Into its `_private/` module, a page with a template), and the hook files named `pb_hooks/…` in the browser's
developer tools (`tests/browsers.mjs` in all three, plus a check by hand). On a Mac keyboard you may have to hold **fn** for the F keys.

PocketOne is still in alpha: a newer release can change what hooks see, so the recorder and the replay may need
updates.

## Limitations

- **PocketOne only.** The recorder relies on all hooks and pages sharing one JS VM, and the UI on PocketPages. For
  plain PocketBase (e.g. a PocketHost instance that doesn't run PocketOne) see
  [the earlier version](#earlier-version-plain-pocketbase).
- **CommonJS `.js` hook files only** for now (not `.pb.mjs` or `.pb.ts`). The replay runs in the browser's JS engine,
  not QuickJS. That rarely matters for hook code.
- **Pages: `.ts` files in plain JavaScript.** `import` / `export` work, TypeScript type annotations don't yet (the
  replay parses JavaScript only). Templates (`.ejs`, `.ets`, `.md`, `.jsx`, `.tsx`) are listed but not replayed: what a
  template reads on the server is counted as the template's. A page module's top-level code runs once per server
  (Pages keeps the module), so the replay gives it stand-ins and doesn't step through it. Dry run is for hook
  routes only. `ctx.include` and `ctx.resolve` aren't recorded: the replay loads the module itself.
- **Go objects show a snapshot** taken when the handler first got them, e.g. a record before its `set()` calls.
- **Evaluate** runs in the browser. A Go method the handler called gives its recorded answer, which may be from later
  in the run (e.g. `record.get("text")` before `$app.save()` shows the value after the save hooks). Properties the
  handler never read come from the snapshot. Methods it never called aren't available.
- **Not recorded yet:** middlewares (`routerUse` and a route's own middlewares), and the classes whose objects go back
  to Go: the error classes (`BadRequestError`, …) and `Middleware`. The replay has stand-ins for them: a thrown
  `BadRequestError("text is required")` gives the same error as on the server ("Text is required."), and
  `routerUse(new Middleware(…))` loads. A hook file whose top-level code fails in the browser (e.g. it reads
  `process.env`) is skipped with a note, and the other files' handlers still replay.
  The replay skips a route's middlewares: what top-level code gets from Go while the hook files load (e.g.
  `$apis.requireSuperuserAuth()` passed to `routerAdd`) is a stand-in that does nothing. One exception:
  `$os.readDir` lists the replay's copy of `pb_hooks` (code files only), so hooks registered from a folder listing
  load. `$os.readFile` there is still a stand-in.
- **Go values inside your own objects** (e.g. `e.json(200, { out })`, where `out` came from Go) are shown by their
  path in the Recorded tab and the response, like `"out": "@$wasm.run.async(…).await"`, not by their content.
- **Async handlers:** other requests can run during an `await` and see the recorder's wrapped globals, so they may
  be recorded into the wrong run.
- **Dry run** works only for `routerAdd` handlers that aren't `async`: after an `await`, PocketOne gives `$app` back
  its real app, so the rest would write outside the transaction. A handler that isn't `async` but returns a promise
  isn't detected: what it does after its first `await` is saved.
- **Recordings live in memory**: a restart or a hooks reload (e.g. after you edit a hook file) clears them.
- **One step per line in each function**: a breakpoint on `const items = records.map((r) => r.id)` stops at the
  statement, then once in the callback for each element, but two statements of the same function on one line are
  one step. An arrow's expression body after a comment (`(r) => /* … */ r.id`) has no step.
- **Safari:** an error's stack trace (e.g. `new Error().stack` in Evaluate) has no file name for hook code, because
  Safari doesn't use `//# sourceURL` there. Web Inspector does show the files as `pb_hooks/…`.

## Security

A debugger has to see everything your hooks do, so here is what this one does, and how you can check it.

**Only superusers.** Everything under `/debug/` except the sign-in page needs a superuser (`+middleware.js`). The
debugger's code is in `pb_pages/debug/_private/`, which PocketPages never serves, and `index.ejs` writes it into
the page: someone who isn't signed in gets only the sign-in form. You can check:
`curl -i http://127.0.0.1:8094/debug/_private/replay.js` returns 404.

**The recorder** (`pb_hooks/00_dbg.pb.js`) wraps your handlers and the Go objects they use (`e`, `$app`, the other
`$` globals; for pages, through `pb_pages/+middleware.ts`, the parts of `ctx`) and writes down every answer they
give, including request headers, cookies, bodies and records. It:

- records only while a superuser's debugger tab is open (it sends a heartbeat; recording stops 90 s after the last
  one). With **Only me**, only that tab's requests and superusers' requests are recorded. With **Everyone**, every
  handler run is recorded, other people's requests too.
- keeps the last 50 recordings in memory only: nothing is written to disk or to the database, and a restart clears
  them.
- never sends anything anywhere: it doesn't use `$http`, `$os` or files. The recordings are in
  `globalThis.__dbg`, and the debugger's pages show them only to a signed-in superuser. (Your own hook and page code
  runs in the same JS VM, so it could read them too, like anything else there.)
- masks the `Authorization`, `Cookie` and `Set-Cookie` headers in the views.
- **masks tokens in the whole recording**: what the handler reads from a cookie or from an `Authorization`, `Cookie`
  or `X-Dbg` header, and every JWT anywhere in the recording, become `‹token 1 masked›`, `‹token 2 masked›`, …: in
  the answers and also in later calls that get them (e.g. `findAuthRecordByToken("‹token 1 masked›", "auth")`).
  The same mask is used everywhere, so the replay, which passes the masked answer on, still matches. For
  `Bearer eyJ…` only the token part is masked.
- **masks secrets in the whole recording** before a page can see it: private keys in PEM (`-----BEGIN … PRIVATE
  KEY-----`) become `‹private key masked›`, and the values of environment variables whose names say they are secret
  (`…KEY`, `…SECRET`, `…TOKEN`, `…PASSWORD`, e.g. a master key your hooks read with `process.env`) become
  `‹NAME masked›`, wherever they appear: in answers, in the arguments of a call (e.g. the input of a `$wasm` call),
  in the event's snapshot. To know what to mask, it reads `process.env` when a recording ends. The replay then gets
  the mask instead of the value, so a handler that uses a secret can replay differently from the server from that
  step on.

**Suggest examples** is the only part that sends anything out, and only when you click **Ask**: it sends the
route's hook file and the hook files it requires (no recordings, no data) to the model you pick, through a provider
your app is set up with in Settings → LLM (your own API key's provider, or your host's). The panel names it before
you ask. The answer is treated as untrusted: every example is checked like an import (paths
on this server only), shown as text, and saved only if you pick it.

**`eval` and `with`.** Security scanners flag them, so here is why they are there. The replay (`replay.js`) runs
**your own hook files, in your own browser**: it reads them from your server, adds the step probes in memory and
runs them with an indirect `eval`, inside `with` (that's how the hooks see the fake `$app`, `e` and the other
globals). Evaluate runs what you type, in the paused frame. Nothing in the replay sends requests: Go values answer
from the recording. `tests/engine.cjs` does the same in Node with `vm.runInThisContext`; it only connects to the URL
you give it (default `http://127.0.0.1:8094`) and reads the credentials from environment variables.

**acorn.** `pb_pages/debug/_private/acorn.js` is a copy of [acorn](https://github.com/acornjs/acorn) 8.19.0
(`dist/acorn.js` from the npm package, MIT, unchanged; its license is in `acorn.LICENSE`). Check that it's the
original:

```sh
curl -s https://cdn.jsdelivr.net/npm/acorn@8.19.0/dist/acorn.js | shasum -a 256
shasum -a 256 pb_pages/debug/_private/acorn.js
# both: b95392d79457d0357555c5ed3e56302d074b92dff119bcf3b44179500b10e9df
```

The page loads nothing from other sites.

Don't leave `00_dbg.pb.js`, `pb_pages/debug/` and the `__dbg.page(...)` in `pb_pages/+middleware.ts` on a
production app you aren't debugging.

## Earlier version (plain PocketBase)

This project started as [pb-hooks-debugger](https://github.com/octavonu/pb-hooks-debugger) (now archived), which runs
on any PocketBase with JS hooks, including PocketHost. It puts probes into your hook files (**Enable debug**) and
pauses the real request on the server with `sleep()`.

## License

[MIT](LICENSE)
