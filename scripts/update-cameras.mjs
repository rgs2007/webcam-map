// Builds data/cameras.json for every region in regions.json.
//
// Sources (all public, no API key):
//   - KanDrive (Kansas DOT traveler map, includes KC Scout cameras on the Kansas side)
//   - MoDOT Traveler map streaming feed (KC Scout live video streams)
//   - US Census TIGERweb (official city boundary, used to keep only cameras inside the city)
//
// Run with Node 20+:  node scripts/update-cameras.mjs
// Writes: data/cameras.json, data/boundaries/<region>.geojson

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = join(ROOT, 'data');
const UA = 'webcam-map (+https://github.com) GitHub Actions camera list builder';
const TIMEOUT = 45_000;

const log = (...a) => console.log('[cameras]', ...a);

async function http(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: { 'User-Agent': UA, Accept: 'application/json', ...(opts.headers || {}) },
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Non-JSON response from ${url}: ${text.slice(0, 120)}`);
  }
}

// ---------- geometry helpers ----------
function pointInRing(lon, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function pointInPolygon(lon, lat, rings) {
  if (!pointInRing(lon, lat, rings[0])) return false;
  for (let k = 1; k < rings.length; k++) if (pointInRing(lon, lat, rings[k])) return false;
  return true;
}
function pointInGeometry(lon, lat, geom) {
  if (!geom) return false;
  if (geom.type === 'Polygon') return pointInPolygon(lon, lat, geom.coordinates);
  if (geom.type === 'MultiPolygon') return geom.coordinates.some((p) => pointInPolygon(lon, lat, p));
  return false;
}
function inBbox(lon, lat, [w, s, e, n]) {
  return lon >= w && lon <= e && lat >= s && lat <= n;
}
function metersBetween(a, b) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
const round = (n) => Math.round(n * 1e6) / 1e6;

// ---------- city boundary (US Census TIGERweb) ----------
const TIGER_SERVICES = [
  'https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/Places_CouSub_ConCity_SubMCD/MapServer',
  'https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/tigerWMS_Current/MapServer',
];

async function fetchBoundary(region) {
  const where = `BASENAME='${region.placeName.replace(/'/g, "''")}' AND STATE='${region.stateFips}'`;
  let lastErr;
  for (const svc of TIGER_SERVICES) {
    try {
      const meta = await http(`${svc}?f=json`);
      const layers = (meta.layers || []).filter((l) => /^Incorporated Places$/i.test(l.name));
      for (const layer of layers) {
        const q = new URLSearchParams({ where, outFields: 'NAME,GEOID', outSR: '4326', returnGeometry: 'true', f: 'geojson' });
        const gj = await http(`${svc}/${layer.id}/query?${q}`);
        if (gj.features && gj.features.length) {
          log(`boundary for ${region.id}: ${gj.features[0].properties?.NAME} (layer ${layer.id})`);
          return { type: 'FeatureCollection', features: gj.features };
        }
      }
      lastErr = new Error(`No "Incorporated Places" match in ${svc}`);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('boundary lookup failed');
}

// ---------- KanDrive (Castle Rock 511 GraphQL) ----------
const KANDRIVE_ENDPOINTS = [
  'https://kandrive.gov/api/graphql',
  'https://www.kandrive.gov/api/graphql',
  'https://kandrive.org/api/graphql',
  'https://www.kandrive.org/api/graphql',
];
const KANDRIVE_QUERIES = [
  // Newer schema (features is a union type)
  'query MapFeatures($input: MapFeaturesArgs!) { mapFeaturesQuery(input: $input) { mapFeatures { bbox tooltip uri __typename features { ... on PointFeature { id geometry } } ... on Camera { views(limit: 8) { uri url category title } } } error { message type } } }',
  // Older schema
  'query MapFeatures($input: MapFeaturesArgs!) { mapFeaturesQuery(input: $input) { mapFeatures { bbox tooltip uri __typename features { id geometry } ... on Camera { views(limit: 8) { uri url category title } } } error { message type } } }',
];

async function fetchKanDrive(bbox) {
  const [w, s, e, n] = bbox;
  const errors = [];
  for (const endpoint of KANDRIVE_ENDPOINTS) {
    for (const query of KANDRIVE_QUERIES) {
      for (const zoom of [12, 15]) {
        try {
          const body = [{ query, variables: { input: { north: n, south: s, east: e, west: w, zoom, layerSlugs: ['normalCameras'], nonClusterableUris: ['dashboard'] } } }];
          const res = await http(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Referer: new URL(endpoint).origin + '/' },
            body: JSON.stringify(body),
          });
          const payload = Array.isArray(res) ? res[0] : res;
          if (payload.errors?.length) throw new Error(payload.errors.map((x) => x.message).join('; '));
          const mf = payload.data?.mapFeaturesQuery;
          if (mf?.error) throw new Error(mf.error.message || 'mapFeaturesQuery error');
          const feats = mf?.mapFeatures || [];
          const cams = feats.filter((f) => Array.isArray(f.views));
          const clusters = feats.length - cams.length;
          log(`KanDrive ${endpoint} zoom ${zoom}: ${cams.length} cameras, ${clusters} other features`);
          if (clusters > 0 && zoom === 12) continue; // clustered: retry zoomed in
          return { endpoint, cameras: cams.map((c) => normalizeKanDrive(c, endpoint)).filter(Boolean) };
        } catch (err) {
          errors.push(`${endpoint}: ${err.message}${err.cause ? ' / ' + (err.cause.code || err.cause.message) : ''}`);
          break; // try next query variant
        }
      }
    }
  }
  throw new Error(errors.join(' | '));
}

function normalizeKanDrive(c, endpoint) {
  let lon, lat;
  const geom = c.features?.find((f) => f?.geometry)?.geometry;
  if (geom?.type === 'Point') [lon, lat] = geom.coordinates;
  else if (Array.isArray(c.bbox) && c.bbox.length >= 2) [lon, lat] = c.bbox;
  if (typeof lat !== 'number' || typeof lon !== 'number') return null;
  const origin = new URL(endpoint).origin;
  const views = (c.views || [])
    .filter((v) => v.url)
    .map((v) => ({
      title: v.title || null,
      image: /\.(jpe?g|png|gif|webp)(\?|$)/i.test(v.url) || v.category !== 'VIDEO' ? v.url : null,
      video: /\.m3u8(\?|$)/i.test(v.url) ? v.url : null,
    }));
  if (!views.length) return null;
  const id = String(c.uri || '').replace(/^camera\//, '') || `${lat},${lon}`;
  return {
    id: `kandrive-${id}`,
    name: (c.tooltip || views[0].title || 'Traffic camera').replace(/^DMS_/, '').trim(),
    lat: round(lat),
    lon: round(lon),
    source: 'KanDrive / KC Scout',
    sourceUrl: c.uri ? `${origin}/map#${encodeURIComponent(c.uri)}` : origin,
    views,
  };
}

// ---------- MoDOT traveler map streaming feed (KC Scout live video) ----------
const MODOT_FEEDS = [
  'https://traveler.modot.org/timconfig/feed/desktop/StreamingCams2.json',
  'http://traveler.modot.org/timconfig/feed/desktop/StreamingCams2.json',
];

async function fetchModot(bbox) {
  let lastErr;
  for (const url of MODOT_FEEDS) {
    try {
      const data = await http(url);
      const list = Array.isArray(data) ? data : data.cameras || data.features || [];
      const out = [];
      for (const cam of list) {
        let lon = Number(cam.x ?? cam.lon ?? cam.longitude);
        let lat = Number(cam.y ?? cam.lat ?? cam.latitude);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
        if (Math.abs(lat) > 90) [lat, lon] = [lon, lat];
        if (!inBbox(lon, lat, bbox)) continue;
        const stream = String(cam.html || cam.url || cam.stream || '').replace(/^http:/, 'https:');
        if (!stream) continue;
        // KC Scout cameras: the MoDOT stream endpoint only works inside MoDOT's own map (403 elsewhere),
        // but KC Scout publishes a still snapshot for the same camera code.
        const code = (stream.match(/CameraStream\/([A-Za-z0-9_-]+?)(?:-LQ|-HQ)?$/) || [])[1];
        const view = code
          ? { title: null, image: `https://www.kcscout.net/TransSuite.VCS.CameraSnapshots/${code}.jpg`, video: null }
          : { title: null, image: null, video: /\.m3u8(\?|$)/i.test(stream) ? stream : null };
        if (!view.image && !view.video) continue;
        out.push({
          id: code ? `kcscout-${code}` : `modot-${round(lat)},${round(lon)}`,
          name: String(cam.location || cam.name || 'KC Scout camera').replace(/_/g, ' ').trim(),
          lat: round(lat),
          lon: round(lon),
          source: code ? 'KC Scout' : 'MoDOT',
          sourceUrl: code ? 'https://www.kcscout.net/' : 'https://traveler.modot.org/map/',
          views: [view],
        });
      }
      log(`MoDOT ${url}: ${out.length} cameras in bbox (of ${list.length})`);
      return { endpoint: url, cameras: out };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

// ---------- camera health check ----------
async function checkImage(url) {
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, Referer: 'https://github.io/' }, signal: AbortSignal.timeout(20000) });
    const type = res.headers.get('content-type') || '';
    const buf = await res.arrayBuffer();
    return res.ok && type.startsWith('image/') && buf.byteLength > 2000;
  } catch {
    return false;
  }
}

async function checkCameras(cams) {
  const online = [];
  const offline = [];
  const queue = [...cams];
  async function worker() {
    while (queue.length) {
      const cam = queue.shift();
      for (const v of cam.views) v.ok = v.image ? await checkImage(v.image) : Boolean(v.video);
      cam.views = cam.views.filter((v) => v.ok).map(({ ok, ...v }) => v);
      (cam.views.length ? online : offline).push(cam);
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker));
  log(`image check: ${online.length} online, ${offline.length} offline`);
  return { online, offline };
}

// ---------- main ----------
async function main() {
  const { regions } = JSON.parse(await readFile(join(ROOT, 'regions.json'), 'utf8'));
  await mkdir(join(DATA_DIR, 'boundaries'), { recursive: true });

  let previous = null;
  try {
    previous = JSON.parse(await readFile(join(DATA_DIR, 'cameras.json'), 'utf8'));
  } catch {}

  const outRegions = [];
  const allCameras = [];
  const sources = [];

  for (const region of regions) {
    // 1. Boundary
    let boundary = null;
    let boundarySource = 'bbox';
    try {
      boundary = await fetchBoundary(region);
      boundarySource = 'US Census TIGERweb';
      await writeFile(join(DATA_DIR, 'boundaries', `${region.id}.geojson`), JSON.stringify(boundary));
    } catch (err) {
      log(`boundary lookup failed for ${region.id}: ${err.message}`);
      try {
        boundary = JSON.parse(await readFile(join(DATA_DIR, 'boundaries', `${region.id}.geojson`), 'utf8'));
        boundarySource = 'US Census TIGERweb (cached)';
      } catch {}
      sources.push({ name: 'US Census TIGERweb', region: region.id, ok: false, error: err.message });
    }
    const geom = boundary?.features?.[0]?.geometry;
    const inside = (c) => (geom ? pointInGeometry(c.lon, c.lat, geom) : inBbox(c.lon, c.lat, region.bbox));

    // 2. Camera sources
    let cams = [];
    try {
      const kd = await fetchKanDrive(region.bbox);
      const kept = kd.cameras.filter(inside);
      sources.push({ name: 'KanDrive', region: region.id, ok: true, endpoint: kd.endpoint, fetched: kd.cameras.length, kept: kept.length });
      cams.push(...kept);
    } catch (err) {
      log(`KanDrive failed: ${err.message}`);
      sources.push({ name: 'KanDrive', region: region.id, ok: false, error: err.message });
    }
    try {
      const md = await fetchModot(region.bbox);
      const kept = md.cameras.filter(inside);
      let merged = 0;
      for (const m of kept) {
        const near = cams.find((c) => metersBetween(c, m) < 80);
        if (near) {
          const v = m.views[0];
          if (!near.views.some((x) => x.image === v.image && x.video === v.video)) near.views.push(v);
          merged++;
        } else cams.push(m);
      }
      sources.push({ name: 'KC Scout (via MoDOT camera list)', region: region.id, ok: true, endpoint: md.endpoint, fetched: md.cameras.length, kept: kept.length, mergedIntoExisting: merged });
    } catch (err) {
      log(`MoDOT failed: ${err.message}`);
      sources.push({ name: 'KC Scout (via MoDOT camera list)', region: region.id, ok: false, error: err.message });
    }

    // 3. Keep the last good list if every source failed this time
    if (!cams.length && previous) {
      const old = previous.cameras.filter((c) => c.region === region.id);
      if (old.length) {
        log(`no cameras fetched for ${region.id}; keeping ${old.length} from previous run`);
        cams = old;
      }
    }

    // 4. Test every camera image; hide cameras whose images all fail
    const checked = await checkCameras(cams);
    cams = checked.online.length ? checked.online : cams; // a failed check never empties the map
    sources.push({ name: 'Image check', region: region.id, ok: true, online: checked.online.length, offline: checked.offline.map((c) => c.name) });

    const seen = new Set();
    cams = cams
      .filter((c) => (seen.has(c.id) ? false : seen.add(c.id)))
      .map((c) => ({ ...c, region: region.id }))
      .sort((a, b) => a.name.localeCompare(b.name));

    log(`${region.name}: ${cams.length} cameras`);
    allCameras.push(...cams);
    outRegions.push({
      id: region.id,
      name: region.name,
      center: region.center,
      zoom: region.zoom,
      bbox: region.bbox,
      boundary: geom ? `data/boundaries/${region.id}.geojson` : null,
      boundarySource,
      cameraCount: cams.length,
    });
  }

  const out = { generatedAt: new Date().toISOString(), regions: outRegions, cameras: allCameras, sources };
  await writeFile(join(DATA_DIR, 'cameras.json'), JSON.stringify(out, null, 2));
  log(`wrote data/cameras.json with ${allCameras.length} cameras`);
  if (!allCameras.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
