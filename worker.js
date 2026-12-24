// Vectra's server. Cloudflare serves the app's files by itself; this only answers POST /api/link,
// the TALK meeting point. It introduces two phones to each other: it holds each phone's connection
// notes until the other one collects them, then forgets them. Voices never come through here.
import { DurableObject } from 'cloudflare:workers';

const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const ROOM = /^([A-Z]{3,8}-[0-9]{3}|ch-[0-9a-f]{32})$/, KEY = /^[0-9a-f]{32}$/, MIN = 60e3;

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname !== '/api/link') return new Response('Not found', { status: 404 });
    if (request.method !== 'POST') return reply({ err: 'bad' }, 405);
    const text = await request.text(); if (text.length > 200_000) return reply({ err: 'bad' }, 413);
    let q; try { q = JSON.parse(text); } catch { return reply({ err: 'bad' }, 400); }
    if (!q || typeof q.op !== 'string' || typeof q.room !== 'string' || typeof q.key !== 'string') return reply({ err: 'bad' }, 400);
    if (!ROOM.test(q.room) || !KEY.test(q.key) || !['open', 'join', 'swap', 'leave'].includes(q.op)) return reply({ err: 'bad' });
    if (q.op === 'open' || q.op === 'join') {                       // stops anyone guessing their way through codes
      const { success } = await env.TRIES.limit({ key: request.headers.get('cf-connecting-ip') || 'unknown' }); if (!success) return reply({ err: 'slow' });
    }
    const send = Array.isArray(q.send) ? q.send.filter(s => typeof s === 'string' && s.length <= 16000) : [];
    try { return reply(await env.ROOMS.get(env.ROOMS.idFromName(q.room)).link(q.op, q.room, q.key, send.length > 40 ? [] : send, Number.isSafeInteger(q.after) ? q.after : 0)); }
    catch (e) { console.error('link', e.message); return reply({ err: 'down' }, 503); }
  },
};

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
