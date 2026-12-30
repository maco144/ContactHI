/**
 * A real headless Chromium, driven over the DevTools protocol with Node's own
 * WebSocket: no package needed. CHROME names the binary; otherwise the one a
 * Playwright install left in ~/.cache/ms-playwright is used; otherwise a system
 * google-chrome, google-chrome-stable, chromium or chromium-browser, in that
 * order, on PATH or in /usr/bin. Without any of them the test fails and says so:
 * it never passes without a browser.
 */
import { ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';

const SYSTEM_CHROMES = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'];

/** Where to look; the defaults are this machine, a test passes fakes. */
export interface ChromeLookup {
  env?: NodeJS.ProcessEnv;
  home?: string;
  exists?: (file: string) => boolean;
  list?: (dir: string) => string[];
}

export function findChrome({
  env = process.env,
  home = homedir(),
  exists = existsSync,
  list = (dir) => (existsSync(dir) ? readdirSync(dir) : []),
}: ChromeLookup = {}): string {
  if (env.CHROME) return env.CHROME;
  const cache = path.join(home, '.cache', 'ms-playwright');
  for (const dir of list(cache).sort().reverse()) {
    for (const bin of ['chrome-linux64/chrome', 'chrome-linux/headless_shell', 'chrome-headless-shell-linux64/chrome-headless-shell']) {
      if (exists(path.join(cache, dir, bin))) return path.join(cache, dir, bin);
    }
  }
  const dirs = [...(env.PATH ?? '').split(path.delimiter).filter(Boolean), '/usr/bin'];
  for (const name of SYSTEM_CHROMES) {
    for (const dir of dirs) {
      if (exists(path.join(dir, name))) return path.join(dir, name);
    }
  }
  throw new Error('No Chromium found for the browser tests: set CHROME to a Chrome or Chromium binary.');
}

export class Browser {
  private constructor(private proc: ChildProcess, private port: number, private profile: string) {}

  static async launch(): Promise<Browser> {
    const profile = mkdtempSync(path.join(tmpdir(), 'chi-me-'));
    const proc = spawn(findChrome(), [
      '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run',
      '--no-default-browser-check', '--disable-gpu', '--no-sandbox', 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    const port = await new Promise<number>((resolve, reject) => {
      let err = '';
      proc.stderr!.on('data', (d) => {
        err += d;
        const m = /DevTools listening on ws:\/\/[^:]+:(\d+)\//.exec(err);
        if (m) resolve(Number(m[1]));
      });
      proc.on('exit', () => reject(new Error(`Chromium exited: ${err.slice(-500)}`)));
    });
    return new Browser(proc, port, profile);
  }

  async page(width = 390, height = 800): Promise<Page> {
    const res = await fetch(`http://127.0.0.1:${this.port}/json/new?about:blank`, { method: 'PUT' });
    const { webSocketDebuggerUrl } = (await res.json()) as { webSocketDebuggerUrl: string };
    const page = await Page.open(webSocketDebuggerUrl);
    await page.send('Page.enable');
    await page.send('Runtime.enable');
    await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 600 });
    return page;
  }

  close(): void {
    this.proc.kill('SIGKILL');
    rmSync(this.profile, { recursive: true, force: true });
  }
}

export class Page {
  private next = 1;
  private waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  /** Text of every confirm() the page asked; `answer` is what the person clicks. */
  dialogs: string[] = [];
  answer = true;
  errors: string[] = [];

  private constructor(private ws: WebSocket) {
    ws.onmessage = (e) => {
      const msg = JSON.parse(String(e.data));
      if (msg.id) {
        const w = this.waiting.get(msg.id)!;
        this.waiting.delete(msg.id);
        if (msg.error) w.reject(new Error(msg.error.message));
        else w.resolve(msg.result);
      } else if (msg.method === 'Page.javascriptDialogOpening') {
        this.dialogs.push(msg.params.message);
        void this.send('Page.handleJavaScriptDialog', { accept: this.answer });
      } else if (msg.method === 'Runtime.exceptionThrown') {
        this.errors.push(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text);
      }
    };
  }

  static open(url: string): Promise<Page> {
    const ws = new WebSocket(url);
    return new Promise((resolve, reject) => {
      ws.onopen = () => resolve(new Page(ws));
      ws.onerror = () => reject(new Error('Could not connect to Chromium'));
    });
  }

  send(method: string, params: object = {}): Promise<any> {
    const id = this.next++;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.waiting.set(id, { resolve, reject }));
  }

  /** The value of `expression` in the page (awaited). */
  async eval<T = any>(expression: string): Promise<T> {
    const { result, exceptionDetails } = await this.send('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true,
    });
    if (exceptionDetails) throw new Error(`${expression}: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
    return result.value;
  }

  async goto(url: string): Promise<void> {
    const loaded = new Promise<void>((resolve) => {
      const prev = this.ws.onmessage!;
      this.ws.onmessage = (e) => {
        prev.call(this.ws, e);
        if (JSON.parse(String(e.data)).method === 'Page.loadEventFired') {
          this.ws.onmessage = prev;
          resolve();
        }
      };
    });
    await this.send('Page.navigate', { url });
    await loaded;
  }

  /** Waits until `expression` is truthy in the page. */
  async until(expression: string, ms = 5000): Promise<any> {
    const end = Date.now() + ms;
    for (;;) {
      const v = await this.eval(expression).catch(() => undefined);
      if (v) return v;
      if (Date.now() > end) throw new Error(`Timed out waiting for: ${expression}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  /** Focuses `selector` and presses Enter, as a keyboard user does. */
  async press(selector: string): Promise<void> {
    await this.eval(`document.querySelector(${JSON.stringify(selector)}).focus()`);
    for (const type of ['keyDown', 'keyUp']) {
      await this.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...(type === 'keyDown' && { text: '\r' }) });
    }
  }

  /** Types `text` into the focused field. */
  async type(text: string): Promise<void> {
    await this.send('Input.insertText', { text });
  }

  close(): void {
    this.ws.close();
  }
}
