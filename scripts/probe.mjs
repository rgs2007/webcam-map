// Diagnostics: records how camera endpoints respond from the GitHub runner.
// Writes data/diagnostics.json. Safe to delete once sources are settled.
import { readFile, writeFile } from 'node:fs/promises';

const UA = 'webcam-map diagnostics';
const out = { at: new Date().toISOString(), probes: [] };

async function probe(label, url, opts = {}) {
  const r = { label, url };
  try {
    const res = await fetch(url, { redirect: 'manual', headers: { 'User-Agent': UA, Origin: 'https://rgs2007.github.io', ...(opts.headers || {}) }, method: opts.method || 'GET', body: opts.body, signal: AbortSignal.timeout(20000) });
    r.status = res.status;
    r.headers = Object.fromEntries(['content-type', 'content-length', 'location', 'access-control-allow-origin', 'server'].map((h) => [h, res.headers.get(h)]).filter(([, v]) => v));
    const buf = Buffer.from(await res.arrayBuffer());
    r.bytes = buf.length;
    r.text = /json|text|html|mpegurl|xml/i.test(r.headers['content-type'] || '') || buf.length < 2000 ? buf.toString('utf8').slice(0, 600) : `<binary ${buf.slice(0, 4).toString('hex')}>`;
  } catch (e) {
    r.error = `${e.message}${e.cause ? ' / ' + (e.cause.code || e.cause.message) : ''}`;
  }
  out.probes.push(r);
}

let cams = [];
try { cams = JSON.parse(await readFile('data/cameras.json', 'utf8')).cameras; } catch {}
const vid = cams.find((c) => c.views?.some((v) => v.video));
const streamUrl = vid?.views.find((v) => v.video).video;
const camCode = streamUrl ? streamUrl.split('/').pop().replace(/-LQ$|-HQ$/, '') : 'K035NBC-12';

if (streamUrl) await probe('modot stream endpoint', streamUrl);
if (streamUrl) await probe('modot stream endpoint (HQ)', streamUrl.replace(/-LQ$/, '-HQ'));
await probe('modot feed', 'https://traveler.modot.org/timconfig/feed/desktop/StreamingCams2.json');
for (const u of [
  `https://www.kcscout.net:444/TransSuite.VCS.CameraSnapshots/${camCode}.jpg`,
  `https://www.kcscout.net/TransSuite.VCS.CameraSnapshots/${camCode}.jpg`,
  'https://www.kcscout.net/',
  'https://kandrive.gov/',
  'https://www.kandrive.gov/',
  'https://511.kandrive.gov/',
]) await probe('get', u);
await probe('kandrive graphql', 'https://kandrive.gov/api/graphql', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '[{"query":"{ __typename }"}]' });

await writeFile('data/diagnostics.json', JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
