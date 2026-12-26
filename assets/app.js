/* Webcam Map — loads data/cameras.json and shows cameras on a Leaflet map. */
(function () {
  'use strict';

  const REFRESH_MS = 30000;        // open camera snapshot refresh
  const THUMB_REFRESH_MS = 120000; // list thumbnails refresh
  const HLS_SRC = 'https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js';

  const $ = (id) => document.getElementById(id);
  const els = {
    region: $('region'), regionLabel: $('region-label'), count: $('count'), list: $('list'), empty: $('empty'),
    search: $('search'), inView: $('in-view'), updated: $('updated'), sidebar: $('sidebar'), toggleList: $('toggle-list'),
    viewer: $('viewer'), vTitle: $('v-title'), vSub: $('v-sub'), vTabs: $('v-tabs'), vImg: $('v-img'), vVideo: $('v-video'),
    vFallback: $('v-fallback'), vRefresh: $('v-refresh'), vLive: $('v-live'), vSource: $('v-source'), vClose: $('v-close'),
  };

  const state = { data: null, region: null, cams: [], markers: new Map(), active: null, viewIdx: 0, timer: null, lastLoad: 0, hls: null };

  // ---------- map ----------
  const map = L.map('map', { zoomControl: true, preferCanvas: false }).setView([38.905, -94.685], 12);
  L.tileLayer('https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png', {
    maxZoom: 19, subdomains: 'abcd',
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; <a href="https://carto.com/attributions">CARTO</a>',
  }).addTo(map);
  const cluster = L.markerClusterGroup({ showCoverageOnHover: false, maxClusterRadius: 40, disableClusteringAtZoom: 15 });
  map.addLayer(cluster);
  let boundaryLayer = null;

  const camSvg = '<svg viewBox="0 0 24 24"><path d="M3 8.5A2.5 2.5 0 0 1 5.5 6h8A2.5 2.5 0 0 1 16 8.5v7a2.5 2.5 0 0 1-2.5 2.5h-8A2.5 2.5 0 0 1 3 15.5zM16 10.5l5-3v9l-5-3z"/></svg>';
  const icon = (active) => L.divIcon({ className: '', html: `<div class="cam-marker${active ? ' active' : ''}">${camSvg}</div>`, iconSize: [28, 28], iconAnchor: [14, 14] });

  // ---------- helpers ----------
  const bust = (url) => url + (url.includes('?') ? '&' : '?') + '_=' + Math.floor(Date.now() / 15000);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const firstImage = (cam) => cam.views.find((v) => v.image)?.image || null;
  const hasVideo = (cam) => cam.views.some((v) => v.video);
  function timeAgo(iso) {
    if (!iso) return null;
    const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
    if (s < 90) return 'just now';
    if (s < 5400) return `${Math.round(s / 60)} min ago`;
    if (s < 129600) return `${Math.round(s / 3600)} h ago`;
    return new Date(iso).toLocaleDateString();
  }

  // ---------- data ----------
  async function load() {
    const res = await fetch('data/cameras.json?_=' + Date.now(), { cache: 'no-store' });
    if (!res.ok) throw new Error('Could not load camera list');
    state.data = await res.json();
    const regions = state.data.regions || [];
    els.region.innerHTML = regions.map((r) => `<option value="${esc(r.id)}">${esc(r.name)}</option>`).join('');
    els.region.hidden = regions.length < 2;
    const fromHash = new URLSearchParams(location.hash.slice(1));
    const wanted = regions.find((r) => r.id === fromHash.get('area')) || regions[0];
    if (wanted) await selectRegion(wanted.id, fromHash.get('cam'));
    els.updated.textContent = state.data.generatedAt ? `Camera list updated ${timeAgo(state.data.generatedAt)}.` : '';
  }

  async function selectRegion(id, camId) {
    const r = state.data.regions.find((x) => x.id === id);
    state.region = r;
    els.region.value = id;
    els.regionLabel.textContent = r.name;
    document.title = `Webcam Map · ${r.name}`;
    state.cams = state.data.cameras.filter((c) => c.region === id);
    els.count.textContent = state.cams.length;
    closeViewer(true);

    // boundary outline
    if (boundaryLayer) map.removeLayer(boundaryLayer);
    boundaryLayer = null;
    if (r.boundary) {
      try {
        const gj = await (await fetch(r.boundary)).json();
        boundaryLayer = L.geoJSON(gj, { interactive: false, style: { color: '#e8572a', weight: 2, opacity: .7, fillColor: '#e8572a', fillOpacity: .04, dashArray: '6 6' } }).addTo(map);
      } catch { /* outline is optional */ }
    }

    // markers
    cluster.clearLayers();
    state.markers.clear();
    for (const cam of state.cams) {
      const m = L.marker([cam.lat, cam.lon], { icon: icon(false), title: cam.name, keyboard: true });
      m.on('click', () => openCamera(cam.id));
      state.markers.set(cam.id, m);
      cluster.addLayer(m);
    }

    if (boundaryLayer) map.fitBounds(boundaryLayer.getBounds(), { padding: [20, 20] });
    else if (state.cams.length) map.fitBounds(L.latLngBounds(state.cams.map((c) => [c.lat, c.lon])), { padding: [30, 30], maxZoom: 14 });
    else if (r.center) map.setView(r.center, r.zoom || 12);

    renderList();
    if (camId && state.markers.has(camId)) openCamera(camId);
  }

  // ---------- list ----------
  function visibleCams() {
    const q = els.search.value.trim().toLowerCase();
    const bounds = els.inView.checked ? map.getBounds() : null;
    return state.cams.filter((c) => (!q || c.name.toLowerCase().includes(q)) && (!bounds || bounds.contains([c.lat, c.lon])));
  }

  function renderList() {
    const cams = visibleCams();
    if (!state.cams.length) {
      els.list.innerHTML = '';
      els.empty.hidden = false;
      els.empty.innerHTML = state.data.generatedAt
        ? 'No cameras were found for this area in the latest update. The list refreshes automatically every few hours.'
        : 'The camera list is being built for the first time. Check back in a few minutes.';
      return;
    }
    els.empty.hidden = cams.length > 0;
    els.empty.textContent = cams.length ? '' : 'No cameras match your search.';
    els.list.innerHTML = cams.map((c) => {
      const img = firstImage(c);
      return `<li class="cam-item${state.active === c.id ? ' active' : ''}" data-id="${esc(c.id)}" tabindex="0" role="button" aria-label="${esc(c.name)}">
        <div class="thumb">${img ? `<img loading="lazy" alt="" src="${esc(bust(img))}" data-src="${esc(img)}" onerror="this.remove()">` : (hasVideo(c) ? 'Live video' : 'No image')}</div>
        <div><div class="cam-name">${esc(c.name)}</div>
        <div class="cam-meta">${c.views.length > 1 ? `<span class="tag">${c.views.length} views</span>` : ''}${hasVideo(c) ? '<span class="tag live">● live</span>' : ''}</div></div>
      </li>`;
    }).join('');
  }

  els.list.addEventListener('click', (e) => {
    const li = e.target.closest('.cam-item');
    if (li) { openCamera(li.dataset.id, true); if (window.innerWidth <= 760) toggleSidebar(false); }
  });
  els.list.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.classList.contains('cam-item')) { e.preventDefault(); e.target.click(); }
  });
  els.search.addEventListener('input', renderList);
  els.inView.addEventListener('change', renderList);
  map.on('moveend', () => { if (els.inView.checked) renderList(); });
  els.region.addEventListener('change', () => { selectRegion(els.region.value); updateHash(); });

  // ---------- viewer ----------
  function openCamera(id, fly) {
    const cam = state.cams.find((c) => c.id === id);
    if (!cam) return;
    if (state.active && state.markers.get(state.active)) state.markers.get(state.active).setIcon(icon(false));
    state.active = id;
    state.viewIdx = Math.max(0, cam.views.findIndex((v) => v.image));
    const m = state.markers.get(id);
    m.setIcon(icon(true));
    if (fly) cluster.zoomToShowLayer(m, () => map.panTo(m.getLatLng()));
    document.querySelectorAll('.cam-item').forEach((li) => li.classList.toggle('active', li.dataset.id === id));

    els.viewer.hidden = false;
    els.vTitle.textContent = cam.name;
    els.vSub.textContent = cam.source;
    els.vSource.href = cam.sourceUrl || '#';
    els.vTabs.innerHTML = cam.views.length > 1
      ? cam.views.map((v, i) => `<button class="v-tab" role="tab" data-i="${i}" aria-selected="${i === state.viewIdx}">${esc(v.title || `View ${i + 1}`)}</button>`).join('')
      : '';
    showView();
    updateHash();
  }

  function showView() {
    const cam = state.cams.find((c) => c.id === state.active);
    if (!cam) return;
    const v = cam.views[state.viewIdx];
    stopVideo();
    els.vTabs.querySelectorAll('.v-tab').forEach((b) => b.setAttribute('aria-selected', String(Number(b.dataset.i) === state.viewIdx)));
    els.vLive.hidden = !v.video;
    clearInterval(state.timer);
    if (v.image) {
      els.vImg.hidden = false;
      els.vFallback.hidden = true;
      loadSnapshot(v.image);
      state.timer = setInterval(() => loadSnapshot(v.image), REFRESH_MS);
      tickRefreshLabel();
    } else if (v.video) {
      els.vImg.hidden = true;
      els.vFallback.hidden = true;
      playVideo(v.video);
    } else {
      els.vImg.hidden = true;
      els.vFallback.hidden = false;
    }
  }

  function loadSnapshot(url) {
    const img = new Image();
    img.onload = () => { els.vImg.src = img.src; els.vImg.hidden = false; els.vFallback.hidden = true; state.lastLoad = Date.now(); tickRefreshLabel(); };
    img.onerror = () => { if (!state.lastLoad || els.vImg.hidden) { els.vImg.hidden = true; els.vFallback.hidden = false; } };
    img.src = url + (url.includes('?') ? '&' : '?') + '_=' + Date.now();
    els.vImg.alt = `Latest image from ${els.vTitle.textContent}`;
  }

  function tickRefreshLabel() {
    if (!state.lastLoad || els.vImg.hidden) { els.vRefresh.textContent = 'Auto-refreshes every 30 s'; return; }
    const s = Math.round((Date.now() - state.lastLoad) / 1000);
    els.vRefresh.textContent = `Refreshed ${s < 3 ? 'now' : s + ' s ago'} · every 30 s`;
  }
  setInterval(() => { if (!els.viewer.hidden) tickRefreshLabel(); }, 1000);

  function loadHls() {
    if (window.Hls) return Promise.resolve();
    return new Promise((ok, fail) => { const s = document.createElement('script'); s.src = HLS_SRC; s.onload = ok; s.onerror = fail; document.head.appendChild(s); });
  }

  async function playVideo(src) {
    clearInterval(state.timer);
    els.vImg.hidden = true;
    els.vVideo.hidden = false;
    els.vLive.hidden = true;
    els.vRefresh.textContent = 'Live video';
    const v = els.vVideo;
    try {
      if (v.canPlayType('application/vnd.apple.mpegurl')) { v.src = src; }
      else {
        await loadHls();
        if (!window.Hls.isSupported()) throw new Error('HLS not supported');
        state.hls = new window.Hls({ liveDurationInfinity: true });
        state.hls.on(window.Hls.Events.ERROR, (_, d) => { if (d.fatal) { stopVideo(); els.vFallback.hidden = false; els.vFallback.textContent = 'Live video unavailable right now'; } });
        state.hls.loadSource(src);
        state.hls.attachMedia(v);
      }
      await v.play().catch(() => {});
    } catch {
      stopVideo();
      els.vFallback.hidden = false;
      els.vFallback.textContent = 'Live video unavailable right now';
    }
  }

  function stopVideo() {
    if (state.hls) { state.hls.destroy(); state.hls = null; }
    els.vVideo.pause();
    els.vVideo.removeAttribute('src');
    els.vVideo.load();
    els.vVideo.hidden = true;
    els.vFallback.textContent = 'Image unavailable right now';
  }

  function closeViewer(silent) {
    clearInterval(state.timer);
    stopVideo();
    if (state.active && state.markers.get(state.active)) state.markers.get(state.active).setIcon(icon(false));
    state.active = null;
    state.lastLoad = 0;
    els.vImg.removeAttribute('src');
    els.viewer.hidden = true;
    document.querySelectorAll('.cam-item.active').forEach((li) => li.classList.remove('active'));
    if (!silent) updateHash();
  }

  els.vTabs.addEventListener('click', (e) => {
    const b = e.target.closest('.v-tab');
    if (b) { state.viewIdx = Number(b.dataset.i); state.lastLoad = 0; showView(); }
  });
  els.vLive.addEventListener('click', () => {
    const cam = state.cams.find((c) => c.id === state.active);
    const v = cam && cam.views[state.viewIdx];
    if (v && v.video) playVideo(v.video);
  });
  els.vClose.addEventListener('click', () => closeViewer());
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !els.viewer.hidden) closeViewer(); });

  function updateHash() {
    const p = new URLSearchParams();
    if (state.region && state.data.regions.length > 1) p.set('area', state.region.id);
    if (state.active) p.set('cam', state.active);
    const h = p.toString();
    history.replaceState(null, '', h ? '#' + h : location.pathname + location.search);
  }

  // ---------- mobile sidebar ----------
  function toggleSidebar(open) {
    const isOpen = open ?? !els.sidebar.classList.contains('open');
    els.sidebar.classList.toggle('open', isOpen);
    els.toggleList.setAttribute('aria-expanded', String(isOpen));
    els.toggleList.textContent = isOpen ? 'Map' : 'List';
  }
  els.toggleList.addEventListener('click', () => toggleSidebar());

  // refresh list thumbnails periodically
  setInterval(() => {
    document.querySelectorAll('.thumb img[data-src]').forEach((img) => { img.src = bust(img.dataset.src); });
  }, THUMB_REFRESH_MS);

  load().catch((err) => {
    els.empty.hidden = false;
    els.empty.textContent = err.message;
  });
})();
