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
  const DAY = 86400;
  const TIMEOUT_MS = 15000;
  const SHOWN_CHARS = 2000; // of one message, until "Show all"
  const PAGE = 20; // messages shown per "Older messages"
  const MAX_PAGES = 40; // inbox pages read per check

  const $ = (id) => document.getElementById(id);
  let me = null;
  let current; // the record this page showed: undefined unknown, null none
  let loading = false;
  let messages = [];
  let shown = 0;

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

  /** Plain words for a refusal from the router. */
  function plain(r) {
    const code = r.body.reason || r.body.error;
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
    return { ok: res.ok, status: res.status, body: answer && typeof answer === 'object' ? answer : {} };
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
    for (const id of ['rules', 'inbox']) $(id).hidden = !done;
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
  on($('use-key'), async () => {
    const seed = $('seed-in').value.trim().toLowerCase();
    await Chi.loadKey(seed); // a mistyped key is an error here, before anything is kept
    $('seed-in').value = '';
    await keep(seed);
  });

  $('show-key').ontoggle = () => { $('seed').textContent = $('show-key').open ? me.seed : ''; };
  on($('copy-key'), async () => {
    try { await navigator.clipboard.writeText(me.seed); } catch {
      throw new Error('This browser refused to copy. Use "Download" or "Show my private key".');
    }
    say($('copy-key'), 'Private key copied. Paste it somewhere safe, such as a password manager.', true);
  });
  on($('download-key'), async () => {
    const url = URL.createObjectURL(new Blob([`CHI private key for ${me.did}\n${me.seed}\n`], { type: 'text/plain' }));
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
  $('forget').onclick = () => {
    if (!confirm('Forget the key in this browser? Without a copy of it, this address and its messages are lost.')) return;
    if (store.get(SEED) === me.seed) store.drop(SEED);
    store.drop(backedUpKey(me.did));
    location.reload();
  };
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
      m.read = true;
      markRead();
    });
  }

  /** One message; one that cannot be shown says so and stops nothing else. */
  function show(m) {
    const li = $('message').content.firstElementChild.cloneNode(true);
    try {
      li.querySelector('.state').textContent = m.read ? 'read' : 'new';
      li.querySelector('.intent').textContent = String(m.intent);
      li.querySelector('.when').textContent = new Date(m.created_at).toLocaleString();
      const type = SENDER_TYPES[m.sender_type];
      li.querySelector('.from').textContent =
        `from ${m.sender_did}, which says it is ${type ? `${type} (${m.sender_type})` : String(m.sender_type)}`;
      const full = text(m);
      const pre = li.querySelector('.text');
      pre.textContent = full.length > SHOWN_CHARS ? `${full.slice(0, SHOWN_CHARS)}…` : full;
      if (full.length > SHOWN_CHARS) {
        const all = li.querySelector('.all');
        all.hidden = false;
        all.textContent = `Show all (${full.length} characters)`;
        all.onclick = () => { pre.textContent = full; all.remove(); pre.focus(); };
        pre.tabIndex = -1;
      }
    } catch {
      li.querySelector('.text').textContent = 'This message could not be shown.';
    }
    try { markButton(li, m); } catch { li.querySelector('.mark').remove(); }
    $('messages').append(li);
  }

  /** Every page of the inbox. A deleted cursor message starts the reading over. */
  async function readInbox() {
    const unread_only = $('unread-only').checked;
    const found = new Map();
    let after = '';
    let complete = false;
    for (let page = 0; page < MAX_PAGES; page++) {
      const r = await post('/v1/inbox/list', await Chi.request(me, 'inbox.list', ROUTER, { unread_only, ...(after && { after }) }));
      if (r.status === 404 && after) { after = ''; found.clear(); continue; } // it expired between pages: read again
      if (!r.ok) throw new Error(`Could not read your messages. ${plain(r)}`);
      const list = Array.isArray(r.body.messages) ? r.body.messages : [];
      for (const m of list) if (m && typeof m.message_id === 'string') found.set(m.message_id, m);
      if (!r.body.has_more || !list.length) { complete = true; break; }
      after = list[list.length - 1].message_id;
    }
    // Newest first.
    messages = [...found.values()].sort((a, b) => (Number(b.created_at) || 0) - (Number(a.created_at) || 0));
    shown = 0;
    $('messages').replaceChildren();
    showMore();
    if (!complete) throw new Error(`Only ${found.size} messages could be read in one go. Mark some read and use "Unread only".`);
  }

  function showMore() {
    messages.slice(shown, shown + PAGE).forEach(show);
    shown = Math.min(messages.length, shown + PAGE);
    $('more').hidden = shown >= messages.length;
  }

  async function check(button) {
    await readInbox();
    const unread = messages.filter((m) => !m.read).length;
    say(button, messages.length ? `${messages.length} message${messages.length > 1 ? 's' : ''}, ${unread} unread.`
      : $('unread-only').checked ? 'No unread messages.' : 'No messages yet.', true);
  }

  on($('refresh'), () => check($('refresh')));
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
    try { await readInbox(); } catch (err) {
      return say(button, `The test message was delivered, but your messages could not be read. ${err.message}`, false);
    }
    say(button, messages.some((m) => m.message_id === envelope.message_id)
      ? 'Test message delivered: it is in your messages below.'
      : 'Test message delivered. It is not in this list: "Unread only" or many messages may hide it.', true);
  });

  // --- Start --------------------------------------------------------------

  (async () => {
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
