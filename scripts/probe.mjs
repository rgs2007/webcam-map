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

await probe('kcscout snapshot with github.io referer', `https://www.kcscout.net/TransSuite.VCS.CameraSnapshots/${camCode}.jpg`, { headers: { Referer: 'https://rgs2007.github.io/' } });
const q1 = 'query MapFeatures($input: MapFeaturesArgs!) { mapFeaturesQuery(input: $input) { mapFeatures { bbox tooltip uri __typename features { ... on PointFeature { id geometry } } ... on Camera { views(limit: 8) { uri url category title } } } error { message type } } }';
const q2 = 'query MapFeatures($input: MapFeaturesArgs!) { mapFeaturesQuery(input: $input) { mapFeatures { bbox tooltip uri __typename features { id geometry } ... on Camera { views(limit: 8) { uri url category title } } } error { message type } } }';
for (const [i, q] of [q1, q2].entries()) {
  const body = JSON.stringify([{ query: q, variables: { input: { north: 38.96, south: 38.90, east: -94.64, west: -94.72, zoom: 14, layerSlugs: ['normalCameras'], nonClusterableUris: ['dashboard'] } } }]);
  await probe(`kandrive query ${i + 1}`, 'https://kandrive.gov/api/graphql', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
}
const repo = process.env.GITHUB_REPOSITORY || 'rgs2007/webcam-map';
const [owner, name] = repo.split('/');
await probe('published site', `https://${owner.toLowerCase()}.github.io/${name}/`);
await probe('published data', `https://${owner.toLowerCase()}.github.io/${name}/data/cameras.json`);

await writeFile('data/diagnostics.json', JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
