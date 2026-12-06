'use strict';
// 共用商業邏輯:計分、玩家視圖、看板視圖、LINE 圖文選單回覆
const TZ = 'Asia/Taipei';
const pad = n => String(n).padStart(2, '0');
function fmtT(t) {
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
    .formatToParts(new Date(t)).reduce((o, x) => (o[x.type] = x.value, o), {});
  return `${p.month}/${p.day} ${p.hour}:${p.minute}`;
}
const money = n => 'NT$ ' + Number(n || 0).toLocaleString('zh-TW');
const blank = () => ({ v: 1, players: [], events: [], notices: [], msgs: [], boardOpen: false, boardEid: null });

function calc(ev) {
  const t = {};
  ev.parts.forEach(p => (t[p] = {}));
  ev.log.forEach(l => {
    if (!t[l.pid]) return;
    const o = t[l.pid][l.gid] || (t[l.pid][l.gid] = { s: 0, q: 0 });
    o.s += +l.d || 0; o.q += +l.q || 0;
  });
  return t;
}
function sumT(t, pid, scope, onlyVisible, ev) {
  const r = t[pid] || {}; let s = 0, q = 0;
  for (const g in r) {
    if (scope !== 'all' && scope !== g) continue;
    if (onlyVisible && ev) { const gm = ev.games.find(x => x.id === g); if (gm && gm.hide) continue; }
    s += r[g].s; q += r[g].q;
  }
  return { s, q };
}
function rankRows(rows) { let r = 0; return rows.map((x, i) => { if (i === 0 || x.v !== rows[i - 1].v) r = i + 1; return { ...x, rank: r }; }); }
function payOf(ev, pid) {
  const x = (ev.pay || {})[pid] || {};
  const due = (x.due !== undefined && x.due !== '') ? +x.due : (+ev.fee || 0);
  return { due, paid: +x.paid || 0, note: x.note || '' };
}
const payState = o => o.due <= 0 ? '免繳' : o.paid >= o.due ? '已繳' : o.paid > 0 ? '部分' : '未繳';
function evStatus(ev) {
  if (ev.games.some(g => g.status === 'running')) return ['進行中', 'ok'];
  if (ev.games.length && ev.games.every(g => g.status === 'ended')) return ['已結束', 'acc'];
  return ['籌備中', ''];
}
const sponsTotal = ev => ev.spons.reduce((x, s) => x + (+s.amt || 0), 0);

function botReply(S, p, text) {
  text = String(text || '').trim();
  const mine = S.events.filter(e => e.parts.includes(p.id));
  switch (text) {
    case '贊助總額':
      return mine.length ? mine.map(e => {
        const by = e.parts.map(id => ({ id, v: e.spons.filter(s => s.pid === id).reduce((x, s) => x + (+s.amt || 0), 0) })).filter(r => r.v > 0).sort((a, b) => b.v - a.v);
        const nm = id => (S.players.find(x => x.id === id) || {}).name;
        return `【${e.name}】贊助合計 ${money(sponsTotal(e))}\n` + (by.map((r, i) => `${i + 1}. ${nm(r.id)} ${money(r.v)}`).join('\n') || '尚無贊助');
      }).join('\n\n') : '您目前沒有參與的活動。';
    case '身分核對':
      return `姓名:${p.name}\n暱稱:${p.nick || '-'}\n帳號:${p.acc}\n電話:${(p.phone || '').replace(/\d(?=\d{3})/g, '*') || '-'}\n身分:${p.note || '-'}\nLINE 綁定:${p.line ? fmtT(p.line.t) : '-'}`;
    case '我的活動':
      return mine.length ? mine.map(e => `・${e.name}(${e.date || ''}・${evStatus(e)[0]})`).join('\n') : '您目前沒有參與的活動。';
    case '繳費狀況':
      return mine.length ? mine.map(e => { const o = payOf(e, p.id); return `${e.name}:應繳 ${money(o.due)}、已繳 ${money(o.paid)}(${payState(o)})`; }).join('\n') : '沒有款項資料。';
    case '最新公告': {
      const ns = S.notices.filter(n => !n.eid || mine.some(e => e.id === n.eid)).slice(-3).reverse();
      return ns.length ? ns.map(n => `【${n.title}】\n${n.body}`).join('\n\n') : '目前沒有公告。';
    }
    case '獎項查詢': {
      const out = [];
      mine.forEach(e => { if (!e.pub) return; e.pub.items.forEach(it => it.winners.filter(w => w.pid === p.id).forEach(w => out.push(`${e.name}:${it.name}(第 ${w.rank} 名)${it.prize ? ' 獎金 ' + money(it.prize) : ''}`))); });
      return out.length ? out.join('\n') : (mine.some(e => e.pub) ? '本次活動您沒有得獎,感謝參與!' : '獎項尚未公布。');
    }
    default: return '請使用下方圖文選單查詢。';
  }
}

// 玩家只拿得到自己的資料(隱藏關卡的積分在這裡就被拿掉,不會送到玩家手機)
function playerView(S, pid, lineId) {
  const p = S.players.find(x => x.id === pid);
  if (!p) return null;
  const mine = S.events.filter(e => e.parts.includes(pid));
  return {
    lineId: lineId || '',
    me: { name: p.name, nick: p.nick || '', acc: p.acc, phone: p.phone || '', note: p.note || '', bound: !!(p.line && p.line.uid), code: p.line ? null : p.code },
    events: mine.map(e => {
      const t = calc(e), [st, sc] = evStatus(e), o = payOf(e, pid);
      return {
        id: e.id, name: e.name, date: e.date, status: st, statusCls: sc,
        games: e.games.map(g => { const x = (t[pid] || {})[g.id] || { s: 0, q: 0 }; return { name: g.name, status: g.status, type: g.type, hide: !!g.hide, s: g.hide ? null : x.s, q: g.hide ? null : x.q }; }),
        awards: e.pub ? e.pub.items.flatMap(it => it.winners.filter(w => w.pid === pid).map(w => ({ name: it.name, scopeName: it.scopeName, prize: it.prize, rank: w.rank }))) : null,
        pay: { due: o.due, paid: o.paid, state: payState(o) }
      };
    }),
    notices: S.notices.filter(n => !n.eid || mine.some(e => e.id === n.eid)).slice().reverse().map(n => ({ title: n.title, body: n.body, t: n.t }))
  };
}

function boardView(S) {
  const ev = S.events.find(e => e.id === S.boardEid) || S.events.find(e => e.games.some(g => g.status === 'running')) || S.events[S.events.length - 1];
  if (!ev) return { open: true, empty: true };
  const t = calc(ev);
  const rows = rankRows(ev.parts.map(pid => ({ pid, v: sumT(t, pid, 'all', true, ev).s })).sort((a, b) => b.v - a.v)).slice(0, 10)
    .map(r => { const p = S.players.find(x => x.id === r.pid) || {}; return { rank: r.rank, name: p.name || '?', nick: p.nick || '', v: r.v }; });
  const nt = S.notices.filter(n => n.eid === ev.id || !n.eid).slice(-1)[0];
  return {
    open: true, eid: ev.id, name: ev.name, date: ev.date || '',
    games: ev.games.map(g => ({ name: g.name, status: g.status, rules: g.status === 'running' ? (g.rules || '') : '', hide: !!g.hide })),
    rows, hidden: ev.games.some(g => g.hide), spons: sponsTotal(ev), count: ev.parts.length, pc: ev.pc || 0,
    notice: nt ? { title: nt.title, body: String(nt.body).slice(0, 120) } : null, t: Date.now()
  };
}
module.exports = { blank, calc, sumT, rankRows, payOf, payState, evStatus, sponsTotal, botReply, playerView, boardView, fmtT, money };
