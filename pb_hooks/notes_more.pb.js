/// <reference path="../types.d.ts" />

// More demo routes, shaped like a real app's: a global middleware, a route behind sign-in, an async route, a route
// with side effects a dry run can't undo, and PATCH / DELETE. tests/browsers.mjs checks the dry run on each.

// A global middleware (every request passes it). The replay loads this file too, so it must not break route replays.
routerUse(new Middleware((e) => {
  e.response.header().set("X-Demo", "notes_more")
  return e.next()
}, 10, "demo-mw"))

// Only for a signed-in superuser: without one, the middleware answers 401 and the handler never runs.
routerAdd("POST", "/api/notes/secure", (e) => {
  const text = String(e.requestInfo().body.text || "").trim()
  const record = new Record($app.findCollectionByNameOrId("notes"))
  record.set("text", text || "secure note")
  $app.save(record)
  return e.json(201, { id: record.id, text: record.get("text") })
}, $apis.requireSuperuserAuth())

// async: has no dry run yet (after an await, $app is the real app again), so a dry run of it is refused, not run.
routerAdd("POST", "/api/notes/slow", async (e) => {
  const record = new Record($app.findCollectionByNameOrId("notes"))
  record.set("text", "slow note")
  $app.save(record)
  return e.json(201, { id: record.id })
})

// A backup: saves a note, tells another server, and writes and removes a file. A dry run rolls back the note only:
// the HTTP call and the file changes stay. DEMO_PING_URL is where it calls (tests/browsers.mjs starts a small server
// there); without one, the call fails, and the route goes on.
routerAdd("POST", "/api/notes/backup", (e) => {
  const record = new Record($app.findCollectionByNameOrId("notes"))
  record.set("text", "backup made")
  $app.save(record)
  let pinged = false
  try {
    const res = $http.send({ url: $os.getenv("DEMO_PING_URL") || "http://127.0.0.1:8099/ping", method: "POST", body: record.id, timeout: 5 })
    pinged = res.statusCode === 200
  } catch (_) {}
  const file = "demo_backup.txt"
  $os.writeFile(file, "backup of " + record.id, 0o644)
  $os.remove(file)
  return e.json(201, { id: record.id, pinged })
})

routerAdd("PATCH", "/api/notes/{id}", (e) => {
  const record = $app.findRecordById("notes", e.request.pathValue("id"))
  record.set("text", String(e.requestInfo().body.text || ""))
  $app.save(record)
  return e.json(200, { id: record.id, text: record.get("text") })
})

routerAdd("DELETE", "/api/notes/{id}", (e) => {
  const record = $app.findRecordById("notes", e.request.pathValue("id"))
  $app.delete(record)
  return e.json(200, { deleted: record.id })
})
