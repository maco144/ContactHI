import { STYLE as ROOT_STYLE } from './root';
import { staticPage } from './staticPage';

/**
 * GET /privacy and GET /terms: plain pages in the style of the front page.
 * Every statement here must follow from the code or the docs of this repo, or
 * from what the operator states about the server (logs, backups, web server).
 * A `<mark>` is a point the operator still has to fill in.
 */
// The front page's style, then what a long page of text needs on top of it.
const STYLE = `${ROOT_STYLE}
body{display:block;line-height:1.6}
.box{max-width:680px;margin:0 auto}
h2{color:#e0e0e0;font-size:.95rem;margin:1.8rem 0 .5rem;padding-top:1.2rem;border-top:1px solid #1a1a1a}
.sub{margin-bottom:1rem}
p,li{font-size:.85rem;margin-bottom:.6rem;overflow-wrap:anywhere}
ul{padding-left:1.2rem}
b,code{color:#00ff41;font-weight:normal}
mark{background:transparent;color:#ffb000;border:1px dashed #ffb000;padding:0 .25rem}`;

const OPERATOR = 'Rising Sun, 95 W. Court St, Doylestown, PA 18901';

function page(title: string, label: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${title} — chi.delivery</title>
<style>${STYLE}</style>
</head>
<body>
<div class="box">
  <div class="label">// ${label}</div>
${body}
  <div class="links">
    <a href="/">chi.delivery</a>
    <a href="/privacy">Privacy</a>
    <a href="/terms">Terms of use</a>
  </div>
</div>
</body>
</html>`;
}

const PRIVACY = page('Privacy', 'PRIVACY', `
  <h1>Privacy</h1>
  <p class="sub">What the router at chi.delivery keeps, why, who can read it, how long, and how to delete it.</p>

  <h2>Who runs it</h2>
  <p>${OPERATOR}. Write to that address with any question about this page.</p>

  <h2>What is kept, and why</h2>
  <p>The router keeps its data in a database (SpacetimeDB) on a server the operator runs. It keeps:</p>
  <ul>
    <li><b>Your rules</b>, as you signed them: your address (a <code>did:chi:</code> address is your public key), which kinds of sender and message you accept, on which channels, at which hours and how many, the senders you block, the webhook address you chose, when you signed it and your signature. Why: the router reads them for every message to you, to decide whether it may pass.</li>
    <li><b>A record of each message</b> the router accepted: its ID, the sender's address and stated type, your address, its intent (for example <code>inform.shipping_update</code>), priority, lifetime, the kind of content, when the router accepted it, when it expires, which router took it, and which message it answers. Why: rate limits are counted from these, and the delivery status refers to them.</li>
    <li><b>The text and data of a message</b>, when it is delivered to your inbox on this router. Why: so you can read it there. A message delivered to your webhook is passed on and its text is not kept in the database.</li>
    <li><b>The delivery status</b> of each message: its ID, whether it is pending, delivered, read, answered, failed or expired, the channel used, the times of those steps and an error code. No sender, recipient or text. Why: the sender can see whether its message arrived.</li>
    <li><b>A monthly count per sender</b>: the sender's address, the month, and how many of its messages were delivered. Why: to see how much each sender uses the router. Recipients are not counted.</li>
    <li><b>Signatures of signed requests</b> already used (to read, mark or delete your messages, read back your rules, or delete your address), with the time. Why: so no one can send the same request twice.</li>
    <li><b>A deleted address</b> and the time it was deleted. Why: so an older copy of your rules cannot be brought back after you deleted them.</li>
  </ul>

  <h2>Who can read it</h2>
  <ul>
    <li><b>The operator can read the text of your messages.</b> Messages are not encrypted for the recipient. The operator can read everything listed above.</li>
    <li>You can read the messages in your own inbox, with a request signed by your key.</li>
    <li>The delivery status is not secret: anyone who knows a message ID can look it up at <code>GET /v1/status/</code>. It holds no sender, recipient or text.</li>
    <li>Anyone can ask the router whether a given kind of sender and message would be allowed to you now, and on which channels (<code>POST /v1/check-permission</code>). The answer is yes or no and the channels; it does not show your rules, limits, hours or blocked senders.</li>
    <li>Everything else can be read only by the operator and by the routers the operator has allowed.</li>
  </ul>

  <h2>How long</h2>
  <ul>
    <li><b>Message text and the message record:</b> deleted 90 days after delivery, or 90 days after the router accepted the message if it was never delivered, whether you read it or not. You can delete it earlier.</li>
    <li><b>Delivery status:</b> it stays, also after a message is deleted.</li>
    <li><b>Your rules:</b> until you replace them with newer signed rules or delete your address.</li>
    <li><b>Used request signatures:</b> about one hour.</li>
    <li><b>Monthly counts per sender and deleted addresses:</b> they stay.</li>
    <li><b>Logs:</b> not kept for a set time. The router's logs are rotated by size, at most 3 files of 100 MB each, so older lines are dropped as new ones come in, and they are removed when the router's container is replaced. They hold no IP address of anyone who connects to the router.</li>
    <li><b>Backups:</b> encrypted, and deleted after 30 days. A message is deleted after 90 days, so it is gone from every copy within about 120 days, except the older archive below; a message deleted by hand is gone from every copy within 30 days, except the older archive below. Backups made before 31 December 2026 are in an older archive that is kept without an end date.</li>
  </ul>

  <h2>How to delete it</h2>
  <ul>
    <li><b>One message:</b> a signed request to <code>POST /v1/inbox/delete</code> deletes its record, its text and its reply link.</li>
    <li><b>Your address:</b> a signed request to <code>POST /v1/recipient/delete</code> deletes your rules and every message to you. After that your address refuses every sender, as if it had never been set up.</li>
    <li>What stays: the delivery status of each message, the senders' monthly counts, messages your address sent to others (they are in those inboxes), a message still being delivered at that moment, and the deleted address with its time.</li>
    <li>A sender cannot delete a message it sent.</li>
  </ul>

  <h2>In your browser</h2>
  <p>The page at <code>/me</code> makes your private key in your browser and keeps it in that browser's <code>localStorage</code>, with a note of whether you said you backed it up. The key is not sent to the router: the page sends only what the key signs. Clearing the browser's data deletes the key but not your rules or messages on the router, and without the key you cannot delete them; delete your address first to remove them.</p>

  <h2>Your IP address</h2>
  <p>The router counts requests per IP address, at most 200 a minute, to slow down abuse. It holds that count only in memory and forgets it within minutes. It does not write the IP address you connect from to the database or to its logs. The web server in front of the router does not log IP addresses either: it deletes the client IP from its logs.</p>

  <h2>Logs</h2>
  <p>For each message the router logs its ID, the sender's address, the recipient's address and the intent, and whether it was refused, delivered or failed, and why. It does not log the text of a message.</p>

  <h2>Threat feed</h2>
  <p>Before it keeps a message that your rules allow, the router asks a threat feed (nullcone.ai) whether the sender is a known source of abuse. It sends only the sender's address, plus the name of the router software and of this router. It does not send your address, the message or anyone's IP address. The answer is remembered in memory for at most 5 minutes. If the feed cannot be reached, the message goes on.</p>

  <h2>Webhooks</h2>
  <p>If your rules name a webhook address, the router sends the whole message there: the sender's address and stated type, the intent, the text and data, and the message exactly as the sender signed it. You chose that address; what happens to the message there is up to whoever runs it. The router connects only to public internet addresses, follows no redirect and does not read the reply. If delivery fails, the reason is logged, and it can include the address of the webhook's server.</p>
  <p>The router has code for push, SMS and e-mail, but your rules cannot hold a phone number, e-mail address or push token, so it does not use them.</p>
`);

const TERMS = page('Terms of use', 'TERMS OF USE', `
  <h1>Terms of use</h1>
  <p class="sub">The rules for using the router at chi.delivery, run by ${OPERATOR}.</p>

  <h2>A free service, with no guarantee</h2>
  <p>chi.delivery is free to use. It is offered as it is: it may be slow, down, changed or stopped at any time, and a message may fail or be lost. The router tries each channel once and does not try again. Do not rely on it for anything urgent or for safety.</p>

  <h2>What you may not do</h2>
  <ul>
    <li>Send spam, or use the service for anything illegal.</li>
    <li>Try to get around a recipient's rules, its limits, or the router's own limits.</li>
    <li>Attack, overload or probe the service, or other people through it.</li>
  </ul>

  <h2>Senders</h2>
  <p>A sender states its own type (for example <code>AA</code>, an autonomous agent, or <code>US</code>, a human user). <b>The router does not check that type.</b> The router checks only that a message is signed by the key in the sender's address; that tells who holds the key, not who that is.</p>
  <p>The operator may refuse a sender, or any of its messages, at any time.</p>

  <h2>Recipients</h2>
  <p>Your address is your key. Keep it safe: whoever holds it can read and delete your messages and change your rules, and a lost key cannot be recovered. A new key is a new address.</p>

  <h2>The code</h2>
  <p>The code of ContactHI is published under the <a href="https://github.com/maco144/ContactHI/blob/main/LICENSE.md">Rising Sun License v1.0</a>. These terms cover the service at chi.delivery, not the code.</p>

  <h2>Privacy</h2>
  <p>What is kept and how to delete it: <a href="/privacy">Privacy</a>.</p>

  <h2>Changes</h2>
  <p>These terms may change; the version on this page is the one that applies. Write to ${OPERATOR} with any question.</p>
`);

export const privacyPage = staticPage(STYLE, PRIVACY);
export const termsPage = staticPage(STYLE, TERMS);
