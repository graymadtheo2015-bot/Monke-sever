import http from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import { createHmac, randomInt, randomBytes, timingSafeEqual } from 'node:crypto';
import { WebSocketServer } from 'ws';

const PORT = process.env.PORT || 8080;
const MOD_KEY = process.env.MOD_KEY || ''; // 6 to 8 digits. No key = no staff powers.
const ROOM_SIZE = 10;
const COSMETICS = ['tophat', 'crown', 'party', 'cowboy', 'propeller', 'headphones', 'shades', 'bowtie',
  'ogbadge', 'halo', 'wizard', 'chef', 'viking', 'antennae', 'mustache', 'chain', 'cape', 'jetpack'];
const STAFF_COSMETICS = ['earlybadge', 'modbadge'];
const FURS = ['brown', 'black', 'white', 'blue', 'pink', 'gold', 'red', 'green', 'purple', 'orange'];

const read = (file, fallback) => { try { return JSON.parse(readFileSync(file)); } catch { return fallback; } };
const write = (file, data) => { try { writeFileSync(file, JSON.stringify(data)); } catch (e) { console.error('could not save', file, e.message); } };

// ---- permanent 8 digit player numbers ----
const OWNER = '12509181'; // the first player ever gets this one
// SECRET signs each number, so a player keeps theirs even if this server loses its files
const SECRET = process.env.SECRET || read('secret.json', null) || randomBytes(32).toString('hex');
if (!process.env.SECRET) { write('secret.json', SECRET); console.warn('Set a SECRET variable so player numbers survive restarts.'); }
const sign = tag => createHmac('sha256', SECRET).update(tag).digest('hex');
const signed = (tag, sig) => typeof tag === 'string' && /^\d{8}$/.test(tag) && typeof sig === 'string' && sig.length === 64 &&
  timingSafeEqual(Buffer.from(sign(tag)), Buffer.from(sig.padEnd(64).slice(0, 64)));
const players = read('players.json', {}); // device id -> number
const used = new Set(Object.values(players));
function numberFor(uid, tag, sig) {
  let mine = signed(tag, sig) ? tag : players[uid];
  if (!mine) {
    if (!process.env.OWNER_TAKEN && !used.has(OWNER)) mine = OWNER;
    else do { mine = String(randomInt(10000000, 100000000)); } while (mine === OWNER || used.has(mine));
  }
  players[uid] = mine;
  used.add(mine);
  write('players.json', players);
  return mine;
}

// ---- mods the owner picked (by player number) ----
const mods = new Set(read('mods.json', []));
for (const tag of (process.env.MODS || '').split(',')) if (tag.trim()) mods.add(tag.trim());
const saveMods = () => write('mods.json', [...mods]);

// ---- bans (by player number) ----
const bans = new Set(read('bans.json', []));
for (const tag of (process.env.BANNED || '').split(',')) if (tag.trim()) bans.add(tag.trim());
bans.delete(OWNER);
const saveBans = () => write('bans.json', [...bans]);

// ---- names: picked once, one player each ----
const MOD_NAME = 'WTVR15';
const MOD_NAME_NUMBER = process.env.MOD_NAME_NUMBER || OWNER; // the only player who can take that name
const names = read('names.json', {}); // name -> number
function nameFor(tag, nick, sig) {
  const had = Object.keys(names).find(n => names[n] === tag);
  if (had) return had;
  if (typeof nick !== 'string' || !/^[A-Z0-9]{3,12}$/.test(nick)) return '';
  if (nick === MOD_NAME && tag !== MOD_NAME_NUMBER) return '';
  // a signed name is still yours after the server loses its files
  if (names[nick] && sig !== sign(tag + ':' + nick)) return '';
  names[nick] = tag;
  write('names.json', names);
  return nick;
}
const nickSig = p => (p.nick ? sign(p.name + ':' + p.nick) : '');
const isMod = p => p.name === OWNER || mods.has(p.name) || p.nick === MOD_NAME;

const server = http.createServer((req, res) => res.end('Monke server is running'));
const rooms = new Map();
let nextId = 1, keyFails = 0;
setInterval(() => (keyFails = 0), 600000);
const send = (p, msg) => { if (p.ws.readyState === 1) p.ws.send(JSON.stringify(msg)); };

function joinRoom(me, code) {
  leaveRoom(me);
  let name = code ? 'code-' + code : '';
  if (!name) {
    let n = 1;
    while (rooms.get('public-' + n)?.players.size >= ROOM_SIZE) n++;
    name = 'public-' + n;
  }
  const room = rooms.get(name) || { name, players: new Map() };
  if (room.players.size >= ROOM_SIZE) return joinRoom(me, '');
  rooms.set(name, room);
  room.players.set(me.id, me);
  Object.assign(me, { room, s: null });
  send(me, { t: 'welcome', id: me.id, name: me.name, sig: sign(me.name), owner: me.name === OWNER, mod: me.mod, nick: me.nick, nick_sig: nickSig(me), code: code || '' });
}
function leaveRoom(me) {
  if (!me.room) return;
  me.room.players.delete(me.id);
  if (!me.room.players.size) rooms.delete(me.room.name);
  me.room = null;
}

const vec = (a, n) => Array.isArray(a) && a.length === n && a.every(v => Number.isFinite(v) && Math.abs(v) < 1000);
const atNasa = p => p.s && p.s.h[0] < -50 && p.s.h[0] > -150;

const wss = new WebSocketServer({ server, maxPayload: 2048 });
wss.on('connection', ws => {
  const id = nextId++;
  const me = { id, ws, uid: '', name: '', nick: '', room: null, s: null, cos: [], fur: 'white', point: [false, false], ham: false, mod: false, tries: 0 };
  ws.alive = true;
  ws.on('pong', () => (ws.alive = true));
  ws.on('error', () => {});
  ws.on('close', () => leaveRoom(me));

  ws.on('message', data => {
    let m;
    try { m = JSON.parse(data); } catch { return; }
    if (!m || typeof m !== 'object') return;
    const code = typeof m.code === 'string' && /^[A-Z0-9]{1,12}$/.test(m.code) ? m.code : '';

    if (m.t === 'hello' && !me.uid && typeof m.uid === 'string' && /^[a-f0-9]{16,64}$/.test(m.uid)) {
      me.uid = m.uid;
      me.name = numberFor(me.uid, m.tag, m.sig);
      if (bans.has(me.name)) { send(me, { t: 'kicked', banned: true }); return ws.close(); }
      // one number can only be in the game once
      for (const room of rooms.values())
        for (const p of room.players.values())
          if (p.name === me.name) { p.ws.close(); leaveRoom(p); }
      me.nick = nameFor(me.name, m.nick, m.nick_sig);
      me.mod = isMod(me); // the owner and WTVR15 are always staff
      return joinRoom(me, code);
    }
    if (!me.room) return;

    if (m.t === 'name') {
      me.nick = nameFor(me.name, m.nick);
      const ok = me.nick !== '' && me.nick === m.nick;
      if (isMod(me)) me.mod = true;
      send(me, { t: 'name', ok, nick: me.nick, nick_sig: nickSig(me), mod: me.mod });
    } else if (m.t === 'join') joinRoom(me, code);
    else if (m.t === 'state' && vec(m.h, 3) && vec(m.q, 4) && vec(m.l, 3) && vec(m.r, 3)) {
      me.s = { h: m.h, q: m.q, l: m.l, r: m.r };
      const allowed = me.mod ? [...COSMETICS, ...STAFF_COSMETICS] : COSMETICS;
      me.cos = Array.isArray(m.cos) ? m.cos.filter(c => allowed.includes(c)).slice(0, 8) : [];
      me.fur = FURS.includes(m.fur) ? m.fur : 'white';
      me.point = Array.isArray(m.point) ? [m.point[0] === true, m.point[1] === true] : [false, false];
      me.ham = me.mod && m.ham === true;
      me.lefty = m.lefty === true;
    } else if (m.t === 'go') {
      // co-op: one astronaut presses start, everyone waiting at NASA starts too
      for (const p of me.room.players.values()) if (p !== me && atNasa(p)) send(p, { t: 'go' });
    } else if (m.t === 'modkey') {
      // limited guesses so the key can't be brute forced
      if (me.tries >= 5 || keyFails >= 30) return send(me, { t: 'mod', ok: false });
      me.mod = MOD_KEY.length >= 6 && m.key === MOD_KEY;
      if (!me.mod) { me.tries++; keyFails++; }
      send(me, { t: 'mod', ok: me.mod });
    } else if (m.t === 'hammer' && me.mod) {
      const other = me.room.players.get(m.id);
      if (!other || other === me || other.mod) return;
      if (m.mode === 'ban') { bans.add(other.name); saveBans(); }
      if (m.mode === 'ban' || m.mode === 'kick') {
        send(other, { t: 'kicked', banned: m.mode === 'ban' });
        leaveRoom(other);
        other.ws.close();
      } else if (m.mode === 'ice') send(other, { t: 'freeze' });
      else if (m.mode === 'home') send(other, { t: 'home' });
    } else if (m.t === 'unban' && me.mod) { bans.clear(); saveBans(); }
    else if (m.t === 'bantag' && me.mod && typeof m.tag === 'string' && /^\d{8}$/.test(m.tag) && m.tag !== OWNER && (me.name === OWNER || !mods.has(m.tag))) {
      if (m.on === false) bans.delete(m.tag);
      else {
        bans.add(m.tag);
        for (const room of rooms.values())
          for (const p of room.players.values())
            if (p.name === m.tag && !p.mod) { send(p, { t: 'kicked', banned: true }); leaveRoom(p); p.ws.close(); }
      }
      saveBans();
    } else if (m.t === 'admin' && me.name === OWNER && m.tag !== OWNER) {
      // the owner's menu: only works on someone in your lobby, mods included
      const other = [...me.room.players.values()].find(p => p.name === m.tag);
      if (!other) return;
      if (m.do === 'mod') {
        other.mod = !other.mod;
        if (other.mod) mods.add(other.name); else mods.delete(other.name);
        saveMods();
        send(other, { t: 'mod', ok: other.mod, removed: !other.mod });
      } else if (m.do === 'kick' || m.do === 'ban') {
        if (m.do === 'ban') { bans.add(other.name); saveBans(); mods.delete(other.name); saveMods(); }
        send(other, { t: 'kicked', banned: m.do === 'ban' });
        leaveRoom(other);
        other.ws.close();
      }
    }
  });
});

setInterval(() => {
  for (const room of rooms.values()) {
    const list = [...room.players.values()].filter(p => p.s)
      .map(p => ({ id: p.id, name: p.name, nick: p.nick, ...p.s, cos: p.cos, fur: p.fur, point: p.point, ham: p.ham, lefty: p.lefty, mod: p.mod }));
    for (const p of room.players.values()) send(p, { t: 'snap', n: room.players.size, list });
  }
}, 50);

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false;
    ws.ping();
  }
}, 15000);

server.listen(PORT, () => console.log('Monke server on port ' + PORT));
