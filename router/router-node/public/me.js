/*
 * The page at /me: a person makes a key, signs their rules and reads their
 * agent inbox. Everything sent to the router is signed here, with chi.js.
 * Sender text is only ever set with textContent.
 */
(function () {
  'use strict';
  const ROUTER = document.querySelector('meta[name="chi-router"]').content;
  const SEED = 'chi.me.seed';
  // Rules last saved here, per key: the router has no way to read them back.
  const rulesKey = (did) => `chi.me.rules.${did}`;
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

  const $ = (id) => document.getElementById(id);
  let me = null;
  let after = '';

  // Storage can be missing or blocked; the page still works for this visit.
  const store = {
    get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* this visit only */ } },
    drop: (k) => { try { localStorage.removeItem(k); } catch { /* nothing kept */ } },
  };

  function say(text, ok) {
    $('status').textContent = text;
    $('status').className = ok ? 'ok' : 'bad';
  }

  async function post(path, body) {
    const res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const answer = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, body: answer };
  }

  /** Runs `work` with `button` disabled; a thrown error is shown, not lost. */
  async function busy(button, work) {
    button.disabled = true;
    try { await work(); } catch (err) { say(err.message || String(err), false); } finally { button.disabled = false; }
  }

  const refused = (r) => `${r.body.error || `HTTP ${r.status}`}: ${r.body.message || r.body.reason || 'refused'}`;

  // --- 1. The key ---------------------------------------------------------

  async function useKey(seed) {
    me = await Chi.loadKey(seed);
    store.set(SEED, seed);
    $('did').textContent = me.did;
    $('seed').textContent = seed;
    $('no-key').hidden = true;
    for (const id of ['has-key', 'rules', 'inbox']) $(id).hidden = false;
    showRules();
  }

  $('make-key').onclick = (e) => busy(e.target, async () => {
    await useKey((await Chi.newKey()).seed);
    say('Key made. Save your private key (under "Show my private key"), then set your rules.', true);
  });
  $('use-key').onclick = (e) => busy(e.target, async () => {
    await useKey($('seed-in').value.trim().toLowerCase());
    $('seed-in').value = '';
    say('Key loaded.', true);
  });
  $('forget').onclick = () => {
    if (!confirm('Forget the key in this browser? Without a copy of it, this address and its messages are lost.')) return;
    store.drop(SEED);
    store.drop(rulesKey(me.did));
    location.reload();
  };

  // --- 2. The rules -------------------------------------------------------

  function fill(select, options, value) {
    for (const [v, label] of Object.entries(options)) select.append(new Option(label, v, false, v === value));
  }

  function addRule(rule) {
    const row = $('rule').content.firstElementChild.cloneNode(true);
    fill(row.querySelector('.sender-type'), SENDER_TYPES, rule.sender_type);
    fill(row.querySelector('.intent'), INTENTS, rule.intent);
    if (rule.rate_limit) row.querySelector('.count').value = rule.rate_limit.count;
    row.querySelector('.remove').onclick = () => row.remove();
    $('rule-list').append(row);
  }

  function readRules() {
    return [...document.querySelectorAll('#rule-list .rule')].map((row) => {
      const count = row.querySelector('.count').value.trim();
      if (count && !/^[1-9][0-9]{0,8}$/.test(count)) throw new Error('"At most" must be a whole number from 1, or empty.');
      return {
        sender_type: row.querySelector('.sender-type').value,
        intent: row.querySelector('.intent').value,
        allowed_channels: ['agent-inbox'],
        ...(count && { rate_limit: { count: Number(count), period_seconds: DAY } }),
      };
    });
  }

  function savedRules() {
    try { return JSON.parse(store.get(rulesKey(me.did))); } catch { return null; }
  }

  function showRules() {
    const saved = savedRules();
    $('default-policy').value = saved?.default_policy === 'allow' ? 'allow' : 'block';
    $('rule-list').replaceChildren();
    (saved?.rules?.length ? saved.rules : [{ sender_type: 'any', intent: 'inform', rate_limit: { count: 10 } }]).forEach(addRule);
  }

  $('add-rule').onclick = () => addRule({ sender_type: 'any', intent: 'inform' });
  $('save-rules').onclick = (e) => busy(e.target, async () => {
    const policy = $('default-policy').value;
    const rules = readRules();
    if (!savedRules() && !confirm('Rules for this key were not saved in this browser. ' +
        'Saving replaces any this key already has, also ones set elsewhere. Save?')) return;
    const r = await post('/v1/preferences', await Chi.preferences(me, policy, rules));
    if (!r.ok) return say(`Not saved. ${refused(r)}`, false);
    store.set(rulesKey(me.did), JSON.stringify({ default_policy: policy, rules }));
    say('Rules saved. Only messages they allow reach you.', true);
  });

  // --- 3. The inbox -------------------------------------------------------

  function text(m) {
    let payload;
    try { payload = JSON.parse(m.payload_json); } catch { payload = m.payload_json; }
    return typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2);
  }

  function show(m) {
    const li = $('message').content.firstElementChild.cloneNode(true);
    li.querySelector('.intent').textContent = m.intent;
    li.querySelector('.when').textContent = new Date(m.created_at).toLocaleString();
    li.querySelector('.from').textContent = `from ${m.sender_did} (${SENDER_TYPES[m.sender_type] || m.sender_type})`;
    li.querySelector('.text').textContent = text(m);
    const mark = li.querySelector('.mark');
    const markRead = () => { li.classList.add('read'); mark.remove(); };
    if (m.read) markRead();
    mark.onclick = () => busy(mark, async () => {
      const r = await post('/v1/inbox/read', await Chi.request(me, 'inbox.read', ROUTER, { message_id: m.message_id }));
      if (!r.ok) return say(`Not marked. ${refused(r)}`, false);
      markRead();
    });
    $('messages').append(li);
  }

  async function load(fresh) {
    if (fresh) { after = ''; $('messages').replaceChildren(); }
    const r = await post('/v1/inbox/list', await Chi.request(me, 'inbox.list', ROUTER, after ? { after } : {}));
    if (!r.ok) return say(`Could not read the inbox. ${refused(r)}`, false);
    r.body.messages.forEach(show);
    if (r.body.messages.length) after = r.body.messages[r.body.messages.length - 1].message_id;
    $('more').hidden = !r.body.has_more;
    if (fresh) say(r.body.messages.length ? '' : 'No messages yet.', true);
  }

  $('refresh').onclick = (e) => busy(e.target, () => load(true));
  $('more').onclick = (e) => busy(e.target, () => load(false));
  $('test').onclick = (e) => busy(e.target, async () => {
    // From a throwaway agent key, so it goes through your rules like any other.
    const sender = await Chi.newKey();
    const r = await post('/v1/send', await Chi.envelope(sender, 'AA', me.did, 'inform.test',
      'This is a test message. Your rules let it through.'));
    if (r.status === 403) return say(`Your rules refused the test message. ${refused(r)}`, false);
    if (!r.ok) return say(`The test message was not sent. ${refused(r)}`, false);
    // Oldest first: load up to the end, where the new message is.
    await load(true);
    for (let page = 0; page < 20 && !$('more').hidden; page++) await load(false);
    say('Test message delivered.', true);
  });

  // --- Start --------------------------------------------------------------

  if (new URL(ROUTER, location.href).origin !== location.origin) {
    say(`This router calls itself ${ROUTER}, not ${location.origin}, so it will refuse to show your inbox here.`, false);
  }

  const seed = store.get(SEED);
  if (seed) useKey(seed).catch((err) => say(`Could not load your saved key: ${err.message}. This browser may be too old for Ed25519 keys.`, false));
})();
