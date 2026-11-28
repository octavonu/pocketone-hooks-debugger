/// <reference path="../types.d.ts" />

routerAdd("GET", "/api/hello/{name}", (e) => {
  const name = e.request.pathValue("name")
  const greet = require(`${__hooks}/lib/greet.js`).greet
  const greeting = greet(name)
  const superusers = e.app.countRecords("_superusers")
  return e.json(200, { greeting, superusers })
})

routerAdd("POST", "/api/notes", (e) => {
  const body = e.requestInfo().body
  const text = String(body.text || "").trim()
  if (!text) {
    return e.json(400, { error: "text is required" })
  }
  const notes = $app.findCollectionByNameOrId("notes")
  const record = new Record(notes)
  record.set("text", text)
  $app.save(record)
  const total = $app.countRecords("notes")
  return e.json(201, { id: record.id, text: record.get("text"), total, at: Date.now() })
})

routerAdd("GET", "/api/notes/summary", (e) => {
  const records = $app.findRecordsByFilter("notes", "text != ''", "-id", 3, 0)
  const words = []
  for (const r of records) {
    words.push(r.get("text"))
  }
  const token = $security.randomString(6)
  return e.json(200, { count: records.length, words, token })
})

// array methods with a callback on a list from Go: every element is recorded, the callbacks are stepped through
routerAdd("GET", "/api/notes/stats", (e) => {
  const records = $app.findRecordsByFilter("notes", "text != ''", "-id", 5, 0)
  const items = records.map((r) => ({ id: r.id, text: r.getString("text") }))
  const long = records.filter((r) => r.getString("text").length > 8)
  const chars = records.reduce((sum, r) => sum + r.getString("text").length, 0)
  const none = $app.findRecordsByFilter("notes", "id = ''", "", 1, 0).map((r) => r.id)
  const at = new Date().toISOString() // the time comes from Date.now, which is recorded
  const bytes = toBytes("hello").length // a P1 global, like toString
  return e.json(200, { items, long: long.length, chars, none, at, bytes })
})

// runs inside $app.save(): a recording inside a recording
onRecordCreate((e) => {
  const text = e.record.get("text")
  e.record.set("text", text.charAt(0).toUpperCase() + text.slice(1))
  return e.next()
}, "notes")
