/* OneByte Production — push notification senders (Firebase Cloud Functions, 2nd gen).
 * Reads device tokens from  prod_push/{userId}/{hash}  (saved by the Android app after login)
 * and sends FCM messages when escalations, feedback, notices or meal events happen.
 * Deploy:  cd prod-functions && npm install && firebase deploy --only functions --project evp-crm
 * Needs the Blaze (pay-as-you-go) plan. Cost for this volume is normally ₹0 (free tier).
 */
const { onValueCreated, onValueUpdated, onValueWritten } = require('firebase-functions/v2/database');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const admin = require('firebase-admin');
admin.initializeApp();
const REGION = 'asia-southeast1', INSTANCE = 'evp-crm-default-rtdb';
const opt = ref => ({ ref, region: REGION, instance: INSTANCE });
const pad3 = n => String(n || 0).padStart(3, '0');
const STAFF = ['admin', 'prodmanager', 'opsmanager', 'supervisor'];

async function tokensFor(pred) {
  const snap = await admin.database().ref('prod_push').once('value');
  const out = [];
  snap.forEach(u => u.forEach(t => { const v = t.val(); if (v && v.token && pred(v, u.key)) out.push({ token: v.token, path: `prod_push/${u.key}/${t.key}` }); }));
  return out;
}
async function send(targets, title, body, ref, extra) {
  if (!targets.length) return;
  const res = await admin.messaging().sendEachForMulticast({
    tokens: targets.map(t => t.token),
    notification: { title, body: (ref ? ref + ' · ' : '') + body },
    data: Object.assign({ ref: ref || '' }, extra || {}),
    android: { priority: 'high', notification: Object.assign({ tag: ref || undefined, icon: 'ic_stat_onebyte', color: '#D4A53C' }, extra && extra.loud ? { channelId: 'alerts2', sound: 'default', defaultVibrateTimings: true, priority: 'max' } : {}) }
  });
  const dead = [];
  res.responses.forEach((r, i) => { if (!r.success && /registration-token-not-registered|invalid-argument|invalid-registration/.test((r.error && r.error.code) || '')) dead.push(targets[i].path); });
  await Promise.all(dead.map(p => admin.database().ref(p).remove()));
}
const toStaff = (site) => v => STAFF.includes(v.role) && (v.role !== 'supervisor' || v.siteId === 'all' || !site || v.siteId === site);
const toAgg = (site) => v => v.role === 'aggregator' && (v.siteId === 'all' || !v.siteId || !site || site === 'all' || v.siteId === site);

/* Aggregator raised an escalation -> staff (level 1 = Site Supervisor) */
exports.onEscalationCreated = onValueCreated(opt('/prod_escalations/{id}'), async ev => {
  const e = ev.data.val(); if (!e) return;
  await send(await tokensFor(toStaff(e.siteId)), (e.src === 'staff' ? `📢 Staff complaint — ${e.sev}` : `🚨 Client escalation — ${e.sev}`), `${e.cat}: ${(e.text || '').slice(0, 90)}`, 'ESC-' + pad3(e.n), { type: 'esc' });
});
/* Escalation status / level changed -> client (status) or staff (moved up) */
exports.onEscalationUpdated = onValueUpdated(opt('/prod_escalations/{id}'), async ev => {
  const a = ev.data.before.val(), b = ev.data.after.val(); if (!a || !b) return;
  const ref = 'ESC-' + pad3(b.n);
  if ((b.level || 1) > (a.level || 1)) await send(await tokensFor(toStaff(b.siteId)), `⬆ Escalation moved to level ${b.level}`, `${b.cat} — needs attention now`, ref, { type: 'esc' });
  if (b.status !== a.status) await send(await tokensFor(toAgg(b.siteId)), `Escalation ${ref}: ${b.status}`, b.resolution || b.cat, ref, { type: 'esc' });
  if (b.status !== a.status && b.status === 'open' && a.status === 'resolved') await send(await tokensFor(toStaff(b.siteId)), 'Client says not fixed', b.cat, ref, { type: 'esc' });
});
/* New feedback -> staff; reply -> client */
exports.onFeedbackCreated = onValueCreated(opt('/prod_feedback/{id}'), async ev => {
  const f = ev.data.val(); if (!f) return;
  await send(await tokensFor(toStaff(f.siteId)), `💬 Client ${f.type}`, (f.text || '').slice(0, 100), f.n ? 'FB-' + pad3(f.n) : '', { type: 'fb' });
});
exports.onFeedbackUpdated = onValueUpdated(opt('/prod_feedback/{id}'), async ev => {
  const a = ev.data.before.val(), b = ev.data.after.val(); if (!a || !b || a.reply || !b.reply) return;
  await send(await tokensFor(toAgg(b.siteId)), 'Reply from Kalyana Sapadu', b.reply.slice(0, 100), b.n ? 'FB-' + pad3(b.n) : '', { type: 'fb' });
});
/* Notice board post -> everybody on staff */
exports.onNoticeCreated = onValueCreated(opt('/prod_notices/{id}'), async ev => {
  const n = ev.data.val(); if (!n) return;
  await send(await tokensFor(v => v.role !== 'aggregator'), '📢 Notice from ' + (n.by || 'office'), (n.text || '').slice(0, 110), '', { type: 'notice' });
});
/* Meal events: vehicle left / arrived, QC failed, meal closed (wastage) -> client + managers */
exports.onSessionTimes = onValueWritten(opt('/prod_sessions/{sid}'), async ev => {
  const a = ev.data.before.val() || {}, b = ev.data.after.val(); if (!b) return;
  const sid = ev.params.sid, [d, site, meal] = sid.split('_');
  const code = 'ML-' + d.slice(8, 10) + d.slice(5, 7) + '-' + site.slice(0, 3).toUpperCase() + '-' + String(meal || '').slice(0, 3).toUpperCase();
  const at = (o, k) => o && o.times && o.times[k] && o.times[k].ts;
  const tag = `${site.toUpperCase()} · ${meal}`;
  const both = site => v => toStaff(site)(v) || toAgg(site)(v);
  if (!at(a, 'departed') && at(b, 'departed')) await send(await tokensFor(both(site)), `🚚 Left kitchen — ${tag}`, `${b.vehicle || 'Vehicle'}${b.driver ? ' · ' + b.driver : ''}${b.odo && b.odo.start != null ? ' · meter ' + b.odo.start + ' km' : ''}`, code, { type: 'trip' });
  if (!at(a, 'arrived') && at(b, 'arrived')) await send(await tokensFor(both(site)), `📍 Arrived at counter — ${tag}`, b.odo && b.odo.end != null && b.odo.start != null ? `${Math.round((b.odo.end - b.odo.start) * 10) / 10} km driven` : 'Food has reached the counter', code, { type: 'trip' });
  ['qc1', 'qc2'].forEach(async k => { if ((!a[k] || !a[k].ts) && b[k] && b[k].ts && b[k].ok === false) await send(await tokensFor(both(site)), `⚠️ Quality check failed — ${tag}`, `${k === 'qc1' ? 'Kitchen' : 'Arrival'} check${b[k].temp != null ? ' · ' + b[k].temp + '°C' : ''}`, code, { type: 'qc' }); });
  if (!at(a, 'closed') && at(b, 'closed')) await send(await tokensFor(toAgg(site)), `♻️ Wastage update — ${tag}`, 'Meal closed. Open the app for the wastage figures.', code, { type: 'waste' });
});

/* ---- Production hand-offs: loud alerts to the people above & below each step ---- */
const roleIn = (roles, loudRoles, site) => v => roles.includes(v.role) && (!['supervisor', 'counter'].includes(v.role) || v.siteId === 'all' || !site || v.siteId === site);
const HAND = {
  planned: ['🗓️ Plan sent to kitchen', ['kitchen', 'cook', 'store', 'prodmanager', 'opsmanager', 'admin'], ['kitchen', 'cook']],
  cookStart: ['🍳 Cooking started', ['prodmanager', 'opsmanager', 'store', 'admin', 'driver'], []],
  prodDone: ['✅ Cooking complete — ready for QC', ['prodmanager', 'opsmanager', 'driver', 'admin', 'kitchen', 'cook'], ['prodmanager', 'opsmanager', 'driver']],
  packed: ['📦 Packed', ['driver', 'prodmanager', 'opsmanager', 'kitchen', 'cook', 'admin'], ['driver']],
  loaded: ['🚛 Loaded in vehicle', ['driver', 'prodmanager', 'opsmanager', 'supervisor', 'counter', 'admin', 'kitchen', 'cook'], ['driver']],
  counterLoaded: ['🍽️ Loaded into food counter', ['prodmanager', 'opsmanager', 'kitchen', 'cook', 'admin', 'supervisor', 'counter', 'store'], []]
};
exports.onHandOffs = onValueWritten(opt('/prod_sessions/{sid}'), async ev => {
  const a = ev.data.before.val() || {}, b = ev.data.after.val(); if (!b) return;
  const sid = ev.params.sid, [d, site, meal] = sid.split('_'), tag = `${site.toUpperCase()} · ${meal}`;
  const at = (o, k) => o && o.times && o.times[k] && o.times[k].ts;
  for (const [k, [title, roles, loud]] of Object.entries(HAND)) {
    const ts = at(b, k); if (!ts || ts === at(a, k)) continue;
    const by = b.times[k].by || '';
    if (k === 'planned') {
      /* one alert for the whole day's plan (batch), cook is told to send the requirement */
      const batch = b.times[k].batch || (sid + ts);
      const lock = await admin.database().ref('prod_pushlock/' + String(batch).replace(/[.#$\[\]\/]/g, '_')).transaction(c => c ? undefined : Date.now());
      if (!lock.committed) continue;
      const cookT = await tokensFor(v => v.role === 'cook');
      await send(cookT, '🗓️ Meal plan sent — now send your requirement', `by ${by} · ${d}`, '', { type: 'handoff', loud: '1', tab: 'req', date: d });
      const kT = await tokensFor(v => v.role === 'kitchen');
      await send(kT, '🗓️ Meal plan sent to kitchen — ' + d, `by ${by}`, '', { type: 'handoff', loud: '1', tab: 'prod', date: d });
      const oT = await tokensFor(v => ['store', 'prodmanager', 'opsmanager', 'admin'].includes(v.role));
      await send(oT, '🗓️ Meal plan sent to kitchen — ' + d, `by ${by}`, '', { type: 'handoff', tab: 'prod', date: d });
      continue;
    }
    const all = await tokensFor(roleIn(roles, loud, site));
    const isLoud = v => loud.includes(v.role);
    const lt = (await tokensFor(v => roleIn(roles, loud, site)(v) && isLoud(v))), st = all.filter(t => !lt.some(x => x.token === t.token));
    const tab = k === 'cookStart' ? 'prod' : 'prod';
    await send(lt, title + ' — ' + tag, 'by ' + by, '', { type: 'handoff', loud: '1', tab, sid, date: d });
    await send(st, title + ' — ' + tag, 'by ' + by, '', { type: 'handoff', tab, sid, date: d });
  }
});
exports.onKitchenIssue = onValueCreated(opt('/prod_ledger/{id}'), async ev => {
  const e = ev.data.val(); if (!e || e.type !== 'issue') return;
  if (e.batch) {
    const snap = await admin.database().ref('prod_ledger').orderByChild('batch').equalTo(e.batch).once('value');
    const keys = Object.keys(snap.val() || {}).sort(); if (keys[0] !== ev.params.id) return;
  }
  const tgt = e.allDay ? 'entire production' : e.siteId ? `${String(e.siteId).toUpperCase()} · ${e.meal}` : 'general kitchen use';
  const date = e.forDate || e.date;
  await send(await tokensFor(v => ['kitchen', 'cook'].includes(v.role)), `📤 Raw material issued — ${tgt}`, `by ${e.by || 'Store Keeper'} · start production`, '', { type: 'issue', loud: '1', tab: 'prod', date });
  await send(await tokensFor(v => ['prodmanager', 'opsmanager', 'admin'].includes(v.role)), `📤 Raw material issued — ${tgt}`, `by ${e.by || 'Store Keeper'}`, '', { type: 'issue', tab: 'prod', date });
});
/* ---- Cook's daily requirement: ONLY Store Keeper, Production / Operations Manager (approve) and Admin ---- */
const reqTxt = x => { const n = Object.keys(x.items || {}).length; return `by ${x.by || 'Cook'}${n ? ' · ' + n + ' items' : ''}${x.photoKey ? ' · photo' : ''}`; };
exports.onRequirement = onValueCreated(opt('/prod_settings/reqs/{date}/{id}'), async ev => {
  const x = ev.data.val(); if (!x) return;
  const date = ev.params.date, txt = reqTxt(x);
  if (x.approved) { /* sent by a manager: already approved → store issues */
    await send(await tokensFor(v => v.role === 'store'), `✅ Approved requirement — issue the material (${date})`, txt, '', { type: 'req', loud: '1', tab: 'issue', date });
    await send(await tokensFor(v => (v.role === 'admin' || v.role === 'opsmanager')), `📝 Requirement ${date}`, txt, '', { type: 'req', tab: 'req', date });
    return;
  }
  await send(await tokensFor(v => ['prodmanager', 'opsmanager'].includes(v.role)), `📝 Approve cook requirement (${date})`, txt, '', { type: 'req', loud: '1', tab: 'req', date });
  await send(await tokensFor(v => ['store', 'admin'].includes(v.role)), `📝 Cook requirement sent (${date})`, txt + ' · waiting for approval', '', { type: 'req', tab: 'req', date });
});
exports.onRequirementUpdated = onValueUpdated(opt('/prod_settings/reqs/{date}/{id}'), async ev => {
  const a = ev.data.before.val() || {}, b = ev.data.after.val(); if (!b) return;
  const date = ev.params.date, txt = reqTxt(b);
  if (!a.approved && b.approved && !b.issuedTs) {
    await send(await tokensFor(v => v.role === 'store'), `✅ Approved requirement — issue the material (${date})`, txt + ' · approved by ' + (b.appBy || 'manager'), '', { type: 'req', loud: '1', tab: 'issue', date });
    await send(await tokensFor(v => v.role === 'cook' && v.name === b.by), `✅ Requirement approved (${date})`, 'Store will issue the material', '', { type: 'req', tab: 'req', date });
  }
  if (!a.rejected && b.rejected) await send(await tokensFor(v => v.role === 'cook' && v.name === b.by), `↩ Requirement sent back (${date})`, b.rejNote || 'Please check and send again', '', { type: 'req', loud: '1', tab: 'req', date });
});

/* ---- Internal chat: push to recipients who are not currently online in the app ---- */
exports.onChatMessage = onValueCreated(opt('/prod_chat/msgs/{cid}/{id}'), async ev => {
  const m = ev.data.val(); if (!m || !m.to) return;
  const db = admin.database(), now = Date.now();
  const pres = (await db.ref('prod_chat/presence').once('value')).val() || {};
  const want = Object.keys(m.to).filter(u => !(pres[u] && now - pres[u] < 60000));
  if (!want.length) return;
  const snap = await db.ref('prod_push').once('value'), targets = [];
  snap.forEach(u => { if (!want.includes(u.key)) return; u.forEach(t => { const v = t.val(); if (v && v.token) targets.push({ token: v.token, path: `prod_push/${u.key}/${t.key}` }); }); });
  const txt = m.img ? '📷 Photo' : m.au ? '🎤 Voice message' : m.loc ? '📍 Location' : (m.t || '').slice(0, 120);
  await send(targets, m.g ? `${m.g} · ${m.n}` : (m.n || 'New message'), txt, '', { type: 'chat', loud: '1', tab: 'chat', chat: ev.params.cid });
});

/* ---- Daily owner summary (9:30 pm IST) -> push to Admin / Operations / Production managers ---- */
const istDate = (d = new Date()) => new Date(d.getTime() + 330 * 60000).toISOString().slice(0, 10);
exports.dailySummary = onSchedule({ schedule: '30 21 * * *', timeZone: 'Asia/Kolkata', region: REGION }, async () => {
  const db = admin.database(), today = istDate();
  const [ses, att, esc, usr] = await Promise.all(['prod_sessions', 'prod_attendance/' + today, 'prod_escalations', 'prod_users'].map(p => db.ref(p).once('value').then(s => s.val() || {})));
  const meals = Object.values(ses).filter(x => x.date === today && !x.skip);
  const T = (x, k) => (x.times && x.times[k]) || null;
  const cooked = meals.filter(x => T(x, 'prodDone')).length, arrived = meals.filter(x => T(x, 'arrived')).length;
  const staff = Object.values(usr).filter(u => u && !['aggregator', 'admin'].includes(u.role)).length;
  const present = Object.values(att).filter(r => Object.values((r && r.segs) || {}).some(g => g.i)).length;
  const open = Object.values(esc).filter(e => e && e.status !== 'closed' && e.status !== 'resolved').length;
  const body = `${meals.length} meals · ${cooked} cooked · ${arrived} delivered · attendance ${present}/${staff} · ${open} open escalation${open === 1 ? '' : 's'}`;
  await send(await tokensFor(v => ['admin', 'opsmanager', 'prodmanager'].includes(v.role)), `📊 Day summary — ${today}`, body, '', { type: 'summary', tab: 'home' });
  await db.ref('prod_settings/dailySummary/' + today).set({ meals: meals.length, cooked, arrived, present, staff, open, ts: Date.now() });
});

/* ---- Nightly backup (1:30 am IST): whole prod_* data (minus photos/chat media) -> Cloud Storage backups/ ---- */
exports.nightlyBackup = onSchedule({ schedule: '30 1 * * *', timeZone: 'Asia/Kolkata', region: REGION, memory: '512MiB', timeoutSeconds: 300 }, async () => {
  const db = admin.database(), out = {};
  for (const k of ['users', 'sites', 'aggs', 'items', 'recipes', 'basins', 'settings', 'sessions', 'ledger', 'trips', 'ratings', 'feedback', 'escalations', 'attendance', 'notices']) out[k] = (await db.ref('prod_' + k).once('value')).val() || null;
  const file = admin.storage().bucket().file(`backups/onebyte-${istDate()}.json`);
  await file.save(JSON.stringify(out), { contentType: 'application/json' });
  const [files] = await admin.storage().bucket().getFiles({ prefix: 'backups/onebyte-' });   // keep the latest 30
  const old = files.map(f => f.name).sort().slice(0, -30);
  await Promise.all(old.map(n => admin.storage().bucket().file(n).delete().catch(() => {})));
});

/* ---- Shift checklist, batter and daily reminders ---- */
const KITCHEN = ['admin', 'opsmanager', 'prodmanager', 'kitchen', 'cook', 'store'];
const siteName = async id => ((await admin.database().ref('prod_sites/' + id + '/name').once('value')).val()) || id;
const istTomorrow = () => istDate(new Date(Date.now() + 86400000));
/* Checklist events: sent to supervisor, shortages to kitchen, supervisor result back to counter */
exports.onShiftWrite = onValueWritten(opt('/prod_shift/{date}/{site}'), async ev => {
  const a = ev.data.before.val() || {}, b = ev.data.after.val(); if (!b) return;
  const site = ev.params.site, nm = await siteName(site);
  if (b.submitted && !a.submitted)
    await send(await tokensFor(v => ['supervisor', 'admin', 'opsmanager', 'prodmanager'].includes(v.role) && (v.role !== 'supervisor' || v.siteId === 'all' || v.siteId === site)), `🧾 ${nm}: shift checklist sent`, b.shorts ? 'Short: ' + b.shorts : 'All items received. Please check uniforms & hygiene.', '', { type: 'shift' });
  if (b.shorts && b.shorts !== a.shorts)
    await send(await tokensFor(v => KITCHEN.includes(v.role)), `⚠ ${nm}: items short`, b.shorts.slice(0, 140), '', { type: 'shift', loud: '1' });
  if (b.toolsMiss && b.toolsMiss !== a.toolsMiss)
    await send(await tokensFor(v => ['supervisor', 'admin', 'opsmanager'].includes(v.role) && (v.role !== 'supervisor' || v.siteId === 'all' || v.siteId === site)), `🥄 ${nm}: utensils missing`, b.toolsMiss, '', { type: 'shift' });
  if (b.dosa && b.dosa.shorts && b.dosa.shorts !== (a.dosa || {}).shorts)
    await send(await tokensFor(v => KITCHEN.includes(v.role)), `🥞 ${nm}: dosa raw material short`, b.dosa.shorts.slice(0, 140), '', { type: 'shift', loud: '1' });
  if (b.sup && (!a.sup || a.sup.ts !== b.sup.ts))
    await send(await tokensFor(v => ['counter', 'dosamaster'].includes(v.role) && (v.siteId === site || v.siteId === 'all')), b.sup.ok ? '✅ Supervisor approved your checklist' : '⚠ Supervisor: action needed', b.sup.note || (b.sup.ok ? 'Uniforms & hygiene OK' : ''), '', { type: 'shift' });
});
/* Batter entered -> kitchen */
exports.onBatterWrite = onValueWritten(opt('/prod_batter/{date}/{site}'), async ev => {
  const b = ev.data.after.val(); if (!b) return;
  const nm = await siteName(ev.params.site);
  await send(await tokensFor(v => KITCHEN.includes(v.role)), `🥣 Batter for ${ev.params.date}: ${nm}`, `Breakfast ${b.bf} kg · Dinner ${b.dn} kg`, '', { type: 'batter' });
});
/* Daily reminders: runs every 5 minutes, fires each reminder once at its set time (Masters → Reminders) */
const REM = {
  orderAlarm: { t: '18:00', every: 15, until: '23:00', on: true, kind: 'orderAlarm', title: '🛒 ORDER NOW — milk, curd, eggs, vegetables, mint, coriander', text: "Place tomorrow's evening order, then enter the items (or a photo) in the app to stop this alarm.", roles: ['kitchen', 'cook'] },
  batterAsk: { t: '17:00', on: true, kind: 'batterAsk', title: "🥣 Tomorrow's batter", text: 'Enter the batter quantity you need tomorrow (breakfast + dinner). Due by 6:00 PM.', roles: ['counter', 'supervisor', 'dosamaster'] },
  batterCheck: { t: '18:00', on: true, kind: 'batterCheck', title: '🥣 Batter list for tomorrow', text: 'Batter quantities are in. Prepare and load in the morning vehicle.', roles: ['supervisor', 'admin', 'opsmanager', 'prodmanager', 'kitchen', 'cook'] },
  rawMat: { t: '19:00', on: true, kind: 'text', title: '📝 Raw materials', text: "Check tomorrow's raw material requirement and purchases before closing.", roles: ['store', 'kitchen', 'cook', 'prodmanager', 'opsmanager'] },
  driver: { t: '20:00', on: true, kind: 'text', title: "⛽ Tomorrow's trips", text: 'Check diesel, keep toll / FASTag balance ready and check the vehicle.', roles: ['driver'] }
};
exports.reminderTick = onSchedule({ schedule: 'every 5 minutes', timeZone: 'Asia/Kolkata', region: REGION }, async () => {
  const db = admin.database(), today = istDate(), tm = istTomorrow(), ist = new Date(Date.now() + 330 * 60000);
  const nowMin = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const [cfgS, sentS, sitesS, usersS, batS] = await Promise.all(['prod_settings/reminders', 'prod_settings/remSent/' + today, 'prod_sites', 'prod_users', 'prod_batter/' + tm].map(p => db.ref(p).once('value').then(s => s.val() || {})));
  /* evening order alarm: every N minutes from the set time until the kitchen records the order */
  {
    const c = Object.assign({}, REM.orderAlarm, cfgS.orderAlarm || {});
    if (c.on) {
      const ord = (await db.ref('prod_dorder/' + today).once('value')).val();
      const [h, m] = String(c.t).split(':').map(Number), [uh, um] = String(c.until || '23:00').split(':').map(Number), st = h * 60 + m, en = uh * 60 + um, step = Math.max(5, c.every || 15);
      if (!ord && nowMin >= st && nowMin <= en) {
        const slot = Math.floor((nowMin - st) / step);
        if (sentS.orderSlot !== slot) {
          await db.ref('prod_settings/remSent/' + today + '/orderSlot').set(slot);
          await send(await tokensFor(v => c.roles.includes(v.role)), c.title, c.text, '', { type: 'order', loud: '1' });
          if (slot === 3) await send(await tokensFor(v => ['admin', 'prodmanager', 'opsmanager'].includes(v.role)), '⚠ Evening order still not placed', 'Kitchen has not recorded milk / curd / eggs / vegetables order.', '', { type: 'order' });
        }
      }
    }
  }
  for (const [k, def] of Object.entries(REM)) {
    if (k === 'orderAlarm') continue;
    const c = Object.assign({}, def, cfgS[k] || {}); if (!c.on || sentS[k]) continue;
    const [h, m] = String(c.t).split(':').map(Number), at = h * 60 + m;
    if (nowMin < at || nowMin > at + 14) continue;                    // fire within the 15 minutes after the set time
    await db.ref('prod_settings/remSent/' + today + '/' + k).set(Date.now());
    const siteIds = Object.keys(sitesS), missing = siteIds.filter(s => !batS[s]);
    if (c.kind === 'batterAsk') {
      if (!missing.length) continue;
      await send(await tokensFor(v => c.roles.includes(v.role) && (v.siteId === 'all' || !v.siteId || missing.includes(v.siteId))), c.title, c.text, '', { type: 'batter', loud: '1' });
    } else if (c.kind === 'batterCheck') {
      const lines = siteIds.map(s => `${(sitesS[s] || {}).name || s}: ${batS[s] ? batS[s].bf + '/' + batS[s].dn + ' kg' : 'NOT ENTERED'}`).join(' · ');
      await send(await tokensFor(v => c.roles.includes(v.role)), missing.length ? `⚠ Batter missing: ${missing.map(s => (sitesS[s] || {}).name || s).join(', ')}` : c.title, `${lines} (breakfast/dinner)`, '', { type: 'batter', loud: missing.length ? '1' : '' });
    } else await send(await tokensFor(v => c.roles.includes(v.role)), c.title, c.text, '', { type: 'reminder' });
  }
});
/* Cooking plan published/updated -> all kitchen staff */
exports.onCplanWrite = onValueWritten(opt('/prod_cplan/{date}'), async ev => {
  const a = ev.data.before.val() || {}, b = ev.data.after.val(); if (!b || !b.pub || b.pub === a.pub) return;
  const meals = Object.keys(b.meals || {}), n = meals.reduce((s, m) => s + Object.values(b.meals[m].cooks || {}).reduce((x, c) => x + Object.values(c.items || {}).length, 0), 0);
  await send(await tokensFor(v => ['admin', 'opsmanager', 'prodmanager', 'kitchen', 'cook', 'store'].includes(v.role)), `🍳 Cooking plan ${ev.params.date}${a.pub ? ' (updated)' : ''}`, `${meals.join(' + ')} · ${n} dishes · by ${b.by || 'office'}`, '', { type: 'cplan', loud: '1' });
});

/* ---- Attendance: sign-in / sign-out alerts to admin & heads (and the site supervisor) ---- */
const HEADS = ['admin', 'opsmanager', 'prodmanager'];
const tm12 = ts => new Date(ts + 330 * 60000).toISOString().slice(11, 16).replace(/^(\d\d):(\d\d)$/, (m, h, mi) => { h = +h; return ((h % 12) || 12) + ':' + mi + ' ' + (h >= 12 ? 'PM' : 'AM'); });
exports.onAttendanceSeg = onValueWritten(opt('/prod_attendance/{date}/{uid}/segs/{seg}'), async ev => {
  const a = ev.data.before.val(), b = ev.data.after.val(); if (!b || b.edited || b.auto) return;
  const isIn = !a && b.i, isOut = a && !a.o && b.o; if (!isIn && !isOut) return;
  const db = admin.database(), { date, uid } = ev.params;
  const rec = (await db.ref('prod_attendance/' + date + '/' + uid).once('value')).val() || {};
  const name = rec.name || 'Staff', role = rec.role || '', site = rec.siteId && rec.siteId !== 'all' ? await siteName(rec.siteId) : '';
  let by = ''; const actor = isIn ? b.by : b.oby; if (actor && actor !== uid) { const n = (await db.ref('prod_users/' + actor + '/name').once('value')).val(); if (n) by = ` · marked by ${n}`; }
  let title, body;
  if (isIn) { title = `✅ ${name} signed in ${tm12(b.i)}`; body = [site, role, rec.lateMin ? `LATE ${rec.lateMin} min` : 'on time', b.out_of_zone ? 'OUTSIDE work location' : ''].filter(Boolean).join(' · ') + by; }
  else { const mins = Math.round((b.o - b.i) / 60000); title = `🚪 ${name} signed out ${tm12(b.o)}`; body = [site, `${Math.floor(mins / 60)}h ${mins % 60}m on duty`, rec.earlyMin ? `LEFT EARLY ${rec.earlyMin} min` : '', b.out_of_zone ? 'OUTSIDE work location' : ''].filter(Boolean).join(' · ') + by; }
  await send(await tokensFor((v, k) => k !== uid && (HEADS.includes(v.role) || (v.role === 'supervisor' && rec.siteId && (v.siteId === rec.siteId || v.siteId === 'all')))), title, body, '', { type: 'attendance', tab: 'attend' });
});
/* Not signed in 30 minutes after shift start -> admin & heads (runs inside reminderTick's 5-minute schedule) */
exports.absentCheck = onSchedule({ schedule: 'every 5 minutes', timeZone: 'Asia/Kolkata', region: REGION }, async () => {
  const db = admin.database(), today = istDate(), ist = new Date(Date.now() + 330 * 60000), nowMin = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const mon = new Date(ist.getTime() - ((ist.getUTCDay() + 6) % 7) * 86400000).toISOString().slice(0, 10), ridx = (ist.getUTCDay() + 6) % 7;
  const [cfg, users, att, sent, roster] = await Promise.all(['prod_settings', 'prod_users', 'prod_attendance/' + today, 'prod_settings/absentSent/' + today, 'prod_roster/' + mon].map(p => db.ref(p).once('value').then(x => x.val() || {})));
  const rv = id => { for (const s of Object.values(roster)) { const v = s && s[id] && s[id][ridx]; if (v) return v; } return null; };
  const wd = ist.getUTCDay(), offSet = cfg.attOffSet, offDays = offSet ? Object.keys(offSet).filter(k => /^d\d$/.test(k)).map(k => +k[1]) : [0];
  if ((cfg.attHolidays || {})[today] || offDays.includes(wd)) return;
  const shifts = Object.assign({ A: { n: 'Shift A', s: '07:00', e: '17:00' }, B: { n: 'Shift B', s: '12:30', e: '22:30' } }, cfg.attShifts || {});
  for (const [k, sh] of Object.entries(shifts)) {
    if (sent[k]) continue; const [h, m] = sh.s.split(':').map(Number), at = h * 60 + m + 30;
    if (nowMin < at || nowMin > at + 14) continue;
    await db.ref('prod_settings/absentSent/' + today + '/' + k).set(Date.now());
    const miss = Object.entries(users).filter(([id, u]) => u && (rv(id) === 'off' ? false : (rv(id) || u.shift) === k) && !Object.values((att[id] || {}).segs || {}).some(g => g.i)).map(([, u]) => u.name);
    if (miss.length) await send(await tokensFor(v => HEADS.includes(v.role)), `⚠ ${miss.length} not signed in — ${sh.n || k} (${sh.s})`, miss.slice(0, 8).join(', ') + (miss.length > 8 ? ' +' + (miss.length - 8) : ''), '', { type: 'attendance', tab: 'attend', loud: '1' });
  }
});

/* Special-menu poster: supervisor request -> admin & heads; poster sent -> supervisor of that counter */
exports.onPosterWrite = onValueWritten(opt('/prod_poster/{date}/{site}'), async ev => {
  const a = ev.data.before.val() || {}, b = ev.data.after.val(); if (!b) return;
  const nm = await siteName(ev.params.site);
  if (b.req && !a.req) await send(await tokensFor(v => HEADS.includes(v.role)), `🖼️ Poster request — ${nm}`, `For ${ev.params.date}: ${(b.req.items || '').slice(0, 110)}`, '', { type: 'poster', loud: '1' });
  if (b.status === 'sent' && a.status !== 'sent') await send(await tokensFor(v => v.role === 'supervisor' && (v.siteId === ev.params.site || v.siteId === 'all')), `✅ Poster ready — ${nm}`, `Special menu poster for ${ev.params.date} has been sent.`, '', { type: 'poster' });
});
/* 9 PM: requests still not sent */
exports.posterPending = onSchedule({ schedule: '0 21 * * *', timeZone: 'Asia/Kolkata', region: REGION }, async () => {
  const tm = istTomorrow(), p = (await admin.database().ref('prod_poster/' + tm).once('value')).val() || {};
  const open = Object.entries(p).filter(([, r]) => r.req && r.status !== 'sent');
  if (open.length) await send(await tokensFor(v => HEADS.includes(v.role)), `⏰ ${open.length} poster${open.length > 1 ? 's' : ''} not sent yet`, `For ${tm}. Design and send on WhatsApp.`, '', { type: 'poster', loud: '1' });
});

/* ---- Meal plan: published -> kitchen & store & supervisors; 6:30 PM pre-load of tomorrow's menu from the last same-weekday menu ---- */
exports.onMplanWrite = onValueWritten(opt('/prod_mplan/{date}/{site}/{meal}'), async ev => {
  const a = ev.data.before.val() || {}, b = ev.data.after.val(); if (!b || !b.pub || b.pub === a.pub) return;
  const { date, site, meal } = ev.params, n = Object.values(b.lines || {}).filter(l => l.q > 0).length, sn = await siteName(site);
  await send(await tokensFor((v) => KITCHEN.includes(v.role) || (v.role === 'supervisor' && (v.siteId === 'all' || v.siteId === site)) || (v.role === 'counter' && v.siteId === site)),
    `🍽️ Meal plan ${date}${a.pub ? ' (updated)' : ''}`, `${sn} · ${meal}: ${n} item${n === 1 ? '' : 's'} planned`, '', { type: 'mplan' });
});
exports.mplanPreload = onSchedule({ schedule: '30 18 * * *', timeZone: 'Asia/Kolkata', region: REGION }, async () => {
  const db = admin.database(), tm = istTomorrow(), wd = new Date(tm + 'T00:00:00Z').getUTCDay();
  const [all, sites] = await Promise.all(['prod_mplan', 'prod_sites'].map(p => db.ref(p).once('value').then(s => s.val() || {})));
  const days = Object.keys(all).filter(d => d < tm).sort().reverse(); let made = 0;
  for (const [sid, st] of Object.entries(sites)) {
    if (st.active === false) continue;
    for (const meal of (st.meals && st.meals.length ? st.meals : ['breakfast', 'lunch', 'snacks', 'dinner'])) {
      if (((all[tm] || {})[sid] || {})[meal]) continue;
      const has = d => (((all[d] || {})[sid] || {})[meal] || {}).lines;
      const pick = days.find(d => has(d) && new Date(d + 'T00:00:00Z').getUTCDay() === wd) || days.find(has);
      if (!pick) continue;
      await db.ref(`prod_mplan/${tm}/${sid}/${meal}`).set({ lines: all[pick][sid][meal].lines, auto: true, from: pick, ts: Date.now(), by: 'auto' }); made++;
    }
  }
  if (made) await send(await tokensFor(v => HEADS.includes(v.role)), '🍽️ Tomorrow\'s meal plan is pre-loaded', `${made} meal menu${made > 1 ? 's' : ''} copied from earlier days. Review quantities, add-ons and Publish.`, '', { type: 'mplan' });
});

/* ---- Cooking plan: 6:30 PM pre-load tomorrow's daily menu (same weekday last week, else latest) and ask the office to review ---- */
exports.cplanPreload = onSchedule({ schedule: '32 18 * * *', timeZone: 'Asia/Kolkata', region: REGION }, async () => {
  const db = admin.database(), tm = istTomorrow(), wd = new Date(tm + 'T00:00:00Z').getUTCDay();
  const all = (await db.ref('prod_cplan').once('value')).val() || {};
  if (all[tm]) return;
  const days = Object.keys(all).filter(d => d < tm && all[d] && all[d].meals).sort().reverse();
  const pick = days.find(d => new Date(d + 'T00:00:00Z').getUTCDay() === wd) || days[0]; if (!pick) return;
  const rec = { meals: all[pick].meals, auto: true, from: pick, ts: Date.now(), by: 'auto' };
  const r = await db.ref('prod_cplan/' + tm).transaction(cur => cur ? undefined : rec);
  if (r.committed) await send(await tokensFor(v => HEADS.includes(v.role)), '🍳 Tomorrow\'s cooking plan is pre-loaded', `Copied from ${pick}. Add comments, change quantities and tap Save & send.`, '', { type: 'cplan' });
});

/* ---- Low stock & low cylinder alerts ---- */
const STOCKERS = ['admin', 'opsmanager', 'prodmanager', 'store'];
const cylNumF = v => { const n = parseFloat(v); return isFinite(n) && n >= 0 ? n : 0; };
/* a cylinder count is saved with few full cylinders left -> immediate alert */
exports.onCylinderWrite = onValueWritten(opt('/prod_cyl/{date}'), async ev => {
  const b = ev.data.after.val(); if (!b || b.unused == null) return;
  const min = cylNumF(((await admin.database().ref('prod_settings/cylMin').once('value')).val()) ?? 2), left = cylNumF(b.unused), was = ev.data.before.val();
  if (left > min || (was && was.unused != null && cylNumF(was.unused) === left)) return;
  await send(await tokensFor(v => STOCKERS.concat(['kitchen']).includes(v.role)), `🔥 Cylinders LOW — ${left} full left`, `Alert level is ${min}. Please order gas cylinders now.`, '', { type: 'cylinder', tab: 'stock', loud: '1' });
});
/* 8:00 AM and 4:00 PM: items below minimum stock + low cylinders, to store & managers */
exports.lowStockCheck = onSchedule({ schedule: '0 8,16 * * *', timeZone: 'Asia/Kolkata', region: REGION, memory: '512MiB' }, async () => {
  const db = admin.database();
  const [items, ledger, cyl, cfg] = await Promise.all(['prod_items', 'prod_ledger', 'prod_cyl', 'prod_settings/cylMin'].map(p => db.ref(p).once('value').then(s => s.val())));
  const stock = {}; Object.values(ledger || {}).forEach(e => { if (e && e.itemId) stock[e.itemId] = (stock[e.itemId] || 0) + (e.qty || 0); });
  const low = Object.entries(items || {}).filter(([id, i]) => i && i.type === 'raw' && i.active !== false && i.minStock > 0 && (stock[id] || 0) <= i.minStock)
    .map(([id, i]) => `${i.name} ${Math.round((stock[id] || 0) * 10) / 10}${i.unit || ''}`);
  const days = Object.keys(cyl || {}).sort(), last = days.length ? cyl[days[days.length - 1]] : null, min = cylNumF(cfg ?? 2);
  const cylLow = last && last.unused != null && cylNumF(last.unused) <= min;
  if (!low.length && !cylLow) return;
  const parts = []; if (low.length) parts.push(`${low.length} item${low.length > 1 ? 's' : ''} low: ${low.slice(0, 6).join(', ')}${low.length > 6 ? '…' : ''}`); if (cylLow) parts.push(`🔥 only ${cylNumF(last.unused)} full cylinder${cylNumF(last.unused) === 1 ? '' : 's'} left`);
  await send(await tokensFor(v => STOCKERS.includes(v.role)), '⚠️ Stock running low', parts.join(' · '), '', { type: 'lowstock', tab: 'stock' });
});


/* ---- Roster duty assigned -> that staff member ---- */
exports.onDutyCreate = onValueCreated(opt('/prod_duty/{date}/{site}/{id}'), async ev => {
  const d = ev.data.val(); if (!d || !d.uid) return;
  await send(await tokensFor((v, uid) => uid === d.uid), `🧹 Duty for you — ${d.n}`, `${ev.params.date}${d.t ? ' · ' + d.t : ''} · assigned by ${d.by || 'supervisor'}`, '', { type: 'duty', tab: 'roster' });
});

/* ---- Counter stock room: tomorrow's order  (dosa master -> supervisor -> kitchen & production manager -> packed) ---- */
const supOf = site => v => v.role === 'supervisor' && (v.siteId === 'all' || !v.siteId || v.siteId === site);
exports.onIndentWrite = onValueWritten(opt('/prod_cindent/{date}/{site}'), async ev => {
  const a = ev.data.before.val() || {}, b = ev.data.after.val(); if (!b) return;
  const { date, site } = ev.params, sn = await siteName(site), n = Object.keys(b.lines || {}).length;
  if (b.status === 'requested' && (a.status !== 'requested' || a.ts !== b.ts)) await send(await tokensFor(supOf(site)), `📤 Order for ${date} — ${sn}`, `${b.by || 'Dosa master'} placed ${n} item${n === 1 ? '' : 's'}. Check and send to the kitchen.`, '', { type: 'indent', tab: 'cstock', loud: '1' });
  if (b.status === 'sent' && a.status !== 'sent') await send(await tokensFor(v => ['kitchen', 'prodmanager', 'opsmanager', 'store', 'admin'].includes(v.role)), `🛒 Counter order for ${date} — ${sn}`, `${n} item${n === 1 ? '' : 's'}: ${Object.values(b.lines || {}).slice(0, 5).map(l => `${l.n || ''} ${l.q}${l.u || ''}`).join(', ')}${n > 5 ? '…' : ''}`, '', { type: 'indent', tab: 'cstock', loud: '1' });
  if (b.packed && !a.packed) await send(await tokensFor(v => supOf(site)(v) || v.role === 'dosamaster' && (v.siteId === site || v.siteId === 'all')), `📦 Order packed — ${sn}`, `Kitchen packed tomorrow's order (${b.packed.by || ''}). It comes in the morning vehicle.`, '', { type: 'indent', tab: 'cstock' });
});
/* 5 PM: remind dosa master & supervisor if tomorrow's order is not placed; 5:30 PM: stock room items at/below minimum */
exports.cindentRemind = onSchedule({ schedule: '0 17 * * *', timeZone: 'Asia/Kolkata', region: REGION }, async () => {
  const db = admin.database(), tm = istTomorrow(), [sites, ind] = await Promise.all(['prod_sites', 'prod_cindent/' + tm].map(p => db.ref(p).once('value').then(s => s.val() || {})));
  for (const [sid, st] of Object.entries(sites)) { if (st.active === false || ind[sid]) continue;
    await send(await tokensFor(v => supOf(sid)(v) || (v.role === 'dosamaster' && (v.siteId === sid || v.siteId === 'all'))), `🛒 Order for tomorrow — ${st.name}`, 'Check the counter stock and place tomorrow\'s batter, vegetables & groceries order.', '', { type: 'indent', tab: 'cstock', loud: '1' }); }
});
exports.counterStockCheck = onSchedule({ schedule: '30 17 * * *', timeZone: 'Asia/Kolkata', region: REGION }, async () => {
  const db = admin.database(), [cfg, stock, sites] = await Promise.all(['prod_settings/cstockItems', 'prod_cstock', 'prod_sites'].map(p => db.ref(p).once('value').then(s => s.val() || {})));
  for (const [sid, cur] of Object.entries(stock)) {
    const low = Object.entries(cfg).filter(([id, i]) => i && i.min > 0 && cur[id] && cur[id].q != null && +cur[id].q <= i.min).map(([id, i]) => `${i.n} ${cur[id].q}${i.u || ''}`);
    if (low.length) await send(await tokensFor(v => supOf(sid)(v) || v.role === 'dosamaster' && (v.siteId === sid || v.siteId === 'all')), `⚠️ Counter stock low — ${(sites[sid] || {}).name || sid}`, low.slice(0, 7).join(', ') + (low.length > 7 ? '…' : ''), '', { type: 'cstock', tab: 'cstock' });
  }
});

/* Daily request (prod_creq) + start/end-of-day stock count reminders */
exports.onCreqCreate = onValueCreated(opt('/prod_creq/{date}/{site}/{id}'), async ev => {
  const r = ev.data.val() || {}, { site } = ev.params, sn = await siteName(site), n = Object.keys(r.lines || {}).length;
  await send(await tokensFor(supOf(site)), `🙋 ${r.urgent ? 'URGENT ' : ''}${(r.meal || 'daily')} request — ${sn}`, `${r.by || 'Staff'} needs ${n} item${n === 1 ? '' : 's'}: ${Object.values(r.lines || {}).slice(0, 4).map(l => `${l.n || ''} ${l.q}${l.u || ''}`).join(', ')}${n > 4 ? '…' : ''}`, '', { type: 'creq', tab: 'cstock', loud: '1' });
});
exports.onCreqUpdate = onValueWritten(opt('/prod_creq/{date}/{site}/{id}'), async ev => {
  const a = ev.data.before.val(), b = ev.data.after.val(); if (!a || !b || a.status === b.status || !b.byId) return;
  if (b.status !== 'issued' && b.status !== 'rejected') return;
  await send(await tokensFor((v, uid) => uid === b.byId), b.status === 'issued' ? '✅ Your stock request is issued' : '❌ Stock request rejected', b.status === 'issued' ? `Your ${b.meal || ''} request was issued from the counter stock room.` : `${b.note2 || 'Not available'}`, '', { type: 'creq', tab: 'creq' });
});
const cstockRemind = (kind, hour) => onSchedule({ schedule: `0 ${hour} * * *`, timeZone: 'Asia/Kolkata', region: REGION }, async () => {
  const db = admin.database(), d = istDate(), [sites, day] = await Promise.all(['prod_sites', 'prod_cstockDay/' + d].map(p => db.ref(p).once('value').then(s => s.val() || {})));
  for (const [sid, st] of Object.entries(sites)) { if (st.active === false || (day[sid] || {})[kind]) continue;
    await send(await tokensFor(v => ['dosamaster', 'counter'].includes(v.role) && (v.siteId === sid || v.siteId === 'all')), kind === 'open' ? `📋 Start-of-day stock count — ${st.name}` : `📋 End-of-day stock count — ${st.name}`, 'Count the counter stock and save it in the Request tab.', '', { type: 'cday', tab: 'creq', loud: '1' }); }
});
exports.cstockOpenRemind = cstockRemind('open', 9);
exports.cstockCloseRemind = cstockRemind('close', 21);

/* Payment tickets (prod_pay): raised by anyone (driver diesel etc.) → managers & purchase get a loud alert → paid/rejected goes back to the requester */
const PAYERS = ['admin', 'prodmanager', 'opsmanager', 'purchase'];
const PAYCAT = { diesel: '⛽ Diesel', toll: '🛣️ Toll', repair: '🔧 Repair', veg: '🥬 Vegetables', grocery: '🛒 Groceries', gas: '🔥 Gas', meat: '🍗 Chicken/eggs', vendor: '🧾 Vendor bill', advance: '🙋 Advance', other: '📌 Other' };
const inr = n => '₹' + Number(n || 0).toLocaleString('en-IN');
exports.onPayCreate = onValueCreated(opt('/prod_pay/{id}'), async ev => {
  const r = ev.data.val() || {}; if (r.status !== 'requested') return;
  await send(await tokensFor((v, uid) => (r.adm ? (v.role === 'admin' || v.role === 'opsmanager') : PAYERS.includes(v.role)) && uid !== r.byId), `💸 ${r.urgent ? 'URGENT ' : ''}${r.adm ? 'Needs your approval — ' : ''}Payment request ${inr(r.amt)} — ${PAYCAT[r.cat] || r.cat}`, `${r.by || 'Staff'} · ${r.vendor || ''}${r.vehicle ? ' · ' + r.vehicle : ''}${r.litres ? ' · ' + r.litres + ' L' : ''}. Open Payments to pay.`, '', { type: 'pay', tab: 'pay', loud: '1' });
});
exports.onPayUpdate = onValueWritten(opt('/prod_pay/{id}'), async ev => {
  const a = ev.data.before.val(), b = ev.data.after.val(); if (!a || !b || a.status === b.status || !b.byId) return;
  if (b.status === 'paid') await send(await tokensFor((v, uid) => uid === b.byId), `✅ Payment done — ${PAYCAT[b.cat] || ''} ${inr((b.paid || {}).amt != null ? b.paid.amt : b.amt)}`, `Paid by ${(b.paid || {}).by || 'manager'} (${(b.paid || {}).mode || ''}). You can pay the vendor now.`, '', { type: 'pay', tab: 'pay', loud: '1' });
  if (b.status === 'rejected') await send(await tokensFor((v, uid) => uid === b.byId), `✖ Payment rejected — ${PAYCAT[b.cat] || ''} ${inr(b.amt)}`, `${(b.rej || {}).why || 'Not approved'}`, '', { type: 'pay', tab: 'pay', loud: '1' });
});
/* every 30 min (6 AM–10 PM IST): re-alert for requests still unpaid after 20 min */
exports.payRemind = onSchedule({ schedule: '*/30 6-22 * * *', timeZone: 'Asia/Kolkata', region: REGION }, async () => {
  const db = admin.database(), snap = (await db.ref('prod_pay').orderByChild('ts').limitToLast(100).once('value')).val() || {}, now = Date.now();
  const due = Object.entries(snap).filter(([, r]) => r && r.status === 'requested' && now - r.ts > 20 * 60000 && now - (r.lastRemind || 0) > 25 * 60000);
  if (!due.length) return;
  const tot = due.reduce((s, [, r]) => s + (+r.amt || 0), 0);
  const nA = due.filter(([, r]) => r.adm).length;
  await send(await tokensFor(v => nA === due.length ? (v.role === 'admin' || v.role === 'opsmanager') : PAYERS.includes(v.role)), `⏰ ${due.length} payment${due.length > 1 ? 's' : ''} waiting — ${inr(tot)}`, due.slice(0, 3).map(([, r]) => `${PAYCAT[r.cat] || r.cat} ${inr(r.amt)} (${r.by || ''})`).join(', '), '', { type: 'pay', tab: 'pay', loud: '1' });
  await Promise.all(due.map(([id]) => db.ref('prod_pay/' + id + '/lastRemind').set(now)));
});

/* ---------- Secure login ----------
 * The app sends username + password here. We check them against prod_users / prod_cred (private vault) and return a Firebase
 * custom token that carries the person's role, so the database rules can allow / refuse by role.
 * Wrong tries are counted per username (5 wrong → 1 minute lock). */
exports.appLogin = onCall({ region: REGION, cors: true, invoker: 'public' }, async req => {
  const db = admin.database(), d = req.data || {}, uname = String(d.u || '').trim().toLowerCase(), pw = String(d.p || '').trim(), client = d.mode === 'client';
  if (!pw) throw new HttpsError('invalid-argument', 'Enter the password');
  const lockRef = db.ref('prod_loginlock/' + (uname.replace(/[^a-z0-9_-]/g, '_') || '_')), lk = (await lockRef.once('value')).val() || {};
  if (lk.until && lk.until > Date.now()) throw new HttpsError('resource-exhausted', 'Too many wrong tries. Wait a minute.');
  const [us, cr] = await Promise.all(['prod_users', 'prod_cred'].map(p => db.ref(p).once('value').then(s => s.val() || {})));
  let hit = null;
  for (const [id, x] of Object.entries(us)) {
    if (!x || !x.role) continue;
    const secret = cr[id] != null ? cr[id] : (x.password || x.pin);
    if (secret != null && String(secret) === pw && ((x.username || '').toLowerCase() === uname || !x.username) && (client === (x.role === 'aggregator'))) hit = [id, x];
  }
  if (!hit && !client && !Object.keys(us).length && pw === '1234' && (!uname || uname === 'admin')) hit = ['setup', { name: 'Setup Admin', role: 'admin', siteId: 'all' }];
  if (!hit) {
    const n = (lk.n || 0) + 1; await lockRef.set(n >= 5 ? { n: 0, until: Date.now() + 60000 } : { n, until: 0 });
    throw new HttpsError('permission-denied', 'Wrong username or password');
  }
  if (lk.n) await lockRef.remove();
  const [id, x] = hit, claims = { prod: true, role: x.role, pay: ['admin', 'prodmanager', 'opsmanager', 'purchase'].includes(x.role), admin: x.role === 'admin' || x.role === 'opsmanager' };
  const token = await admin.auth().createCustomToken(id, claims);
  const user = Object.assign({ id }, x); delete user.password; delete user.pin;
  return { token, user };
});
