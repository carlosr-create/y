// Shared by the two server functions (grade, transcribe). The underscore keeps this file
// from becoming a URL of its own.
//
// Both only work with the access code (GRADE_PASSWORD), so the owner's API keys are not
// open to everyone. Nothing is stored and no code, audio or answer is ever logged.
const crypto = require('crypto');

const HOUR = 3600000;
const GUESSES_PER_HOUR = 8; // wrong codes per visitor before every try is refused

// In memory, so each server instance counts on its own and a restart forgets. It slows
// down one visitor; the hard stop is the spend limit on each API key.
function counter() {
  const hits = new Map();
  const recent = (ip, now) => (hits.get(ip) || []).filter((t) => now - t < HOUR);
  return {
    count: (ip, now) => recent(ip, now).length,
    add: (ip, now) => { if (hits.size > 5000) hits.clear(); hits.set(ip, [...recent(ip, now), now]); },
  };
}
const guesses = counter();

const same = (a, b) => {
  const x = crypto.createHash('sha256').update(a).digest();
  const y = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(x, y);
};

function fail(res, status, error) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify({ error }));
  return null;
}

// The checks every request passes before anything is read or spent: it comes from this
// site's own pages, it is not too big, and the function has its keys. Returns the visitor
// (ip, now), or null after answering with the refusal.
function enter(req, res, { maxBytes, keys }) {
  res.setHeader('Cache-Control', 'no-store');
  // Stops other sites from using this from a browser. A script can fake it: the code is the lock.
  let from = null;
  try { from = new URL(req.headers.origin).host; } catch (_) {}
  if (!from || from !== req.headers.host) return fail(res, 403, 'input');
  if (Number(req.headers['content-length'] || 0) > maxBytes) return fail(res, 413, 'input');
  if (!process.env.GRADE_PASSWORD || keys.some((k) => !process.env[k])) return fail(res, 503, 'unavailable');
  const visitor = { ip: String(req.headers['x-real-ip'] || 'unknown'), now: Date.now() };
  // Too many wrong codes: every try is refused, right or wrong, so guessing learns nothing.
  if (guesses.count(visitor.ip, visitor.now) >= GUESSES_PER_HOUR) return fail(res, 429, 'limit');
  return visitor;
}

// True when the code is the owner's. A wrong one is counted and answered with 401.
function unlock(res, visitor, code) {
  const typed = typeof code === 'string' ? code.trim() : '';
  if (typed && typed.length <= 200 && same(typed, process.env.GRADE_PASSWORD)) return true;
  guesses.add(visitor.ip, visitor.now);
  fail(res, 401, 'code');
  return false;
}

module.exports = { counter, fail, enter, unlock };
