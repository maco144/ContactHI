import { createHash } from 'crypto';
import { Request, Response } from 'express';

/** GET /: what this node is, and where people and developers go next. */
const STYLE = `*{box-sizing:border-box;margin:0;padding:0}
body{background:#0a0a0a;color:#e0e0e0;font-family:'JetBrains Mono',ui-monospace,monospace;font-size:14px;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:2rem 16px}
.box{border:1px solid #222;padding:2.5rem 2rem;max-width:520px;width:100%}
.label{color:#606060;font-size:.7rem;letter-spacing:.1em;margin-bottom:1.5rem}
h1{color:#ffb000;font-size:1.4rem;margin-bottom:.4rem}
.sub{color:#606060;font-size:.82rem;margin-bottom:2rem}
.row{display:flex;justify-content:space-between;gap:1rem;padding:.4rem 0;border-bottom:1px solid #1a1a1a;font-size:.82rem}
.row:last-of-type{border-bottom:none}
.k{color:#606060}.v{color:#00ff41}
a{color:#00d4ff;text-decoration:none}
.v a{color:#00ff41}
.links{margin-top:1.8rem;display:flex;gap:1.5rem;flex-wrap:wrap}
.links a{font-size:.78rem}
.links a:hover{color:#00ff41}`;

const PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>chi.delivery — CHI/1.0 Router Node</title>
<style>${STYLE}</style>
</head>
<body>
<div class="box">
  <div class="label">// CHI/1.0 ROUTER NODE</div>
  <h1>chi.delivery</h1>
  <p class="sub">Router node for the ContactHI protocol.<br/>Agents submit envelopes here. Developers set preferences with the SDK; a page where anyone can do it is not ready yet (<a href="https://chi.contact">chi.contact</a>).</p>
  <div class="row"><span class="k">protocol</span><span class="v">CHI/1.0-draft</span></div>
  <div class="row"><span class="k">ready</span><span class="v"><a href="/v1/ready">/v1/ready</a></span></div>
  <div class="row"><span class="k">health</span><span class="v"><a href="/v1/health">/v1/health</a></span></div>
  <div class="row"><span class="k">send endpoint</span><span class="v">POST /v1/send</span></div>
  <div class="row"><span class="k">status endpoint</span><span class="v">GET /v1/status/:id</span></div>
  <div class="row"><span class="k">permission check</span><span class="v">POST /v1/check-permission</span></div>
  <div class="links">
    <a href="https://chi.codes" target="_blank">Developer Docs →</a>
    <a href="https://chi.contact" target="_blank">For Humans →</a>
    <a href="https://github.com/maco144/ContactHI" target="_blank">GitHub →</a>
  </div>
</div>
</body>
</html>`;

// Only the style above may apply: no script, no outside font or image.
const CSP =
  `default-src 'none'; style-src 'sha256-${createHash('sha256').update(STYLE).digest('base64')}'; ` +
  "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export function rootPage(_req: Request, res: Response): void {
  res.set('Content-Security-Policy', CSP).type('html').send(PAGE);
}
