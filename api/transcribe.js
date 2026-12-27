// Better transcripts. With the access code, the report sends each recorded answer here and
// AssemblyAI listens to it again. Its API key cannot go to the browser, so the recording
// passes through this server: a POST with the recording uploads one answer and asks for
// its transcription, a POST with ?id= says whether it is ready (a POST and not a GET,
// because browsers only send Origin to their own site on a POST). Nothing is kept: the transcript and the uploaded recording are
// deleted at AssemblyAI as soon as the text has been read.
//
// The code travels in the X-Access-Code header, because the body is the recording itself.
//
// Env, set in Vercel by the owner: ASSEMBLYAI_API_KEY, GRADE_PASSWORD.
const { counter, fail, enter, unlock } = require('./_gate');

const API = 'https://api.assemblyai.com/v2';
const MAX_BYTES = 4000000;   // Vercel stops a request at 4.5 MB; one answer is far below that
const CLIPS_PER_HOUR = 90;   // per visitor, with the right code: about four full interviews
const LANGS = ['en', 'es', 'pt', 'hi'];
// AssemblyAI's ids are UUIDs. Anything else never reaches a URL.
const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const clips = counter();

async function ask(path, init, timeoutMs) {
  try {
    const res = await fetch(API + path, { ...init, headers: { ...init.headers, authorization: process.env.ASSEMBLYAI_API_KEY }, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) { console.error('transcribe: HTTP', res.status); return null; }
    return await res.json();
  } catch (e) {
    console.error('transcribe:', e && e.name ? e.name : 'unknown');
    return null;
  }
}

// Vercel hands over a binary body as a Buffer in req.body. Anywhere else it is read from
// the request itself. Null when it is empty or over the limit.
async function readAudio(req) {
  try {
    let audio = Buffer.isBuffer(req.body) ? req.body : null;
    if (!audio) {
      const parts = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BYTES) return null;
        parts.push(chunk);
      }
      audio = Buffer.concat(parts);
    }
    return audio.length && audio.length <= MAX_BYTES ? audio : null;
  } catch (_) {
    return null;
  }
}

function send(res, body) {
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return fail(res, 405, 'input');
  const visitor = enter(req, res, { maxBytes: MAX_BYTES, keys: ['ASSEMBLYAI_API_KEY'] });
  if (!visitor) return;
  if (!unlock(res, visitor, req.headers['x-access-code'])) return;
  const query = new URL(req.url, 'http://x').searchParams;

  if (query.has('id')) {
    const id = query.get('id');
    if (!ID.test(id)) return fail(res, 400, 'input');
    const answer = await ask(`/transcript/${id}`, { method: 'GET' }, 10000);
    const status = answer && answer.status;
    if (status === 'queued' || status === 'processing') return send(res, { status: 'working' });
    if (status !== 'completed' && status !== 'error') return fail(res, 502, 'unavailable');
    await ask(`/transcript/${id}`, { method: 'DELETE' }, 10000);   // also deletes the upload
    const text = status === 'completed' && typeof answer.text === 'string' ? answer.text.trim() : '';
    return send(res, status === 'completed' ? { status: 'done', text } : { status: 'failed' });
  }

  const lang = query.get('lang') || 'en';
  if (!LANGS.includes(lang)) return fail(res, 400, 'input');
  if (clips.count(visitor.ip, visitor.now) >= CLIPS_PER_HOUR) return fail(res, 429, 'limit');
  const audio = await readAudio(req);
  if (!audio) return fail(res, 400, 'input');
  clips.add(visitor.ip, visitor.now);

  const uploaded = await ask('/upload', { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: audio }, 40000);
  const url = uploaded && uploaded.upload_url;
  if (typeof url !== 'string' || !url) return fail(res, 502, 'unavailable');
  const asked = await ask('/transcript', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ audio_url: url, language_code: lang }) }, 15000);
  const id = asked && asked.id;
  if (typeof id !== 'string' || !ID.test(id)) return fail(res, 502, 'unavailable');
  send(res, { id });
};
