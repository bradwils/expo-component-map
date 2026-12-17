/**
 * Response rewriting done by the inspector proxy. Pure Node (zlib only).
 *
 * - HTML pages get `<script src="/__expo_map/inspector.js">`.
 * - Lazily loaded Metro bundles get a `//# sourceURL=` comment. In development
 *   Expo loads route chunks with fetch() + eval(); without a sourceURL, stack
 *   frames inside them read `eval at … <anonymous>:line:col`, which cannot be
 *   symbolicated. With it they carry the bundle URL and Metro can map them.
 * - Headers that would stop the app loading inside the VS Code panel's iframe
 *   (X-Frame-Options, CSP frame-ancestors) are dropped.
 */
import type { IncomingHttpHeaders, OutgoingHttpHeaders } from 'http';
import * as zlib from 'zlib';
import { INSPECTOR_PATH } from './protocol';

export const SCRIPT_TAG = `<script src="${INSPECTOR_PATH}" data-expo-map="inspector"></script>`;

/** Insert the inspector script tag once: before </head>, else after <body…>, else at the start. */
export function injectScriptTag(html: string, tag = SCRIPT_TAG): string {
  if (html.includes('data-expo-map="inspector"')) return html;
  const head = html.search(/<\/head\s*>/i);
  if (head >= 0) return html.slice(0, head) + tag + html.slice(head);
  const body = /<body[^>]*>/i.exec(html);
  if (body) return html.slice(0, body.index + body[0].length) + tag + html.slice(body.index + body[0].length);
  return tag + html;
}

/** Append `//# sourceURL=` unless the script already names itself. */
export function appendSourceUrl(js: string, url: string): string {
  if (/\/\/[#@] sourceURL=/.test(js.slice(-4096))) return js;
  return `${js}\n//# sourceURL=${url}\n`;
}

export type Rewrite = 'html' | 'bundle' | undefined;

/** Which responses the proxy rewrites. Everything else is streamed untouched. */
export function rewriteKind(method: string | undefined, url: string, contentType: string | undefined): Rewrite {
  if (method && method !== 'GET') return undefined;
  const ct = (contentType ?? '').toLowerCase();
  if (ct.includes('text/html')) return 'html';
  // Lazy route chunks: `/src/app/(tabs)/browse.bundle?…&modulesOnly=true`.
  if (/\.bundle(\?|$)/.test(url) && /[?&]modulesOnly=true/.test(url) && ct.includes('javascript')) return 'bundle';
  return undefined;
}

export function decodeBody(body: Buffer, encoding: string | undefined): Buffer {
  switch ((encoding ?? '').trim().toLowerCase()) {
    case '':
    case 'identity':
      return body;
    case 'gzip':
    case 'x-gzip':
      return zlib.gunzipSync(body);
    case 'deflate':
      try {
        return zlib.inflateSync(body);
      } catch {
        return zlib.inflateRawSync(body);
      }
    case 'br':
      return zlib.brotliDecompressSync(body);
    default:
      throw new Error(`unsupported content-encoding ${encoding}`);
  }
}

/** Remove frame-ancestors from a CSP header value (other directives stay). */
export function stripFrameAncestors(csp: string): string {
  return csp
    .split(';')
    .map((d) => d.trim())
    .filter((d) => d && !/^frame-ancestors\b/i.test(d))
    .join('; ');
}

/** Copy upstream headers for the client, dropping ones that block framing. */
export function responseHeaders(h: IncomingHttpHeaders): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(h)) {
    if (v === undefined) continue;
    const key = k.toLowerCase();
    if (key === 'x-frame-options') continue;
    if (key === 'content-security-policy') {
      const s = stripFrameAncestors(Array.isArray(v) ? v.join(', ') : v);
      if (s) out[k] = s;
      continue;
    }
    out[k] = v;
  }
  return out;
}

/**
 * Rewrite a buffered response body. Returns the new body plus headers fixed
 * up for it (decoded, so no content-encoding; new content-length).
 */
export function rewriteBody(
  kind: Exclude<Rewrite, undefined>,
  body: Buffer,
  headers: OutgoingHttpHeaders,
  publicUrl: string,
): { body: Buffer; headers: OutgoingHttpHeaders } {
  const enc = headers['content-encoding'];
  const text = decodeBody(body, Array.isArray(enc) ? enc[0] : (enc as string | undefined)).toString('utf8');
  const next = kind === 'html' ? injectScriptTag(text) : appendSourceUrl(text, publicUrl);
  const out = Buffer.from(next, 'utf8');
  const h: OutgoingHttpHeaders = { ...headers };
  delete h['content-encoding'];
  delete h['transfer-encoding'];
  delete h['etag'];
  h['content-length'] = String(out.length);
  return { body: out, headers: h };
}
