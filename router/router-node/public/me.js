/*
 * The page at /me: a person makes a key, signs their rules and reads their
 * agent inbox. Everything sent to the router is signed here, with chi.js.
 * Sender text is only ever set with textContent.
 */
(function () {
  'use strict';
  const ROUTER = document.querySelector('meta[name="chi-router"]').content;
  const SEED = 'chi.me.seed';
  const backedUpKey = (did) => `chi.me.backed-up.${did}`;
  const SENDER_TYPES = {
    any: 'anyone', CA: 'conversational agents', LM: 'language models', GN: 'generative models',
    AA: 'autonomous agents', RB: 'robots', DR: 'drones', VH: 'vehicles', US: 'people',
    CP: 'copilots', HS: 'swarms',
  };
  const INTENTS = {
    any: 'anything', inform: 'news (inform)', collect: 'questions (collect)',
    authorize: 'approvals (authorize)', escalate: 'escalations (escalate)', result: 'results (result)',
  };
  // Plain words for what a message is about, by the first part of its intent.
  const KINDS = { inform: 'news', collect: 'a question', authorize: 'asks approval', escalate: 'an escalation', result: 'a result' };
  const DAY = 86400;
  const TIMEOUT_MS = 15000;
  const SHOWN_CHARS = 2000; // of one message, until "Show all"
  const SHOWN_INTENT = 128; // characters of an intent, as long as routers take, until "Show all"
  const PAGE = 20; // messages shown per "Older messages"
  // The router lists the oldest first, so the first check reads every page and
  // keeps the newest; later checks ask only for what came after (`readInbox`).
  // At most this many pages (of 50 messages or 1 MB) per check, and this much kept.
  // Above some 5,000 messages, newest-first has to come from the database: a
  // list_inbox that pages backwards, instead of reading the whole inbox here.
  const MAX_PAGES = 100; // the router takes 200 requests a minute from one address
  const KEEP = 1000;
  const KEEP_CHARS = 20e6;

  const $ = (id) => document.getElementById(id);
  let me = null;
  let current; // the record this page showed: undefined unknown, null none
  let sent = null; // the record this page last sent, whose answer may have been lost
  let reads = 0; // inbox reads started; only the latest one is shown
  let loading = false;
  let messages = []; // as shown, newest first
  let shown = 0;
  let older = 0; // messages read but not kept
  // What was read, per "Unread only" setting: { found, chars, dropped, from }.
  const inbox = {};
  const markedHere = new Set(); // ids marked read on this page, also during a check

  // Storage can be missing or refused; the page still works for this visit.
  const store = {
    get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); return localStorage.getItem(k) === v; } catch { return false; } },
    drop: (k) => { try { localStorage.removeItem(k); } catch { /* nothing kept */ } },
  };

  /** Shows `text` in the status line nearest to `near`, the button that was used. */
  function say(near, text, ok) {
    const line = near.closest('.has-status').querySelector(':scope > .status');
    line.textContent = text;
    line.className = `status ${ok ? 'ok' : 'bad'}`;
    line.scrollIntoView({ block: 'nearest' });
  }

  /**
   * Plain words for a refusal from the router. `deleting`: a delete was refused,
   * where a 503 means this router cannot delete yet.
   */
  function plain(r, deleting) {
    const code = r.body.reason || r.body.error;
    if (deleting && r.status === 503) return 'Deleting is not switched on at this router yet. Try again later.';
    switch (code) {
      case 'RECIPIENT_NOT_FOUND': return 'Save your rules first: until then, every message to you is refused.';
      case 'RATE_LIMIT_EXCEEDED': return 'The daily limit in your rules is reached for this sender.';
      case 'REQUEST_EXPIRED': return 'The clock of this device is more than 5 minutes off. Correct it and try again.';
      case 'PREFERENCES_OUTDATED': return 'Newer rules are already saved, or the clock of this device is off. Reload the page.';
      case 'SPACETIMEDB_UNAVAILABLE': case 'REGISTRY_UNAVAILABLE':
        return 'The router cannot reach its storage right now. Try again in a minute.';
      case 'RATE_LIMITED': return 'Too many requests from here. Wait a minute and try again.';
      default: return r.body.message || `The router answered with an error (HTTP ${r.status}).`;
    }
  }

  async function post(path, body) {
    let res;
    try {
      res = await fetch(path, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      if (err && err.name === 'TimeoutError') throw new Error('The router did not answer within 15 seconds. Try again.');
      throw new Error(navigator.onLine === false
        ? 'This device is offline. Connect and try again.'
        : 'The router could not be reached. Check your connection and try again.');
    }
    const answer = await res.json().catch(() => ({}));
    // `at`: the router's clock, from its Date header; NaN without one.
    return { ok: res.ok, status: res.status, at: Date.parse(res.headers.get('date')), body: answer && typeof answer === 'object' ? answer : {} };
  }

  /** Runs `work` once at a time per button. The button keeps focus; an error is shown beside it. */
  async function busy(button, work) {
    if (button.getAttribute('aria-disabled') === 'true') return;
    button.setAttribute('aria-disabled', 'true');
    try { await work(); } catch (err) { say(button, err.message || String(err), false); } finally {
      if (!button.dataset.done) button.removeAttribute('aria-disabled');
    }
  }
  const on = (el, work) => { el.onclick = () => busy(el, work); };

  // --- 1. The key ---------------------------------------------------------

  async function useKey(seed) {
    me = await Chi.loadKey(seed);
    $('did').textContent = me.did;
    $('no-key').hidden = true;
    $('has-key').hidden = false;
    $('backed-up').checked = store.get(backedUpKey(me.did)) === 'yes';
    showBackup();
  }

  function showBackup() {
    const done = $('backed-up').checked;
    $('backup').classList.toggle('done', done);
    for (const id of ['rules', 'inbox', 'erase']) $(id).hidden = !done;
    if (done && current === undefined && !loading) loadRules().catch((err) => say($('save-rules'), err.message, false));
  }

  /** Keeps `seed` unless this browser already holds a key: one tab never replaces another's. */
  async function keep(seed) {
    const held = store.get(SEED);
    if (held && held !== seed) {
      await useKey(held).catch(() => {
        $('forget-broken').hidden = false;
        throw new Error('This browser holds a key that cannot be read, and it is not replaced. Forget it first.');
      });
      $('copy-key').focus();
      say($('copy-key'), 'This browser already holds a key, made in another tab. This is that key; forget it first to use another.', false);
      return;
    }
    await useKey(seed);
    $('copy-key').focus();
    if (!store.set(SEED, seed)) {
      say($('copy-key'), 'This browser refused to keep your key: it is gone when this tab closes. Back it up now.', false);
    } else {
      say($('copy-key'), 'Key kept in this browser. Back it up below, then set your rules.', true);
    }
  }

  on($('make-key'), async () => keep((await Chi.newKey()).seed));
  const ADDRESS = /did:chi:[0-9a-f]{64}/g;
  const HEX64 = /(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])/g;

  /** The public halves (an address without "did:chi:") of the keys this browser holds. */
  async function heldPublics() {
    const held = [me && me.did];
    const seed = store.get(SEED);
    if (seed) held.push(await Chi.loadKey(seed).then((k) => k.did, () => null));
    return held.filter(Boolean).map((did) => did.slice(8));
  }

  /**
   * The key in what was pasted: the private key alone, or a whole backup file.
   * `checked` when the pasted text also held the address the key belongs to.
   */
  async function pastedKey(pasted) {
    const textIn = pasted.toLowerCase();
    const addresses = (textIn.match(ADDRESS) || []).map((a) => a.slice(8));
    // An address without "did:chi:" is public too: of this file or of a key held here.
    const publics = new Set([...addresses, ...await heldPublics()]);
    const rest = textIn.replace(ADDRESS, ' ');
    const left = rest.replace(HEX64, (h) => (publics.has(h) ? ' ' : h));
    const keys = [...new Set(left.match(HEX64) || [])];
    const onlyPublic = (addresses.length || left !== rest) && !/[0-9a-f]{16}/.test(left);
    if (!keys.length && onlyPublic) {
      throw new Error('That is your address, which is public: it cannot open your inbox. Paste your private key, or the whole backup file.');
    }
    if (keys.length > 1) throw new Error('This holds more than one key. Paste one private key, or one backup file.');
    // A mistyped key is an error here, before anything is kept.
    const key = await Chi.loadKey(keys.length ? keys[0] : left.trim());
    if (addresses.length && !addresses.includes(key.did.slice(8))) {
      throw new Error('This private key does not belong to the address next to it. Check that this is the right backup file.');
    }
    return { seed: key.seed, did: key.did, checked: addresses.length > 0 };
  }

  on($('use-key'), async () => {
    const key = await pastedKey($('seed-in').value);
    // Nothing showed whose key this is: any 64 characters make a key, with an empty inbox of its own.
    const held = store.get(SEED);
    // A key held here already is kept instead (`keep`), so there is nothing to ask.
    if (!key.checked && !(held && held !== key.seed) && !confirm(`This private key opens the inbox of ${key.did}. ` +
        'If that is not your address, this is not your key, and its inbox is a new, empty one. Use this key?')) {
      return say($('use-key'), `Not used. That key belongs to ${key.did}; paste your private key, or the whole backup file.`, false);
    }
    $('seed-in').value = '';
    await keep(key.seed);
  });

  $('show-key').ontoggle = () => { $('seed').textContent = $('show-key').open ? me.seed : ''; };
  on($('copy-key'), async () => {
    try { await navigator.clipboard.writeText(me.seed); } catch {
      throw new Error('This browser refused to copy. Use "Download" or "Show my private key".');
    }
    say($('copy-key'), 'Private key copied. Paste it somewhere safe, such as a password manager.', true);
  });
  on($('download-key'), async () => {
    const file = [
      'CHI private key backup. Keep this file secret: anyone with it can read your messages and change your rules.',
      '',
      `Address (public, give it to anyone who should write to you): ${me.did}`,
      `Private key (secret, never give it to anyone): ${me.seed}`,
      '',
      `To use this key in another browser: open ${location.origin}/me, choose "I already have a key"`,
      'and paste this whole file, or only the private key.',
      '',
    ].join('\n');
    const url = URL.createObjectURL(new Blob([file], { type: 'text/plain' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: 'chi-private-key.txt' });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    say($('download-key'), 'Private key downloaded as chi-private-key.txt. Keep that file somewhere safe.', true);
  });
  $('backed-up').onchange = () => {
    if ($('backed-up').checked) store.set(backedUpKey(me.did), 'yes');
    else store.drop(backedUpKey(me.did));
    showBackup();
  };
  $('forget-broken').onclick = () => {
    if (!confirm('Forget the key kept in this browser that cannot be read? If it is your only copy, it is lost.')) return;
    store.drop(SEED);
    location.reload();
  };
  function forgetKey(question) {
    if (!confirm(question)) return;
    if (store.get(SEED) === me.seed) store.drop(SEED);
    store.drop(backedUpKey(me.did));
    location.reload();
  }
  $('forget').onclick = () => forgetKey('Forget the key in this browser? Without a copy of it, you can no longer read, change or delete this address\'s rules and messages: they stay on the router.');
  // Another tab made or forgot a key: show what this browser now holds.
  addEventListener('storage', (e) => { if (e.key === SEED && e.newValue !== (me && me.seed)) location.reload(); });

  // --- 2. The rules -------------------------------------------------------

  function fill(select, options, value) {
    if (!(value in options)) options = { ...options, [value]: value };
    for (const [v, label] of Object.entries(options)) select.append(new Option(label, v, false, v === value));
  }

  function addRule(rule) {
    const row = $('rule').content.firstElementChild.cloneNode(true);
    fill(row.querySelector('.sender-type'), SENDER_TYPES, rule.sender_type);
    fill(row.querySelector('.intent'), INTENTS, rule.intent);
    if (rule.rate_limit) row.querySelector('.count').value = rule.rate_limit.count;
    row.querySelector('.remove').onclick = () => { row.remove(); $('add-rule').focus(); };
    $('rule-list').append(row);
    return row;
  }

  function readRules() {
    const seen = new Set();
    return [...document.querySelectorAll('#rule-list .rule')].map((row, i) => {
      const pair = `${row.querySelector('.sender-type').value} ${row.querySelector('.intent').value}`;
      if (seen.has(pair)) {
        row.querySelector('.sender-type').focus();
        throw new Error(`Rule ${i + 1} is for the same senders and messages as an earlier one; only the first would count. Remove one.`);
      }
      seen.add(pair);
      const input = row.querySelector('.count');
      const count = input.value.trim();
      if (input.validity.badInput || (count && !/^[1-9][0-9]{0,8}$/.test(count))) {
        input.focus();
        throw new Error(`Rule ${i + 1}: "At most" must be a whole number from 1, or empty for no limit.`);
      }
      return {
        sender_type: row.querySelector('.sender-type').value,
        intent: row.querySelector('.intent').value,
        allowed_channels: ['agent-inbox'],
        ...(count && { rate_limit: { count: Number(count), period_seconds: DAY } }),
      };
    });
  }

  /** Settings in a record that this page cannot show, and would drop on saving. */
  function hidden(record) {
    return !!(record.blocklist || record.webhook_url || record.rules.some((r) =>
      r.time_window || r.blocklist || (r.rate_limit && r.rate_limit.period_seconds !== DAY) ||
      r.allowed_channels.join() !== 'agent-inbox'));
  }

  /** The record stored on the router, read with a signed request. */
  async function storedRecord() {
    const r = await post('/v1/preferences/get', await Chi.request(me, 'preferences.get', ROUTER, {}));
    if (!r.ok) throw new Error(`Could not read your saved rules. ${plain(r)}`);
    return r.body.record;
  }

  function showRules(record) {
    current = record;
    $('rule-list').replaceChildren();
    $('default-policy').value = record && record.default_policy === 'allow' ? 'allow' : 'block';
    if (!record) {
      $('rules-state').textContent = 'No rules saved yet: everyone is refused. Add a rule and save it.';
      return;
    }
    record.rules.forEach(addRule);
    $('rules-state').textContent = `Saved ${new Date(record.created_at).toLocaleString()}.` + (hidden(record)
      ? ' Some of these rules have settings this page cannot show (channels, hours or blocked senders); saving here removes them.'
      : '');
  }

  async function loadRules() {
    current = undefined;
    loading = true;
    $('rules-state').textContent = 'Reading your saved rules…';
    try { showRules(await storedRecord()); } catch (err) {
      $('rules-state').textContent = err.message;
    } finally {
      loading = false;
    }
  }

  $('add-rule').onclick = () => addRule({ sender_type: 'any', intent: 'inform' }).querySelector('select').focus();
  on($('save-rules'), async () => {
    const button = $('save-rules');
    if (loading) return say(button, 'Your saved rules are still being read. Save when they are shown.', false);
    if (current === undefined) {
      // They were never shown: show them first, so nothing is replaced unseen.
      await loadRules();
      if (current === undefined) throw new Error($('rules-state').textContent);
      return say(button, 'Not saved yet. These are your saved rules; change them and save again.', false);
    }
    const policy = $('default-policy').value;
    const rules = readRules();
    const stored = await storedRecord();
    // The answer to this page's last save was lost, but the router kept it.
    if (stored && sent && stored.signature === sent.signature) current = stored;
    if ((stored && stored.created_at) !== (current && current.created_at)) {
      if (!confirm('Your rules were changed elsewhere (in another tab or on another device) since this page showed them. ' +
          'Replace them with the rules on this page?')) {
        showRules(stored);
        return say(button, 'Not saved. These are your saved rules now.', false);
      }
    } else if (stored && hidden(stored) && !confirm('Your saved rules have settings this page cannot show. Saving removes them. Save?')) {
      return say(button, 'Not saved.', false);
    }
    const record = await Chi.preferences(me, policy, rules);
    sent = record;
    const r = await post('/v1/preferences', record);
    if (!r.ok) return say(button, `Not saved. ${plain(r)}`, false);
    showRules(record);
    say(button, rules.length ? 'Rules saved. Only messages they allow reach you.' : 'Saved: no rules.', true);
  });

  // --- 3. The inbox -------------------------------------------------------

  /** The payload as text, on one line when it is JSON. */
  function text(m) {
    let payload;
    try { payload = JSON.parse(m.payload_json); } catch { payload = m.payload_json; }
    return typeof payload === 'string' ? payload : JSON.stringify(payload);
  }

  function markButton(li, m) {
    const mark = li.querySelector('.mark');
    const markRead = () => {
      li.classList.add('read');
      li.querySelector('.state').textContent = 'read';
      mark.textContent = 'Read';
      mark.setAttribute('aria-disabled', 'true');
      mark.dataset.done = 'yes';
      mark.onclick = null;
    };
    if (m.read) return markRead();
    on(mark, async () => {
      const r = await post('/v1/inbox/read', await Chi.request(me, 'inbox.read', ROUTER, { message_id: m.message_id }));
      if (!r.ok) throw new Error(`Not marked read. ${plain(r)}`);
      keptRead(m.message_id);
      m.read = true;
      markRead();
    });
  }

  /** Takes a deleted message out of what this page keeps and shows. */
  function dropMessage(id) {
    for (const kept of Object.values(inbox)) {
      const m = kept.found.get(id);
      if (!m) continue;
      kept.found.delete(id);
      kept.chars -= size(m);
      if (kept.from === id) kept.from = ''; // read everything again next time
    }
    const at = messages.findIndex((m) => m.message_id === id);
    if (at < 0) return;
    messages.splice(at, 1);
    if (at < shown) shown--;
    $('more').hidden = shown >= messages.length;
  }

  function deleteButton(li, m) {
    const del = li.querySelector('.delete');
    on(del, async () => {
      if (!confirm('Delete this message for good? Its text is deleted from this router and cannot be brought back. ' +
          'What stays: the note that it was delivered (without its text), so its sender can still see that it was.')) {
        return say(del, 'Not deleted.', false);
      }
      const r = await post('/v1/inbox/delete', await Chi.request(me, 'inbox.delete', ROUTER, { message_id: m.message_id }))
        .catch((err) => { throw new Error(`Not deleted. ${err.message}`); });
      if (r.status === 404) {
        throw new Error('Not deleted: the router does not hold this message now. It may be deleted already, or still on its way. Check for messages again.');
      }
      if (!r.ok || r.body.deleted !== true) throw new Error(`Not deleted. ${plain(r, true)}`);
      dropMessage(m.message_id);
      const next = li.nextElementSibling || li.previousElementSibling;
      li.remove();
      say($('refresh'), 'Message deleted for good.', true);
      ((next && next.querySelector('.delete')) || $('refresh')).focus();
    });
  }

  /** `full` in `el`, cut after `max` characters with a "Show all" button behind it. */
  function shorten(el, full, max) {
    el.textContent = full.length > max ? `${full.slice(0, max)}…` : full;
    if (full.length <= max) return;
    const all = Object.assign(document.createElement('button'), {
      className: 'all quiet', textContent: `Show all (${full.length} characters)`,
    });
    all.onclick = () => { el.textContent = full; all.remove(); el.focus(); };
    el.tabIndex = -1;
    el.after(all);
  }

  /** One message; one that cannot be shown says so and stops nothing else. */
  function show(m) {
    const li = $('message').content.firstElementChild.cloneNode(true);
    try {
      li.querySelector('.state').textContent = m.read ? 'read' : 'new';
      const kind = KINDS[String(m.intent).split('.')[0]];
      if (kind) li.querySelector('.kind').textContent = `${kind}: `;
      shorten(li.querySelector('.intent'), String(m.intent), SHOWN_INTENT);
      li.querySelector('.when').textContent = new Date(m.created_at).toLocaleString();
      const type = SENDER_TYPES[m.sender_type];
      li.querySelector('.from').textContent =
        `from ${m.sender_did}, which says it is ${type ? `${type} (${m.sender_type})` : String(m.sender_type)}`;
      shorten(li.querySelector('.text'), text(m), SHOWN_CHARS);
    } catch {
      li.querySelector('.text').textContent = 'This message could not be shown.';
    }
    try { markButton(li, m); } catch { li.querySelector('.mark').remove(); }
    try { deleteButton(li, m); } catch { li.querySelector('.delete').remove(); }
    $('messages').append(li);
  }

  /** Marks a message read in what was kept, with "Unread only" and without. */
  function keptRead(id) {
    markedHere.add(id);
    for (const kept of Object.values(inbox)) { const m = kept.found.get(id); if (m) m.read = true; }
  }

  const size = (m) => String(m.payload_json).length + String(m.intent).length;
  // A message can be dated up to 5 minutes before the router took it (and routers'
  // clocks differ), so a later check reads again from this long before the last one.
  const OVERLAP_MS = 10 * 60 * 1000;

  /**
   * The inbox, keeping the newest KEEP messages. The first read takes every page;
   * a later one keeps the messages from before the last read's start (less
   * OVERLAP_MS) and reads again only from there, so their read state stays as
   * this page knew it. A cursor message that is gone starts the reading over.
   * False when a later read replaced this one.
   */
  async function readInbox(unread_only) {
    const mine = ++reads;
    // Without a point to read from, everything is read again.
    const before = inbox[unread_only] && inbox[unread_only].from ? inbox[unread_only] : null;
    let found = new Map(before ? before.found : []); // oldest first, as the router lists them
    let chars = before ? before.chars : 0;
    let dropped = before ? before.dropped : 0;
    let after = before ? before.from : '';
    let at = NaN;
    if (after) {
      // What follows the point read from is read again.
      let past = false;
      for (const [id, m] of found) if (past) { found.delete(id); chars -= size(m); } else past = id === after;
    }
    let complete = false;
    for (let page = 0; page < MAX_PAGES; page++) {
      if (mine !== reads) return false; // a newer read replaced this one: stop asking
      const r = await post('/v1/inbox/list', await Chi.request(me, 'inbox.list', ROUTER, { unread_only, ...(after && { after }) }));
      if (r.status === 404 && after) { after = ''; found = new Map(); chars = 0; dropped = 0; continue; } // it is gone: read again
      if (!r.ok) throw new Error(`Could not read your messages. ${plain(r)}`);
      if (Number.isNaN(at)) at = r.at;
      const list = Array.isArray(r.body.messages) ? r.body.messages : [];
      for (const m of list) {
        if (!m || typeof m.message_id !== 'string') continue;
        if (m.read) keptRead(m.message_id);
        if (found.has(m.message_id)) chars -= size(found.get(m.message_id));
        found.set(m.message_id, m);
        chars += size(m);
      }
      // Oldest first, so the first kept are the first to go.
      for (const [id, m] of found) {
        if (found.size <= KEEP && chars <= KEEP_CHARS) break;
        found.delete(id);
        chars -= size(m);
        dropped++;
      }
      if (!r.body.has_more || !list.length) { complete = true; break; }
      after = list[list.length - 1].message_id;
    }
    if (mine !== reads) return false;
    for (const m of found.values()) if (markedHere.has(m.message_id)) m.read = true;
    // The next read starts after the newest message dated well before this one began.
    let from = '';
    for (const [id, m] of found) if (Number(m.created_at) < at - OVERLAP_MS) from = id;
    if (!complete) from = after; // more next time, from where this one stopped
    inbox[unread_only] = { found, chars, dropped, from };
    // Newest first; one marked read here since stays out of "Unread only".
    messages = [...found.values()].filter((m) => !(unread_only && m.read))
      .sort((a, b) => (Number(b.created_at) || 0) - (Number(a.created_at) || 0));
    older = dropped;
    shown = 0;
    $('messages').replaceChildren();
    showMore();
    if (!complete) {
      throw new Error('Your inbox has more messages than can be read in one go; the newest may be missing. Check again to read on.');
    }
    return true;
  }

  function showMore() {
    messages.slice(shown, shown + PAGE).forEach(show);
    shown = Math.min(messages.length, shown + PAGE);
    $('more').hidden = shown >= messages.length;
  }

  /** Reads the inbox, again if "Unread only" changed meanwhile. */
  async function check(button) {
    let unread_only;
    do {
      unread_only = $('unread-only').checked;
      if (!await readInbox(unread_only)) return;
    } while (unread_only !== $('unread-only').checked);
    const unread = messages.filter((m) => !m.read).length;
    const count = `${messages.length} message${messages.length > 1 ? 's' : ''}, ${unread} unread.`;
    say(button, older ? `The newest ${count} ${older} older ${older > 1 ? 'ones are' : 'one is'} not shown: mark some read and use "Unread only".`
      : messages.length ? count : unread_only ? 'No unread messages.' : 'No messages yet.', true);
  }

  on($('refresh'), () => check($('refresh')));
  // During a check, the check itself reads again with the new setting.
  $('unread-only').onchange = () => busy($('refresh'), () => check($('unread-only')));
  $('more').onclick = () => {
    const next = $('messages').children.length;
    showMore();
    const first = $('messages').children[next];
    if (first) (first.querySelector('button:not([hidden])') || $('refresh')).focus();
  };
  on($('test'), async () => {
    const button = $('test');
    // From a throwaway agent key, so it goes through your rules like any other.
    const sender = await Chi.newKey();
    const envelope = await Chi.envelope(sender, 'AA', me.did, 'inform.test', 'This is a test message. Your rules let it through.');
    const r = await post('/v1/send', envelope);
    if (r.body.reason === 'RECIPIENT_NOT_FOUND') return say(button, plain(r), false);
    if (r.body.error === 'PERMISSION_DENIED') return say(button, `Your rules refused the test message (${r.body.reason}).`, false);
    if (!r.ok) return say(button, `The test message was not sent. ${plain(r)}`, false);
    if (r.body.status !== 'delivered') {
      return say(button, 'The router accepted the test message but could not deliver it to your inbox yet. Check again later.', false);
    }
    let fresh;
    try { fresh = await readInbox($('unread-only').checked); } catch (err) {
      return say(button, `The test message was delivered, but your messages could not be read. ${err.message}`, false);
    }
    if (!fresh) return say(button, 'Test message delivered: check your messages below.', true);
    say(button, messages.some((m) => m.message_id === envelope.message_id)
      ? 'Test message delivered: it is in your messages below.'
      : 'Test message delivered. It is not in this list: "Unread only" or many messages may hide it.', true);
  });

  // --- 4. Delete everything -----------------------------------------------

  const ERASE = 'Delete everything of this address, for good? This cannot be undone.\n\n' +
    'Deleted: your rules and every message to you, read or not.\n\n' +
    'Stays: for each message, the note that it was delivered (without its text), which its sender can still see; ' +
    'how many messages each sender sent (not to whom); messages you sent to others; ' +
    'and a note of this address and when it was deleted, so old rules cannot bring it back. ' +
    'A message on its way at this very moment can still arrive.\n\n' +
    'Afterwards every sender is refused, as if this address had never been used. ' +
    'Your key stays in this browser until you choose to forget it.';

  on($('delete-all'), async () => {
    const button = $('delete-all');
    if (!confirm(ERASE)) return say(button, 'Nothing was deleted.', false);
    const r = await post('/v1/recipient/delete', await Chi.request(me, 'recipient.delete', ROUTER, {}))
      .catch((err) => { throw new Error(`Deleting was not confirmed. ${err.message}`); });
    if (!r.ok || r.body.deleted !== true) throw new Error(`Deleting was not confirmed. ${plain(r, true)}`);
    reads++; // a check still running shows nothing
    for (const k of Object.keys(inbox)) delete inbox[k];
    markedHere.clear();
    messages = [];
    shown = 0;
    older = 0;
    $('messages').replaceChildren();
    $('more').hidden = true;
    showRules(null);
    sent = null;
    $('forget-after').hidden = false;
    const n = Number(r.body.messages_deleted) || 0;
    say(button, `Deleted for good: your rules and ${n} message${n === 1 ? '' : 's'}. Every sender is now refused. ` +
      'Your key is still in this browser: keep it to save new rules later, or forget it.', true);
  });
  $('forget-after').onclick = () => forgetKey('Forget the key in this browser too? Its rules and messages are already deleted. ' +
    'Without a copy of the key, this address can never be used again.');

  // --- Start --------------------------------------------------------------

  (async () => {
    if (typeof Chi === 'undefined') return; // chi.js did not load: "has not started" stays
    $('not-started').remove();
    const why = await Chi.unsupported();
    if (why) {
      $('unsupported').textContent = why;
      $('unsupported').hidden = false;
      return;
    }
    $('key').hidden = false;
    const seed = store.get(SEED);
    if (seed) {
      await useKey(seed).catch((err) => {
        $('forget-broken').hidden = false;
        say($('make-key'), `Could not load the key kept in this browser: ${err.message}`, false);
      });
    }
  })();
})();
