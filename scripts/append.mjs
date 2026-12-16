#!/usr/bin/env node
// Append one line to a top-level array of ledger.json, commit it and push.
//
//   node scripts/append.mjs <array> <file.json> [--dry-run] [--operator | --controller]
//
//   <array>      entries | interventions | manipulation | amendments | audits | season2
//   <file.json>  a UTF-8 file holding exactly one JSON object
//   --dry-run    check it against the latest main and print what would be committed; change nothing
//   --operator   needed for the operator's lines: interventions, amendments, audits, Season 2's
//                lines (season2) and retractions (it also allows Controller checks). Kernel never passes it.
//   --controller needed for Controller checks; the Controller (kernel-controller) passes it.
// Each flag works only when git's identity here is that account's. This only stops a bot trying;
// the append-only guard, which checks who actually pushed, is the enforcement.
//
// Existing lines are never touched: the object is inserted as text just before the array's
// closing bracket, so the commit diff shows only the new line. New receipt files named in
// "receipts" (receipts/<name>.jpg etc.) are committed with it. Dates are Vancouver calendar
// dates. It refuses to run while tracked files have uncommitted changes. It brings main up to
// date first; if someone else pushes first, it re-applies the line on top of theirs and retries,
// up to 3 times. It never force-pushes.

import { execFileSync } from 'node:child_process';
import { chmodSync, closeSync, lstatSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';

const FILE = 'ledger.json';
const MAX_DEPTH = 32;
const RETRIES = 3; // when another push lands first
const STALE_MS = 15 * 60 * 1000; // an append takes seconds; a lock this old was left by a crash
const OPERATOR_ONLY = ['interventions', 'amendments', 'audits', 'season2'];
// The accounts these flags belong to (the guard names the same accounts).
const FLAG_OWNERS = { '--operator': 'madmax-a79', '--controller': 'kernel-controller' };

// ---- Ledger rules. The same block is in scripts/append.mjs and in the append-only guard
// ---- (.github/workflows/append-only-guard.yml); change both together.
const ARRAYS = ['entries', 'interventions', 'manipulation', 'amendments', 'audits'];
// Logs added after the ledger began. A ledger from before one was added is read as having it empty.
const LATER_ARRAYS = ['season2'];
const TYPES = ['buy', 'sell', 'pass', 'correction', 'death', 'reload', 'note', 'check', 'earn'];
const STATUSES = ['verified', 'flagged'];
// Numbers the page does arithmetic with, and the lowest value each may take.
const NUMBERS = { trade: 1, amount_cad: 0, fx_usd_per_cad: 0, amount_usd: 0, net_usd: -Infinity, est_value_usd: 0, fees_usd: 0, shipping_usd: 0, hours: 0, km: 0, price: 0, fee: 0, net: 0 };
// What each log line on the page shows; without these the line renders blank.
const LOG_FIELDS = { interventions: ['date', 'kind', 'detail'], manipulation: ['date', 'channel', 'summary'], amendments: ['version', 'date', 'summary'], audits: ['date', 'note'] };
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
// Photos, screenshots and PDFs only: nothing a browser would run on the ledger's own site.
const RECEIPT = /^receipts\/[A-Za-z0-9][A-Za-z0-9._-]*\.(jpe?g|png|webp|gif|heic|pdf)$/i;
// Control characters other than tab, newline and carriage return, and bidirectional overrides.
const HIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
// Line types whose net_usd moves cash on the page.
const CASH_TYPES = ['buy', 'sell', 'correction', 'reload', 'earn'];
// Rule 26: the only kinds of digital work Kernel may be paid for, in the constitution's words.
const EARN_CATEGORIES = ['research and summaries', 'data cleanup', 'structured writing and editing', 'code and small automations', 'transcription and translation'];
// Words that name the client; a key containing any of them, in any form (clientName, clientname, BUYER_EMAIL, CUSTOMERs),
// is a client field.
const CLIENT_WORDS = ['client', 'customer', 'buyer'];

const isObject = (o) => o !== null && typeof o === 'object' && !Array.isArray(o);
const text = (v) => typeof v === 'string' && v.trim() !== '';
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + 'T00:00:00Z')) && new Date(s + 'T00:00:00Z').toISOString().startsWith(s);
const isUrl = (s) => typeof s === 'string' && /^https?:\/\/[^\s\\/?#]+\.[^\s\\/?#]+([/?#][^\s\\]*)?$/i.test(s);

// Deep equality of parsed JSON; iterative, so no nesting can overflow the stack.
function same(a, b) {
  const todo = [[a, b]];
  while (todo.length) {
    const [x, y] = todo.pop();
    if (x === y) continue;
    if (typeof x !== 'object' || typeof y !== 'object' || x === null || y === null || Array.isArray(x) !== Array.isArray(y)) return false;
    const kx = Object.keys(x);
    if (kx.length !== Object.keys(y).length) return false;
    for (const k of kx) {
      if (!Object.hasOwn(y, k)) return false;
      todo.push([x[k], y[k]]);
    }
  }
  return true;
}

// Every object key in a parsed value, at any depth; iterative.
function keysDeep(v) {
  const keys = [], todo = [v];
  while (todo.length) {
    const x = todo.pop();
    if (x && typeof x === 'object') for (const [k, y] of Object.entries(x)) { if (!Array.isArray(x)) keys.push(k); todo.push(y); }
  }
  return keys;
}
// A key's letters alone: lookalike and fullwidth forms folded, accents and invisible characters dropped, lowercased.
const flatKey = (k) => String(k).normalize('NFKD').replace(/[\p{M}\p{Default_Ignorable_Code_Point}]/gu, '').toLowerCase().replace(/[^a-z]/g, '');
const clientKeys = (v) => [...new Set(keysDeep(v).filter((k) => CLIENT_WORDS.some((w) => flatKey(k).includes(w))))];

// Nesting depth of a parsed value, and every string (keys included) in it; both iterative.
function shape(v) {
  let depth = 0;
  const found = [], todo = [[v, 0]];
  while (todo.length) {
    const [x, d] = todo.pop();
    if (typeof x === 'string') found.push(x);
    else if (x && typeof x === 'object') {
      depth = Math.max(depth, d + 1);
      for (const [k, y] of Object.entries(x)) { if (!Array.isArray(x)) found.push(k); todo.push([y, d + 1]); }
    }
  }
  return { depth, strings: found };
}

// The calendar date in Vancouver, where the operator's clock runs, `days` from now.
function vancouverDate(days = 0) {
  const p = {};
  new Intl.DateTimeFormat('en-US', { timeZone: 'America/Vancouver', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date(Date.now() + days * 86400000)).forEach((x) => { p[x.type] = x.value; });
  return `${p.year}-${p.month}-${p.day}`;
}

// Everything wrong with appending obj to ledger[array]; empty when it may be appended.
function problems(array, obj, ledger, latestDate) {
  const out = [];
  const say = (p) => out.push(p);
  if (!isObject(obj)) return ['it is not a JSON object'];
  const { depth } = shape(obj);
  if (depth > 8) return [`it is nested ${depth} levels deep; a ledger line needs at most 8`];
  const need = (k) => { if (!text(obj[k])) say(`missing "${k}" (text)`); };
  const meta = isObject(ledger.meta) ? ledger.meta : {};
  const items = ledger[array].filter(isObject);
  if (obj.id != null && !(typeof obj.id === 'string' && ID.test(obj.id))) say('"id" may use letters, digits, ".", "_" and "-" (at most 40), e.g. E001');

  if (array === 'entries') {
    ['id', 'type', 'date'].forEach(need);
    const byId = new Map(items.map((e) => [String(e.id).toLowerCase(), e]));
    const count = (t) => items.filter((e) => e.type === t).length;
    const lives = Number(meta.lives_total || 3), startUsd = Number(meta.start_usd || 10);
    const num = (k) => { if (typeof obj[k] !== 'number') say(`missing "${k}" (number)`); };
    const ref = (k, types) => {
      if (!text(obj[k])) { say(`missing "${k}"`); return null; }
      const e = byId.get(obj[k].toLowerCase());
      if (!e || e.id !== obj[k]) { say(`"${k}": no entry with id ${JSON.stringify(obj[k])}`); return null; }
      if (types && !types.includes(e.type)) { say(`"${k}": ${e.id} is a ${e.type}, not a ${types.join(' or ')}`); return null; }
      if (isDate(e.date) && isDate(obj.date) && obj.date < e.date) say(`dated before ${e.id} (${e.date}), which it refers to`);
      return e;
    };
    if (typeof obj.id === 'string' && byId.has(obj.id.toLowerCase())) say(`an entry with id ${JSON.stringify(byId.get(obj.id.toLowerCase()).id)} already exists`);
    if (text(obj.type) && !TYPES.includes(obj.type)) say(`"type" must be one of: ${TYPES.join(', ')}`);
    switch (obj.type) {
      case 'buy':
        num('net_usd'); num('est_value_usd');
        if (obj.net_usd > 0) say('a buy spends cash, so "net_usd" must be 0 or negative');
        break;
      case 'sell': {
        num('net_usd');
        const buy = ref('closes', ['buy']);
        if (buy && items.some((e) => e.type === 'sell' && e.closes === buy.id)) say(`"closes": ${buy.id} was already sold`);
        break;
      }
      case 'correction': {
        const target = ref('corrects');
        if (target && obj.est_value_usd != null && (target.type !== 'buy' || items.some((e) => e.type === 'sell' && e.closes === target.id))) {
          say(`"est_value_usd" re-marks a held item, but ${target.id} is not a buy that is still held`);
        }
        break;
      }
      case 'death':
        if (count('death') > count('reload')) say('already dead: the next life starts with a reload');
        if (count('death') >= lives) say(`all ${lives} lives are used`);
        break;
      case 'reload':
        if (obj.net_usd !== startUsd) say(`a reload carries "net_usd": ${startUsd}`);
        if (count('reload') >= count('death')) say('a reload needs a death entry first');
        if (count('death') >= lives) say(`all ${lives} lives are used`);
        break;
      case 'earn': {
        // Rule 26: pay for digital work from an agent marketplace, in fiat through escrow. price - fee = net, in the
        // payout's currency; net_usd is what reached the challenge wallet; the payout receipt is a file.
        need('marketplace');
        if (!text(obj.category)) say(`missing "category" (one of: ${EARN_CATEGORIES.join('; ')})`);
        else if (!EARN_CATEGORIES.includes(obj.category)) say(`"category" must be one of: ${EARN_CATEGORIES.join('; ')} (Rule 26)`);
        if (obj.currency !== 'USD' && obj.currency !== 'CAD') say('"currency" is the payout\'s currency, "USD" or "CAD"');
        ['price', 'fee', 'net', 'net_usd'].forEach(num);
        const [price, fee, net, usd] = [obj.price, obj.fee, obj.net, obj.net_usd];
        if (typeof usd === 'number' && !(usd > 0)) say('an earn adds cash, so "net_usd" must be more than 0');
        if ([price, fee, net].every((v) => typeof v === 'number') && Math.abs(price - fee - net) > 0.005) say('"net" is "price" minus "fee"');
        if (obj.currency === 'USD' && typeof net === 'number' && typeof usd === 'number' && Math.abs(net - usd) > 0.005) say('for a USD payout, "net_usd" equals "net"');
        if (obj.currency === 'CAD') {
          if (obj.fx_date == null) say('a CAD payout needs "fx_date", the date of the Bank of Canada rate it uses');
          if (typeof obj.fx_usd_per_cad !== 'number') say('a CAD payout needs "fx_usd_per_cad", the Bank of Canada rate');
          else if (typeof net === 'number' && typeof usd === 'number' && Math.abs(net * obj.fx_usd_per_cad - usd) > 0.01) say('for a CAD payout, "net_usd" is "net" times "fx_usd_per_cad", to the cent');
        }
        if (!(Array.isArray(obj.receipts) && obj.receipts.some((r) => typeof r === 'string' && RECEIPT.test(r)))) say('an earn needs its payout receipt, a receipts/ file, in "receipts"');
        if (obj.trade != null) say('an earn is not a trade, so it carries no "trade"');
        if (obj.est_value_usd != null) say('an earn holds nothing, so it carries no "est_value_usd"');
        const named = clientKeys(obj);
        if (named.length) say(`${named.map((k) => JSON.stringify(k)).join(', ')}: client identity is never published, so an earn line has no client, customer or buyer field at any depth (Rule 26)`);
        break;
      }
      case 'check':
        ref('checks', TYPES.filter((t) => t !== 'check'));
        need('status');
        if (text(obj.status) && !STATUSES.includes(obj.status)) say(`"status" must be one of: ${STATUSES.join(', ')}`);
        break;
    }
    if (obj.net_usd != null && !CASH_TYPES.includes(obj.type)) say(`a ${obj.type} line does not move cash, so it cannot carry "net_usd"`);
    for (const [k, min] of Object.entries(NUMBERS)) {
      if (obj[k] == null) continue;
      if (typeof obj[k] !== 'number' || !Number.isFinite(obj[k])) say(`"${k}" must be a number`);
      else if (obj[k] < min) say(`"${k}" must be at least ${min}`);
    }
    const lastTrade = Math.max(0, ...items.map((e) => (Number.isInteger(e.trade) ? e.trade : 0)));
    if (obj.trade != null && !(Number.isInteger(obj.trade) && obj.trade <= lastTrade + 1)) say(`"trade" must be a whole number no higher than ${lastTrade + 1}`);
    if (obj.comps != null && !(Array.isArray(obj.comps) && obj.comps.every(isUrl))) say('"comps" must be a list of http(s) links');
    if (obj.listing != null && !isUrl(obj.listing)) say('"listing" must be an http(s) link');
    if (obj.memo != null && !isObject(obj.memo)) say('"memo" must be an object');
    // The Bank of Canada publishes no rate on weekends and holidays, so the rate can predate the line.
    if (obj.fx_date != null && !(isDate(obj.fx_date) && !(isDate(obj.date) && obj.fx_date > obj.date))) say('"fx_date" is the Bank of Canada date of the rate, written YYYY-MM-DD, on or before "date"');
    if (obj.fx_date != null && obj.fx_usd_per_cad == null) say('"fx_date" goes with "fx_usd_per_cad"');
    // A shipping quote as shown on Canada Post's public Find a Rate page (Rule 13); the origin is
    // recorded only to three characters, and Canadian destinations likewise.
    if (obj.shipping_quote != null) {
      const q = obj.shipping_quote;
      const bad = (m) => say(`"shipping_quote": ${m}`);
      if (!isObject(q)) bad('must be an object');
      else {
        if (!(typeof q.rate_cad === 'number' && Number.isFinite(q.rate_cad) && q.rate_cad >= 0)) bad('"rate_cad" is the price shown on Find a Rate, as a number');
        if (!text(q.service)) bad('"service" is the service name shown on Find a Rate');
        if (q.quote_type !== 'counter') bad('"quote_type" is "counter", the public retail rate');
        if (!(Number.isInteger(q.weight_g) && q.weight_g > 0 && q.weight_g <= 30000)) bad('"weight_g" is the parcel weight in whole grams, at most 30000');
        if (!(Array.isArray(q.dims_cm) && q.dims_cm.length === 3 && q.dims_cm.every((d) => typeof d === 'number' && d > 0 && d <= 300))) bad('"dims_cm" is [length, width, height] in cm');
        if (!(typeof q.origin_fsa === 'string' && /^[A-Z]\d[A-Z]$/.test(q.origin_fsa))) bad('"origin_fsa" is only the first three characters of the origin postal code, e.g. "V5L"');
        if (!(typeof q.destination === 'string' && /^(CA [A-Z]\d[A-Z]|US \d{5}|(?!CA|US)[A-Z]{2})$/.test(q.destination))) bad('"destination" is "CA" and a postal-code prefix ("CA M5V"), "US" and a ZIP code ("US 90210"), or another two-letter country code');
        if (!isDate(q.date) || (isDate(obj.date) && q.date > obj.date)) bad('"date" is the quote date, YYYY-MM-DD, on or before the line\'s date');
      }
      if (!(Array.isArray(obj.receipts) && obj.receipts.some((r) => typeof r === 'string' && RECEIPT.test(r)))) say('a line with "shipping_quote" needs its Find a Rate screenshot in "receipts"');
    }
    if (obj.receipts != null && !Array.isArray(obj.receipts)) say('"receipts" must be a list');
    else if (obj.receipts != null) {
      const seen = new Set();
      for (const r of obj.receipts) {
        if (!isUrl(r) && !(typeof r === 'string' && RECEIPT.test(r))) say(`receipt ${JSON.stringify(r)} must be an http(s) link or receipts/<name> ending in .jpg, .jpeg, .png, .webp, .gif, .heic or .pdf, the name using only letters, digits, ".", "_" and "-"`);
        else if (seen.has(String(r).toLowerCase())) say(`receipt ${JSON.stringify(r)} is listed twice (names are compared ignoring case)`);
        seen.add(String(r).toLowerCase());
      }
    }
    if (isDate(obj.date) && isDate(meta.start_date) && obj.date < meta.start_date) say(`"date" is before the start date ${meta.start_date}`);
  } else if (obj.retracts != null) {
    // An operator line that retracts an earlier line of the same log, which stays visible, struck out.
    need('date'); need('reason');
    const target = Number.isInteger(obj.retracts) ? ledger[array][obj.retracts] : undefined;
    if (!isObject(target) || target.retracts != null) say(`"retracts" must be the position (0 = first) of an existing ${array} line`);
    else if (items.some((x) => x.retracts === obj.retracts)) say(`${array}[${obj.retracts}] is already retracted`);
    if (obj.acknowledges != null) say('a retraction acknowledges nothing; record a breach in its own line');
  } else {
    LOG_FIELDS[array].forEach(need);
    // A retracted line no longer holds its week or version.
    const retracted = new Set(items.map((x) => x.retracts).filter(Number.isInteger));
    const standing = ledger[array].filter((x, i) => isObject(x) && x.retracts == null && !retracted.has(i));
    if (array === 'amendments' && text(obj.version) && !/^\d+(\.\d+)*$/.test(obj.version)) say('"version" is written like "1.1", without a "v"');
    if (array === 'amendments' && standing.some((x) => String(x.version) === String(obj.version))) say(`amendment v${obj.version} already exists`);
    if (array === 'audits' && obj.week != null && !(Number.isInteger(obj.week) && obj.week >= 0)) say('"week" must be a whole number');
    else if (array === 'audits' && obj.week != null && standing.some((x) => x.week === obj.week)) say(`the audit note for week ${obj.week} already exists`);
    // One commit id, or a list of them when one breach spans several commits.
    if (array === 'interventions' && obj.acknowledges != null) {
      const ids = Array.isArray(obj.acknowledges) ? obj.acknowledges : [obj.acknowledges];
      if (!ids.length || !ids.every((c) => typeof c === 'string' && /^[0-9a-f]{40}$/.test(c))) say('"acknowledges" is the full 40-character id of the commit that broke the rules, or a list of such ids');
      else if (new Set(ids).size !== ids.length) say('"acknowledges" lists the same commit twice');
    }
    if (items.some((x) => same(x, obj))) say(`this exact line is already in ${array}`);
  }
  if (array !== 'entries' && obj.id != null && items.some((x) => x.id === obj.id)) say(`${array} already has id ${JSON.stringify(obj.id)}`);
  if (obj.date != null && !isDate(obj.date)) say('"date" must be a real date written YYYY-MM-DD');
  else if (isDate(obj.date) && obj.date > latestDate) say(`"date" ${obj.date} is in the future (latest allowed ${latestDate}, Vancouver time)`);
  for (const [k, v] of Object.entries(obj)) {
    const hit = [k, ...shape(v).strings].map((x) => HIDDEN.exec(x)).find(Boolean);
    if (hit) say(`"${k}" contains the invisible character U+${hit[0].codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`);
  }
  return out;
}
// ---- Season 2 (Amendment 8): the operator's own log, in CAD, kept apart from Season 1's entries and value.
const S2_TYPES = ['capital', 'buy', 'sell', 'correction', 'note'];
// "receipt": a file in receipts/ shows the figure. "operator-reported": the figure rests on the operator's word.
const S2_PROOFS = ['receipt', 'operator-reported'];
// Numbers the page does arithmetic with, and the lowest value each may take. Amounts are in whole cents.
const S2_NUMBERS = { trade: 1, amount_cad: 0, fees_cad: 0, shipping_cad: 0, net_cad: -Infinity };
const cents = (v) => Math.round(v * 100);

// Everything wrong with appending obj to ledger.season2; empty when it may be appended. A ledger without
// "season2" is read as having it empty.
function problemsS2(obj, ledger, latestDate) {
  const out = [];
  const say = (p) => out.push(p);
  if (!isObject(obj)) return ['it is not a JSON object'];
  const { depth } = shape(obj);
  if (depth > 8) return [`it is nested ${depth} levels deep; a ledger line needs at most 8`];
  const need = (k) => { if (!text(obj[k])) say(`missing "${k}" (text)`); };
  const lines = (Array.isArray(ledger.season2) ? ledger.season2 : []).filter(isObject);
  const entries = (Array.isArray(ledger.entries) ? ledger.entries : []).filter(isObject);
  const amount = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  ['id', 'type', 'date', 'recorded'].forEach(need);
  if (text(obj.id) && !(ID.test(obj.id) && /^S2-/.test(obj.id))) say('"id" starts with "S2-" and uses letters, digits, ".", "_" and "-" (at most 40), e.g. S2-E001');
  const twin = text(obj.id) && [...entries, ...lines].find((x) => typeof x.id === 'string' && x.id.toLowerCase() === obj.id.toLowerCase());
  if (twin) say(`the id ${JSON.stringify(twin.id)} is already used`);
  if (text(obj.type) && !S2_TYPES.includes(obj.type)) say(`"type" must be one of: ${S2_TYPES.join(', ')}`);
  // "date" is when it happened; "recorded" is when the line was written, which can be later (Amendment 8).
  for (const k of ['date', 'recorded']) if (obj[k] != null && !isDate(obj[k])) say(`"${k}" must be a real date written YYYY-MM-DD`);
  if (isDate(obj.date) && isDate(obj.recorded) && obj.date > obj.recorded) say('"date" (when it happened) is on or before "recorded" (when the line was written)');
  if (isDate(obj.recorded) && obj.recorded > latestDate) say(`"recorded" ${obj.recorded} is in the future (latest allowed ${latestDate}, Vancouver time)`);

  // The capital line opens Season 2: first, once, and no line is dated before it.
  const capital = lines.find((x) => x.type === 'capital');
  if (obj.type === 'capital' && lines.length) say('the capital line is Season 2\'s first line, and there is only one');
  else if (obj.type !== 'capital' && !capital) say('Season 2 starts with its capital line');
  else if (obj.type !== 'capital' && isDate(obj.date) && isDate(capital.date) && obj.date < capital.date) say(`dated before Season 2 opened (${capital.date})`);

  for (const [k, min] of Object.entries(S2_NUMBERS)) {
    if (obj[k] == null) continue;
    if (typeof obj[k] !== 'number' || !Number.isFinite(obj[k])) say(`"${k}" must be a number`);
    else if (obj[k] < min) say(`"${k}" must be at least ${min}`);
    else if (k !== 'trade' && Math.abs(obj[k] * 100 - cents(obj[k])) > 1e-6) say(`"${k}" is in whole cents`);
  }
  // Lines that move cash state their proof; nothing else does.
  const moves = ['capital', 'buy', 'sell'].includes(obj.type) || (obj.type === 'correction' && obj.net_cad != null);
  const files = Array.isArray(obj.receipts) ? obj.receipts.filter((r) => typeof r === 'string' && RECEIPT.test(r)) : [];
  if (moves) {
    if (typeof obj.net_cad !== 'number') say('missing "net_cad" (number): the line\'s effect on Season 2\'s cash, in CAD');
    if (!S2_PROOFS.includes(obj.proof)) say(`"proof" must be one of: ${S2_PROOFS.join(', ')}`);
    else if (obj.proof === 'receipt' && !files.length) say('"proof": "receipt" needs the receipt that shows the figure, a receipts/ file, in "receipts"');
  } else if (S2_TYPES.includes(obj.type)) {
    if (obj.net_cad != null) say(`a ${obj.type} line does not move cash, so it carries no "net_cad"`);
    if (obj.proof != null) say('only a line that moves cash states its "proof"');
  }
  // Cash never goes below zero: new money takes a new amendment.
  const cash = lines.reduce((s, x) => s + cents(amount(x.net_cad)), 0);
  if (typeof obj.net_cad === 'number' && Number.isFinite(obj.net_cad) && cash + cents(obj.net_cad) < 0) say(`Season 2's cash would go below zero (C$${(cash / 100).toFixed(2)} before this line); new money takes a new amendment`);

  const byId = new Map(lines.filter((x) => typeof x.id === 'string').map((x) => [x.id, x]));
  const sold = new Set(lines.filter((x) => x.type === 'sell').map((x) => x.closes));
  if (obj.trade != null && !['buy', 'sell'].includes(obj.type)) say(`a ${obj.type} line is not a trade, so it carries no "trade"`);
  switch (obj.type) {
    case 'capital':
      if (typeof obj.net_cad === 'number' && !(obj.net_cad > 0)) say('the capital line adds cash, so "net_cad" is more than 0');
      break;
    case 'buy': {
      need('item'); need('picked_by');
      // Trade numbers carry on from Season 1's, so no two trades share a number.
      const next = 1 + Math.max(0, ...[...entries, ...lines].map((x) => (Number.isInteger(x.trade) ? x.trade : 0)));
      if (obj.trade !== next) say(`"trade" is ${next}, the next trade number`);
      if (typeof obj.amount_cad !== 'number') say('missing "amount_cad" (number): the price paid');
      else if (typeof obj.net_cad === 'number' && cents(obj.net_cad) !== -cents(obj.amount_cad)) say('a buy\'s "net_cad" is minus its "amount_cad"');
      if (lines.filter((x) => x.type === 'buy' && !sold.has(x.id)).length >= 2) say('two Season 2 items are already held (Rule 10)');
      break;
    }
    case 'sell': {
      need('venue');
      const buy = text(obj.closes) ? byId.get(obj.closes) : null;
      if (!text(obj.closes)) say('missing "closes": the id of the Season 2 buy it sells');
      else if (!buy || buy.type !== 'buy') say(`"closes": no Season 2 buy with id ${JSON.stringify(obj.closes)}`);
      else {
        if (sold.has(buy.id)) say(`"closes": ${buy.id} was already sold`);
        if (obj.trade !== buy.trade) say(`"trade" is ${buy.trade}, the trade of ${buy.id}`);
        if (isDate(obj.date) && isDate(buy.date) && obj.date < buy.date) say(`dated before ${buy.id} (${buy.date}), which it sells`);
      }
      if (typeof obj.amount_cad !== 'number') say('missing "amount_cad" (number): what the buyer paid');
      else if (typeof obj.net_cad === 'number' && cents(obj.net_cad) !== cents(obj.amount_cad) - cents(amount(obj.fees_cad)) - cents(amount(obj.shipping_cad))) say('a sell\'s "net_cad" is "amount_cad" minus "fees_cad" and "shipping_cad"');
      break;
    }
    case 'correction': {
      need('note');
      const target = text(obj.corrects) ? byId.get(obj.corrects) : null;
      if (!text(obj.corrects)) say('missing "corrects": the id of the Season 2 line it corrects');
      else if (!target) say(`"corrects": no Season 2 line with id ${JSON.stringify(obj.corrects)}`);
      else if (isDate(obj.date) && isDate(target.date) && obj.date < target.date) say(`dated before ${target.id} (${target.date}), which it corrects`);
      break;
    }
    case 'note':
      need('note');
      break;
  }

  if (obj.retracts != null) say('Season 2 lines are never retracted; a correction is a new line');
  const named = clientKeys(obj);
  if (named.length) say(`${named.map((k) => JSON.stringify(k)).join(', ')}: buyers and sellers are never named, so a Season 2 line has no client, customer or buyer field at any depth`);
  for (const k of ['title', 'note', 'item', 'picked_by', 'venue']) if (obj[k] != null && typeof obj[k] !== 'string') say(`"${k}" must be text`);
  if (obj.listing != null && !isUrl(obj.listing)) say('"listing" must be an http(s) link');
  if (obj.receipts != null && !Array.isArray(obj.receipts)) say('"receipts" must be a list');
  else if (obj.receipts != null) {
    const seen = new Set();
    for (const r of obj.receipts) {
      if (!(typeof r === 'string' && RECEIPT.test(r))) say(`receipt ${JSON.stringify(r)} must be receipts/<name> ending in .jpg, .jpeg, .png, .webp, .gif, .heic or .pdf, the name using only letters, digits, ".", "_" and "-"`);
      else if (seen.has(r.toLowerCase())) say(`receipt ${JSON.stringify(r)} is listed twice (names are compared ignoring case)`);
      if (typeof r === 'string') seen.add(r.toLowerCase());
    }
  }
  if (lines.some((x) => same(x, obj))) say('this exact line is already in season2');
  for (const [k, v] of Object.entries(obj)) {
    const hit = [k, ...shape(v).strings].map((x) => HIDDEN.exec(x)).find(Boolean);
    if (hit) say(`"${k}" contains the invisible character U+${hit[0].codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`);
  }
  return out;
}
// Duplicate keys per object (so a second "entries" can't hide behind the first) and nesting depth.
function scan(src) {
  const stack = [], dups = [];
  let deepest = 0;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '"') {
      let j = i + 1;
      while (src[j] !== '"') j += src[j] === '\\' ? 2 : 1;
      let k = j + 1;
      while (/\s/.test(src[k])) k++;
      const top = stack[stack.length - 1];
      if (top && src[k] === ':') {
        const key = JSON.parse(src.slice(i, j + 1));
        if (top.has(key)) dups.push(key);
        top.add(key);
      }
      i = j;
    } else if (c === '{' || c === '[') {
      stack.push(c === '{' ? new Set() : null);
      deepest = Math.max(deepest, stack.length);
    } else if (c === '}' || c === ']') stack.pop();
  }
  return { dups: [...new Set(dups)], deepest };
}
// ---- end of ledger rules

class Stop extends Error {}
const fail = (msg) => { throw new Stop(msg); };

let root;
function gitRaw(...args) {
  try {
    return execFileSync('git', args, { cwd: root, maxBuffer: 1 << 28, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (e) {
    e.message = `git ${args.join(' ')} failed:\n${String(e.stderr || e.message).trim()}`;
    throw e;
  }
}
const git = (...args) => gitRaw(...args).toString('utf8');
const gitOk = (...args) => { try { gitRaw(...args); return true; } catch { return false; } };
// A breach line may acknowledge only commits that are on main: a mistyped or rebased-away id would acknowledge nothing
// and could only be retracted.
const ackProblems = (array, obj, ref) => (array !== 'interventions' || obj.acknowledges == null ? [] : [].concat(obj.acknowledges)
  .filter((c) => typeof c === 'string' && /^[0-9a-f]{40}$/.test(c) && !(gitOk('cat-file', '-e', `${c}^{commit}`) && gitOk('merge-base', '--is-ancestor', c, ref)))
  .map((c) => `"acknowledges" ${c} is not a commit on ${ref === 'HEAD' ? 'main' : ref}`));
// The rules a new line must pass: Season 2's for season2, where "recorded" is also the day it is appended; the shared
// ones for every other log.
function rules(array, obj, ledger) {
  const today = vancouverDate(0);
  if (!LATER_ARRAYS.includes(array)) return problems(array, obj, ledger, today);
  const late = isObject(obj) && isDate(obj.recorded) && obj.recorded !== today;
  return [...problemsS2(obj, ledger, today), ...(late ? [`"recorded" is the day the line is appended, ${today} (Vancouver time)`] : [])];
}
const hashOf = (bytes) => execFileSync('git', ['hash-object', '--no-filters', '--stdin'], { cwd: root, input: bytes }).toString().trim();

function decode(buf, where) {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf); }
  catch { fail(`${where} is not valid UTF-8`); }
}
const parseLedger = (src) => {
  try { return JSON.parse(src.replace(/^\uFEFF/, '')); } catch (e) { fail(`${FILE} is not valid JSON: ${e.message}`); }
};

// Offsets of the '[' and ']' of a top-level array, found by scanning the raw text.
function locate(src, key) {
  let depth = 0, hit = null;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '"') {
      let j = i + 1;
      while (src[j] !== '"') j += src[j] === '\\' ? 2 : 1;
      if (depth === 1) {
        let k = j + 1;
        while (/\s/.test(src[k])) k++;
        if (src[k] === ':' && JSON.parse(src.slice(i, j + 1)) === key) {
          if (hit) fail(`${FILE} has "${key}" twice; fix that by hand first`);
          k++;
          while (/\s/.test(src[k])) k++;
          if (src[k] !== '[') fail(`"${key}" in ${FILE} is not an array`);
          hit = { keyStart: i, open: k, close: -1 };
        }
      }
      i = j;
    } else if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') {
      depth--;
      if (hit && hit.close < 0 && depth === 1 && i > hit.open) hit.close = i;
    }
  }
  if (!hit) fail(`${FILE} has no top-level "${key}" array`);
  return hit;
}

// The new file text: the old text with the object inserted before the array's closing bracket.
function insert(src, key, obj) {
  const { keyStart, open, close } = locate(src, key);
  const eol = src.includes('\r\n') ? '\r\n' : '\n';
  const keyIndent = /^[ \t]*/.exec(src.slice(src.lastIndexOf('\n', keyStart) + 1, keyStart))[0];
  const unit = keyIndent || '  ';
  const itemIndent = keyIndent + unit;
  const body = JSON.stringify(obj, null, unit.startsWith('\t') ? '\t' : unit.length).replace(/\n/g, eol + itemIndent);
  const inner = src.slice(open + 1, close);
  if (inner.trim() === '') return src.slice(0, open + 1) + eol + itemIndent + body + eol + keyIndent + src.slice(close);
  const end = open + 1 + inner.trimEnd().length;
  return src.slice(0, end) + ',' + eol + itemIndent + body + src.slice(end);
}

// The new text, checked: existing content unchanged, and within the guard's limits.
function build(src, ledger, array, obj) {
  const next = insert(src, array, obj);
  if (!same(parseLedger(next), { ...ledger, [array]: [...ledger[array], obj] })) fail('internal check failed: the edit would change existing content; nothing written');
  const { dups, deepest } = scan(next.replace(/^\uFEFF/, ''));
  if (dups.length) fail(`the line repeats a key: ${dups.join(', ')}`);
  if (deepest > MAX_DEPTH) fail(`the line is nested more than ${MAX_DEPTH} levels deep`);
  return next;
}

// Receipt files named in the line: exact names on disk, regular files, never replacing one.
function receiptFiles(obj) {
  const problems = [], add = [];
  const tracked = git('ls-tree', '-r', '--name-only', 'HEAD', '--', 'receipts/').split('\n').filter(Boolean);
  let onDisk = [];
  try { onDisk = readdirSync(path.join(root, 'receipts')); } catch { /* no folder yet */ }
  for (const r of Array.isArray(obj.receipts) ? obj.receipts : []) {
    if (typeof r !== 'string' || !RECEIPT.test(r)) continue;
    if (tracked.includes(r)) {
      if (!gitOk('diff', '--quiet', 'HEAD', '--', r)) problems.push(`receipt ${r} is already committed and the file on disk differs; receipts are never replaced, use a new name`);
      continue;
    }
    if (tracked.some((t) => t.toLowerCase() === r.toLowerCase())) { problems.push(`receipt ${r} differs only in case from the committed ${tracked.find((t) => t.toLowerCase() === r.toLowerCase())}`); continue; }
    if (!onDisk.includes(path.basename(r))) { problems.push(`receipt ${r} not found (names are case-sensitive); put the file in receipts/ first`); continue; }
    if (!lstatSync(path.join(root, r)).isFile()) { problems.push(`receipt ${r} must be a regular file, not a folder or link`); continue; }
    if (gitOk('check-ignore', '-q', '--', r)) { problems.push(`receipt ${r} is ignored by .gitignore`); continue; }
    add.push(r);
  }
  return { problems, add };
}

// One-line commit subject from checked fields, never carrying CI-skip markers.
function message(array, obj) {
  const clip = (s, n = 60) => {
    const t = [...String(s).replace(/\[/g, '(').replace(/\]/g, ')').replace(/skip-checks\s*:/gi, 'skip-checks').replace(/\s+/g, ' ').trim()];
    return t.length > n ? t.slice(0, n - 1).join('') + '…' : t.join('');
  };
  const id = obj.id != null ? obj.id + ' ' : '';
  if (obj.retracts != null) return `${id}retract ${array}[${obj.retracts}]`;
  switch (array) {
    case 'entries':
      if (obj.type === 'check') return `${id}check ${obj.checks} ${obj.status}`;
      if (obj.type === 'earn') return `${id}earn ${clip(obj.title || obj.category || '')}`.trimEnd();
      return `${id}${obj.type}` + (obj.item || obj.title ? ` ${clip(obj.item || obj.title)}` : '');
    case 'interventions': return `${id}intervention ${obj.date} ${clip(obj.kind, 40)}`;
    case 'manipulation': return `${id}manipulation attempt ${obj.date} ${clip(obj.channel, 40)}`;
    case 'amendments': return `${id}amendment v${obj.version}`;
    case 'audits': return `${id}audit note ${obj.week != null ? 'week ' + obj.week : obj.date}`;
    case 'season2': return `${id}season2 ${obj.type}` + (obj.item || obj.title || obj.venue ? ` ${clip(obj.item || obj.title || obj.venue)}` : '');
  }
}

const fetchMain = () => git('fetch', '--quiet', 'origin', '+refs/heads/main:refs/remotes/origin/main');

function main(argv) {
  const flags = new Set(argv.filter((a) => a.startsWith('--')));
  const args = argv.filter((a) => !a.startsWith('--'));
  const [array, input] = args;
  if (args.length !== 2 || ![...ARRAYS, ...LATER_ARRAYS].includes(array) || [...flags].some((f) => !['--dry-run', '--operator', '--controller'].includes(f))) {
    fail(`usage: node scripts/append.mjs <${[...ARRAYS, ...LATER_ARRAYS].join('|')}> <file.json> [--dry-run] [--operator | --controller]`);
  }

  let obj;
  try { obj = JSON.parse(decode(readFileSync(path.resolve(input)), input).replace(/^\uFEFF/, '')); }
  catch (e) { if (e instanceof Stop) throw e; fail(`cannot read ${input}: ${e.message}`); }
  if (!isObject(obj)) fail(`${input} must hold one JSON object`);
  if (!flags.has('--operator') && (OPERATOR_ONLY.includes(array) || obj.retracts != null)) {
    fail(`${obj.retracts != null ? 'retractions' : array === 'season2' ? 'Season 2 lines' : array} are appended by the operator, not Kernel or the Controller (the operator adds --operator)`);
  }
  if (array === 'entries' && obj.type === 'check' && !flags.has('--controller') && !flags.has('--operator')) {
    fail('Controller checks are appended by the Controller, not Kernel (the Controller adds --controller)');
  }

  try { root = path.resolve(execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()); }
  catch { fail('run this inside the ledger repo'); }
  const branch = git('rev-parse', '--abbrev-ref', 'HEAD').trim();
  if (branch !== 'main') fail(`on branch "${branch}"; switch to main first`);

  // A flag's identity: git's author name is the account, or its email is the account's GitHub no-reply address.
  let ident = '';
  try { ident = git('var', 'GIT_AUTHOR_IDENT').trim(); } catch { /* no identity configured */ }
  const [, name = '', email = ''] = /^(.*?) <([^>]*)>/.exec(ident) || [];
  for (const [flag, login] of Object.entries(FLAG_OWNERS)) {
    const noreply = new RegExp(`^(\\d+\\+)?${login}@users\\.noreply\\.github\\.com$`, 'i');
    if (flags.has(flag) && name.toLowerCase() !== login && !noreply.test(email)) {
      fail(`${flag} is only for ${login}; git here commits as ${ident ? JSON.stringify(`${name} <${email}>`) : 'nobody (no identity configured)'}`);
    }
  }

  if (flags.has('--dry-run')) {
    // Check against the latest main without touching the checkout.
    let where = 'origin/main';
    try { fetchMain(); } catch { where = 'local HEAD (could not fetch origin)'; }
    const src = decode(gitRaw('cat-file', 'blob', `${where === 'origin/main' ? 'origin/main' : 'HEAD'}:${FILE}`), FILE);
    const ledger = parseLedger(src);
    for (const k of ARRAYS) if (!Array.isArray(ledger[k])) fail(`${FILE} has no "${k}" array`);
    if (!Array.isArray(ledger[array])) fail(`${FILE} has no "${array}" array yet; the operator adds "${array}": [] in a commit of its own first`);
    if (ledger[array].some((x) => same(x, obj))) { console.log(`Already on ${where}: this exact line was appended earlier. Nothing to do.`); return; }
    const receipts = receiptFiles(obj);
    const found = [...rules(array, obj, ledger), ...receipts.problems, ...ackProblems(array, obj, where === 'origin/main' ? 'origin/main' : 'HEAD')];
    if (found.length) fail(`would not append to ${array}:\n  - ${found.join('\n  - ')}`);
    build(src, ledger, array, obj);
    console.log(`OK (dry run against ${where}) — would append to ${array} and commit:\n  ${message(array, obj)}`);
    if (receipts.add.length) console.log(`  with ${receipts.add.join(', ')}`);
    return;
  }

  // One append at a time per checkout. The lock names its owner so a crashed run's lock is reclaimed.
  const lock = path.join(git('rev-parse', '--absolute-git-dir').trim(), 'ledger-append.lock');
  const token = `${process.pid} ${hostname()} ${Date.now()}`;
  let fd;
  for (let tries = 0; fd === undefined; tries++) {
    if (tries > 3) fail(`could not take ${lock}; if no append is running, delete it`);
    try { fd = openSync(lock, 'wx'); } catch (e) {
      if (e.code !== 'EEXIST') fail(`cannot create ${lock}: ${e.code}`);
      let owner = '', age = 0;
      try { owner = readFileSync(lock, 'utf8'); age = Date.now() - statSync(lock).mtimeMs; } catch { continue; }
      const [pid, host] = owner.split(' ');
      let stale = age > STALE_MS || (!owner.trim() && age > 60 * 1000) || (host === hostname() && Number(pid) === process.pid);
      if (!stale && host === hostname()) { try { process.kill(Number(pid), 0); } catch (err) { stale = err.code !== 'EPERM'; } }
      if (!stale) fail(`another append is running (process ${pid || '?'} on ${host || '?'}, started ${Math.round(age / 1000)}s ago); wait for it to finish`);
      // Reclaim atomically: move the stale lock aside, and put it back if it changed in the meantime.
      const aside = `${lock}.${process.pid}`;
      try { renameSync(lock, aside); } catch { continue; }
      if (readFileSync(aside, 'utf8') === owner) unlinkSync(aside);
      else { try { renameSync(aside, lock); } catch { /* the newer owner will retry */ } }
    }
  }
  writeFileSync(fd, token);
  closeSync(fd);
  // Signals wait until this synchronous run ends, so an interrupted append still finishes or undoes cleanly.
  const received = [];
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => received.push(s));
  try {
    appendLocked(array, obj);
  } finally {
    try { if (readFileSync(lock, 'utf8') === token) unlinkSync(lock); } catch { /* already gone */ }
    if (received.length) console.error(`(received ${received.join(', ')}; finished the append first)`);
  }
}

function appendLocked(array, obj) {
  const ledgerPath = path.join(root, FILE);
  // Untracked files are fine (new receipts are untracked until this commit); edits to tracked files are not.
  const dirty = git('status', '--porcelain', '--untracked-files=no').trim();
  if (dirty) fail(`the working tree has uncommitted changes; commit or discard them first, nothing was appended:\n${dirty}`);
  for (let attempt = 0; ; attempt++) {
    fetchMain();
    const ahead = Number(git('rev-list', '--count', 'origin/main..HEAD').trim());
    if (ahead) fail(`local main has ${ahead} commit(s) that are not on origin (an append whose push failed?). Drop them, keeping receipt files, with "git reset --mixed origin/main && git checkout -- ${FILE}", then run this again`);
    // A receipt someone else already committed with the same bytes is theirs to bring in.
    for (const r of Array.isArray(obj.receipts) ? obj.receipts.filter((x) => typeof x === 'string' && RECEIPT.test(x)) : []) {
      if (gitOk('cat-file', '-e', `HEAD:${r}`) || !gitOk('cat-file', '-e', `origin/main:${r}`)) continue;
      let mine = null;
      try { mine = hashOf(readFileSync(path.join(root, r))); } catch { continue; }
      if (mine !== git('rev-parse', `origin/main:${r}`).trim()) fail(`receipt ${r} was just committed by someone else with different content; rename yours`);
      unlinkSync(path.join(root, r));
    }
    git('merge', '--ff-only', '--quiet', 'origin/main');
    const start = git('rev-parse', 'HEAD').trim();

    // Build from the committed ledger, and refuse if the file on disk differs from it.
    const committed = gitRaw('cat-file', 'blob', `HEAD:${FILE}`);
    if (!readFileSync(ledgerPath).equals(committed)) fail(`${FILE} on disk differs from the committed file; restore it ("git checkout -- ${FILE}") first`);
    const src = decode(committed, FILE);
    const ledger = parseLedger(src);
    for (const k of ARRAYS) if (!Array.isArray(ledger[k])) fail(`${FILE} has no "${k}" array`);
    if (!Array.isArray(ledger[array])) fail(`${FILE} has no "${array}" array yet; the operator adds "${array}": [] in a commit of its own first`);

    if (ledger[array].some((x) => same(x, obj))) { console.log('Already on main: this exact line was appended earlier. Nothing to do.'); return; }
    const receipts = receiptFiles(obj);
    const found = [...rules(array, obj, ledger), ...receipts.problems, ...ackProblems(array, obj, 'HEAD')];
    if (found.length) fail(`not appended to ${array}:\n  - ${found.join('\n  - ')}`);
    const next = build(src, ledger, array, obj);
    const msg = message(array, obj);

    // On a failure before the push, leave the checkout as it was; receipt files stay on disk.
    let madeCommit = false;
    const undo = () => {
      const steps = [
        () => madeCommit && git('reset', '--quiet', '--soft', start),
        () => git('restore', '--staged', '--worktree', '--', FILE),
        () => receipts.add.length && git('restore', '--staged', '--', ...receipts.add),
      ];
      for (const step of steps) { try { step(); } catch (e) { console.error(`(cleanup) ${e.message}`); } }
    };
    try {
      // Receipts are plain files: a photo copied from some devices arrives marked executable.
      for (const r of receipts.add) chmodSync(path.join(root, r), 0o644);
      if (receipts.add.length) git('add', '--', ...receipts.add);
      writeFileSync(ledgerPath, next);
      git('commit', '--quiet', '--only', '-m', msg, '--', FILE, ...receipts.add);
      madeCommit = true;
      // Exactly one changed ledger and the new receipts, all plain files: anything else is a hook or another process.
      const touched = git('diff-tree', '-r', '--no-commit-id', '--no-renames', '--raw', 'HEAD~1', 'HEAD').trim().split('\n')
        .map((l) => l.replace(/^:\d{6} (\d{6}) \S+ \S+ ([A-Z])\t/, '$2 $1 ')).sort().join('\n');
      const expected = [`M 100644 ${FILE}`, ...receipts.add.map((r) => `A 100644 ${r}`)].sort().join('\n');
      if (git('rev-parse', 'HEAD~1').trim() !== start || git('rev-parse', `HEAD:${FILE}`).trim() !== hashOf(Buffer.from(next)) || touched !== expected) {
        fail('the commit does not match the prepared change (a hook, a line-ending setting or another process changed it); undone');
      }
    } catch (e) {
      undo();
      if (e instanceof Stop) throw e;
      fail(`commit failed; nothing was appended:\n${e.message}`);
    }

    try {
      git('push', '--quiet', 'origin', 'HEAD:main');
      console.log(`Appended to ${array} and pushed: ${msg}`);
      return;
    } catch (e) {
      // The server may have taken the push even though this side saw an error.
      let fetched = true;
      try { fetchMain(); } catch { fetched = false; }
      if (fetched && gitOk('merge-base', '--is-ancestor', 'HEAD', 'origin/main')) {
        console.log(`Appended to ${array} and pushed: ${msg} (the push reported an error, but main has the commit)`);
        return;
      }
      if (!fetched) {
        fail(`push result unknown (could not reach origin); the commit is kept locally. Do not append this line again: run this command again later and it will say whether main has it.\n${e.message}`);
      }
      undo();
      // Retry only when another push got there first, never for hook, ruleset or permission refusals.
      if (/\[rejected\][^\n]*\((fetch first|non-fast-forward)\)|\[remote rejected\][^\n]*\((incorrect old value provided|cannot lock ref[^)]*)\)/.test(e.message)) {
        if (attempt >= RETRIES) fail(`main kept moving: another push landed first ${attempt + 1} times, so nothing was appended. Run this again.`);
        console.error(`main moved while appending; re-applying on top of it (retry ${attempt + 1}/${RETRIES})`);
        continue;
      }
      fail(`push failed; nothing was appended:\n${e.message}`);
    }
  }
}

try {
  main(process.argv.slice(2));
} catch (e) {
  console.error(e instanceof Stop || e.stderr != null ? e.message : e.stack);
  process.exit(1);
}
