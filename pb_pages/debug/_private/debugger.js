// Hooks Debugger v2: the page. The file tree, tabs, code view, variables tree, call stack, request runner, splitters
// and idle mode come from v1. What's new: nothing runs or pauses on the server. You pick a recording (made by
// pb_hooks/00_dbg.pb.js while this tab is open) and the browser replays it (_private/replay.js): stepping moves through
// the replay's trace, so you can also step back, and the variables and Evaluate come from replaying up to that step.
"use strict"

const $ = (id) => document.getElementById(id)
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c])
const baseName = (path) => path.slice(path.lastIndexOf("/") + 1)

const state = {
  files: [], // { name, source, readonly, replay }
  globals: [],
  file: null, // { name, source, readonly, replay }
  analysis: null, // { probes, classes }
  analyses: new Map(),
  tabs: [],
  open: new Set(["pb_hooks", "pb_pages"]), // folders shown open: only the two top ones at first; an opened file's too
  filter: "", // the Files filter: only paths with this text (case ignored), with their folders open
  filterClosed: new Set(), // folders closed by hand while a filter is set
  expanded: new Set(),
  breakpoints: [], // { file, line }, kept in this browser
  recs: [], // the list (summaries)
  latest: 0,
  rec: null, // the recording being replayed (with its log)
  trace: null, // the first replay: { steps, response, error, same, misses, unused, used }
  cur: 0, // the step shown (1-based); trace.steps.length + 1 = finished
  view: null, // what the replay saw at `cur`: { stack, locals, used }
  frameSel: 0,
  busy: false,
}

let toastTimer
function toast(msg, ms = 3500) {
  $("toast").textContent = msg
  $("toast").hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => ($("toast").hidden = true), ms)
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    credentials: "same-origin",
    headers: options.body ? { "Content-Type": "application/json" } : {},
    body: options.body ? JSON.stringify(options.body) : undefined,
  })
  if (res.status === 401) {
    location.href = "/debug/login"
    throw new Error("signed out")
  }
  const data = await res.json().catch(() => null)
  if (!res.ok) throw new Error((data && data.message) || `HTTP ${res.status}`)
  return data
}

/* ------------------------------------------------------------------ */
/* Record for: Only me / Everyone (heartbeats, as v1's presence)        */
/* ------------------------------------------------------------------ */

const TAB_ID = Math.random().toString(36).slice(2) + Date.now().toString(36)
const TOKEN = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("")
const HEARTBEAT_MS = 5000
let heartbeatTimer = null
let recordFor = "me"

function setRecordFor(value) {
  recordFor = value === "all" ? "all" : "me"
  $("pause-for").querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.v === recordFor)))
}

function setTokenCookie() {
  const secure = location.protocol === "https:" ? "; Secure" : ""
  document.cookie = `dbg=${TOKEN}; path=/; SameSite=Lax${secure}`
}

function clearTokenCookie() {
  if (document.cookie.split("; ").includes(`dbg=${TOKEN}`)) document.cookie = "dbg=; path=/; max-age=0"
}

async function heartbeat() {
  setTokenCookie()
  try {
    const r = await api("/debug/api/presence", { method: "POST", body: { tab: TAB_ID, token: TOKEN, all: recordFor === "all" } })
    setConn(true)
    if (r.latest !== state.latest) await loadRecs()
  } catch {
    setConn(false)
  }
}

function startHeartbeat() {
  clearInterval(heartbeatTimer)
  heartbeat()
  heartbeatTimer = setInterval(heartbeat, HEARTBEAT_MS)
}

function stopHeartbeat() {
  if (!heartbeatTimer) return
  clearInterval(heartbeatTimer)
  heartbeatTimer = null
  clearTokenCookie()
  try {
    fetch("/debug/api/presence", {
      method: "POST", keepalive: true, credentials: "same-origin",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tab: TAB_ID, bye: true }),
    })
  } catch {}
}

window.addEventListener("pagehide", stopHeartbeat)
window.addEventListener("pageshow", (e) => {
  if (e.persisted && !idle) startHeartbeat()
})

function setConn(on) {
  $("conn-dot").classList.toggle("on", on)
  $("conn-text").textContent = on ? "recording" : idle ? "idle" : "reconnecting…"
}

/* ------------------------------------------------------------------ */
/* Breakpoints (in this browser)                                       */
/* ------------------------------------------------------------------ */

const BP_KEY = "dbg2.breakpoints"
try {
  state.breakpoints = JSON.parse(localStorage.getItem(BP_KEY) || "[]")
} catch {}
const saveBreakpoints = () => {
  try {
    localStorage.setItem(BP_KEY, JSON.stringify(state.breakpoints))
  } catch {}
}
const isBreakpoint = (file, line) => state.breakpoints.some((b) => b.file === file && b.line === line)

function toggleBreakpoint(line) {
  if (!state.file || !state.analysis.probes.has(line)) return
  if (isBreakpoint(state.file.name, line)) state.breakpoints = state.breakpoints.filter((b) => !(b.file === state.file.name && b.line === line))
  else state.breakpoints.push({ file: state.file.name, line })
  saveBreakpoints()
  renderCode()
  renderBreakpoints()
}

function removeBreakpoint(bp) {
  state.breakpoints = state.breakpoints.filter((b) => !(b.file === bp.file && b.line === bp.line))
  saveBreakpoints()
  renderBreakpoints()
  if (state.file) renderCode()
}

/* ------------------------------------------------------------------ */
/* Syntax highlighting (acorn tokenizer), as v1                        */
/* ------------------------------------------------------------------ */

function tokenClasses(src) {
  const ranges = []
  const tt = acorn.tokTypes
  try {
    const tokenizer = acorn.tokenizer(src, {
      ecmaVersion: "latest", allowReturnOutsideFunction: true, allowHashBang: true,
      onComment: (block, text, start, end) => ranges.push([start, end, "t-com"]),
    })
    for (const tok of tokenizer) {
      let cls = null
      if (tok.type.keyword) cls = "t-kw"
      else if (tok.type === tt.string || tok.type === tt.template) cls = "t-str"
      else if (tok.type === tt.num) cls = "t-num"
      else if (tok.type === tt.regexp) cls = "t-re"
      if (cls) ranges.push([tok.start, tok.end, cls])
    }
  } catch {}
  return ranges.sort((a, b) => a[0] - b[0])
}

function analysisOf(file) {
  if (!state.analyses.has(file.name)) {
    let probes = new Map()
    try {
      if (file.replay && !file.readonly) probes = DbgReplay.analyze(file.source).probes
    } catch {}
    state.analyses.set(file.name, { probes, classes: tokenClasses(file.source) })
  }
  return state.analyses.get(file.name)
}

/* ------------------------------------------------------------------ */
/* Files: tree, tabs, code (as v1)                                     */
/* ------------------------------------------------------------------ */

const LOCK_ICON = '<svg class="lock" viewBox="0 0 16 16" fill="currentColor" aria-label="read-only"><path d="M4.5 7V5a3.5 3.5 0 0 1 7 0v2h.5a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1zm1.6 0h3.8V5a1.9 1.9 0 0 0-3.8 0z"/></svg>'
const DIR_ICON = '<svg class="ico dir" viewBox="0 0 16 16" fill="currentColor"><path d="M1.5 3.5A1 1 0 0 1 2.5 2.5h3.6l1.5 1.5h5.9a1 1 0 0 1 1 1v7.5a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1z"/></svg>'
const FILE_ICON = '<svg class="ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M3.5 1.5h6l3 3v10h-9z"/><path d="M9.5 1.5v3h3"/></svg>'

// Two folders at the top, as on disk: pb_hooks (whose files are named without it, e.g. "main.pb.js") and pb_pages
// (named with it, e.g. "pb_pages/demo/notes.ts"). Only the tree adds "pb_hooks/".
function buildTree(files) {
  const root = { dirs: new Map(), files: [] }
  files.forEach((f) => {
    let node = root
    const shown = f.name.startsWith("pb_pages/") ? f.name : "pb_hooks/" + f.name
    shown.split("/").slice(0, -1).forEach((part) => {
      if (!node.dirs.has(part)) node.dirs.set(part, { dirs: new Map(), files: [] })
      node = node.dirs.get(part)
    })
    node.files.push(f)
  })
  return root
}

// a pb_pages template (page, layout, partial): listed, not replayed yet
const isTemplate = (name) => name.startsWith("pb_pages/") && /\.(ejs|ets|md|jsx|tsx)$/.test(name)

// a folder whose files are all read-only (pb_pages/debug) gets a lock too
const allReadonly = (node) => node.files.every((f) => f.readonly) && [...node.dirs.values()].every(allReadonly) && (node.files.length > 0 || node.dirs.size > 0)

function renderTreeNode(ul, node, prefix) {
  ;[...node.dirs.keys()].sort((a, b) => a.localeCompare(b)).forEach((dir) => {
    const path = prefix + dir
    const open = state.filter ? !state.filterClosed.has(path) : state.open.has(path)
    const li = document.createElement("li")
    const btn = document.createElement("button")
    btn.className = "folder"
    btn.title = path
    btn.setAttribute("aria-expanded", open)
    const locked = allReadonly(node.dirs.get(dir))
    if (locked) {
      btn.title = `${path} (read-only: part of the debugger)`
      btn.classList.add("ro")
    }
    btn.innerHTML = `<span class="tw">${open ? "▾" : "▸"}</span>${DIR_ICON}<span class="fname">${esc(dir)}</span>${locked ? LOCK_ICON : ""}`
    btn.addEventListener("click", () => {
      const set = state.filter ? state.filterClosed : state.open
      if (open === !state.filter) set.delete(path)
      else set.add(path)
      renderFiles()
    })
    const sub = document.createElement("ul")
    sub.className = "files"
    sub.hidden = !open
    renderTreeNode(sub, node.dirs.get(dir), path + "/")
    li.append(btn, sub)
    ul.append(li)
  })
  node.files.forEach((f) => {
    const li = document.createElement("li")
    const btn = document.createElement("button")
    btn.className = [state.file && state.file.name === f.name && "active", f.readonly && "ro"].filter(Boolean).join(" ")
    btn.title = f.readonly
      ? `${f.name} (read-only: part of the debugger)`
      : f.replay
        ? f.name
        : f.wasm
          ? `${f.name} (a WASM module: binary, not replayed)`
          : isTemplate(f.name)
          ? `${f.name} (a template: not replayed yet)`
          : `${f.name} (can't be replayed yet: only CommonJS .js files)`
    btn.innerHTML = `${FILE_ICON}<span class="fname">${esc(baseName(f.name))}</span>${f.readonly ? LOCK_ICON : ""}`
    btn.addEventListener("click", () => openFile(f.name))
    li.append(btn)
    ul.append(li)
  })
}

// a file's path as the tree shows it: pb_hooks/… or pb_pages/…
const treePath = (name) => (name.startsWith("pb_pages/") ? name : "pb_hooks/" + name)

function renderFiles() {
  const q = state.filter.toLowerCase()
  const shown = q ? state.files.filter((f) => treePath(f.name).toLowerCase().includes(q)) : state.files
  $("files").innerHTML = ""
  renderTreeNode($("files"), buildTree(shown), "")
  if (!shown.length) $("files").innerHTML = `<li class="muted pad">${state.files.length ? "No file matches." : "No files."}</li>`
  renderTabs()
}

function setFilter(text) {
  state.filter = String(text || "").trim()
  state.filterClosed.clear()
  if ($("file-filter").value.trim() !== state.filter) $("file-filter").value = state.filter
  $("filter-clear").hidden = !state.filter
  renderFiles()
}

// the folders that lead to a file are opened (for when there's no filter)
function revealFile(name) {
  const parts = treePath(name).split("/").slice(0, -1)
  parts.forEach((_, i) => state.open.add(parts.slice(0, i + 1).join("/")))
}

// A link from another page: /debug/?filter=<text>&open=<file>&line=<n>. open: a path under pb_hooks as the tree shows
// it (flows/aza/order-obi.flow.js; a leading pb_hooks/ is fine), or pb_pages/…. A file that isn't there: ignored.
function fromUrl() {
  const q = new URLSearchParams(location.search)
  if (q.has("filter")) setFilter(q.get("filter"))
  let name = (q.get("open") || "").replace(/^\/+/, "").replace(/^pb_hooks\//, "")
  if (!name || !state.files.some((f) => f.name === name)) return false
  openFile(name, Number(q.get("line")) || undefined)
  return true
}

function topFrame() {
  return state.view && state.view.stack[0]
}

function renderTabs() {
  const bar = $("tabs")
  bar.innerHTML = ""
  bar.hidden = !state.tabs.length
  const paused = topFrame()
  state.tabs.forEach((name) => {
    const f = state.files.find((x) => x.name === name)
    const tab = document.createElement("div")
    tab.className = ["tab", state.file?.name === name && "active", paused?.file === name && "paused"].filter(Boolean).join(" ")
    tab.title = name
    tab.innerHTML = `${f?.readonly ? LOCK_ICON : ""}<span>${esc(baseName(name))}</span><button class="tx" title="Close" aria-label="Close ${esc(name)}">×</button>`
    tab.addEventListener("click", (e) => {
      if (e.target.closest(".tx")) closeTab(name)
      else if (state.file?.name !== name) openFile(name)
    })
    bar.append(tab)
  })
}

function closeTab(name) {
  const i = state.tabs.indexOf(name)
  if (i === -1) return
  state.tabs.splice(i, 1)
  if (state.file?.name === name) {
    const next = state.tabs[Math.min(i, state.tabs.length - 1)]
    if (next) return openFile(next)
    state.file = null
    state.analysis = null
    $("toolbar").hidden = true
    $("code").innerHTML = '<p class="empty-state">Pick a file on the left.</p>'
    renderFiles()
    return
  }
  renderTabs()
}

function openFile(name, line) {
  const file = state.files.find((f) => f.name === name)
  if (!file) return toast(`No file ${name}`)
  state.file = file
  state.analysis = analysisOf(file)
  if (!state.tabs.includes(name)) state.tabs.push(name)
  revealFile(name)
  renderFiles()
  renderCode()
  if (line) scrollToLine(line)
}

function renderCode() {
  const code = $("code")
  if (!state.file) return
  const { source } = state.file
  const { probes, classes } = state.analysis
  const bpLines = new Set(state.breakpoints.filter((b) => b.file === state.file.name).map((b) => b.line))
  const stack = state.view ? state.view.stack : []
  const top = stack[0]
  const sel = state.frameSel > 0 ? stack[state.frameSel] : null
  const pausedLine = top && top.file === state.file.name ? top.line : null
  const frameLine = sel && sel.file === state.file.name ? sel.line : null

  const lines = source.split("\n")
  let pos = 0, ri = 0
  const html = lines.map((text, i) => {
    const lineStart = pos, lineEnd = pos + text.length
    pos = lineEnd + 1
    let out = "", cur = lineStart
    while (ri < classes.length && classes[ri][1] <= lineStart) ri++
    for (let j = ri; j < classes.length && classes[j][0] < lineEnd; j++) {
      const [s, e, cls] = classes[j]
      const a = Math.max(s, lineStart), b = Math.min(e, lineEnd)
      if (a < cur) continue
      out += esc(source.slice(cur, a)) + `<span class="${cls}">${esc(source.slice(a, b))}</span>`
      cur = b
    }
    out += esc(source.slice(cur, lineEnd))
    const n = i + 1
    const cls = ["ln", probes.has(n) && "can", bpLines.has(n) && "bp", pausedLine === n && "paused", frameLine === n && "frame"].filter(Boolean).join(" ")
    return `<div class="${cls}" data-line="${n}"><span class="gut">${n}</span><span class="src">${out || " "}</span></div>`
  })
  code.innerHTML = html.join("")

  $("toolbar").hidden = false
  $("file-name").textContent = state.file.name
  $("file-hint").textContent = state.file.readonly
    ? "Read-only: this file is part of the debugger."
    : !state.file.replay
      ? state.file.wasm
        ? "A WASM module: binary, so this is what it says about itself. Calls to it are recorded and their answers replayed."
        : isTemplate(state.file.name)
        ? "A template: not replayed yet. The page's .ts code is; what the template reads is shown as the template's."
        : "Can't be replayed yet (only CommonJS .js files)."
      : probes.size
        ? "Click a line number to toggle a breakpoint. Nothing changes on the server."
        : "No code inside functions (handlers) to put breakpoints on."
}

function scrollToLine(line) {
  const el = document.querySelector(`.ln[data-line="${line}"]`)
  if (el) el.scrollIntoView({ block: "center", behavior: "smooth" })
}

function renderBreakpoints() {
  const list = $("bplist")
  list.innerHTML = ""
  $("bp-count").textContent = state.breakpoints.length ? String(state.breakpoints.length) : ""
  if (!state.breakpoints.length) {
    list.innerHTML = '<li class="muted">None. Click a line number.</li>'
    return
  }
  ;[...state.breakpoints]
    .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)
    .forEach((bp) => {
      const li = document.createElement("li")
      li.innerHTML = `<span style="color:var(--bp)">●</span><a>${esc(bp.file)}:${bp.line}</a><button class="x" title="Remove">✕</button>`
      li.querySelector("a").addEventListener("click", () => openFile(bp.file, bp.line))
      li.querySelector(".x").addEventListener("click", () => removeBreakpoint(bp))
      list.append(li)
    })
}

/* ------------------------------------------------------------------ */
/* Variables (tree table, as v1)                                       */
/* ------------------------------------------------------------------ */

const plainType = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v)
const EVENT_KEYS = ["record", "collection", "auth", "request", "requestEvent"]

function eventOrder(entries) {
  const keys = entries.map(([k]) => k)
  if (!keys.includes("request") && !keys.includes("requestEvent") && !keys.includes("record")) return entries
  const rank = (k) => (EVENT_KEYS.includes(k) ? EVENT_KEYS.indexOf(k) : EVENT_KEYS.length)
  return [...entries].sort((a, b) => rank(a[0]) - rank(b[0]))
}

function previewOf(value, type) {
  if (value === null) return "null"
  if (Array.isArray(value)) return `Array(${value.length})`
  if (typeof value === "object") {
    const keys = eventOrder(Object.entries(value)).map(([k]) => k)
    return "{" + keys.slice(0, 5).join(", ") + (keys.length > 5 ? ", …" : "") + "}"
  }
  if (typeof value === "string" && type === "string" && !/^[‹ƒ]/.test(value)) return JSON.stringify(value)
  return String(value)
}

function renderVarRows(container, entries, depth, prefix) {
  entries.forEach(([name, value, type]) => {
    const path = prefix + "/" + name
    const complex = value !== null && typeof value === "object" && Object.keys(value).length > 0
    const open = complex && state.expanded.has(path)
    const row = document.createElement("div")
    row.className = ["vt-row", complex && "can", type === "error" && "err"].filter(Boolean).join(" ")
    row.style.setProperty("--d", depth)
    if (complex) row.dataset.path = path
    const preview = previewOf(value, type)
    row.innerHTML = `<span class="vt-name"><span class="tw">${complex ? (open ? "▾" : "▸") : ""}</span>${esc(name)}</span><span class="vt-val"></span><span class="vt-ty"></span>`
    row.querySelector(".vt-val").textContent = preview
    row.querySelector(".vt-val").title = preview
    row.querySelector(".vt-ty").textContent = type
    row.querySelector(".vt-ty").title = /^[*\[]|map\[/.test(type) ? `${type}: a Go value, as recorded when the handler first got it` : type
    container.append(row)
    if (open) {
      const children = Array.isArray(value)
        ? value.map((v, i) => [String(i), v, plainType(v)])
        : eventOrder(Object.entries(value)).map(([k, v]) => [k, v, plainType(v)])
      renderVarRows(container, children, depth + 1, path)
    }
  })
}

function renderVars() {
  const vars = $("vars")
  if (!state.view) {
    vars.innerHTML = `<p class="muted pad">${state.trace ? "The replay has finished." : "Shown while a replay is paused."}</p>`
    return
  }
  const entries = Object.entries(state.view.locals || {}).map(([k, v]) => [k, v.value, v.type])
  if (!entries.length) {
    vars.innerHTML = '<p class="muted pad">No local variables in scope.</p>'
    return
  }
  const scroll = $("pane-vars").scrollTop
  vars.innerHTML = '<div class="vt-head"><span>Name</span><span>Value</span><span>Type</span></div>'
  renderVarRows(vars, entries, 0, "")
  $("pane-vars").scrollTop = scroll
}

function renderValue(v) {
  const wrap = document.createElement("details")
  wrap.className = "var"
  const isComplex = v.value !== null && typeof v.value === "object"
  const preview = isComplex ? JSON.stringify(v.value) : previewOf(v.value, v.type)
  wrap.innerHTML = `<summary><span class="ty">${esc(v.type)}</span> ${esc(preview.length > 120 ? preview.slice(0, 120) + "…" : preview)}</summary>`
  if (isComplex || preview.length > 120) {
    const pre = document.createElement("pre")
    pre.textContent = isComplex ? JSON.stringify(v.value, null, 2) : preview
    wrap.append(pre)
  } else {
    wrap.classList.add("leaf")
  }
  return wrap
}

/* ------------------------------------------------------------------ */
/* Recordings                                                          */
/* ------------------------------------------------------------------ */

async function loadRecs() {
  try {
    state.recs = await api("/debug/api/recordings")
  } catch {
    return
  }
  state.latest = state.recs.length ? state.recs[0].id : 0
  renderRecs()
}

function renderRecs() {
  const ul = $("recs")
  if (!state.recs.length) {
    ul.innerHTML = `<li class="muted pad" style="font-size: .85rem">None yet. Recording starts when this page opens: earlier runs aren't recorded. Send a request below (or with the dbg cookie / X-Dbg header), or switch to Everyone.</li>`
    return
  }
  ul.innerHTML = state.recs
    .map((r) => {
      const t = new Date(r.at)
      return `<li><button data-id="${r.id}" class="${state.rec && state.rec.id === r.id ? "active" : ""}" title="${esc(r.key)}${r.where ? " · " + esc(r.where.file) + ":" + r.where.line : ""}">
        <span class="rt"><span class="kind">${esc(r.kind)}</span><b>${esc(r.title)}</b>${r.path ? " " + esc(r.path) : ""}</span>
        <span class="rs">#${r.id} · ${t.toLocaleTimeString()} · ${r.ms ?? "?"} ms · ${r.answers} answers${r.dry ? ' · <span class="dry">dry run</span>' : ""}${r.error ? ' · <span class="bad">error</span>' : ""}</span>
      </button></li>`
    })
    .join("")
  ul.querySelectorAll("button").forEach((b) => b.addEventListener("click", () => selectRec(Number(b.dataset.id))))
}

const replayFiles = () => Object.fromEntries(state.files.filter((f) => f.replay).map((f) => [f.name, f.source]))

async function selectRec(id) {
  try {
    state.rec = await api("/debug/api/recordings?id=" + id)
  } catch (err) {
    toast(err.message)
    return loadRecs()
  }
  $("console-out").innerHTML = ""
  renderRecs()
  await replay()
}

// The first replay: the whole run with its trace. Then go to the first breakpoint (or the first line).
async function replay() {
  if (!state.rec) return
  state.busy = true
  state.view = null
  try {
    state.trace = await DbgReplay.run(replayFiles(), state.rec, { globals: state.globals, hooksDir: state.hooksDir, trace: true })
  } catch (err) {
    state.trace = { steps: [], error: String(err), same: false, misses: [], unused: [], used: [], response: [] }
  }
  state.busy = false
  const steps = state.trace.steps
  const first = steps.findIndex((s) => isBreakpoint(s.file, s.line))
  if (!steps.length) return finish()
  await goTo(first === -1 ? 1 : first + 1)
}

// Show step i: replay up to it, look at the variables of the selected frame.
async function goTo(i, frame = 0) {
  const steps = state.trace.steps
  if (i < 1 || i > steps.length) return finish()
  state.cur = i
  state.frameSel = frame
  state.view = (await DbgReplay.run(replayFiles(), state.rec, { globals: state.globals, hooksDir: state.hooksDir, stopAt: i, frame })).inspect
  const f = state.view.stack[state.frameSel] || state.view.stack[0]
  if (!state.file || state.file.name !== f.file) openFile(f.file)
  else renderCode()
  renderSession()
  scrollToLine(f.line)
}

function finish() {
  state.cur = state.trace ? state.trace.steps.length + 1 : 0
  state.view = null
  state.frameSel = 0
  if (state.file) renderCode()
  renderSession()
}

const step = () => state.trace && state.trace.steps[state.cur - 1]

function next(pred) {
  const steps = state.trace.steps
  for (let j = state.cur; j < steps.length; j++) if (pred(steps[j])) return goTo(j + 1)
  return finish()
}

const cmd = {
  continue: () => next((s) => isBreakpoint(s.file, s.line)),
  into: () => goTo(state.cur + 1),
  over: () => {
    const d = step().depth
    return next((s) => s.depth <= d)
  },
  out: () => {
    const d = step().depth
    return next((s) => s.depth < d)
  },
  back: () => {
    const steps = state.trace.steps
    const at = state.cur > steps.length ? steps.length + 1 : state.cur
    const d = at > steps.length ? Infinity : steps[at - 1].depth
    for (let j = at - 2; j >= 0; j--) if (steps[j].depth <= d) return goTo(j + 1)
  },
}

async function run(name) {
  if (state.busy || !state.trace) return
  state.busy = true
  try {
    await cmd[name]()
  } catch (err) {
    toast(String(err))
  }
  state.busy = false
}

function renderSession() {
  const t = state.trace
  const paused = !!state.view
  const steps = t ? t.steps.length : 0
  const done = !!t && !paused
  $("btn-restart").disabled = !state.rec
  $("btn-continue").disabled = !paused
  $("btn-into").disabled = !paused
  $("btn-step").disabled = !paused
  $("btn-out").disabled = !paused || state.view.stack.length < 2
  $("btn-back").disabled = !t || state.cur <= 1
  $("btn-eval").disabled = !paused
  $("console-input").disabled = !paused

  const s = step()
  const st = $("state")
  if (!t) {
    st.textContent = "No recording"
    st.className = "state"
  } else if (paused) {
    st.innerHTML = `⏸ ${isBreakpoint(s.file, s.line) ? "Paused at breakpoint" : "Paused"} <span class="step">· step ${state.cur} of ${steps}</span>`
    st.className = "state paused"
  } else {
    st.innerHTML = t.same ? `✓ Finished: same as on the server <span class="step">· ${steps} steps</span>` : `✗ Finished: differs from the server <span class="step">· ${steps} steps</span>`
    st.className = "state " + (t.same ? "done" : "bad")
  }
  renderTabs()
  renderVars()
  renderLog()

  $("where").hidden = paused
  $("stack").hidden = !paused
  $("result").hidden = !done
  if (!t) {
    $("where").textContent = "Pick a recording on the left, or send a request below."
    return
  }
  if (paused) renderStack()
  else {
    $("where").textContent = `${state.rec.title}${state.rec.path ? " " + state.rec.path : ""}`
    renderResult()
  }
}

// A response as the replay wrote it (`e.json(200,{…})`, `ctx.res.json(…)`), with its JSON pretty-printed: one key
// per line. json: the JSON alone, for Copy (null if there's none to parse)
function prettyResponse(text) {
  const m = /^([^(]*\()(\d+,)?([[{][\s\S]*)\)$/.exec(text)
  if (m) {
    try {
      const json = JSON.stringify(JSON.parse(m[3]), null, 2)
      return { shown: `${m[1]}${m[2] || ""}${m[2] ? " " : ""}${json})`, json }
    } catch {}
  }
  return { shown: text, json: null }
}

const size = (n) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`)
// the response box: open unless the user folded it (remembered in this browser)
const RESP_KEY = "dbg2.responseOpen"
let responseOpen = localStorage.getItem(RESP_KEY) !== "0"

function renderResult() {
  const t = state.trace
  const parts = []
  // the response: one line (cut), click to open it pretty-printed in its own scroll box, with Copy
  if (t.response.length) {
    const all = t.response.map(prettyResponse)
    const raw = t.response.join(" ")
    parts.push(`<details class="resp"${responseOpen ? " open" : ""}><summary><span class="muted">Response:</span> <span class="resp-line">${esc(raw)}</span> <span class="muted resp-size">${size(raw.length)}</span></summary>` +
      `<div class="resp-body"><button class="resp-copy" type="button">Copy</button><pre>${esc(all.map((r) => r.shown).join("\n"))}</pre></div></details>`)
  }
  if (t.error) parts.push(`<div class="e">${esc(t.error)}${t.sameError ? ' <span class="muted">(the same on the server)</span>' : ""}</div>`)
  if (state.rec.error && !t.error) parts.push(`<div class="e">On the server: ${esc(state.rec.error)}</div>`)
  if (t.template) {
    parts.push(`<div class="muted">Template: ${esc(t.template.file.replace(/^pb_pages\//, ""))} ran on the server after the code above${t.template.answers ? ` and read ${t.template.answers} recorded answer(s)` : ""}. Templates aren't replayed yet.</div>`)
  }
  for (const x of t.loadErrors || []) parts.push(`<div class="muted">${esc(x.file)} couldn't load in the replay (its other handlers aren't there): ${esc(x.error)}</div>`)
  if (t.misses.length) parts.push(`<div class="e">Asked for something the server never answered (has the file changed since?): ${esc(t.misses[0])}</div>`)
  else if (t.unused.length) parts.push(`<div class="muted">${t.unused.length} recorded answer(s) not asked for (has the file changed since?)</div>`)
  $("result").innerHTML = parts.join("")
  const box = $("result").querySelector(".resp")
  if (box) {
    box.addEventListener("toggle", () => {
      responseOpen = box.open
      try {
        localStorage.setItem(RESP_KEY, responseOpen ? "1" : "0")
      } catch {}
    })
  }
  const copy = $("result").querySelector(".resp-copy")
  if (copy) {
    copy.addEventListener("click", async () => {
      const all = t.response.map(prettyResponse)
      const text = all.length === 1 && all[0].json ? all[0].json : all.map((r) => r.shown).join("\n")
      try {
        await navigator.clipboard.writeText(text)
        toast(all.length === 1 && all[0].json ? "Copied the response's JSON." : "Copied the response.")
      } catch {
        toast("Couldn't copy (the browser didn't allow it).")
      }
    })
  }
}

function renderStack() {
  const list = $("stack")
  list.innerHTML = ""
  state.view.stack.forEach((f, i) => {
    const li = document.createElement("li")
    li.className = i === state.frameSel ? "sel" : ""
    li.title = `${f.ctx} — ${f.file}:${f.line}`
    li.innerHTML = `<span class="mark">${i === 0 ? "▶" : ""}</span><span class="fn">${esc(f.ctx)}</span><span class="loc">${esc(baseName(f.file))}:${f.line}</span>`
    li.addEventListener("click", () => selectFrame(i))
    list.append(li)
  })
}

async function selectFrame(i) {
  if (!state.view || state.busy) return
  state.busy = true
  await goTo(state.cur, i)
  state.busy = false
}

const SECRET = /authorization|cookie|x-dbg/i
function renderLog() {
  const ol = $("log")
  if (!state.rec) {
    ol.innerHTML = '<li class="muted">Pick a recording.</li>'
    $("log-count").textContent = ""
    return
  }
  const used = new Set(state.view ? state.view.used : state.trace ? state.trace.used : [])
  $("log-count").textContent = String(state.rec.log.length)
  ol.innerHTML = state.rec.log
    .map((x, i) => {
      let a = x.err ? "throws " + x.err : x.go ? "‹" + x.go + "›" : x.ref ? "→ " + x.ref : x.u ? "undefined" : JSON.stringify(x.v)
      if (a === undefined) a = x.template ? "(the template starts here)" : ""
      if (SECRET.test(x.k) && a.length > 16) a = a.slice(0, 16) + "… (masked)"
      const long = (text) => (text.length > 240 ? ' long" title="Click to show all of it, or less' : "")
      return `<li class="${used.has(i) ? "used" : ""}"><span class="n">${i + 1}</span><span class="k${long(x.k)}">${esc(x.k)}</span><span class="a${long(a)}">${esc(a)}</span></li>`
    })
    .join("")
}

/* ------------------------------------------------------------------ */
/* Evaluate                                                            */
/* ------------------------------------------------------------------ */

function consoleLine(html) {
  const out = $("console-out")
  const div = document.createElement("div")
  div.innerHTML = html
  out.append(div)
  out.scrollTop = out.scrollHeight
  return div
}

async function evaluate(expr) {
  if (!state.view || !expr.trim()) return
  consoleLine(`<div class="q">${esc(expr)}</div>`)
  const slot = consoleLine('<span class="muted">…</span>')
  const res = await DbgReplay.run(replayFiles(), state.rec, { globals: state.globals, hooksDir: state.hooksDir, stopAt: state.cur, frame: state.frameSel, exprs: [expr] })
  const v = res.inspect.evals[0]
  slot.innerHTML = ""
  if (v.type === "error") slot.innerHTML = `<span class="e">${esc(v.value)}</span>`
  else slot.append(renderValue(v))
}

/* ------------------------------------------------------------------ */
/* Request runner (as v1)                                              */
/* ------------------------------------------------------------------ */

// The request runner only sends to this server. Returns { path } (path, query and hash on this server) or
// { error }. Accepts "/api/notes?x=1", or a full address on this server (made a path). Rejects everything else:
// other sites ("https://…", "//site/…"), a missing "/" ("www.site.de/…"), backslashes (browsers read "\\" as "/"),
// and spaces or control characters (the URL parser drops tabs and newlines, so "/<tab>/site" would be "//site").
function checkPath(input) {
  const raw = String(input ?? "").trim()
  const bad = (why) => ({ error: `${why} Use a path on this server, like /api/notes.` })
  if (!raw) return bad("No path.")
  if (/[\u0000-\u0020\u007f-\u00a0\u2028\u2029\\]/.test(raw)) return bad("Spaces, control characters and backslashes aren't allowed.")
  let url
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
    try {
      url = new URL(raw)
    } catch {
      return bad("Not a valid address.")
    }
    if (url.origin !== location.origin) return bad("Only this server, not other sites.")
  } else {
    if (!raw.startsWith("/")) return bad("A path starts with /.")
    if (raw.startsWith("//")) return bad("Only this server, not other sites.")
    try {
      url = new URL(raw, location.origin)
    } catch {
      return bad("Not a valid path.")
    }
    if (url.origin !== location.origin) return bad("Only this server, not other sites.")
  }
  return { path: url.pathname + url.search + url.hash }
}

// Asks before a real run, in the page (no window.confirm): Cancel has the focus; Esc cancels
function confirmRealRun(method, path) {
  const dlg = $("real-run")
  $("real-what").innerHTML = `<b>${esc(method)} ${esc(path)}</b>`
  return new Promise((done) => {
    const finish = (yes) => {
      $("real-go").onclick = $("real-cancel").onclick = dlg.oncancel = null
      if (dlg.open) dlg.close()
      done(yes)
    }
    $("real-go").onclick = () => finish(true)
    $("real-cancel").onclick = () => finish(false)
    dlg.oncancel = (ev) => {
      ev.preventDefault()
      finish(false)
    }
    dlg.showModal()
    $("real-cancel").focus()
  })
}

// What a rollback can't undo, from what the run recorded (its own recording and the hooks inside it): HTTP calls,
// emails, file changes, commands
const NOT_UNDONE = [
  [/(^|\.)\$http\.send\(/, "HTTP call", "HTTP calls"],
  [/newMailClient\(\)\.send\(|(^|\.)\$mails\.\w+\(/, "email", "emails"],
  // the app's file storage, and files on the server's disk ($os works only inside the app's folder on PocketHost)
  [/newFilesystem\(\)\.(upload\w*|delete\w*|copy|move)\(|(^|\.)\$os\.(writeFile|truncate|remove|removeAll|rename|mkdir|mkdirAll)\(/i, "file change", "file changes"],
  // a program run on the server (blocked on PocketHost; runs on a plain PocketOne)
  [/(^|\.)\$os\.(cmd|exec)\(/, "command", "commands"],
  [/(^|\.)\$os\.exit\(/, "exit of the app", "exits of the app"],
]
// Where a call's arguments end: the index after the ")" that closes the "(" just before `from` (JSON strings skipped)
function callEnd(key, from) {
  let depth = 1
  for (let i = from; i < key.length; i++) {
    const c = key[i]
    if (c === '"') {
      for (i++; i < key.length && key[i] !== '"'; i++) if (key[i] === "\\") i++
    } else if (c === "(") depth++
    else if (c === ")" && --depth === 0) return i + 1
  }
  return -1
}

async function notUndone(ids) {
  const counts = NOT_UNDONE.map(() => 0)
  for (const id of ids) {
    let rec
    try {
      rec = await api("/debug/api/recordings?id=" + id)
    } catch {
      continue
    }
    // the call itself, not a read of what it gave ("$http.send(…).statusCode"): nothing may follow its ")"
    for (const x of rec.log || []) {
      NOT_UNDONE.forEach(([re], i) => {
        const m = re.exec(x.k)
        if (m && callEnd(x.k, m.index + m[0].length) === x.k.length) counts[i]++
      })
    }
  }
  return NOT_UNDONE.map(([, one, many], i) => counts[i] && `${counts[i]} ${counts[i] === 1 ? one : many}`).filter(Boolean)
}

// Is this one of the app's routerAdd routes (the only ones with a dry run)? Go's patterns: {name}, {rest...}, {$},
// and a trailing "/" for a whole subtree.
function isOwnRoute(method, path) {
  const esc = (t) => t.replace(/[.*+?^$()|[\]\\]/g, "\\$&")
  return (state.routes || []).some((r) => {
    const m = String(r.method).toUpperCase()
    if (m && m !== "*" && m !== method && !(m === "GET" && method === "HEAD")) return false
    const p = String(r.pattern)
    const tree = p.endsWith("/") && !p.endsWith("{$}")
    const body = p.split(/(\{[^}]*\})/).map((x) => (x === "{$}" ? "" : x.startsWith("{") ? (x.endsWith("...}") ? ".*" : "[^/]+") : esc(x))).join("")
    return new RegExp("^" + body + (tree ? ".*" : "") + "$").test(path)
  })
}

async function sendRequest() {
  const method = $("req-method").value
  const path = $("req-path").value.trim()
  const body = $("req-body").value.trim()
  const out = $("req-out")
  out.innerHTML = '<span class="muted">sending…</span>'
  // only this server: a path like //other.site would send the superuser token there
  const checked = checkPath(path)
  if (checked.error) {
    out.innerHTML = `<span class="e">${esc(checked.error)}</span>`
    return
  }
  const url = new URL(checked.path, location.origin)
  const headers = {}
  if (body && method !== "GET") headers["Content-Type"] = "application/json"
  if ($("req-auth").checked) headers.Authorization = DBG.token
  const dry = $("req-dry").checked
  // a real run that may write needs a yes first
  if (!dry && method !== "GET" && method !== "HEAD" && !(await confirmRealRun(method, checked.path))) {
    out.innerHTML = '<span class="muted">Cancelled: nothing was sent.</span>'
    return
  }
  // a built-in route (/api/collections/…) has no dry run, and the server doesn't check it there (that would put
  // every request of the app through the JS engine): not sent
  const pathOnly = url.pathname
  if (dry && method !== "GET" && method !== "HEAD" && pathOnly.startsWith("/api/") && !isOwnRoute(method, pathOnly)) {
    out.innerHTML = `<div class="warn">Dry run refused, nothing was sent: ${esc(method)} ${esc(pathOnly)} isn't one of your routerAdd routes (a built-in route?), and only those have a dry run. Untick "dry run" to run it for real.</div>`
    return
  }
  if (dry) {
    headers["X-Dbg-Dry"] = TOKEN
    // the server must know this tab right now, or it refuses the dry run (after a restart, or an idle tab)
    await heartbeat()
  }
  setTokenCookie()
  // the highest recording id so far (not recs[0]: the list is in the order runs finished, and a hook inside a run,
  // e.g. onRecordCreate inside $app.save(), gets a higher id but finishes first)
  const before = Math.max(0, ...state.recs.map((r) => r.id))
  let outcome = { dry: false }
  const t0 = performance.now()
  try {
    const res = await fetch(url, { method, headers, body: method === "GET" || !body ? undefined : body })
    const text = await res.text()
    let pretty = text
    try {
      pretty = JSON.stringify(JSON.parse(text), null, 2)
    } catch {}
    out.innerHTML = `<div class="muted">${res.status} ${esc(res.statusText)} · ${Math.round(performance.now() - t0)} ms</div>`
    // the outcome: rolled back (green), refused / not a dry run (amber), ran for real (red)
    const dryAnswer = res.headers.get("X-Dbg-Dry") || ""
    const line = (cls, text) => out.insertAdjacentHTML("beforeend", `<div class="${cls}">${text}</div>`)
    if (dryAnswer === "rolled back") line("dry", "Dry run: rolled back, nothing was saved in the database.")
    else if (dryAnswer.startsWith("refused: ")) line("warn", `Dry run refused, nothing was run: ${esc(dryAnswer.slice(9))}.`)
    else if (dryAnswer.startsWith("not done: ")) line("warn", `Not a dry run: ${esc(dryAnswer.slice(10))}.`)
    else if (dryAnswer) line("warn", `Dry run: ${esc(dryAnswer)}.`)
    else if (!dry && method !== "GET" && method !== "HEAD") line("bad", "Ran for real: its changes were saved.")
    // no answer about the dry run: decided below, once it's known whether the handler ran (made a recording)
    outcome = { dry: dryAnswer === "rolled back", unknown: dry && !dryAnswer && method !== "GET" && method !== "HEAD", status: res.status }
    const pre = document.createElement("pre")
    pre.textContent = pretty.length > 5000 ? pretty.slice(0, 5000) + "…" : pretty
    out.append(pre)
  } catch (err) {
    out.innerHTML = `<span class="e">${esc(err.message)}</span>`
    return
  }
  await loadRecs()
  const ran = state.recs.some((r) => r.id > before)
  if (outcome.unknown) {
    // e.g. a 401 from $apis.requireSuperuserAuth(): a middleware answered, the handler never ran
    const html = !ran && outcome.status >= 400
      ? `<div class="warn">Not run: the answer (${outcome.status}) came before the handler, so nothing was run or saved.</div>`
      : '<div class="bad">Not a dry run: no answer about it from the server, so its changes may have been saved.</div>'
    out.querySelector(".muted").insertAdjacentHTML("afterend", html)
  }
  // a rolled back run that also did things outside the database: say what wasn't undone
  if (outcome.dry) {
    const left = await notUndone(state.recs.filter((r) => r.id > before).map((r) => r.id))
    if (left.length) out.querySelector(".dry").insertAdjacentHTML("afterend", `<div class="warn">Not undone by the dry run: ${esc(left.join(", "))}.</div>`)
  }
  // replay what this request recorded: the newest recording (an outer handler finishes after the hooks inside it)
  if (ran && state.recs[0]) await selectRec(state.recs[0].id)
  else toast("Nothing was recorded: no handler ran for this request.")
}

/* ------------------------------------------------------------------ */
/* Saved examples: in this browser (localStorage), Export / Import     */
/* ------------------------------------------------------------------ */

const EX_KEY = "dbg2.examples"
const EX_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"]
let examples = []
try {
  examples = (JSON.parse(localStorage.getItem(EX_KEY) || "[]") || []).map(cleanExample).filter(Boolean)
} catch {}

// A valid example, or null. Also checks imported files: a path must be on this server.
function cleanExample(x) {
  if (!x || typeof x !== "object") return null
  const name = String(x.name ?? "").trim().slice(0, 120)
  const method = String(x.method ?? "GET").toUpperCase()
  const { path } = checkPath(x.path)
  if (!name || !EX_METHODS.includes(method) || !path) return null
  const body = x.body == null ? "" : typeof x.body === "string" ? x.body : JSON.stringify(x.body)
  return { name, method, path, body, superuser: x.superuser === true, dry: x.dry !== false }
}

function saveExamples() {
  try {
    localStorage.setItem(EX_KEY, JSON.stringify(examples))
  } catch {
    toast("Couldn't save in this browser (localStorage is full or blocked).")
  }
}

function renderExamples(selected = "") {
  const sel = $("ex-list")
  sel.innerHTML = ""
  const first = new Option(examples.length ? `Examples (${examples.length})…` : "No examples yet", "")
  sel.append(first)
  for (const x of examples) sel.append(new Option(`${x.name}  ·  ${x.method} ${x.path}`, x.name))
  sel.value = examples.some((x) => x.name === selected) ? selected : ""
  $("ex-delete").disabled = !sel.value
}

function pickExample(name) {
  const x = examples.find((x) => x.name === name)
  $("ex-delete").disabled = !x
  if (!x) return
  $("req-method").value = x.method
  $("req-path").value = x.path
  $("req-body").value = x.body
  $("req-auth").checked = x.superuser
  $("req-dry").checked = x.dry
}

function showNameRow(show) {
  $("ex-name-row").hidden = !show
  if (!show) return
  const input = $("ex-name")
  input.value = $("ex-list").value || `${$("req-method").value} ${$("req-path").value.trim()}`
  input.focus()
  input.select()
}

function saveExample() {
  const x = cleanExample({
    name: $("ex-name").value, method: $("req-method").value, path: $("req-path").value.trim(),
    body: $("req-body").value, superuser: $("req-auth").checked, dry: $("req-dry").checked,
  })
  if (!x) return toast("Give it a name, and a path that starts with /.")
  const i = examples.findIndex((e) => e.name === x.name)
  if (i >= 0) examples[i] = x
  else examples.push(x)
  saveExamples()
  renderExamples(x.name)
  showNameRow(false)
  toast(`${i >= 0 ? "Updated" : "Saved"} "${x.name}" in this browser.`)
}

function deleteExample() {
  const name = $("ex-list").value
  if (!name) return
  examples = examples.filter((x) => x.name !== name)
  saveExamples()
  renderExamples()
  toast(`Deleted "${name}".`)
}

function exportExamples() {
  if (!examples.length) return toast("No examples to export yet.")
  const data = { debugger: "pocketone-hooks-debugger", version: 1, examples }
  const a = document.createElement("a")
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2) + "\n"], { type: "application/json" }))
  a.download = "requests.json"
  document.body.append(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}

async function importExamples(file) {
  let list
  try {
    const data = JSON.parse(await file.text())
    list = Array.isArray(data) ? data : data && data.examples
    if (!Array.isArray(list)) throw new Error()
  } catch {
    return toast("That file isn't a list of examples (expected an Export from here).")
  }
  let added = 0, replaced = 0, skipped = 0
  for (const raw of list) {
    const x = cleanExample(raw)
    if (!x) {
      skipped++
      continue
    }
    const i = examples.findIndex((e) => e.name === x.name)
    if (i >= 0) (examples[i] = x), replaced++
    else examples.push(x), added++
  }
  saveExamples()
  renderExamples()
  toast(`Imported: ${added} new, ${replaced} replaced${skipped ? `, ${skipped} skipped (not valid)` : ""}.`)
}

/* ------------------------------------------------------------------ */
/* Suggest examples: one of the app's language models ($llm) writes them */
/* ------------------------------------------------------------------ */

const suggest = { routes: [], status: null, items: [], timer: null }
const MODEL_KEY = "dbg2.suggestModel" // the model picked last, in this browser

async function openSuggest() {
  $("sg").hidden = false
  $("sg-info").textContent = "Loading…"
  $("sg-ask").disabled = true
  let r
  try {
    r = await api("/debug/api/suggest")
  } catch (err) {
    $("sg-info").textContent = err.message
    return
  }
  suggest.routes = r.routes
  suggest.status = r.status
  const sel = $("sg-route")
  sel.innerHTML = ""
  r.routes.forEach((x, i) => sel.append(new Option(`${x.method} ${x.pattern}${x.file ? `  ·  ${x.file}:${x.line}` : ""}`, String(i))))
  // the route that matches the form, if any
  const method = $("req-method").value
  const path = ($("req-path").value.split(/[?#]/)[0] || "").trim()
  const match = r.routes.findIndex((x) => {
    if (x.method !== method && x.method !== "*") return false
    const re = "^" + x.pattern.replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/\\?\{[^}]+\}/g, "[^/]+") + "$"
    return new RegExp(re).test(path)
  })
  if (match >= 0) sel.value = String(match)
  const models = $("sg-model")
  models.innerHTML = ""
  for (const m of (r.status && r.status.models) || []) {
    models.append(new Option(m.name + (m.json ? "" : "  (no JSON schema)"), m.name))
  }
  models.hidden = !models.options.length
  const last = localStorage.getItem(MODEL_KEY)
  if (last && [...models.options].some((o) => o.value === last)) models.value = last
  if (!r.routes.length) {
    $("sg-info").textContent = "No routerAdd routes in your hooks."
    return
  }
  showSuggestInfo()
}

function showSuggestInfo() {
  const s = suggest.status
  const route = suggest.routes[Number($("sg-route").value)]
  if (!s || !s.ready) {
    $("sg-ask").disabled = true
    $("sg-info").textContent = `No language model: ${(s && s.message) || "not ready"}`
    return
  }
  const who = $("sg-model").value
  $("sg-ask").disabled = !route || !who
  $("sg-info").textContent = route
    ? `Ask sends pb_hooks/${route.file} and the hook files it requires to ${who}. You pick which suggestions to save.`
    : ""
}

async function askSuggest() {
  clearTimeout(suggest.timer)
  $("sg-ask").disabled = true
  $("sg-list").innerHTML = ""
  $("sg-save-row").hidden = true
  $("sg-info").textContent = "Asking… (a few seconds, up to a minute)"
  let job
  try {
    const model = $("sg-model").value
    localStorage.setItem(MODEL_KEY, model)
    job = await api("/debug/api/suggest", { method: "POST", body: { route: Number($("sg-route").value), model } })
  } catch (err) {
    $("sg-info").textContent = err.message
    $("sg-ask").disabled = false
    return
  }
  const t0 = Date.now()
  const poll = async () => {
    let r
    try {
      r = await api("/debug/api/suggest?job=" + encodeURIComponent(job.job))
    } catch (err) {
      $("sg-info").textContent = err.message
      $("sg-ask").disabled = false
      return
    }
    if (!r.done) {
      if (Date.now() - t0 > 3 * 60 * 1000) {
        $("sg-info").textContent = "No answer after 3 minutes."
        $("sg-ask").disabled = false
        return
      }
      $("sg-info").textContent = `Asking ${r.model || "the model"}… ${Math.round((Date.now() - t0) / 1000)} s`
      suggest.timer = setTimeout(poll, 1000)
      return
    }
    $("sg-ask").disabled = false
    if (r.error) {
      $("sg-info").textContent = "The model failed: " + r.error
      return
    }
    showSuggestions(r.examples || [], r.model)
  }
  suggest.timer = setTimeout(poll, 800)
}

// The model's answer is untrusted: each example goes through cleanExample (paths on this server only), and is
// shown as text. Suggested examples are dry runs.
function showSuggestions(list, model) {
  suggest.items = list.map((raw) => ({ raw, x: cleanExample({ ...raw, dry: true }) }))
  // a small model may give several the same name: number them, or saving would keep only the last one
  const seen = {}
  for (const item of suggest.items) {
    if (!item.x) continue
    const base = item.x.name
    seen[base] = (seen[base] || 0) + 1
    if (seen[base] > 1) item.x.name = `${base} (${seen[base]})`.slice(0, 120)
  }
  const ok = suggest.items.filter((i) => i.x).length
  $("sg-info").textContent = `${model || "The model"} suggested ${list.length}${ok < list.length ? `, ${list.length - ok} not valid` : ""}. Pick the ones to save:`
  const ul = $("sg-list")
  ul.innerHTML = ""
  suggest.items.forEach((item, i) => {
    const li = document.createElement("li")
    const label = document.createElement("label")
    const box = document.createElement("input")
    box.type = "checkbox"
    box.dataset.i = String(i)
    box.checked = !!item.x
    box.disabled = !item.x
    const name = document.createElement("span")
    const x = item.x || item.raw || {}
    const replaces = item.x && examples.some((e) => e.name === item.x.name)
    name.textContent = String(x.name ?? "(no name)") + (replaces ? "  (replaces yours)" : "")
    const req = document.createElement("span")
    req.className = "sg-req"
    req.textContent = `${String(x.method ?? "")} ${String(x.path ?? "")}${x.body ? "  " + String(x.body) : ""}${item.x && item.x.superuser ? "  · as superuser" : ""}`
    label.append(box, name, req)
    if (!item.x) {
      const skip = document.createElement("span")
      skip.className = "sg-skip"
      skip.textContent = "Not valid (a path on this server, a method and a name are needed): can't be saved."
      label.append(skip)
    }
    li.append(label)
    ul.append(li)
  })
  $("sg-save-row").hidden = !ok
}

function saveSuggestions() {
  let n = 0
  for (const box of $("sg-list").querySelectorAll("input[type=checkbox]:checked")) {
    const item = suggest.items[Number(box.dataset.i)]
    if (!item || !item.x) continue
    const i = examples.findIndex((e) => e.name === item.x.name)
    if (i >= 0) examples[i] = item.x
    else examples.push(item.x)
    n++
  }
  if (!n) return toast("Nothing selected.")
  saveExamples()
  renderExamples()
  toast(`Saved ${n} example${n === 1 ? "" : "s"} in this browser.`)
  closeSuggest()
}

function closeSuggest() {
  clearTimeout(suggest.timer)
  $("sg").hidden = true
  $("sg-list").innerHTML = ""
  $("sg-save-row").hidden = true
}

/* ------------------------------------------------------------------ */
/* Layout (resizable columns) and idle, as v1                          */
/* ------------------------------------------------------------------ */

const LAYOUT_KEY = "dbg.layout"
const DEFAULT_LAYOUT = { left: 250, right: 380 }
const MIN_LEFT = 150, MIN_RIGHT = 260, MIN_CODE = 320
let layout = { ...DEFAULT_LAYOUT }

function applyLayout(n, save) {
  const main = document.querySelector(".main")
  const total = main.clientWidth
  let { left, right } = n
  if (total) {
    left = Math.max(MIN_LEFT, Math.min(left, total - right - MIN_CODE))
    right = Math.max(MIN_RIGHT, Math.min(right, total - left - MIN_CODE))
  }
  layout = { left: Math.round(left), right: Math.round(right) }
  main.style.setProperty("--left-w", layout.left + "px")
  main.style.setProperty("--right-w", layout.right + "px")
  if (save) {
    try {
      localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout))
    } catch {}
  }
}

function initSplitter(id, side) {
  const el = $(id)
  el.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return
    e.preventDefault()
    const rect = document.querySelector(".main").getBoundingClientRect()
    el.setPointerCapture(e.pointerId)
    el.classList.add("dragging")
    document.body.classList.add("resizing")
    const move = (ev) => applyLayout(side === "left" ? { left: ev.clientX - rect.left, right: layout.right } : { left: layout.left, right: rect.right - ev.clientX })
    const up = () => {
      el.removeEventListener("pointermove", move)
      el.classList.remove("dragging")
      document.body.classList.remove("resizing")
      applyLayout(layout, true)
    }
    el.addEventListener("pointermove", move)
    el.addEventListener("pointerup", up, { once: true })
    el.addEventListener("pointercancel", up, { once: true })
  })
  el.addEventListener("dblclick", () => applyLayout({ ...layout, [side]: DEFAULT_LAYOUT[side] }, true))
}

function initLayout() {
  let saved = null
  try {
    saved = JSON.parse(localStorage.getItem(LAYOUT_KEY) || "null")
  } catch {}
  if (saved && typeof saved.left === "number" && typeof saved.right === "number") layout = saved
  applyLayout(layout)
  initSplitter("split-left", "left")
  initSplitter("split-right", "right")
  window.addEventListener("resize", () => applyLayout(layout))
}

// A forgotten debugger tab must not keep recording, nor keep a hosted instance awake: after IDLE_MS without input,
// stop the heartbeats (the server then stops recording) until you come back.
const IDLE_MS = 2 * 60 * 1000
let idle = false
let idleTimer = null
let lastActivity = 0

function goIdle() {
  idle = true
  stopHeartbeat()
  setConn(false)
  $("idle-banner").hidden = false
}

function armIdle() {
  clearTimeout(idleTimer)
  idleTimer = setTimeout(goIdle, IDLE_MS)
}

function wake() {
  if (!idle) return
  idle = false
  $("idle-banner").hidden = true
  startHeartbeat()
  armIdle()
}

function onInput() {
  if (idle) return wake()
  const now = Date.now()
  if (now - lastActivity < 1000) return
  lastActivity = now
  armIdle()
}

;["pointerdown", "keydown", "wheel"].forEach((type) => window.addEventListener(type, onInput, { capture: true, passive: true }))

/* ------------------------------------------------------------------ */
/* Startup                                                             */
/* ------------------------------------------------------------------ */

function showPanelTab(id) {
  document.querySelectorAll(".ptab").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === id)
    b.setAttribute("aria-selected", b.dataset.tab === id)
  })
  document.querySelectorAll(".ptab-pane").forEach((p) => (p.hidden = p.id !== "pane-" + id))
}

async function loadFiles() {
  const r = await api("/debug/api/files")
  state.files = r.files
  state.globals = r.globals
  state.hooksDir = r.hooksDir
  state.routes = r.routes || []
  state.analyses.clear()
  state.tabs = state.tabs.filter((n) => state.files.some((f) => f.name === n))
  renderFiles()
  renderBreakpoints()
  if (state.file) {
    const f = state.files.find((x) => x.name === state.file.name)
    if (f) openFile(f.name)
  }
}

async function start() {
  initLayout()
  try {
    setRecordFor(localStorage.getItem("dbg.pauseFor"))
  } catch {}
  try {
    await loadFiles()
  } catch (err) {
    toast("Cannot load the files: " + err.message, 8000)
  }
  renderBreakpoints()
  renderSession()
  startHeartbeat()
  armIdle()
  const first = state.files.find((f) => !f.readonly && f.replay) || state.files[0]
  if (!fromUrl() && !state.file && first) openFile(first.name)
}

$("code").addEventListener("click", (e) => {
  const gut = e.target.closest(".gut")
  if (gut) toggleBreakpoint(Number(gut.parentElement.dataset.line))
})
$("pause-for").addEventListener("click", (e) => {
  const b = e.target.closest("button")
  if (!b || b.dataset.v === recordFor) return
  setRecordFor(b.dataset.v)
  try {
    localStorage.setItem("dbg.pauseFor", recordFor)
  } catch {}
  if (heartbeatTimer) heartbeat()
})
// Recorded tab: a long key or answer shows 3 lines; a click shows all of it, or less again
$("log").addEventListener("click", (ev) => {
  const k = ev.target.closest(".long")
  if (k && !String(window.getSelection())) k.classList.toggle("full")
})
// Drag handles inside the right panel: the height of the top part (state, call stack, response), and the height of "Send a request". Remembered in
// this browser; a double-click resets one. The tab content gets what's left (at least MIN_TABS px).
{
  const SIZES_KEY = "dbg2.panelSizes"
  const MIN_TABS = 120
  const MIN_TOP = 60
  const panel = document.querySelector(".panel")
  let sizes = {}
  try {
    sizes = JSON.parse(localStorage.getItem(SIZES_KEY) || "{}") || {}
  } catch {}
  // before 2026-11-29 the handle sized only the response box (sizes.resp); now it sizes the whole top part
  if ("resp" in sizes) delete sizes.resp
  const status = document.querySelector(".panel .status")
  const apply = (top = sizes.top) => {
    status.classList.toggle("sized", !!top)
    status.style.setProperty("--top-h", top ? top + "px" : "")
    panel.style.setProperty("--runner-h", sizes.runner ? sizes.runner + "px" : "")
    panel.style.setProperty("--runner-max", sizes.runner ? "none" : "")
  }
  const save = () => {
    try {
      localStorage.setItem(SIZES_KEY, JSON.stringify(sizes))
    } catch {}
  }
  // how much the tab content can still give up
  const spare = () => [...document.querySelectorAll(".ptab-pane")].find((x) => !x.hidden).getBoundingClientRect().height - MIN_TABS
  const drag = (handle, start, set) => {
    handle.addEventListener("pointerdown", (ev) => {
      const from = start()
      if (from == null) return
      ev.preventDefault()
      try {
        handle.setPointerCapture(ev.pointerId)
      } catch {} // a synthetic event (tests) has no real pointer
      handle.classList.add("dragging")
      document.body.classList.add("resizing-v")
      const y0 = ev.clientY
      const room = spare()
      const move = (e) => {
        set(from, e.clientY - y0, room)
        apply()
      }
      const up = () => {
        handle.removeEventListener("pointermove", move)
        handle.classList.remove("dragging")
        document.body.classList.remove("resizing-v")
        save()
      }
      handle.addEventListener("pointermove", move)
      handle.addEventListener("pointerup", up, { once: true })
      handle.addEventListener("pointercancel", up, { once: true })
    })
  }
  // down = a taller top part (state, call stack, response); works paused, with a response, or with nothing loaded
  drag($("split-resp"), () => status.getBoundingClientRect().height, (from, dy, room) => {
    sizes.top = Math.max(MIN_TOP, Math.round(from + Math.min(dy, room)))
  })
  // up = a taller "Send a request" (only while it's open)
  drag($("split-runner"), () => ($("runner-box").open ? $("runner-box").getBoundingClientRect().height : null), (from, dy, room) => {
    sizes.runner = Math.max(80, Math.round(from - Math.max(dy, -room)))
  })
  $("split-resp").addEventListener("dblclick", () => (delete sizes.top, apply(), save()))
  // a smaller window: the top part gives up room (not saved) so nothing below it is cut off at the panel's bottom
  const fit = () => {
    if (!sizes.top) return
    apply()
    const last = [...panel.children].filter((x) => !x.hidden).pop()
    const over = last.getBoundingClientRect().bottom - panel.getBoundingClientRect().bottom
    if (over > 0.5) apply(Math.max(MIN_TOP, sizes.top - Math.ceil(over)))
  }
  window.addEventListener("resize", fit)
  $("split-runner").addEventListener("dblclick", () => (delete sizes.runner, apply(), save()))
  apply()
  fit()
}
// "Send a request" folds; this browser remembers it
{
  const RUNNER_KEY = "dbg2.runnerOpen"
  const box = $("runner-box")
  if (localStorage.getItem(RUNNER_KEY) === "0") box.open = false
  box.addEventListener("toggle", () => {
    try {
      localStorage.setItem(RUNNER_KEY, box.open ? "1" : "0")
    } catch {}
  })
}
$("btn-token").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(`X-Dbg: ${TOKEN}`)
    toast("Copied the X-Dbg header. It works while this tab stays open.")
  } catch {
    toast(`X-Dbg: ${TOKEN}`, 10000)
  }
})
$("btn-restart").addEventListener("click", () => !state.busy && replay())
$("btn-continue").addEventListener("click", () => run("continue"))
$("btn-into").addEventListener("click", () => run("into"))
$("btn-step").addEventListener("click", () => run("over"))
$("btn-out").addEventListener("click", () => run("out"))
$("btn-back").addEventListener("click", () => run("back"))
$("btn-eval").addEventListener("click", () => {
  showPanelTab("eval")
  $("console-input").focus()
})
$("btn-clear").addEventListener("click", async () => {
  await api("/debug/api/recordings", { method: "DELETE" }).catch(() => {})
  await loadRecs()
})
$("file-filter").addEventListener("input", (e) => setFilter(e.target.value))
$("file-filter").addEventListener("keydown", (e) => {
  if (e.key === "Escape" && state.filter) {
    e.stopPropagation()
    setFilter("")
  }
})
$("filter-clear").addEventListener("click", () => {
  setFilter("")
  $("file-filter").focus()
})
$("btn-refresh").addEventListener("click", async () => {
  try {
    await loadFiles()
    toast("Files reloaded. Replays use the new code.")
  } catch {
    toast("Cannot load the files.")
  }
})
document.querySelectorAll(".ptab").forEach((b) => b.addEventListener("click", () => showPanelTab(b.dataset.tab)))
$("vars").addEventListener("click", (e) => {
  const row = e.target.closest(".vt-row.can")
  if (!row) return
  const path = row.dataset.path
  if (state.expanded.has(path)) state.expanded.delete(path)
  else state.expanded.add(path)
  renderVars()
})
$("console-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    evaluate(e.target.value)
    e.target.value = ""
  }
})
$("req-send").addEventListener("click", sendRequest)
renderExamples()
$("ex-list").addEventListener("change", (e) => pickExample(e.target.value))
$("ex-save").addEventListener("click", () => showNameRow($("ex-name-row").hidden))
$("ex-name-ok").addEventListener("click", saveExample)
$("ex-name-cancel").addEventListener("click", () => showNameRow(false))
$("ex-name").addEventListener("keydown", (e) => {
  if (e.key === "Enter") saveExample()
  else if (e.key === "Escape") showNameRow(false)
})
$("ex-delete").addEventListener("click", deleteExample)
$("sg-open").addEventListener("click", () => ($("sg").hidden ? openSuggest() : closeSuggest()))
$("sg-route").addEventListener("change", showSuggestInfo)
$("sg-model").addEventListener("change", showSuggestInfo)
$("sg-ask").addEventListener("click", askSuggest)
$("sg-close").addEventListener("click", closeSuggest)
$("sg-save").addEventListener("click", saveSuggestions)
$("ex-export").addEventListener("click", exportExamples)
$("ex-import").addEventListener("click", () => $("ex-file").click())
$("ex-file").addEventListener("change", async (e) => {
  const file = e.target.files[0]
  e.target.value = ""
  if (file) await importExamples(file)
})
$("idle-wake").addEventListener("click", wake)
document.addEventListener("keydown", (e) => {
  if (!state.trace || e.target.closest("input, textarea, select")) return
  const keys = { F8: e.shiftKey ? null : "continue", F5: "into", F6: e.shiftKey ? "back" : "over", F7: "out" }
  // e.code, not e.key: with Shift, Safari gives function keys the key "\u0010" (code is still "F6")
  const key = /^F\d+$/.test(e.code) ? e.code : e.key
  if (key === "F8" && e.shiftKey) {
    e.preventDefault()
    return !state.busy && replay()
  }
  const name = keys[key]
  if (!name) return
  e.preventDefault()
  if (name === "back" ? state.cur > 1 : state.view) run(name)
})

start()
