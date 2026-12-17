/**
 * Stack-trace parsing for React 19 `_debugStack` errors. Pure: used by the
 * in-page inspector (to pick the JSX creation frame) and by unit tests.
 *
 * React 19 stores, on every element/fiber in development, an Error captured
 * when the JSX was created. Its first lines are React's own frames
 * (`react-stack-top-frame`, `exports.jsx`...); the first frame after those is
 * the function that wrote the JSX: the component's render, at the JSX line.
 */
import type { RawFrame } from './protocol';

// V8: "    at fn (url:1:2)", "    at url:1:2", "    at fn (eval at x (url:1:2), <anonymous>:3:4)"
const V8_FRAME = /^\s*at (?:(.+?) \()?(.*?):(\d+):(\d+)\)?\s*$/;
// JSC / SpiderMonkey: "fn@url:1:2"
const AT_FRAME = /^\s*(.*?)@(.*?):(\d+):(\d+)\s*$/;

/** Parse one stack line. Returns undefined for lines that are not frames. */
export function parseFrame(line: string): RawFrame | undefined {
  const v8 = V8_FRAME.exec(line);
  if (v8) {
    const [, name = '', loc, l, c] = v8;
    // Eval'd code without a sourceURL: the position is inside the eval'd text,
    // which we cannot map back to a URL.
    const file = loc.startsWith('eval at ') ? `<anonymous>` : loc;
    return { methodName: name.replace(/^async /, '').replace(/^new /, ''), file, line: Number(l), column: Number(c) };
  }
  const at = AT_FRAME.exec(line);
  if (at && !line.trim().startsWith('at ')) {
    return { methodName: at[1], file: at[2], line: Number(at[3]), column: Number(at[4]) };
  }
  return undefined;
}

export function parseStack(stack: string): RawFrame[] {
  const frames: RawFrame[] = [];
  for (const line of stack.split('\n')) {
    const f = parseFrame(line);
    if (f) frames.push(f);
  }
  return frames;
}

/** JSX factories and React internals that sit above the user's frame. */
const FACTORY = /(^|\.)(jsxs?|jsxDEV|jsxProd|createElement|cloneElement|jsxWithValidation\w*)$/;
const REACT_INTERNAL = /^(react[-_]stack[-_](top|bottom)[-_]frame|Object\.react_stack_bottom_frame|react_stack_bottom_frame)$/;

/**
 * The frame that wrote the JSX: the first frame that is not React's.
 * Returns undefined if there is none (or only anonymous eval frames).
 */
export function creationFrame(stack: string | undefined): RawFrame | undefined {
  if (!stack) return undefined;
  for (const f of parseStack(stack)) {
    if (FACTORY.test(f.methodName) || REACT_INTERNAL.test(f.methodName)) continue;
    return f;
  }
  return undefined;
}

/** True if the frame points at something symbolication can use (a real URL). */
export function isResolvable(f: RawFrame | undefined): f is RawFrame {
  return !!f && /^https?:\/\//.test(f.file);
}
