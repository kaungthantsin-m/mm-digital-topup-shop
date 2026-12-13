'use strict';
// For staff: a log of sign-ups and sign-ins (failed ones too) with the visitor's address, and a check of every
// customer form for text that looks like a hacking test (script tags, event handlers, SQL tricks, path tricks). A hit
// is noted and staff are told; the form goes on as before: its text is stored and shown as text, so nothing of it runs.
const { now } = require('./db');

const KEEP_DAYS = 14;
const PROBE = new RegExp([
  String.raw`<\s*\/?\s*(script|svg|img|iframe|object|embed|style|link|meta|body|base|form|input)\b`,
  String.raw`\bon(error|load|mouseover|mouseenter|focus|click|toggle|animationstart|pageshow)\s*=`,
  String.raw`javascript\s*:`, String.raw`\$\{[^}]{0,80}\}`, String.raw`\{\{[^}]{0,80}\}\}`, String.raw`\.\.[\/\\]`,
  String.raw`\bunion\b[\s\S]{0,40}\bselect\b`, String.raw`'\s*(or|and)\s+'?\w{0,20}'?\s*=\s*'?\w{0,20}`,
  String.raw`;\s*(drop|delete|insert|update|truncate)\s+(table|from|into)\b`, String.raw`\b(sleep|benchmark|pg_sleep)\s*\(\s*\d`,
  String.raw`\bwaitfor\s+delay\b`, String.raw`\/etc\/(passwd|shadow)\b`,
].join('|'), 'i');
// secret or non-customer fields: never looked at, never logged
const SKIP = /^(password|new_password|pass|code|token)$/i;

// The text values of a form as [field, value] pairs, nested ones too, without the SKIP keys.
function texts(value, field = '', out = []) {
  if (typeof value === 'string') { if (value) out.push([field || 'value', value]); }
  else if (Array.isArray(value)) value.slice(0, 50).forEach((v, i) => texts(v, `${field}[${i}]`, out));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value).slice(0, 50)) if (!SKIP.test(k)) texts(v, field ? `${field}.${k}` : k, out);
  }
  return out;
}

function createSecurity({ db, alerts = { send() {} } }) {
  const add = db.prepare('INSERT INTO security_log (at, kind, login, ip, note) VALUES (?, ?, ?, ?, ?)');
  let pruned = 0;
  function note(kind, { login = null, ip = null, note: text = null } = {}) {
    if (Date.now() - pruned > 3600e3) {
      pruned = Date.now();
      db.prepare(`DELETE FROM security_log WHERE at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-${KEEP_DAYS} days')`).run();
    }
    add.run(now(), kind, login ? String(login).slice(0, 120) : null, ip || null, text == null ? null : String(text).slice(0, 300));
  }
  // Never throws: a broken check must not break checkout.
  function probe(where, form, { login = null, ip = null } = {}) {
    try {
      const hit = texts(form).find(([, v]) => PROBE.test(v));
      if (!hit) return false;
      note('probe_input', { login, ip, note: `${where} ${hit[0]}: ${hit[1]}` });
      alerts.send(`Hacking test in ${where} (field ${hit[0]}) from ${ip || 'an unknown address'}. Nothing of it runs.`);
      return true;
    } catch { return false; }
  }
  const list = () => db.prepare('SELECT at, kind, login, ip, note FROM security_log ORDER BY id DESC LIMIT 300').all();
  return { note, probe, list };
}

module.exports = { createSecurity, PROBE, texts };
