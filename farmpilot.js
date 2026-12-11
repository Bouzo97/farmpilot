/*!
 * FarmPilot v1.2.3 – Farm-Assistent-Helfer für Die Stämme (nur Barbaren)
 *
 * Regeln, an die sich das Skript hält:
 *  - liest nur Seiten der eigenen Welt (Farm-Assistent, Truppenübersicht,
 *    /interface.php, /map/village.txt) – keine Drittseiten
 *  - jeder Klick bzw. Tastendruck schickt genau EINEN Angriff,
 *    kein Timer, kein automatisches Senden, gedrückt gehaltene Taste zählt nicht
 *  - alle Einstellungen über das Menü, gespeichert pro Welt im Browser
 *
 * Start: auf jeder Seite über die Schnellleiste – das Skript springt selbst
 * in den Farm-Assistenten, danach einfach noch einmal klicken.
 */
(function () {
  'use strict';

  if (typeof game_data === 'undefined') { alert('FarmPilot: Bitte im Spiel starten.'); return; }
  if (game_data.screen !== 'am_farm') { location.href = game_data.link_base_pure + 'am_farm'; return; }
  if (window.FarmPilot) { window.FarmPilot.toggle(); return; }

  const VERSION = '1.2.3';
  const K = k => 'farmpilot_' + game_data.world + '_' + k;
  const load = (k, d) => { try { const v = localStorage.getItem(K(k)); return v ? JSON.parse(v) : d; } catch (e) { return d; } };
  const save = (k, v) => { try { localStorage.setItem(K(k), JSON.stringify(v)); } catch (e) { console.warn('FarmPilot: Speichern fehlgeschlagen', e); } };

  // ---------------------------------------------------------------- Einstellungen
  const DEFAULTS = {
    fill: 40,            // Ziel-Auslastung in % der Vorlagen-Kapazität
    maxDist: 25,         // max. Entfernung in Feldern
    mineLevel: 3,        // Startschätzung Ø Minenstufe der Barbaren (wird pro Ziel gelernt)
    maxStore: 3000,      // Mindest-Obergrenze Rohstoffe pro Barbar (wird durch Spähberichte nach oben angepasst)
    useC: true,          // C nur, wenn ein frischer Spähbericht sicher viele Rohstoffe zeigt
    cMaxAge: 2,          // Spähbericht höchstens so viele Stunden alt
    cMinFactor: 2,       // erspähte Rohstoffe mind. das X-fache der B-Kapazität
    newBarbs: true,      // Barbaren, die noch nicht im FA stehen, mit aufnehmen
    newBarbMode: 'A',    // 'A' = erster Angriff mit kleinster Vorlage (enthält Späher), 'spy' = nur Späher
    spyCount: 1,         // Späher beim reinen Spähen
    wallMode: 'ram',     // 'ram' = Rammangriff vorschlagen, 'hide' = Wall-Dörfer ausblenden
    maxRamWall: 10,      // bis zu welcher Wallstufe Rammen vorgeschlagen werden
    escortAxe: 20,       // Begleit-Äxte beim Rammen (+1 Späher)
    ramTable: '2,4,7,10,14,19,24,30,37,45,55,65,77,90,105,120,140,160,180,200',
    skipForeign: true,   // Ziele mit fremdem laufendem Angriff überspringen
    maxHours: 12,        // Produktion höchstens so viele Stunden aufsummieren
    cfgVer: 2
  };
  const S = Object.assign({}, DEFAULTS, load('settings', {}));
  const T = load('targets', {});      // gelerntes Wissen pro Barbarendorf
  // Umstellung auf v1.2: alte, zu hohe Startwerte und aufgeblähte Lernwerte zurücksetzen
  if ((S.cfgVer || 1) < 2) {
    if (S.mineLevel === 8) S.mineLevel = DEFAULTS.mineLevel;
    if (S.maxHours === 24) S.maxHours = DEFAULTS.maxHours;
    S.cfgVer = 2;
    Object.values(T).forEach(t => { t.q = 1; delete t.lastRes; });
    save('settings', S); save('targets', T);
  }
  const STATS = load('stats', {});    // Statistik pro Tag
  const SESSION = { n: 0, A: 0, B: 0, C: 0, exp: 0, cap: 0, start: Date.now() };

  let WORLD = null, TPL = [], VILLS = [], ROWS = [], BARBS = null;
  let QUEUE = [], WAIT = [], SPECIAL = [];
  let busy = false, loaded = false, tab = 'due', open = true;

  // ---------------------------------------------------------------- Helfer
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const num = s => parseInt(String(s).replace(/[^\d]/g, ''), 10) || 0;
  const fmt = n => Math.round(n || 0).toLocaleString('de-DE');
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const coord = o => '(' + o.x + '|' + o.y + ')';
  const fmtMin = ms => { const m = Math.max(0, Math.round(ms / 60000)); return m < 60 ? m + ' Min' : Math.floor(m / 60) + ' h ' + (m % 60) + ' Min'; };
  const dayKey = d => { const x = d || new Date(); return x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-' + String(x.getDate()).padStart(2, '0'); };
  const link = (screen) => game_data.link_base_pure + screen;
  const linkFor = (vid, screen) => game_data.link_base_pure.replace(/village=\d+/, 'village=' + vid) + screen;

  async function getText(url) {
    const r = await fetch(url, { credentials: 'same-origin' });
    if (!r.ok) throw new Error('HTTP ' + r.status + ' bei ' + url);
    return r.text();
  }
  const getDoc = async url => new DOMParser().parseFromString(await getText(url), 'text/html');
  const kid = (el, n) => el ? [...el.children].find(c => c.tagName === n) : null;
  const kidNum = (el, n) => { const c = kid(el, n); return c ? parseFloat(c.textContent) : 0; };

  // Barbaren-Produktion pro Stunde (alle drei Minen) aus Ø Minenstufe
  const baseProd = () => 3 * 30 * Math.pow(1.163118, Math.max(1, S.mineLevel) - 1) * (WORLD ? WORLD.speed : 1);
  const icon = u => '<img src="' + (window.image_base || '/graphic/') + 'unit/unit_' + u + '.png" style="height:16px;vertical-align:middle" alt="' + u + '">';
  const ramFor = w => { const t = String(S.ramTable).split(',').map(num); return t[Math.min(w, t.length) - 1] || t[t.length - 1] || 0; };

  // ---------------------------------------------------------------- Daten laden
  async function loadWorld() {
    const c = load('world', null);
    if (c && Date.now() - c.at < 864e5) return c;
    const xml = t => new DOMParser().parseFromString(t, 'text/xml').documentElement;
    const cfg = xml(await getText('/interface.php?func=get_config'));
    const ui = xml(await getText('/interface.php?func=get_unit_info'));
    const units = {};
    [...ui.children].forEach(u => { units[u.tagName] = { speed: kidNum(u, 'speed'), carry: kidNum(u, 'carry') }; });
    const w = { at: Date.now(), speed: kidNum(cfg, 'speed') || 1, units };
    save('world', w);
    return w;
  }

  async function loadVillages() {
    const doc = await getDoc(link('overview_villages&mode=units&type=own_home&group=0&page=-1'));
    const table = doc.querySelector('#units_table');
    if (!table) throw new Error('Truppenübersicht nicht gefunden (Premium-Übersicht nötig).');
    const unitNames = [];
    table.querySelectorAll('th img').forEach(i => {
      const m = (i.getAttribute('src') || '').match(/unit_([a-z]+)\./);
      if (m && !unitNames.includes(m[1])) unitNames.push(m[1]);
    });
    const vills = [];
    table.querySelectorAll('tr').forEach(tr => {
      const vn = tr.querySelector('.quickedit-vn');
      const cells = tr.querySelectorAll('td.unit-item');
      if (!vn || !cells.length) return;
      const m = tr.textContent.match(/\((\d{1,3})\|(\d{1,3})\)/);
      if (!m) return;
      const units = {};
      unitNames.forEach((u, i) => { units[u] = cells[i] ? num(cells[i].textContent) : 0; });
      vills.push({ id: String(vn.dataset.id), x: +m[1], y: +m[2], units });
    });
    if (!vills.length) throw new Error('Keine eigenen Dörfer in der Truppenübersicht gefunden.');
    return vills;
  }

  function parseTemplates(doc) {
    const form = doc.querySelector('form[action*="edit_all"]') || doc;
    const map = new Map();
    form.querySelectorAll('input[name]').forEach(inp => {
      const m = inp.name.match(/^([a-z_]+)\[(\d+)\]$/);
      if (!m || !WORLD.units[m[1]]) return;
      if (!map.has(m[2])) map.set(m[2], {});
      const n = num(inp.value);
      if (n > 0) map.get(m[2])[m[1]] = n;
    });
    return [...map.entries()].slice(0, 2).map(([id, units], i) => {
      let cap = 0, speed = 0;
      Object.entries(units).forEach(([u, n]) => { cap += n * WORLD.units[u].carry; speed = Math.max(speed, WORLD.units[u].speed); });
      return { key: i === 0 ? 'A' : 'B', id, units, cap, speed };
    }).filter(t => t.cap > 0);
  }

  function serverNowWall() {
    const d = (document.getElementById('serverDate') || {}).textContent || '';
    const t = (document.getElementById('serverTime') || {}).textContent || '';
    const [dd, mm, yy] = d.split('/').map(Number);
    const [h, mi, s] = t.split(':').map(Number);
    const x = new Date(yy, mm - 1, dd, h, mi, s);
    return isNaN(x) ? Date.now() : x.getTime();
  }

  // "heute um 12:03:44", "gestern um …", "am 08.12. um …" (auch englisch) → Zeitstempel (Client-Zeit)
  function parseFaDate(txt) {
    const tm = txt.match(/(\d{1,2}):(\d{2})(?::(\d{2}))?/);
    if (!tm) return null;
    const nowWall = serverNowWall();
    const d = new Date(nowWall);
    if (/gestern|yesterday/i.test(txt)) d.setDate(d.getDate() - 1);
    else if (!/heute|today/i.test(txt)) {
      const dm = txt.match(/(\d{1,2})\.(\d{1,2})\.(\d{2,4})?/);
      if (dm) {
        d.setMonth(+dm[2] - 1, +dm[1]);
        if (dm[3]) d.setFullYear(+dm[3] < 100 ? 2000 + +dm[3] : +dm[3]);
        else if (d.getTime() > nowWall + 864e5) d.setFullYear(d.getFullYear() - 1);
      }
    }
    d.setHours(+tm[1], +tm[2], +(tm[3] || 0), 0);
    return Date.now() - (nowWall - d.getTime());
  }

  function headerIndex(table) {
    const ths = [...(table.querySelector('tr') || document.createElement('tr')).querySelectorAll('th')];
    const f = fn => ths.findIndex(fn);
    return {
      wall: f(th => th.querySelector('img[src*="wall"], img[title*="Wall" i], img[alt*="Wall" i]') || /\bwall\b/i.test(th.textContent + ' ' + (th.title || ''))),
      date: f(th => /datum|date|zeit|time/i.test(th.textContent)),
      res: f(th => th.querySelector('img[src*="res."], img[src*="/res"]') || /rohstoff|resource/i.test(th.textContent))
    };
  }

  function parseFaRows(doc, idx) {
    const out = [];
    doc.querySelectorAll('#plunder_list tr[id^="village_"]').forEach(tr => {
      const id = tr.id.split('_')[1];
      const tds = tr.querySelectorAll('td');
      const m = tr.textContent.match(/\((\d{1,3})\|(\d{1,3})\)/);
      if (!m) return;
      const dot = tr.querySelector('img[src*="dots/"]');
      const color = dot ? ((dot.getAttribute('src').match(/dots\/([a-z_]+)\./) || [])[1] || 'none') : 'none';
      const full = !!tr.querySelector('img[src*="max_loot/1"]');
      // Feste Reihenfolge im FA: … Datum | Rohstoffe | Wall | Entfernung | A | B | C …
      // → Zellen relativ zum A-Button bestimmen, Überschrift nur als Rückfall
      const aTd = tr.querySelector('a.farm_icon_a') ? tr.querySelector('a.farm_icon_a').closest('td') : null;
      const ai = aTd ? [...tds].indexOf(aTd) : -1;
      const rel = k => (ai >= k ? tds[ai - k] : null);
      const isWall = td => td && /^\s*(\d{1,2}|\?|-)\s*$/.test(td.textContent);
      const wallTd = isWall(rel(2)) ? rel(2) : (idx.wall >= 0 && isWall(tds[idx.wall]) ? tds[idx.wall] : null);
      const resTd = rel(3) && (rel(3).textContent.match(/\d[\d.]*/g) || []).length >= 3 ? rel(3) : (idx.res >= 0 ? tds[idx.res] : null);
      const dateTd = rel(4) && /\d{1,2}:\d{2}/.test(rel(4).textContent) ? rel(4) : null;
      const dateCell = dateTd || (idx.date >= 0 && tds[idx.date] && /\d{1,2}:\d{2}/.test(tds[idx.date].textContent) ? tds[idx.date] : [...tds].find(td => /\d{1,2}:\d{2}:\d{2}/.test(td.textContent)));
      const t0 = dateCell ? parseFaDate(dateCell.textContent) : null;
      let res = null;
      const resCell = resTd;
      if (resCell) {
        const nums = (resCell.textContent.match(/\d[\d.]*/g) || []).map(num);
        if (nums.length >= 3) res = nums[0] + nums[1] + nums[2];
      }
      let wall = null;
      if (wallTd) { const w = parseInt(wallTd.textContent, 10); wall = isNaN(w) ? null : w; }
      let reportId = null;
      const cBtn = tr.querySelector('a.farm_icon_c');
      if (cBtn && !/disabled/.test(cBtn.className)) {
        const om = (cBtn.getAttribute('onclick') || '').match(/\d+/g);
        if (om && om.length >= 2) reportId = om[1];
      }
      const foreign = !!tr.querySelector('img[src*="command/attack"]');
      out.push({ id, x: +m[1], y: +m[2], color, full, t0, res, wall, reportId, foreign });
    });
    return out;
  }

  async function loadFarmList(progress) {
    const base = link('am_farm&order=distance&dir=asc&Farm_page=');
    const first = await getDoc(base + 0);
    const tpls = parseTemplates(first);
    const table = first.querySelector('#plunder_list');
    if (!table) throw new Error('Farm-Assistent-Liste nicht gefunden (Premium aktiv?).');
    const idx = headerIndex(table);
    let pages = 1;
    first.querySelectorAll('#plunder_list_nav .paged-nav-item').forEach(a => { pages = Math.max(pages, num(a.textContent)); });
    const sel = first.querySelector('#plunder_list_nav select');
    if (sel) pages = Math.max(pages, sel.options.length);
    let rows = parseFaRows(first, idx);
    for (let p = 1; p < pages; p++) {
      progress(p + 1, pages);
      await sleep(250);
      rows = rows.concat(parseFaRows(await getDoc(base + p), idx));
    }
    return { tpls, rows };
  }

  async function loadBarbs() {
    const txt = await getText('/map/village.txt');
    const barbs = new Map();
    txt.split('\n').forEach(line => {
      const p = line.split(',');
      if (p.length < 6 || p[4] !== '0') return;
      barbs.set(p[0], { id: p[0], x: +p[2], y: +p[3], points: +p[5] });
    });
    return barbs;
  }

  // ---------------------------------------------------------------- Lernen
  // Pro Ziel wird ein Ertragsfaktor q gelernt (1 = Schätzung aus Minenstufe).
  // Volle Beute → q steigt, teilweise Beute → q sinkt. Mitfarmer drücken q nach unten.
  function learn() {
    const base = baseProd(), now = Date.now();
    ROWS.forEach(r => {
      const t = T[r.id] || (T[r.id] = { q: 1, sent: [] });
      t.sent = (t.sent || []).filter(s => s.arr > now - 3 * 864e5);
      if (r.res != null) t.maxSeen = Math.max(t.maxSeen || 0, r.res);
      if (r.t0 && t.lastT && r.t0 > t.lastT + 60000) {
        const dtH = Math.min((r.t0 - t.lastT) / 3.6e6, S.maxHours || 12);
        const match = t.sent.find(s => Math.abs(s.arr - r.t0) < 5 * 60000);
        const cap = match ? match.cap : (TPL[0] ? TPL[0].cap : 0);
        if (dtH > 0.05 && cap > 0) {
          const p = (t.q || 1) * base;
          const prevLeft = t.lastRes != null ? t.lastRes : 0;
          let np;
          if (r.full && r.res != null) {
            // volle Beute + Späher: produziert = Beute (= Kapazität) + Rest jetzt − Rest vorher → echte Messung
            const est = Math.max(0, cap + r.res - prevLeft) / dtH;
            np = 0.5 * p + 0.5 * est;
          } else if (r.full) {
            // volle Beute ohne Spähdaten: nur Untergrenze bekannt
            np = Math.max(p * 0.9, cap / dtH);
          } else {
            // teilweise Beute: Dorf leer geräumt, es war weniger als die Kapazität da → Obergrenze
            const ub = Math.max(0, cap - prevLeft) / dtH;
            np = Math.min(p, ub * 0.75);
          }
          t.q = Math.min(5, Math.max(0.05, np / base));
        }
      }
      if (r.t0 && (!t.lastT || r.t0 > t.lastT)) {
        t.lastT = r.t0;
        t.lastRes = r.res != null ? r.res : (r.full ? null : 0);
      }
      t.seen = now;
    });
    for (const id in T) if (T[id].seen && now - T[id].seen > 14 * 864e5) delete T[id];
    save('targets', T);
  }

  // erwartete Rohstoffe beim Eintreffen
  function expectedAt(r, t, arr, base) {
    let from = r.t0 || null, r0 = (r.res != null && r.t0) ? r.res : 0;
    const prev = (t.sent || []).filter(s => s.arr < arr && (!from || s.arr > from)).sort((a, b) => b.arr - a.arr)[0];
    if (prev) { from = prev.arr; r0 = 0; }
    if (!from) return null;
    const hours = Math.min(Math.max(0, arr - from) / 3.6e6, S.maxHours || 12);
    const store = Math.max(S.maxStore || 0, (t.maxSeen || 0) * 1.1);
    const e = r0 + (t.q || 1) * base * hours;
    return store > 0 ? Math.min(e, store) : e;
  }

  // ---------------------------------------------------------------- Planen
  function plan() {
    const now = Date.now(), thr = S.fill / 100, base = baseProd();
    const units = new Map(VILLS.map(v => [v.id, Object.assign({}, v.units)]));
    const has = (v, need) => Object.entries(need).every(([u, n]) => (units.get(v.id)[u] || 0) >= n);
    const take = (v, need) => Object.entries(need).forEach(([u, n]) => { units.get(v.id)[u] -= n; });
    const desc = [...TPL].sort((a, b) => b.cap - a.cap);
    const smallest = desc[desc.length - 1], biggest = desc[0];
    const canC = S.useC && window.Accountmanager && Accountmanager.send_units_link_from_report;
    QUEUE = []; WAIT = []; SPECIAL = [];

    const targets = ROWS.filter(r => !BARBS || BARBS.has(r.id));
    if (S.newBarbs && BARBS) {
      const known = new Set(ROWS.map(r => r.id));
      BARBS.forEach(b => { if (!known.has(b.id)) targets.push({ id: b.id, x: b.x, y: b.y, isNew: true, color: 'none', wall: null, t0: null, res: null }); });
    }

    const special = (type, r, near) => {
      const t0 = T[r.id] || {};
      const mult = (type === 'ram' && t0.lastRamAt && r.t0 > t0.lastRamAt && t0.ramWall === r.wall) ? (t0.ramMult || 1) * 1.5 : 1;
      const need = type === 'spy' ? { spy: S.spyCount } : { axe: S.escortAxe, spy: 1, ram: Math.ceil(ramFor(r.wall) * mult) };
      const o = near.find(o => has(o.v, need)) || near[0];
      const ok = has(o.v, need);
      if (ok) take(o.v, need);
      SPECIAL.push({ type, r, v: o.v, d: o.d, need, ok, mult });
    };

    for (const r of targets) {
      const near = VILLS.map(v => ({ v, d: dist(v, r) })).filter(o => o.d > 0 && o.d <= S.maxDist).sort((a, b) => a.d - b.d);
      if (!near.length) continue;
      const t = T[r.id] || { q: 1, sent: [] };
      let rammed = false;
      if (t.specialAt) {
        const fresh = r.t0 && r.t0 > t.specialAt;           // neuer FA-Bericht seit dem Öffnen
        if (fresh) { delete t.specialAt; delete t.specialType; delete t.specialArr; }
        else if (now < (t.specialArr || t.specialAt + 2 * 3.6e6) + 10 * 60000) continue;   // noch unterwegs
        else if (t.specialType === 'ram') rammed = true;    // Rammen angekommen, FA kennt das Ergebnis noch nicht
      }
      const wall = rammed ? 0 : r.wall;
      const ownPend = (t.sent || []).some(s => s.arr > now);
      if (r.foreign && !ownPend && S.skipForeign) continue;
      if (r.isNew && ownPend) continue;

      if (r.isNew && S.newBarbMode === 'spy') { special('spy', r, near); continue; }
      // Wall zuerst: gelbe/rote Berichte bei Wall-Dörfern kommen meist vom Wall selbst → direkt rammen
      if (wall > 0) { if (S.wallMode === 'ram' && wall <= S.maxRamWall) special('ram', r, near); continue; }
      // kein Wall, aber Verluste → vermutlich Truppen im Dorf → spähen (nur wenn nicht gerade gerammt)
      if (!rammed && /red|yellow/.test(r.color)) { special('spy', r, near); continue; }

      if (r.isNew) {
        const o = near.find(o => has(o.v, smallest.units));
        if (!o) continue;
        take(o.v, smallest.units);
        QUEUE.push({ r, v: o.v, d: o.d, tpl: smallest, c: false, arr: now + o.d * smallest.speed * 60000, exp: null, q: 1, score: 0 });
        continue;
      }

      let chosen = null;
      for (const o of near) {
        for (const tpl of desc) {
          if (!has(o.v, tpl.units)) continue;
          const arr = now + o.d * tpl.speed * 60000;
          const exp = expectedAt(r, t, arr, base);
          if (exp === null || exp >= thr * tpl.cap) { chosen = { o, tpl, arr, exp: exp === null ? tpl.cap : exp }; break; }
        }
        if (chosen) break;
      }

      if (chosen) {
        // C nur bei Sicherheit: frischer Bericht, erspähte Rohstoffe allein schon groß,
        // seitdem kein eigener Angriff angekommen und kaum Mitfarmer – sonst B
        const sinceReport = (t.sent || []).some(x => r.t0 && x.arr > r.t0 && x.arr < chosen.arr);
        const useC = canC && r.reportId && r.res != null && r.t0 && chosen.tpl === biggest &&
          (now - r.t0) <= (S.cMaxAge || 2) * 3.6e6 &&
          r.res >= (S.cMinFactor || 2) * biggest.cap &&
          !sinceReport && (t.q || 1) >= 0.5;
        take(chosen.o.v, chosen.tpl.units);
        const cap = useC ? chosen.exp : chosen.tpl.cap;
        const hours = chosen.o.d * chosen.tpl.speed / 60;
        QUEUE.push({ r, v: chosen.o.v, d: chosen.o.d, tpl: chosen.tpl, c: !!useC, arr: chosen.arr, exp: chosen.exp, q: t.q || 1,
          score: Math.min(chosen.exp, cap) / Math.max(hours, 0.01) });
      } else {
        const o = near.find(o => has(o.v, smallest.units)) || near[0];
        const arr = now + o.d * smallest.speed * 60000;
        const exp = expectedAt(r, t, arr, base) || 0;
        const p = (t.q || 1) * base;
        const waitMs = p > 0 ? Math.max(0, (thr * smallest.cap - exp) / p * 3.6e6) : Infinity;
        WAIT.push({ r, v: o.v, d: o.d, waitMs, exp, q: t.q || 1, noUnits: !has(o.v, smallest.units) });
      }
    }
    QUEUE.sort((a, b) => b.score - a.score);
    SPECIAL.sort((a, b) => (a.type === b.type ? a.d - b.d : a.type === 'ram' ? -1 : 1));
    WAIT.sort((a, b) => a.waitMs - b.waitMs);
  }

  // ---------------------------------------------------------------- Senden
  function record(job) {
    const now = Date.now();
    const t = T[job.r.id] || (T[job.r.id] = { q: 1, sent: [] });
    const cap = job.c ? job.exp : job.tpl.cap;
    t.sent = (t.sent || []).concat([{ arr: job.arr, cap }]);
    t.seen = now;
    save('targets', T);
    const key = job.c ? 'C' : job.tpl.key;
    const got = Math.min(job.exp == null ? 0 : job.exp, cap);
    const day = STATS[dayKey()] || (STATS[dayKey()] = { n: 0, A: 0, B: 0, C: 0, exp: 0, cap: 0 });
    [SESSION, day].forEach(s => { s.n++; s[key]++; s.exp += got; s.cap += cap; });
    Object.keys(STATS).sort().slice(0, -30).forEach(k => delete STATS[k]);
    save('stats', STATS);
  }

  function sendNext() {
    if (busy || !loaded) return;
    const job = QUEUE[0];
    if (!job) { UI.InfoMessage('FarmPilot: Gerade kein Angriff fällig.'); return; }
    const am = window.Accountmanager;
    if (!am || !am.send_units_link) { UI.ErrorMessage('FarmPilot: Farm-Assistent-Funktionen nicht gefunden – Seite neu laden.'); return; }
    busy = true; render();
    const url = (job.c ? am.send_units_link_from_report : am.send_units_link).replace(/village=\d+/, 'village=' + job.v.id);
    const data = job.c ? { report_id: job.r.reportId } : { target: job.r.id, template_id: job.tpl.id, source: job.v.id };
    TribalWars.post(url, null, data, function (resp) {
      QUEUE.shift();
      record(job);
      UI.SuccessMessage((resp && resp.success) || ('FarmPilot: ' + (job.c ? 'C' : job.tpl.key) + ' → ' + coord(job.r)));
      busy = false; render();
    }, function (err) {
      QUEUE.shift();
      busy = false;
      UI.ErrorMessage('FarmPilot: ' + coord(job.r) + ' nicht gesendet' + (err ? ' – ' + err : ''));
      render();
    });
  }

  function openSpecial(i) {
    const s = SPECIAL[i];
    if (!s) return;
    // gleiches Muster wie der Versammlungsplatz-Link im Farm-Assistenten: Ziel per ID, Truppen als Parameter
    let url = linkFor(s.v.id, 'place&target=' + s.r.id);
    Object.entries(s.need).forEach(([u, n]) => { if (n > 0) url += '&' + u + '=' + n; });
    const t = T[s.r.id] || (T[s.r.id] = { q: 1, sent: [] });
    t.specialAt = Date.now();
    t.specialType = s.type;
    const slow = Math.max(...Object.keys(s.need).filter(u => s.need[u] > 0).map(u => (WORLD.units[u] || {}).speed || 0));
    t.specialArr = Date.now() + s.d * slow * 60000;
    if (s.type === 'ram') { t.ramWall = s.r.wall; t.ramMult = s.mult || 1; t.lastRamAt = Date.now(); }
    delete t.specialUntil;
    t.seen = Date.now();
    save('targets', T);
    SPECIAL.splice(i, 1);
    render();
    window.open(url, '_blank');
  }

  // ---------------------------------------------------------------- Oberfläche
  const CSS = `
  #fp{position:fixed;top:70px;right:10px;width:min(440px,96vw);max-height:86vh;overflow:auto;z-index:99999;
      background:#f4e4bc;border:2px solid #7d510f;border-radius:6px;font:12px Verdana,Arial,sans-serif;color:#000;
      box-shadow:0 4px 18px rgba(0,0,0,.45)}
  @media (max-width:640px){#fp{left:2vw;right:2vw;width:auto;top:auto;bottom:6px;max-height:75vh}}
  #fp .h{display:flex;justify-content:space-between;align-items:center;background:#c1a264;padding:6px 8px;font-weight:bold}
  #fp .h span{cursor:pointer;padding:0 6px;font-size:16px}
  #fp .b{padding:8px}
  #fp .st{color:#603000;margin-bottom:6px;min-height:14px}
  #fp .go{display:block;width:100%;padding:14px 6px;font-size:18px;font-weight:bold;color:#fff;background:#3b7d1e;
          border:0;border-radius:5px;cursor:pointer;touch-action:manipulation}
  #fp .go:disabled{background:#8a8a8a}
  #fp .nx{text-align:center;margin:5px 0 8px;font-size:12px}
  #fp .fill{display:flex;align-items:center;gap:6px;margin:6px 0}
  #fp .fill input[type=range]{flex:1}
  #fp .fill input[type=number]{width:52px}
  #fp .tabs{display:flex;flex-wrap:wrap;gap:3px;margin:8px 0 6px}
  #fp .tabs a{flex:1;text-align:center;padding:6px 2px;background:#e3d5b3;border:1px solid #c1a264;border-radius:3px;cursor:pointer;font-weight:bold;color:#603000}
  #fp .tabs a.on{background:#c1a264;color:#000}
  #fp table{width:100%;border-collapse:collapse}
  #fp td,#fp th{padding:3px 4px;border-bottom:1px solid #dcc89c;text-align:left;vertical-align:middle}
  #fp th{background:#e3d5b3}
  #fp .r{text-align:right}
  #fp .bad{color:#b00000;font-weight:bold}
  #fp .ok{color:#2a6b10;font-weight:bold}
  #fp .btn2{padding:6px 10px;margin:2px;cursor:pointer}
  #fp .set label{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:4px 0;border-bottom:1px dotted #c1a264}
  #fp .set input[type=number]{width:70px}
  #fp .set input[type=text]{width:100%}
  #fp .hint{font-size:11px;color:#604020;margin:3px 0 6px}
  #fp textarea{width:100%;height:120px;font:11px monospace}`;

  function buildPanel() {
    const st = document.createElement('style'); st.textContent = CSS; document.head.appendChild(st);
    const d = document.createElement('div'); d.id = 'fp'; document.body.appendChild(d);
    d.addEventListener('click', onClick);
    d.addEventListener('change', onChange);
    d.addEventListener('input', e => {
      if (e.target.id === 'fp-fill-r') { const n = d.querySelector('#fp-fill-n'); if (n) n.value = e.target.value; }
    });
    document.addEventListener('keydown', e => {
      if (!open || e.repeat) return;
      if (e.target && /^(input|textarea|select)$/i.test(e.target.tagName)) return;
      if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); sendNext(); }
    }, true);
  }

  function setStatus(txt) { const s = document.querySelector('#fp .st'); if (s) s.textContent = txt; }

  function nextLabel() {
    const j = QUEUE[0];
    if (!j) return loaded ? 'Nichts fällig – siehe „Wartend“.' : '';
    const k = j.c ? 'C' : j.tpl.key;
    const e = j.exp == null ? 'neu' : 'erw. ' + fmt(j.exp) + ' / ' + fmt(j.c ? j.exp : j.tpl.cap);
    return '<b>' + k + '</b> → ' + coord(j.r) + ' · ' + j.d.toFixed(1) + ' F · ' + e + ' · aus ' + coord(j.v);
  }

  function qCell(q) { const p = Math.round(q * 100); return '<span class="' + (p < 50 ? 'bad' : p >= 100 ? 'ok' : '') + '">' + p + ' %</span>'; }

  function render() {
    const d = document.getElementById('fp');
    if (!d) return;
    d.style.display = open ? '' : 'none';
    const tabs = [['due', 'Fällig (' + QUEUE.length + ')'], ['spec', 'Spähen/Rammen (' + SPECIAL.length + ')'], ['wait', 'Wartend (' + WAIT.length + ')'], ['stats', 'Statistik'], ['set', '⚙']];
    let body = '';
    if (!loaded) body = '';
    else if (tab === 'due') body = renderDue();
    else if (tab === 'spec') body = renderSpecial();
    else if (tab === 'wait') body = renderWait();
    else if (tab === 'stats') body = renderStats();
    else body = renderSettings();
    const st = d.querySelector('.st') ? d.querySelector('.st').textContent : '';
    d.innerHTML =
      '<div class="h">FarmPilot <small>v' + VERSION + '</small><span data-a="close" title="Schließen">✕</span></div>' +
      '<div class="b"><div class="st">' + st + '</div>' +
      '<button class="go" data-a="send" ' + (!loaded || busy || !QUEUE.length ? 'disabled' : '') + '>' + (busy ? '… sendet' : '▶ Senden (Enter)') + '</button>' +
      '<div class="nx">' + nextLabel() + '</div>' +
      '<div class="fill">Auslastung <input id="fp-fill-r" type="range" min="5" max="100" step="5" value="' + S.fill + '">' +
      '<input id="fp-fill-n" type="number" min="1" max="200" value="' + S.fill + '"> %</div>' +
      '<div style="display:flex;gap:4px"><button class="btn2" data-a="reload" style="flex:1">⟳ Daten neu laden</button></div>' +
      '<div class="tabs">' + tabs.map(([k, l]) => '<a data-tab="' + k + '" class="' + (tab === k ? 'on' : '') + '">' + l + '</a>').join('') + '</div>' +
      body + '</div>';
  }

  function renderDue() {
    if (!QUEUE.length) return '<div class="hint">Gerade ist kein Angriff fällig. Auslastung senken oder unter „Wartend“ schauen.</div>';
    return '<table><tr><th>#</th><th>Ziel</th><th>V</th><th class="r">F</th><th class="r">erw.</th><th class="r">Ress/h</th></tr>' +
      QUEUE.slice(0, 40).map((j, i) => '<tr><td>' + (i + 1) + '</td><td>' + coord(j.r) + (j.r.isNew ? ' <i>neu</i>' : '') + '</td><td><b>' + (j.c ? 'C' : j.tpl.key) + '</b></td><td class="r">' + j.d.toFixed(1) +
        '</td><td class="r">' + (j.exp == null ? '?' : fmt(j.exp)) + '</td><td class="r">' + fmt(j.q * baseProd()) + ' ' + qCell(j.q) + '</td></tr>').join('') +
      '</table>' + (QUEUE.length > 40 ? '<div class="hint">… und ' + (QUEUE.length - 40) + ' weitere</div>' : '') +
      '<div class="hint">Ertrag = gelernter Ertrag des Ziels im Vergleich zur Schätzung. Niedrige Werte bedeuten meistens, dass dort jemand mitfarmt.</div>';
  }

  function renderSpecial() {
    if (!SPECIAL.length) return '<div class="hint">Keine Späh- oder Rammangriffe nötig.</div>';
    return '<div class="hint">Öffnet den Versammlungsplatz mit vorausgefüllten Truppen. Dort wie gewohnt abschicken. Das Ziel bleibt ausgeblendet, bis die Truppen angekommen sind. Nach dem Rammen kommt das Dorf in „Fällig“, damit ein normaler Farmangriff (mit Späher) den neuen Wall im Farm-Assistenten sichtbar macht. Ist der Wall dann noch gleich hoch, schlägt das Skript 50 % mehr Rammen vor.</div>' +
      '<table><tr><th>Art</th><th>Ziel</th><th>Truppen</th><th class="r">F</th><th></th></tr>' +
      SPECIAL.map((s, i) => '<tr><td>' + (s.type === 'spy' ? icon('spy') + ' Spähen' : icon('ram') + ' <b>Rammen</b> · Wall ' + s.r.wall + (s.mult > 1 ? ' <small>(+50 %)</small>' : '')) + '</td><td>' + coord(s.r) + '</td><td>' +
        Object.entries(s.need).map(([u, n]) => n + ' ' + icon(u)).join(' ') + (s.ok ? '' : ' <span class="bad">fehlt</span>') +
        '</td><td class="r">' + s.d.toFixed(1) + '</td><td><button class="btn2" data-a="special" data-i="' + i + '">Öffnen</button></td></tr>').join('') + '</table>';
  }

  function renderWait() {
    if (!WAIT.length) return '<div class="hint">Keine wartenden Ziele.</div>';
    return '<table><tr><th>Ziel</th><th class="r">F</th><th class="r">lohnt in</th><th class="r">Ertrag</th></tr>' +
      WAIT.slice(0, 40).map(w => '<tr><td>' + coord(w.r) + '</td><td class="r">' + w.d.toFixed(1) + '</td><td class="r">' +
        (w.noUnits ? '<span class="bad">keine Truppen</span>' : isFinite(w.waitMs) ? fmtMin(w.waitMs) : '–') + '</td><td class="r">' + qCell(w.q) + '</td></tr>').join('') + '</table>';
  }

  function statRow(label, s) {
    const u = s.cap ? Math.round(s.exp / s.cap * 100) + ' %' : '–';
    return '<tr><td>' + label + '</td><td class="r">' + s.n + '</td><td class="r">' + s.A + '/' + s.B + '/' + s.C + '</td><td class="r">' + fmt(s.exp) + '</td><td class="r">' + u + '</td></tr>';
  }

  function renderStats() {
    const h = (Date.now() - SESSION.start) / 3.6e6;
    const days = Object.keys(STATS).sort().reverse().slice(0, 7);
    const tq = Object.values(T).filter(t => t.q != null);
    const low = tq.filter(t => t.q < 0.5).length;
    return '<table><tr><th>Zeitraum</th><th class="r">Angr.</th><th class="r">A/B/C</th><th class="r">erw. Beute</th><th class="r">Ausl.</th></tr>' +
      statRow('Sitzung', SESSION) + days.map(k => statRow(k.slice(8, 10) + '.' + k.slice(5, 7) + '.', STATS[k])).join('') + '</table>' +
      '<div class="hint">Sitzung: ' + fmt(h > 0.02 ? SESSION.exp / h : 0) + ' Ress/h (erwartet). Bekannte Ziele: ' + tq.length + ', davon ' + low +
      ' mit Ertrag unter 50 % (vermutlich Mitfarmer). Beute ist in Version 1 eine Schätzung, ab Version 2 kommt sie aus den Berichten.</div>' +
      '<button class="btn2" data-a="bb">BB-Code erzeugen</button><button class="btn2" data-a="csv">CSV erzeugen</button><div id="fp-out"></div>';
  }

  function exportText(kind) {
    const days = Object.keys(STATS).sort().reverse().slice(0, 7);
    const rows = [['Sitzung', SESSION]].concat(days.map(k => [k, STATS[k]]));
    if (kind === 'csv') {
      return 'Zeitraum;Angriffe;A;B;C;erw. Beute;Kapazitaet;Auslastung %\n' +
        rows.map(([l, s]) => [l, s.n, s.A, s.B, s.C, Math.round(s.exp), Math.round(s.cap), s.cap ? Math.round(s.exp / s.cap * 100) : 0].join(';')).join('\n');
    }
    return '[b]FarmPilot – ' + game_data.player.name + ' (' + game_data.world + ')[/b]\n[table]\n[**]Zeitraum[||]Angriffe[||]A/B/C[||]erw. Beute[||]Auslastung[/**]\n' +
      rows.map(([l, s]) => '[*]' + l + '[|]' + s.n + '[|]' + s.A + '/' + s.B + '/' + s.C + '[|]' + fmt(s.exp) + '[|]' + (s.cap ? Math.round(s.exp / s.cap * 100) + ' %' : '–')).join('\n') + '\n[/table]';
  }

  function renderSettings() {
    const n = (k, l, h) => '<label>' + l + '<input type="number" data-k="' + k + '" value="' + S[k] + '"></label>' + (h ? '<div class="hint">' + h + '</div>' : '');
    const c = (k, l) => '<label>' + l + '<input type="checkbox" data-k="' + k + '" ' + (S[k] ? 'checked' : '') + '></label>';
    const s = (k, l, opts) => '<label>' + l + '<select data-k="' + k + '">' + opts.map(([v, t]) => '<option value="' + v + '" ' + (S[k] === v ? 'selected' : '') + '>' + t + '</option>').join('') + '</select></label>';
    return '<div class="set">' +
      n('maxDist', 'Max. Entfernung (Felder)') +
      n('mineLevel', 'Startschätzung Ø Minenstufe', 'Nur die Startschätzung. Danach lernt das Skript für jedes Dorf selbst.') +
      n('maxHours', 'Produktion max. aufsummieren (Std.)') +
      n('maxStore', 'Max. Rohstoffe pro Barbar', 'Obergrenze der Schätzung. Höhere Werte aus Spähberichten werden automatisch übernommen.') +
      c('useC', 'C nutzen (nur bei sicherem, frischem Spähbericht)') +
      n('cMaxAge', 'C: Spähbericht max. alt (Std.)') +
      n('cMinFactor', 'C: erspähte Rohstoffe mind. ×B-Kapazität', 'Ist der Bericht älter, zeigt er zu wenig Rohstoffe oder war seitdem schon jemand da, schickt das Skript B.') +
      c('newBarbs', 'Neue Barbaren (noch nicht im FA) aufnehmen') +
      s('newBarbMode', 'Neue Barbaren zuerst', [['A', 'mit kleinster Vorlage (enthält Späher)'], ['spy', 'nur spähen']]) +
      n('spyCount', 'Späher beim reinen Spähen') +
      s('wallMode', 'Dörfer mit Wall', [['ram', 'Rammangriff vorschlagen'], ['hide', 'ausblenden']]) +
      n('maxRamWall', 'Rammen bis Wallstufe') +
      n('escortAxe', 'Begleit-Äxte beim Rammen (+1 Späher)') +
      '<label style="display:block">Rammen pro Wallstufe 1, 2, 3 …<input type="text" data-k="ramTable" value="' + S.ramTable + '"></label>' +
      '<div class="hint">Das sind Richtwerte, bitte im Simulator für deine Welt prüfen.</div>' +
      c('skipForeign', 'Ziele mit fremdem laufendem Angriff überspringen') +
      '<button class="btn2" data-a="resetlearn">Gelerntes Wissen löschen</button>' +
      '<div class="hint">Tipp: Im Farm-Assistenten 100 Zeilen pro Seite einstellen und keine Berichtsfilter aktivieren, damit FarmPilot alle Ziele sieht.</div>' +
      '</div>';
  }

  function onClick(e) {
    const tEl = e.target.closest('[data-tab]');
    if (tEl) { tab = tEl.dataset.tab; render(); return; }
    const a = e.target.closest('[data-a]');
    if (!a) return;
    const act = a.dataset.a;
    if (act === 'send') sendNext();
    else if (act === 'close') { open = false; render(); }
    else if (act === 'reload') init();
    else if (act === 'special') openSpecial(+a.dataset.i);
    else if (act === 'resetlearn') {
      if (confirm('Gelerntes Wissen über alle Ziele löschen?')) { Object.keys(T).forEach(k => delete T[k]); save('targets', T); plan(); render(); }
    } else if (act === 'bb' || act === 'csv') {
      const txt = exportText(act);
      const out = document.getElementById('fp-out');
      out.innerHTML = '<textarea readonly></textarea>';
      out.firstChild.value = txt;
      out.firstChild.select();
      try { navigator.clipboard.writeText(txt).then(() => UI.SuccessMessage('In die Zwischenablage kopiert')); } catch (err) { /* manuell kopieren */ }
    }
  }

  function onChange(e) {
    const el = e.target;
    if (el.id === 'fp-fill-r' || el.id === 'fp-fill-n') {
      S.fill = Math.min(200, Math.max(1, num(el.value) || DEFAULTS.fill));
      save('settings', S); plan(); render(); return;
    }
    const k = el.dataset.k;
    if (!k) return;
    S[k] = el.type === 'checkbox' ? el.checked : el.type === 'number' ? (parseFloat(el.value) || 0) : el.value;
    save('settings', S); plan(); render();
  }

  // ---------------------------------------------------------------- Start
  async function init() {
    loaded = false; busy = false; render();
    try {
      setStatus('Lade Welt-Einstellungen …');
      WORLD = await loadWorld();
      setStatus('Lade Truppen …');
      VILLS = await loadVillages();
      setStatus('Lade Farm-Assistent …');
      const fa = await loadFarmList((p, n) => setStatus('Lade Farm-Assistent Seite ' + p + '/' + n + ' …'));
      TPL = fa.tpls; ROWS = fa.rows;
      if (!TPL.length) throw new Error('Keine Vorlagen A/B im Farm-Assistenten gefunden.');
      setStatus('Lade Barbarendörfer …');
      try { BARBS = await loadBarbs(); } catch (err) { BARBS = null; console.warn('FarmPilot: village.txt nicht geladen', err); }
      learn();
      plan();
      loaded = true;
      setStatus(VILLS.length + ' Dörfer · ' + ROWS.length + ' FA-Ziele (' + ROWS.filter(r => r.wall > 0).length + ' mit Wall) · ' + TPL.map(t => t.key + ' = ' + fmt(t.cap)).join(', ') + ' Kapazität');
      render();
    } catch (err) {
      console.error(err);
      render();
      setStatus('Fehler: ' + err.message);
    }
  }

  window.FarmPilot = { toggle() { open = !open; render(); }, version: VERSION };
  buildPanel();
  render();
  init();
})();
