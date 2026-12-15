#!/usr/bin/env node
/* OneByte Production — database rules helper (run in Google Cloud Shell, inside prod-functions/)
 *   node apply-rules.js backup            → saves a copy of today's rules to ~/rules-backup-<time>.json
 *   node apply-rules.js apply             → backs up, then adds/replaces ONLY the prod_* rules (all other apps' rules are kept)
 *   node apply-rules.js apply --dry       → shows what would be written, changes nothing
 *   node apply-rules.js restore <file>    → puts a backup back (use this if anything breaks)
 * Needs: gcloud logged in (Cloud Shell already is). */
const { execSync } = require('child_process'), fs = require('fs'), os = require('os'), path = require('path');
const DB = 'https://evp-crm-default-rtdb.asia-southeast1.firebasedatabase.app';
const token = () => execSync('gcloud auth print-access-token', { encoding: 'utf8' }).trim();
const api = async (method, body) => {
  const r = await fetch(DB + '/.settings/rules.json', { method, headers: { Authorization: 'Bearer ' + token(), 'Content-Type': 'application/json' }, body });
  const t = await r.text(); if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + t.slice(0, 200)); return t;
};
const parse = t => { try { return JSON.parse(t); } catch (e) { return JSON.parse(t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')); } };

/* ---- the prod_* rules ---- */
const APP = "auth.token.prod === true && (root.child('prod_users').child(auth.uid).exists() || (auth.uid === 'setup' && !root.child('prod_users').exists()))"; /* any logged-in app user (still in the users list) */
const STAFF = APP + " && auth.token.role !== 'aggregator'";                                                                                          /* staff only — not clients/aggregators */
const ADMIN = "(auth.token.admin === true || auth.token.role === 'opsmanager')"; // Operations Manager has full admin access
const OPS = "(auth.token.admin === true || auth.token.role === 'opsmanager')"; // Operations Manager = co-admin for daily operations
const both = (c) => ({ '.read': c, '.write': c });
const prodRules = () => {
  const r = {};
  ['sites', 'items', 'basins', 'notices', 'sessions', 'recipes', 'trips', 'ratings', 'feedback', 'escalations', 'photos', 'aggs', 'shift', 'batter', 'cplan', 'mplan', 'cyl', 'tasteqc', 'poster', 'posters']
    .forEach(k => r['prod_' + k] = both(APP));
  ['cstock', 'cstockLog', 'cstockDay', 'creq', 'cindent', 'attendance', 'attendtrack', 'attendphotos', 'faces', 'chat', 'roster', 'duty', 'voice', 'dorder']
    .forEach(k => r['prod_' + k] = both(STAFF));
  r.prod_ledger = Object.assign(both(APP), { '.indexOn': ['ts'] });
  r.prod_users = { '.read': APP, $uid: { '.write': ADMIN, photo: { '.write': APP + ' && auth.uid === $uid' } } };
  r.prod_cred = { '.read': ADMIN, '.write': ADMIN };
  r.prod_push = { '.read': ADMIN, $uid: { '.write': APP + ' && (auth.uid === $uid || ' + ADMIN + ')' } };
  r.prod_settings = { '.read': APP, $k: { '.write': '(' + APP + " && $k !== 'payLimit' && $k !== 'access') || " + ADMIN } };
  const lim = "(root.child('prod_settings/payLimit').exists() ? root.child('prod_settings/payLimit').val() : 5000)";
  const notAdminOnly = "(data.child('adm').val() !== true && data.child('cat').val() !== 'advance' && data.child('cat').val() !== 'salary' && (" + lim + " === 0 || data.child('amt').val() <= " + lim + "))";
  const closing = "(newData.child('status').val() === 'paid' || newData.child('status').val() === 'rejected')";
  r.prod_pay = { '.read': STAFF, '.indexOn': ['ts'], $id: { '.write': STAFF + ' && ('
    + "(!data.exists() && newData.child('byId').val() === auth.uid && newData.child('status').val() === 'requested')"
    + " || (data.exists() && newData.exists() && data.child('byId').val() === auth.uid && newData.child('amt').val() === data.child('amt').val() && (newData.child('status').val() === data.child('status').val() || newData.child('status').val() === 'cancelled') && newData.child('paid').exists() === data.child('paid').exists())"
    + ' || (auth.token.pay === true && (!' + closing + ' || ' + OPS + ' || ' + notAdminOnly + '))'
    + ')' } };
  r.prod_payimg = { '.read': STAFF, $k: { '.write': STAFF + ' && (!data.exists() || auth.token.pay === true)' } };
  const ACCT = '(' + APP + " && (auth.token.admin === true || auth.token.role === 'opsmanager' || auth.token.role === 'purchase' || root.child('prod_settings/access/' + auth.token.role + '/acct').val() === true))";
  r.prod_acct = { '.read': ACCT, '.indexOn': ['date'], $id: { '.write': ACCT + ' && (' + OPS + " || (!data.exists() && newData.child('byId').val() === auth.uid))" } };
  r.prod_acctimg = { '.read': ACCT, $k: { '.write': ACCT + ' && (' + OPS + ' || !data.exists())' } };
  return r;
};
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');
(async () => {
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === 'backup') { const f = path.join(os.homedir(), 'rules-backup-' + stamp() + '.json'); fs.writeFileSync(f, await api('GET')); return console.log('Saved', f); }
  if (cmd === 'restore') { if (!arg) throw new Error('give the backup file'); await api('PUT', fs.readFileSync(arg, 'utf8')); return console.log('Rules restored from', arg); }
  if (cmd === 'apply') {
    const raw = await api('GET'), f = path.join(os.homedir(), 'rules-backup-' + stamp() + '.json'); fs.writeFileSync(f, raw);
    const cur = parse(raw); cur.rules = cur.rules || {};
    Object.keys(cur.rules).filter(k => k.startsWith('prod_')).forEach(k => delete cur.rules[k]);
    Object.assign(cur.rules, prodRules());
    const out = JSON.stringify(cur, null, 2);
    if (process.argv.includes('--dry')) { console.log(out.slice(0, 1500) + '\n…\n(dry run — nothing written)'); return console.log('Other rules kept:', Object.keys(cur.rules).filter(k => !k.startsWith('prod_')).join(', ') || '(none)'); }
    await api('PUT', out); console.log('✔ prod_* rules applied. Backup saved to', f); console.log('To undo:  node apply-rules.js restore ' + f);
  }
  else console.log('usage: node apply-rules.js backup | apply [--dry] | restore <file>');
})().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
module.exports = { prodRules };
