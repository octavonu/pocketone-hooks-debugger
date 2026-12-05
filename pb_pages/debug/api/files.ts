// GET /debug/api/files: every code file under pb_hooks, and under pb_pages (named "pb_pages/…"), with its source
// ({ name, source, readonly, replay }). readonly: the debugger's own files. replay: whether the browser can run it
// (CommonJS .js for hooks; .ts and .js code for pages, plain JavaScript only). A read-only file may still be
// replayed (pb_pages/+middleware.ts), but has no breakpoints. wasm: a WASM module (pb_hooks/<name>.pb.wasm), sent as a
// note with what the module says about itself ($wasm.modules()), not its bytes.
const SEGMENT = /^[\w\-+][\w.\-+]*$/

function walk(root, prefix, depth, keep, files) {
  if (depth > 8) return
  let entries
  try {
    entries = $os.readDir(root)
  } catch (_) {
    return
  }
  for (const entry of entries) {
    const name = entry.name()
    if (!SEGMENT.test(name) || name === "node_modules" || name.startsWith("_ph_")) continue
    if (entry.isDir()) walk(root + "/" + name, prefix + name + "/", depth + 1, keep, files)
    else {
      const f = keep(prefix + name, name)
      if (!f) continue
      const { note, ...file } = f
      files.push({ ...file, source: note ?? toString($os.readFile(root + "/" + name)) })
    }
  }
}

const kb = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB")

// The note shown for a WASM module: binary, so not its bytes, but what $wasm.modules() says about it
function wasmNote(name, modules) {
  const m = modules.find((x) => x.name === name)
  const lines = [`// WASM module "${name}": a compiled binary, so its code isn't shown and it isn't replayed.`]
  if (!m) lines.push("// Not loaded by PocketOne (no $wasm here, or not a module it knows).")
  else {
    lines.push(`// Can run: ${m.running ? "yes" : "no" + (m.error ? ", " + m.error : "")}`)
    if (m.running && m.error) lines.push(`// Note: ${m.error}`)
    if (m.size) lines.push(`// Size: ${kb(m.size)}`)
    for (const [label, v] of [["Description", m.description], ["Version", m.version], ["Language", m.language], ["Source", m.repository]])
      if (v) lines.push(`// ${label}: ${String(v).replace(/\s*\n\s*/g, " ")}`)
    if (m.functions && m.functions.length) lines.push(`// Functions: ${m.functions.join(", ")}`)
    if (m.examples && m.examples.length) {
      lines.push("// Examples:")
      for (const x of m.examples.slice(0, 5)) {
        const out = x.output === undefined ? "" : " → " + JSON.stringify(x.output)
        lines.push(`//   ${x.function || "run"}(${JSON.stringify(x.input)})${out}`.slice(0, 300))
      }
    }
  }
  lines.push("//")
  lines.push(`// Call it from an async hook or page: await $wasm.run.async("${name}", input)`)
  lines.push("// Calls are recorded: the replay gives back the recorded answer (see Variables).")
  return lines.join("\n") + "\n"
}

module.exports = {
  get(ctx) {
    const files = []

    const hooks = globalThis.__hooks || ctx.app.dataDir() + "/../pb_hooks"
    let modules = []
    try {
      if (typeof $wasm === "object") modules = Array.from($wasm.modules() || [])
    } catch (_) {}
    walk(hooks, "", 0, (rel, name) => {
      // WASM modules: listed with a note, never replayed
      if (name.endsWith(".pb.wasm")) {
        return { name: rel, readonly: false, replay: false, wasm: true, note: wasmNote(rel.slice(0, -".pb.wasm".length), modules) }
      }
      if (!/\.(c|m)?(j|t)s$/.test(name) || name.endsWith(".d.ts")) return null
      const ours = __dbg.self.indexOf(rel) !== -1 // the recorder: shown, never replayed
      return { name: rel, readonly: ours, replay: !ours && /\.(c)?js$/.test(name) }
    }, files)

    // pb_pages: route code (.ts), templates (not replayed yet), +middleware, and modules in _private/ folders; not
    // other .js files (those are static files, served as they are). And the debugger's own page (debug/), locked.
    walk(ctx.pagesDir, "", 0, (rel, name) => {
      // the debugger's own page: shown, locked, never replayed
      if (rel.startsWith("debug/")) {
        if (!/\.(ejs|ts|js|css)$/.test(name)) return null
        // acorn (246 KB): a note instead of the file, so this list stays small
        const note = name === "acorn.js" ? "// acorn 8.19.0, the JavaScript parser the replay uses (246 KB, not shown here).\n// See README, Security, for its SHA-256 and how to check it.\n" : undefined
        return { name: "pb_pages/" + rel, readonly: true, replay: false, note }
      }
      // templates (pages, layouts, partials): listed, not replayed yet
      if (/\.(ejs|ets|md|jsx|tsx)$/.test(name)) return { name: "pb_pages/" + rel, readonly: false, replay: false }
      const code = /\.ts$/.test(name) && !name.endsWith(".d.ts")
      const special = /^\+(middleware|config)\.(js|ts)$/.test(name)
      const priv = /(^|\/)_private\//.test(rel) && /\.(c)?js$/.test(name)
      if (!code && !special && !priv) return null
      // the root +middleware is the debugger's (it hands each page run to the recorder): locked, but replayed, since
      // it runs the app's own middleware (_private/middleware.ts). It has no function body, so it's never a step.
      const ours = /^\+middleware\.(js|ts)$/.test(rel)
      return { name: "pb_pages/" + rel, readonly: ours, replay: !name.startsWith("+config") }
    }, files)

    files.sort((a, b) => a.name.localeCompare(b.name))
    // routes: the routerAdd routes (method, pattern), the only ones with a dry run
    return ctx.res.json({ files, globals: __dbg.globals, hooksDir: __dbg.hooksDir, routes: __dbg.routes().map((r) => ({ method: r.method, pattern: r.pattern })) })
  },
}
