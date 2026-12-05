// Hooks Debugger v2: the replay engine (browser). Needs acorn.
//
// A recording (made by pb_hooks/00_dbg.pb.js) is the list of answers a handler got from Go. Here the same hook files
// run again in the browser, against fakes that give back those answers in order, so the handler takes the same path.
// The files are instrumented in memory (never on the server) with a probe before each statement, so a run yields its
// trace: every executed line, with the call stack. Stepping is moving through the trace. To show the variables at a
// step, or evaluate an expression there, the replay runs again up to that step (it's deterministic) and looks.
;(function (root) {
  "use strict"

  const MAX_STEPS = 50000

  /* ---------------------------------------------------------------- */
  /* Fakes that answer from the recording                              */
  /* ---------------------------------------------------------------- */

  class Miss extends Error {}

  // As in the recorder (00_dbg.pb.js): these array methods run on a list from Go as on a JS copy of it, read by
  // length and index, so the callbacks run in the handler's code and can be stepped through
  const ARRAY_METHODS = new Set(["map", "filter", "forEach", "find", "findIndex", "findLast", "findLastIndex", "some",
    "every", "reduce", "reduceRight", "flatMap", "includes", "indexOf", "lastIndexOf", "join", "slice", "at", "entries",
    "keys", "values"])
  const elements = (p) => {
    const out = []
    for (let i = 0, n = p.length; i < n; i++) out.push(p[i])
    return out
  }

  function replayer(log) {
    const entries = log.map((x, i) => ({ ...x, i }))
    const queues = new Map()
    for (const x of entries) {
      if (!queues.has(x.k)) queues.set(x.k, [])
      queues.get(x.k).push(x)
    }
    const methods = new Map()
    const isMethod = (base) => {
      if (!methods.has(base)) methods.set(base, entries.some((x) => x.k.startsWith(base + "(")))
      return methods.get(base)
    }
    // a method with its own methods (e.g. $wasm.run, called as $wasm.run.async(…)): never read as a value itself
    const parents = new Map()
    const hasMethods = (base) => {
      if (!parents.has(base)) parents.set(base, !queues.has(base) && entries.some((x) => x.k.startsWith(base + ".")))
      return parents.get(base)
    }
    const info = new WeakMap() // fake -> { path, type, view }
    const byPath = new Map()
    const used = new Set() // indexes of the answers given so far
    const last = new Map() // key -> the last answer given for it
    const misses = []
    let peeking = false // while inspecting: answer without using up the recording
    let loadingFiles = false // while the hook files load: their top-level code isn't in the recording

    // A stand-in for what top-level code gets from Go, e.g. `$apis.requireSuperuserAuth()` passed to routerAdd: it
    // ran when the server loaded the hooks, not in the handler, so the recording doesn't have it. It does nothing.
    const stub = (key) => {
      const s = new Proxy(function () {}, {
        get: (_, prop) =>
          prop === Symbol.toPrimitive ? () => `[not recorded: ${key}]` : typeof prop === "symbol" || prop === "then" ? undefined : s,
        apply: () => s,
        construct: () => s,
      })
      return s
    }

    // as in the recorder: a fake inside the handler's own objects and arrays is written as "@<its path>"
    const refs = (v, seen = new Set()) => {
      if (info.has(v)) return "@" + info.get(v).path
      if (v === null || typeof v !== "object" || seen.has(v)) return v
      const arr = Array.isArray(v)
      if (!arr && Object.getPrototypeOf(v) !== Object.prototype) return v
      seen.add(v)
      const out = arr ? [] : {}
      let changed = false
      for (const k of Object.keys(v)) {
        const x = refs(v[k], seen)
        if (x !== v[k]) changed = true
        out[k] = x
      }
      return changed ? out : v
    }
    const argKey = (args) =>
      args
        .map((a) => {
          if (info.has(a)) return "@" + info.get(a).path
          try {
            return JSON.stringify(refs(a)) ?? "undefined"
          } catch (_) {
            return "?"
          }
        })
        .join(",")

    const value = (x, key) => {
      if (x.err) {
        const err = new Error(x.err.replace(/^Error: /, ""))
        if (x.fields) Object.assign(err, x.fields) // e.g. a WasmError's name, code, retryable, module
        throw err
      }
      // a promise (e.g. $wasm.run.async): what it gave is under `<key>.await`, taken when it's awaited
      if (x.promise) return Promise.resolve().then(() => take(key + ".await"))
      if (x.ref) return byPath.get(x.ref)
      if (x.go) return fake(key, x.go, x.view, x.keys)
      return x.u ? undefined : x.v
    }

    const take = (key, fromView) => {
      const q = queues.get(key)
      if (peeking) {
        if (last.has(key)) return value(last.get(key), key)
        if (q && q.length) return value(q[0], key)
        if (fromView) return fromView() // not read by the handler: the snapshot made when it was recorded
        throw new Miss("not in the recording: " + key)
      }
      if (!q || q.length === 0) {
        if (loadingFiles) return stub(key)
        misses.push(key)
        throw new Miss("not in the recording: " + key)
      }
      const x = q.shift()
      used.add(x.i)
      last.set(key, x)
      return value(x, key)
    }

    // A Go value with a snapshot (an object or a list) is an object or an array here, as on the server: so typeof,
    // Array.isArray and JSON.stringify(record) (toJSON, then each key) work. Its own keys: those the recorder wrote
    // down, else the snapshot's. Without a snapshot (a function, a global): a function, which can be called.
    function fake(path, type, view, keys) {
      if (byPath.has(path)) return byPath.get(path)
      const isList = Array.isArray(view)
      const isObject = !isList && view !== null && typeof view === "object"
      const ownKeys = isObject ? (keys || Object.keys(view).filter((k) => k !== "…")) : null
      const traps = isObject
        ? {
            ownKeys: () => ownKeys.slice(),
            getOwnPropertyDescriptor: (_, prop) =>
              ownKeys.includes(prop) ? { configurable: true, enumerable: true, writable: true, value: undefined } : undefined,
            has: (_, prop) => ownKeys.includes(prop) || isMethod(`${path}.${String(prop)}`) || queues.has(`${path}.${String(prop)}`),
          }
        : {}
      let p
      p = new Proxy(isList ? [] : isObject ? {} : function () {}, {
        ...traps,
        get(_, prop) {
          if (prop === Symbol.toPrimitive) return () => `[Go ${type}]`
          if (prop === Symbol.iterator) {
            return function* () {
              for (let i = 0; i < p.length; i++) yield p[i]
            }
          }
          if (typeof prop === "symbol" || prop === "then") return undefined
          const base = `${path}.${prop}`
          if (hasMethods(base)) return fake(base, "function")
          if (isMethod(base)) return (...args) => take(`${base}(${argKey(args)})`)
          // a list's array method (records.map(fn)); a recording from before this has `….map(undefined)` instead
          if (ARRAY_METHODS.has(prop) && !queues.has(base) && (queues.has(`${path}.length`) || Array.isArray(view))) {
            return (...args) => Array.prototype[prop].apply(elements(p), args)
          }
          const snap = view !== null && typeof view === "object" && prop in view ? () => view[prop] : null
          return take(base, snap)
        },
        set(_, prop, v) {
          take(`${path}.${String(prop)}=${argKey([v])}`)
          return true
        },
        apply(_, __, args) {
          return take(`${path}(${argKey(args)})`)
        },
        construct(_, args) {
          return take(`new ${path}(${argKey(args)})`)
        },
      })
      info.set(p, { path, type, view })
      byPath.set(path, p)
      return p
    }

    return {
      fake,
      info,
      used,
      misses,
      unused: () => entries.filter((x) => !used.has(x.i)),
      peek: (on) => (peeking = on),
      loading: (on) => (loadingFiles = on),
    }
  }

  /* ---------------------------------------------------------------- */
  /* Source analysis and instrumentation (acorn), as in v1             */
  /* ---------------------------------------------------------------- */

  const isFn = (n) => n && /^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/.test(n.type)

  function childNodes(node) {
    const out = []
    for (const key in node) {
      if (key === "loc" || key === "start" || key === "end" || key === "type") continue
      const v = node[key]
      if (Array.isArray(v)) v.forEach((x) => x && typeof x.type === "string" && out.push(x))
      else if (v && typeof v.type === "string") out.push(v)
    }
    return out
  }

  function patternNames(p, out) {
    if (!p) return out
    if (p.type === "Identifier") out.push(p.name)
    else if (p.type === "ObjectPattern") p.properties.forEach((pr) => patternNames(pr.type === "RestElement" ? pr.argument : pr.value, out))
    else if (p.type === "ArrayPattern") p.elements.forEach((el) => patternNames(el, out))
    else if (p.type === "RestElement") patternNames(p.argument, out)
    else if (p.type === "AssignmentPattern") patternNames(p.left, out)
    return out
  }

  // Names declared in a function (params + body declarations, not nested functions).
  function scopeNames(fn) {
    const names = []
    fn.params.forEach((p) => patternNames(p, names))
    ;(function walk(node) {
      childNodes(node).forEach((child) => {
        if (child.type === "VariableDeclaration") child.declarations.forEach((d) => patternNames(d.id, names))
        if (child.type === "FunctionDeclaration" && child.id) {
          names.push(child.id.name)
          return
        }
        if (child.type === "ClassDeclaration" && child.id) names.push(child.id.name)
        if (child.type === "CatchClause" && child.param) patternNames(child.param, names)
        if (isFn(child)) return
        walk(child)
      })
    })(fn.body)
    return names
  }

  function describeFn(fn, parent, src) {
    if (parent && parent.type === "CallExpression" && parent.arguments.includes(fn)) {
      const callee = src.slice(parent.callee.start, parent.callee.end)
      const args = parent.arguments.map((a) => (a === fn ? "ƒ" : a.type === "Literal" ? JSON.stringify(a.value) : "…"))
      return `${callee}(${args.join(", ")})`
    }
    if (fn.id) return `function ${fn.id.name}()`
    if (parent && parent.type === "VariableDeclarator" && parent.id.type === "Identifier") return `${parent.id.name}()`
    if (parent && parent.type === "Property" && parent.key) return `${parent.key.name || parent.key.value}()`
    return "anonymous function"
  }

  // probes: line -> { line, offset, names, ctx } (a statement in a function body starts on that line); all: every
  // probe, one per line in each function, so a line may have more (records.map((r) => r.id): the statement's and the
  // callback's)
  // wraps: function bodies, for the call stack; an arrow's expression body (`(r) => r.id`) is made a block with
  // `return`, on the same line
  function analyze(src) {
    const ast = acorn.parse(src, {
      ecmaVersion: "latest", sourceType: "script", locations: true, allowReturnOutsideFunction: true, allowHashBang: true,
    })
    const probes = new Map()
    const all = []
    const wraps = []
    const namesIn = (scopes) => [...new Set(scopes.flat())].filter((n) => /^[\w$]+$/.test(n) && !n.startsWith("__dbg"))
    const seen = new Set() // "<function>:<line>": one probe per line in each function
    let fns = 0
    const probe = (line, offset, names, ctx, fn) => {
      if (seen.has(fn + ":" + line)) return
      seen.add(fn + ":" + line)
      const p = { line, offset, names, ctx }
      if (!probes.has(line)) probes.set(line, p)
      all.push(p)
    }
    ;(function visit(node, parent, scopes, ctx, fn) {
      if (isFn(node)) {
        fn = ++fns
        scopes = scopes.concat([scopeNames(node)])
        ctx = describeFn(node, parent, src)
        const body = node.body
        if (body.type === "BlockStatement" && !node.generator && !(body.body[0] && body.body[0].directive)) {
          wraps.push({ start: body.start + 1, end: body.end - 1, ctx })
        } else if (body.type !== "BlockStatement") {
          const around = exprBody(src, node)
          if (around) {
            wraps.push({ start: around.start, end: around.end, ctx, expr: true })
            // a step each time the arrow runs, even on a line that has one already (the statement around it)
            probe(body.loc.start.line, around.start, namesIn(scopes), ctx, fn)
          }
        }
      }
      if (node.type === "BlockStatement" && scopes.length) {
        node.body.forEach((st) => probe(st.loc.start.line, st.start, namesIn(scopes), ctx, fn))
      }
      childNodes(node).forEach((child) => visit(child, node, scopes, ctx, fn))
    })(ast, null, [], null, 0)
    return { probes, all, wraps }
  }

  // Where an arrow's expression body starts and ends, with the parentheses around it: `(r) => ({ id: r.id })` gives
  // the text from after `=>` to after the `)`. null if it can't be told safely (a comment in the way).
  function exprBody(src, fn) {
    const body = fn.body
    const arrow = src.lastIndexOf("=>", body.start)
    if (arrow < fn.start) return null
    const before = src.slice(arrow + 2, body.start)
    if (!/^[\s(]*$/.test(before)) return null
    const parens = (before.match(/\(/g) || []).length
    let end = body.end
    for (let k = 0; k < parens; k++) {
      const m = /^\s*\)/.exec(src.slice(end))
      if (!m) return null
      end += m[0].length
    }
    return { start: arrow + 2, end }
  }

  // Inserts the probes and enter()/exit() without adding a newline, so the line numbers stay the same.
  function instrument(name, src, analysis) {
    const q = JSON.stringify(name)
    const inserts = [] // [offset, order at the same offset, text, outer first]
    const bp = (p) => `;__dbg_bp(${q},${p.line},(__dbgx)=>eval(__dbgx),${JSON.stringify(p.names)});`
    const exprProbes = new Map(analysis.all.filter((p) => analysis.wraps.some((w) => w.expr && w.start === p.offset)).map((p) => [p.offset, p]))
    analysis.wraps.forEach((w) => {
      if (w.expr) {
        const p = exprProbes.get(w.start)
        inserts.push([w.start, 0, `/*@dbg*/{;__dbg_enter(${q},${JSON.stringify(w.ctx)});try{${p ? bp(p) : ""}return (/*@/dbg*/`, w.start])
        inserts.push([w.end, 2, `/*@dbg*/)}finally{__dbg_exit()}}/*@/dbg*/`, w.start])
        return
      }
      inserts.push([w.start, 0, `/*@dbg*/;__dbg_enter(${q},${JSON.stringify(w.ctx)});try{/*@/dbg*/`, w.start])
      inserts.push([w.end, 2, `/*@dbg*/}finally{__dbg_exit()}/*@/dbg*/`, w.start])
    })
    analysis.all.forEach((p) => {
      if (exprProbes.get(p.offset) === p) return // written inside its arrow's block above
      inserts.push([p.offset, 1, `/*@dbg*/${bp(p)}/*@/dbg*/`, 0])
    })
    let out = src
    // from the end, so offsets stay right; at one offset, what's applied first ends up last: a closing `}` of an
    // outer function after an inner one's (`a => b => c` ends both at the same place)
    inserts
      .sort((a, b) => b[0] - a[0] || b[1] - a[1] || a[3] - b[3])
      .forEach(([offset, , text]) => (out = out.slice(0, offset) + text + out.slice(offset)))
    return out
  }

  // ES module syntax (`export function get(ctx)`, `import x from "y"`, common in pb_pages .ts files) as CommonJS,
  // which the replay runs. Only text on the same lines changes, so the line numbers stay the same. Other files are
  // given back as they are.
  function toCommonJS(src) {
    if (!/\b(export|import)\b/.test(src)) return src
    let ast
    try {
      acorn.parse(src, { ecmaVersion: "latest", sourceType: "script", allowReturnOutsideFunction: true, allowHashBang: true })
      return src // already a script
    } catch (_) {}
    try {
      ast = acorn.parse(src, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true })
    } catch (_) {
      return src // let analyze() report the syntax error
    }
    const edits = [] // [start, end, text]
    const exported = [] // [exported name, local name]
    const blank = (s, e) => src.slice(s, e).replace(/[^\n]/g, " ")
    for (const node of ast.body) {
      if (node.type === "ImportDeclaration") {
        const from = `require(${JSON.stringify(node.source.value)})`
        const parts = []
        const named = []
        for (const s of node.specifiers) {
          if (s.type === "ImportDefaultSpecifier") parts.push(`${s.local.name}=__dbg_default(${from})`)
          else if (s.type === "ImportNamespaceSpecifier") parts.push(`${s.local.name}=${from}`)
          else named.push(s.imported.name === s.local.name ? s.local.name : `${s.imported.name}:${s.local.name}`)
        }
        if (named.length) parts.push(`{${named.join(",")}}=${from}`)
        edits.push([node.start, node.end, parts.length ? `const ${parts.join(",")};` : from + ";"])
      } else if (node.type === "ExportNamedDeclaration" && node.declaration) {
        edits.push([node.start, node.declaration.start, blank(node.start, node.declaration.start)])
        const d = node.declaration
        if (d.type === "VariableDeclaration") d.declarations.forEach((x) => patternNames(x.id, []).forEach((n) => exported.push([n, n])))
        else if (d.id) exported.push([d.id.name, d.id.name])
      } else if (node.type === "ExportNamedDeclaration" && !node.source) {
        node.specifiers.forEach((s) => exported.push([s.exported.name || s.exported.value, s.local.name]))
        edits.push([node.start, node.end, blank(node.start, node.end)])
      } else if (node.type === "ExportDefaultDeclaration") {
        edits.push([node.start, node.declaration.start, "exports.default="])
        // `export default function get() {}` is a declaration: as an expression, it needs no name to be exported
      } else if (node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration") {
        const from = `require(${JSON.stringify(node.source.value)})`
        if (node.type === "ExportAllDeclaration") edits.push([node.start, node.end, `Object.assign(exports,${from});`])
        else edits.push([node.start, node.end, node.specifiers.map((s) => `exports.${s.exported.name}=${from}.${s.local.name};`).join("")])
      }
    }
    let out = src
    edits.sort((a, b) => b[0] - a[0]).forEach(([s, e, text]) => {
      // keep the newlines of what's replaced, so the lines after it don't move
      const nl = src.slice(s, e).split("\n").length - 1
      out = out.slice(0, s) + text + "\n".repeat(Math.max(0, nl - (text.split("\n").length - 1))) + out.slice(e)
    })
    const tail = exported.map(([name, local]) => `exports[${JSON.stringify(name)}]=${local};`).join("")
    return out + `\n;${tail}exports.__esModule=true;`
  }

  const compiled = new Map() // name + source -> instrumented code

  function code(name, src) {
    const key = name + "\0" + src
    if (!compiled.has(key)) {
      const js = toCommonJS(src)
      compiled.set(key, instrument(name, js, analyze(js)))
    }
    return compiled.get(key)
  }

  /* ---------------------------------------------------------------- */
  /* Values as plain JSON for the Variables view (as v1's describe)    */
  /* ---------------------------------------------------------------- */

  function describe(value, info, depth = 3) {
    const plain = (v, d, seen) => {
      if (info.has(v)) {
        const f = info.get(v)
        return f.view !== undefined ? f.view : `‹${f.type}›`
      }
      if (v === null) return null
      if (v === undefined) return "‹undefined›"
      const t = typeof v
      if (t === "function") return "ƒ " + (v.name || "anonymous") + "()"
      if (t === "number" && !isFinite(v)) return String(v)
      if (t === "bigint") return String(v) + "n"
      if (t === "symbol") return String(v)
      if (t !== "object") return v
      if (v instanceof Date) return v.toISOString()
      if (v instanceof Error) return "Error: " + v.message
      if (seen.includes(v)) return "‹circular›"
      if (d <= 0) return Array.isArray(v) ? `‹Array(${v.length})›` : "‹Object›"
      seen.push(v)
      if (Array.isArray(v)) return v.slice(0, 100).map((x) => plain(x, d - 1, seen))
      const out = {}
      for (const k of Object.keys(v).slice(0, 60)) out[k] = plain(v[k], d - 1, seen)
      return out
    }
    let type = info.has(value) ? info.get(value).type : value === null ? "null" : Array.isArray(value) ? "array" : typeof value
    let v
    try {
      v = plain(value, depth, [])
    } catch (err) {
      v = "‹cannot display: " + err.message + "›"
    }
    return { type, value: v }
  }

  /* ---------------------------------------------------------------- */
  /* One run                                                           */
  /* ---------------------------------------------------------------- */

  // run(files, rec, opts) replays rec once.
  //   files:  { "main.pb.js": source, "lib/greet.js": source, ... } (paths under pb_hooks)
  //   opts.globals:  the names the recorder faked
  //   opts.hooksDir: the server's pb_hooks folder (its __hooks), so paths made from __hooks match the recording
  //   opts.trace:    collect every step: { file, line, depth, stack: [{ file, line, ctx }] }
  //   opts.stopAt:   at this step (1-based), look: opts.frame (0 = top), opts.exprs (to evaluate there)
  // Returns { steps, inspect, error, misses, unused, used, response, template, same }. template: for a page whose
  // template ran, { file, answers }: the answers it got, which aren't replayed.
  async function run(files, rec, opts = {}) {
    const r = replayer(rec.log)
    const handlers = new Map()
    const add = (key, h) => {
      if (!handlers.has(key)) handlers.set(key, [])
      handlers.get(key).push(h)
    }
    const noop = () => {}

    // Stand-ins for the classes whose objects go back to Go (the recorder leaves them real, so nothing about them
    // is recorded). In the replay nothing goes to Go: a Middleware only has to exist, and an API error has to say
    // what PocketBase's says: its message as a sentence ("text is required" → "Text is required."), the same text
    // as the server's error, so a handler that throws one replays "the same".
    const sentence = (m) => {
      m = String(m || "").trim()
      if (!m) return ""
      m = m[0].toUpperCase() + m.slice(1)
      return /[.?!]$/.test(m) ? m : m + "."
    }
    class Middleware {
      constructor(func, priority, id) {
        Object.assign(this, { func, priority: priority || 0, id: id || "" })
      }
    }
    class ApiError extends Error {
      constructor(status, message, data) {
        const text = sentence(message || ApiError.defaults[status] || "")
        super(text)
        Object.assign(this, { name: "ApiError", status: status || 0, data: data || {} })
      }
      toString() {
        return this.message
      }
    }
    ApiError.defaults = {
      400: "Something went wrong while processing your request.", 401: "Missing or invalid authentication.",
      403: "You are not allowed to perform this request.", 404: "The requested resource wasn't found.",
      429: "Too Many Requests.", 500: "Something went wrong while processing your request.",
    }
    const apiError = (status) => class extends ApiError {
      constructor(message, data) {
        super(status, message, data)
      }
    }
    const goClasses = {
      Middleware, ApiError, BadRequestError: apiError(400), UnauthorizedError: apiError(401),
      ForbiddenError: apiError(403), NotFoundError: apiError(404), TooManyRequestsError: apiError(429),
      InternalServerError: apiError(500),
    }
    const modules = new Map()
    const fakes = {}
    const globals = opts.globals || []
    const fakeGlobal = (k) => (fakes[k] ??= r.fake(k, "global"))
    const HOOKS = String(opts.hooksDir || "/pb_hooks").replace(/\/+$/, "")
    const inHooks = (p) => {
      p = String(p).replace(/\/+$/, "")
      for (const base of [HOOKS, "/pb_hooks"]) if (p === base || p.startsWith(base + "/")) return normalize(p.slice(base.length))
      return null
    }

    // $os while the hook files load: their top-level code ran when the server loaded them, so it isn't in the
    // recording. A file that registers its hooks from a folder listing ($os.readDir(`${__hooks}/flows`)) gets the
    // listing of the replay's copy of pb_hooks (its code files only: not the recorder, other files or empty folders),
    // with name() and isDir() as Go's fs.DirEntry. Everything else ($os.readFile, …) stays a stand-in. In a handler,
    // $os answers from the recording, as every global.
    const hookFiles = () => Object.keys(files).filter((n) => !n.startsWith("pb_pages/"))
    const dirEntry = (name, dir) => ({
      name: () => name, isDir: () => dir, type: () => (dir ? 2147483648 : 0), toString: () => name,
      info: () => ({ name: () => name, isDir: () => dir, size: () => 0, mode: () => 0, modTime: () => null }),
    })
    const loadingOs = {
      readDir(path) {
        const rel = inHooks(path)
        const seen = new Map()
        if (rel !== null) {
          const prefix = rel ? rel + "/" : ""
          for (const n of hookFiles()) {
            if (!n.startsWith(prefix)) continue
            const rest = n.slice(prefix.length)
            const name = rest.split("/")[0]
            if (!seen.has(name)) seen.set(name, rest.includes("/"))
          }
        }
        if (!seen.size && rel !== "") throw new Error(`open ${path}: no such file or directory`)
        return [...seen.keys()].sort().map((name) => dirEntry(name, seen.get(name)))
      },
    }
    const osGlobal = () =>
      new Proxy(fakeGlobal("$os"), {
        get: (t, k) => (loading && typeof k === "string" && k in loadingOs ? loadingOs[k] : t[k]),
      })

    // the tracer
    const frames = [] // { file, ctx, line, scope, names }
    const steps = []
    let step = 0
    let inspect = null
    let loading = true // probes while loading the files (top-level code has none, but modules may run code)

    const scope = {
      __hooks: HOOKS,
      __dbg_enter(file, ctx) {
        frames.push({ file, ctx, line: null, scope: null, names: [] })
      },
      __dbg_exit() {
        frames.pop()
      },
      __dbg_bp(file, line, evalIn, names) {
        if (loading) return
        let top = frames[frames.length - 1]
        if (!top || top.file !== file) {
          top = { file, ctx: "anonymous function", line, scope: null, names: [] }
          frames.push(top)
        }
        top.line = line
        top.scope = evalIn
        top.names = names
        if (++step > MAX_STEPS) throw new Error(`stopped after ${MAX_STEPS} steps (an endless loop?)`)
        if (opts.trace) steps.push({ file, line, depth: frames.length, stack: frames.map((f) => ({ file: f.file, line: f.line, ctx: f.ctx })).reverse() })
        if (step === opts.stopAt) inspect = look(opts.frame || 0, opts.exprs || [])
      },
      routerAdd: (method, pattern, h) => add(`routerAdd(${JSON.stringify(method)},${JSON.stringify(pattern)})`, h),
      cronAdd: (id, _expr, h) => add(`cronAdd(${JSON.stringify(id)})`, h),
      routerUse: noop,
      ...goClasses,
      cronRemove: noop,
      migrate: noop,
      // as in the recorder: Date.now is recorded, and `new Date()` / `Date()` (now) take their time from it
      Date: new Proxy(Date, {
        get: (t, k) => (k === "now" ? fakeGlobal("Date.now") : Reflect.get(t, k)),
        construct: (t, args, nt) => Reflect.construct(t, args.length ? args : [fakeGlobal("Date.now")()], nt),
        apply: (t) => new t(fakeGlobal("Date.now")()).toString(),
      }),
      Math: new Proxy(Math, { get: (t, k) => (k === "random" ? fakeGlobal("Math.random") : Reflect.get(t, k)) }),
      require(path) {
        return load(resolve(String(path), "")).exports
      },
      // an imported module's default export, as Pages and TypeScript give it
      __dbg: { page: (mw) => mw }, // pb_pages/+middleware: export default __dbg.page(middleware)
      __dbg_default: (m) => (m && m.__esModule && "default" in m ? m.default : m),
    }

    // the variables of a frame, and expressions evaluated in it; reads only, the recording isn't used up
    function look(frameIndex, exprs) {
      const stack = frames.map((f) => ({ file: f.file, line: f.line, ctx: f.ctx })).reverse()
      const f = frames[frames.length - 1 - frameIndex] || frames[frames.length - 1]
      r.peek(true)
      try {
        const locals = {}
        for (const name of f.names) {
          try {
            locals[name] = describe(f.scope(name), r.info)
          } catch (err) {
            if (!/ReferenceError|before initialization|is not defined/.test(String(err))) locals[name] = { type: "error", value: String(err) }
          }
        }
        const evals = exprs.map((x) => {
          try {
            return describe(f.scope(x), r.info, 4)
          } catch (err) {
            return { type: "error", value: String(err) }
          }
        })
        return { stack, frame: frames.length - 1 - frames.indexOf(f), locals, evals, used: [...r.used] }
      } finally {
        r.peek(false)
      }
    }

    const isHook = (k) => typeof k === "string" && /^on[A-Z]/.test(k)
    const isGlobal = (k) => typeof k === "string" && (globals.includes(k) || k.startsWith("$"))
    const sandbox = new Proxy(scope, {
      has: (t, k) => k in t || isHook(k) || isGlobal(k),
      get: (t, k) => {
        if (k === Symbol.unscopables) return undefined
        if (k in t) return t[k]
        if (isHook(k)) return (h, ...tags) => add(`${k}(${tags.map((x) => JSON.stringify(x)).join(",")})`, h)
        if (k === "$os") return (fakes["$os:loading"] ??= osGlobal())
        if (isGlobal(k)) return fakeGlobal(k)
        return undefined
      },
    })
    // a module's own module, exports and require (its parameters) must win over the sandbox's: `with` comes first
    const OWN = ["module", "exports", "require"]
    const moduleSandbox = new Proxy(sandbox, { has: (t, k) => !OWN.includes(k) && k in t })

    const normalize = (p) => {
      const parts = []
      for (const s of p.split("/")) {
        if (s === "..") parts.pop()
        else if (s && s !== ".") parts.push(s)
      }
      return parts.join("/")
    }
    const withExt = (p, exts) => [p, ...exts.map((x) => p + x)].find((x) => x in files)

    function resolve(path, fromDir) {
      // pb_pages: relative to the file, or a bare name in a _private/ folder from the file's folder up (as Pages)
      if (fromDir === "pb_pages" || fromDir.startsWith("pb_pages/")) {
        if (path.startsWith("./") || path.startsWith("../")) return withExt(normalize(fromDir + "/" + path), [".js", ".ts", "/index.js", "/index.ts"]) || normalize(fromDir + "/" + path)
        for (let dir = fromDir; dir.startsWith("pb_pages"); dir = dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "") {
          const hit = withExt(dir + "/_private/" + path, [".js", ".ts", "/index.js", "/index.ts"])
          if (hit) return hit
        }
        return path
      }
      let p = inHooks(path) ?? path
      if (p.startsWith("./") || p.startsWith("../")) p = (fromDir ? fromDir + "/" : "") + p
      p = normalize(p)
      if (!(p in files) && p + ".js" in files) p += ".js"
      return p
    }

    function load(name) {
      if (modules.has(name)) return modules.get(name)
      if (!(name in files)) throw new Error("module not found: " + name)
      const module = { exports: {} }
      modules.set(name, module)
      const dir = name.includes("/") ? name.slice(0, name.lastIndexOf("/")) : ""
      const req = (p) => load(resolve(String(p), dir)).exports
      // A pb_pages module's top-level code ran on the server when the module was first loaded (Pages keeps it per
      // VM), most likely not in this recording: it gets stand-ins, and its lines aren't steps.
      const top = name.startsWith("pb_pages/")
      const was = loading
      if (top) {
        loading = true
        r.loading(true)
      }
      try {
        compile(name, OWN)(moduleSandbox, module, module.exports, req)
      } finally {
        if (top) {
          loading = was
          r.loading(was)
        }
      }
      return module
    }

    // Indirect eval with the wrapper on the first line keeps the file's line numbers; sourceURL names it in DevTools.
    function compile(name, params = []) {
      const url = name.startsWith("pb_pages/") ? name : "pb_hooks/" + name
      const src = `(function (__sim, ${params.join(", ")}) { with (__sim) { ${code(name, files[name])}\n} })\n//# sourceURL=${url}`
      return (0, eval)(src)
    }

    const isPage = rec.kind === "page"
    const loadErrors = [] // hook files that couldn't load in the replay: { file, error }
    if (!isPage) {
      r.loading(true)
      try {
        for (const name of Object.keys(files).sort()) {
          if (name.includes("/") || !/\.pb\.(c)?js$/.test(name)) continue // modules load on require()
          // a file that fails at the top level in the replay (something only the server has) doesn't stop the
          // replay of a handler in another file: it's noted, and the rest load
          try {
            compile(name)(sandbox)
          } catch (err) {
            if (err instanceof Miss) throw err
            loadErrors.push({ file: name, error: String(err) })
          }
        }
      } finally {
        r.loading(false)
      }
    }
    loading = false

    let error = null
    if (isPage) {
      try {
        await runPage(rec)
      } catch (err) {
        error = String(err)
      }
    } else {
      const handler = (handlers.get(rec.key) || [])[rec.n]
      if (!handler) {
        const why = loadErrors.map((x) => `${x.file} couldn't load in the replay: ${x.error}`).join("; ")
        throw new Error(`No ${rec.key}${rec.n ? " #" + (rec.n + 1) : ""} in the hook files any more.${why ? " " + why : ""}`)
      }
      const args = rec.kind === "cron" ? [] : [r.fake("e", rec.root ? rec.root.go : "event", rec.root ? rec.root.view : undefined)]
      try {
        await handler(...args)
      } catch (err) {
        error = String(err)
      }
    }

    // A pb_pages run, as Pages does it (driver.js): the +middleware files, root first (the root one is wrapped with
    // __dbg.page(), which here gives the middleware back as it is), then the route's .ts code: load, then the
    // method's handler. A page's template isn't replayed (yet): what it read stays unused.
    async function runPage(rec) {
      const pg = rec.page || {}
      const file = pg.file || (rec.where && rec.where.file) || ""
      const ctx = {}
      for (const k of pg.keys || []) ctx[k] = r.fake("ctx." + k, pg.types?.[k] || "object", pg.views?.[k])
      Object.assign(ctx, pg.plain || {})
      ctx.data = pg.data && typeof pg.data === "object" ? JSON.parse(JSON.stringify(pg.data)) : {}
      const dir = file.slice(0, file.lastIndexOf("/"))
      ctx.resolve = (name, opts) => {
        const mode = (opts && opts.mode) || "require"
        if (mode !== "require") return `‹${mode}: ${name} (not replayed)›`
        return scope.__dbg_default(load(resolve(String(name), dir)).exports)
      }
      ctx.include = (name) => `‹include ${name} (not replayed)›`

      const mod = (name) => scope.__dbg_default(load(name).exports)
      const sent = () => [...r.used].some((i) => /^ctx\.res\.(json|html|text|redirect|file|sse)\(/.test(rec.log[i].k))
      const assign = (v) => {
        if (v && typeof v === "object" && !r.info.has(v) && !sent()) Object.assign(ctx.data, v)
      }

      const mws = []
      const parts = dir.split("/")
      for (let i = 1; i <= parts.length; i++) {
        const d = parts.slice(0, i).join("/")
        const m = withExt(d + "/+middleware", [".ts", ".js"])
        if (m && m !== d + "/+middleware") mws.push(m)
      }
      const handlerFile = /\.ts$/.test(file) ? file : file.replace(/\.[^./]+$/, ".ts")
      let m = String(pg.method || "GET").toLowerCase()
      if (m === "head") m = "get"

      let mi = 0
      const next = async () => {
        if (mi < mws.length) {
          const name = mws[mi++]
          const fn = mod(name)
          if (typeof fn !== "function") throw new Error(name + " must export a function (ctx, next)")
          return fn(ctx, next)
        }
        const code = handlerFile in files ? mod(handlerFile) : null
        if (code && typeof code.load === "function") {
          assign(await code.load(ctx))
          if (sent()) return
        }
        const h = code && code[m]
        if (typeof h === "function") assign(await h(ctx))
      }
      await next()
    }

    // A page's template (and its layouts) ran after the marker the recorder put in the log: its answers aren't
    // replayed (yet), so they don't count as differences. They're reported as the template's.
    let unused = r.unused()
    let template = null
    const mark = isPage ? rec.log.findIndex((x) => x.template) : -1
    if (mark !== -1) {
      const file = (rec.page && rec.page.file) || ""
      template = { file, answers: unused.filter((x) => x.i > mark).length }
      unused = unused.filter((x) => x.i < mark)
    }
    const response = [...r.used]
      .map((i) => rec.log[i])
      .filter((x) => /^(e\.(json|string|html|xml|noContent|redirect|blob|file|stream)|ctx\.res\.(status|json|html|text|redirect|file|sse))\(/.test(x.k))
      .map((x) => x.k)
    const sameError = !!error && error.replace(/^Error: /, "") === String(rec.error || "").replace(/^Error: /, "")
    return {
      steps,
      inspect,
      error,
      sameError,
      loadErrors,
      misses: r.misses,
      unused,
      used: [...r.used],
      response,
      template,
      same: (!error || sameError) && !r.misses.length && !unused.length,
    }
  }

  root.DbgReplay = { run, analyze: (src) => analyze(toCommonJS(src)), describe }
})(typeof window !== "undefined" ? window : globalThis)
