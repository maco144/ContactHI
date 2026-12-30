import { createHash } from 'crypto';
import { Request, Response } from 'express';

/**
 * A handler for a page with one `<style>` block and nothing else: its CSP allows
 * that style by hash, and no script, outside font or image.
 */
export function staticPage(style: string, html: string): (req: Request, res: Response) => void {
  const csp =
    `default-src 'none'; style-src 'sha256-${createHash('sha256').update(style).digest('base64')}'; ` +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
  return (_req, res) => {
    res.set('Content-Security-Policy', csp).type('html').send(html);
  };
}
