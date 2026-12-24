// Vectra's server. Cloudflare serves the app's files by itself; this only answers two things.
// POST /api/board is the weekly world scoreboard (the Board class below).
// POST /api/link is the TALK meeting point. It introduces two phones to each other: it holds each phone's connection
// notes until the other one collects them, then forgets them. Voices never come through here.
import { DurableObject } from 'cloudflare:workers';

const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const ROOM = /^([A-Z]{3,8}-[0-9]{3}|ch-[0-9a-f]{32})$/, KEY = /^[0-9a-f]{32}$/, MIN = 60e3;

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname, ip = request.headers.get('cf-connecting-ip') || 'unknown';
    if (path !== '/api/link' && path !== '/api/board') return new Response('Not found', { status: 404 });
    if (request.method !== 'POST') return reply({ err: 'bad' }, 405);
    const text = await request.text(); if (text.length > 200_000) return reply({ err: 'bad' }, 413);
    let q; try { q = JSON.parse(text); } catch { return reply({ err: 'bad' }, 400); }
    if (path === '/api/board') return board(q, ip, env);
    if (!q || typeof q.op !== 'string' || typeof q.room !== 'string' || typeof q.key !== 'string') return reply({ err: 'bad' }, 400);
    if (!ROOM.test(q.room) || !KEY.test(q.key) || !['open', 'join', 'swap', 'leave'].includes(q.op)) return reply({ err: 'bad' });
    if (q.op === 'open' || q.op === 'join') {                       // stops anyone guessing their way through codes
      const { success } = await env.TRIES.limit({ key: ip }); if (!success) return reply({ err: 'slow' });
    }
    const send = Array.isArray(q.send) ? q.send.filter(s => typeof s === 'string' && s.length <= 16000) : [];
    try { return reply(await env.ROOMS.get(env.ROOMS.idFromName(q.room)).link(q.op, q.room, q.key, send.length > 40 ? [] : send, Number.isSafeInteger(q.after) ? q.after : 0)); }
    catch (e) { console.error('link', e.message); return reply({ err: 'down' }, 503); }
  },
};

/* ---------- the world board: codenames and scores, nothing else ---------- */
const TOPS = { orbit: 600, stack: 500, beat: 6000, slice: 2500, chain: 4000, echo: 70, roll: 600, twitch: 400, vault: 200, ghosts: 700, flash: 480, loud: 600, rush: 250 };   // beyond human
const FIRST = 'CORAL AMBER TIDAL GOLDEN PEARL SUNLIT SOLAR COPPER BLAZING AURORA COMET RADIANT ABYSSAL COBALT SUNKEN SILENT INDIGO PHANTOM LUNAR VELVET NEBULA ECLIPSE ORBITAL UMBRAL'.split(' ');
const LAST = 'HERON OTTER LANTERN COMPASS FALCON MANTIS LYNX CIPHER WOLF MAGPIE RIPTIDE COYOTE GREMLIN RAVEN STATIC OCELOT'.split(' ');
const isGame = k => typeof k === 'string' && Object.hasOwn(TOPS, k), weekNo = () => Math.floor((Date.now() / 864e5 + 3) / 7);

async function board(q, ip, env) {
  if (!q || !['top', 'sync', 'forget'].includes(q.op)) return reply({ err: 'bad' }, 400);
  if (!(await env.SCORES.limit({ key: ip })).success) return reply({ err: 'slow' }, 429);
  let who = ''; if (KEY.test(q.key)) who = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(q.key)))].slice(0, 12).map(b => b.toString(16).padStart(2, '0')).join('');
  const B = env.BOARD.get(env.BOARD.idFromName('world'));
  try {
    if (q.op === 'top') return isGame(q.game) ? reply(await B.top(q.game, who)) : reply({ err: 'bad' }, 400);
    if (!who) return reply({ err: 'bad' }, 400);
    if (q.op === 'forget') return reply(await B.forget(who));
    const n = typeof q.name === 'string' ? q.name.split(' ') : []; if (n.length !== 2 || !FIRST.includes(n[0]) || !LAST.includes(n[1])) return reply({ err: 'bad' }, 400);     // only Vectra's own codenames, so nobody can post words
    if (q.week !== weekNo()) return reply({ ranks: {} });
    return reply(await B.sync(who, q.name, Object.entries(q.scores || {}).filter(([k, v]) => isGame(k) && Number.isSafeInteger(v) && v > 0 && v <= TOPS[k])));
  } catch (e) { console.error('board', e.message); return reply({ err: 'down' }, 503); }
}

export class Board extends DurableObject {
  constructor(ctx, env) { super(ctx, env); this.sql = ctx.storage.sql; this.sql.exec('create table if not exists s (w int, g text, who text, name text, v int, t int, primary key (w, g, who)) without rowid; create index if not exists s_top on s (w, g, v desc, t)'); }
  rank(w, g, who) { const m = this.sql.exec('select v, t from s where w = ? and g = ? and who = ?', w, g, who).toArray()[0]; if (!m) return null; const n = this.sql.exec('select count(*) n, coalesce(sum(v > ?1 or (v = ?1 and t < ?2)), 0) up from s where w = ?3 and g = ?4', m.v, m.t, w, g).one(); return [n.up + 1, n.n, m.v]; }
  sync(who, name, scores) {
    const w = weekNo(), t = Date.now(), ranks = {}; this.sql.exec('delete from s where w < ?', w - 1); this.sql.exec('update s set name = ? where w = ? and who = ? and name <> ?', name, w, who, name);
    for (const [g, v] of scores) { this.sql.exec('insert into s (w, g, who, name, v, t) values (?, ?, ?, ?, ?, ?) on conflict (w, g, who) do update set v = excluded.v, t = excluded.t where excluded.v > s.v', w, g, who, name, v, t); const r = this.rank(w, g, who); ranks[g] = [r[0], r[1]]; }
    return { ranks };
  }
  top(g, who) { const w = weekNo(), r = who && this.rank(w, g, who); return { top: this.sql.exec('select name, v, who from s where w = ? and g = ? order by v desc, t limit 8', w, g).toArray().map(x => [x.name, x.v, x.who === who ? 1 : 0]), me: r ? [r[0], r[2]] : null }; }
  forget(who) { this.sql.exec('delete from s where who = ?', who); return { ok: true }; }
}

// One of these exists per code, only while two phones are finding each other
export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env); this.seen = { a: 0, b: 0 }; this.last = 0;
    ctx.blockConcurrencyWhile(async () => { this.r = await ctx.storage.get('room') || null; this.notes = await ctx.storage.get('notes') || []; });
  }
  async save() { await this.ctx.storage.put({ room: this.r, notes: this.notes }); await this.ctx.storage.setAlarm(this.r.expires); }
  async clear() { this.r = null; this.notes = []; this.seen = { a: 0, b: 0 }; await this.ctx.storage.deleteAlarm(); await this.ctx.storage.deleteAll(); }
  async alarm() { if (!this.r || this.r.expires <= Date.now()) await this.clear(); else await this.ctx.storage.setAlarm(this.r.expires); }

  async link(op, room, key, send, after) {
    const t = Date.now(), code = !room.startsWith('ch-'); if (this.r && this.r.expires <= t) await this.clear();
    if (op === 'open' || op === 'join') {
      if (!this.r) {
        if (op === 'join' && code) return { err: 'none' };
        this.r = { a: key, b: null, expires: t + 15 * MIN }; this.seen.a = t; await this.save(); return { side: 'a' };
      }
      if (op === 'open') return { err: 'taken' };
      const r = this.r, stale = s => !code && this.seen[s] < t - 20e3;           // a phone that reopened Vectra has a new key
      const me = r.a === key ? 'a' : r.b === key || !r.b ? 'b' : stale('a') ? 'a' : stale('b') ? 'b' : null; if (!me) return { err: 'full' };
      this.notes = this.notes.filter(n => n.to !== me); r[me] = key; this.seen[me] = t; r.expires = me === 'a' ? Math.max(r.expires, t + 15 * MIN) : t + 360 * MIN;
      await this.save(); return { side: me };
    }
    const me = this.r && (this.r.a === key ? 'a' : this.r.b === key ? 'b' : null); if (!me) return { err: 'gone' };
    if (op === 'leave') { await this.clear(); return { ok: true }; }
    const you = me === 'a' ? 'b' : 'a', had = this.notes.length; this.seen[me] = t; this.notes = this.notes.filter(n => n.to !== me || n.id > after);
    let changed = this.notes.length !== had;
    if (send.length && this.notes.length < 200) { for (const body of send) { this.last = Math.max(this.last + 1, t * 100); this.notes.push({ id: this.last, to: you, body }); } changed = true; }
    if (changed) await this.ctx.storage.put('notes', this.notes);
    return { peer: this.seen[you] > t - 8e3, notes: this.notes.filter(n => n.to === me).map(n => [n.id, n.body]) };
  }
}
