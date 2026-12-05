// Superuser sign-in for the debugger: sets dbg_auth (HttpOnly, path /debug). Then back to the debugger page, with
// the link's filter/open/line if there was one (?next=; only the debugger page itself, so it can't send anyone away).
const next = (ctx) => {
  const n = String(ctx.req.query("next") || "")
  return /^\/debug\/\?[\w%=&.+\-~]*$/.test(n) ? n : "/debug/"
}
module.exports = {
  load(ctx) {
    return { next: next(ctx) === "/debug/" ? "" : next(ctx) }
  },
  post(ctx) {
    const { email, password } = ctx.req.body()
    try {
      const user = ctx.app.findAuthRecordByEmail("_superusers", String(email || ""))
      if (!user.validatePassword(String(password || ""))) throw new Error("wrong password")
      ctx.res.cookie("dbg_auth", user.newAuthToken(), { path: "/debug", sameSite: "Strict", maxAge: 7 * 24 * 3600 })
      return ctx.res.redirect(next(ctx))
    } catch (_) {
      const n = next(ctx)
      return { error: "Wrong email or password.", email: String(email || ""), next: n === "/debug/" ? "" : n }
    }
  },
}
