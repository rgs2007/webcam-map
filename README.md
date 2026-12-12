# Webcam Map

A map of public webcams, starting with **Overland Park, Kansas**. Live site: https://rgs2007.github.io/webcam-map/

Click a camera on the map (or in the list) to see its latest image. Images refresh every 30 seconds; cameras that also have a live stream show a **Live video** button.

## How it works

- `scripts/update-cameras.mjs` builds `data/cameras.json`:
  - pulls cameras from **KanDrive** (Kansas DOT's traveler map, which includes KC Scout's Kansas-side cameras) and KC Scout live streams from the **MoDOT Traveler** feed;
  - downloads the official **Overland Park city boundary** from the US Census TIGERweb service and keeps only cameras inside it.
- `.github/workflows/publish.yml` runs that script on every push to `main` and every 6 hours, then publishes the site to the `gh-pages` branch (served by GitHub Pages). If every source is down, the last good camera list is kept.
- The page (`index.html`, `assets/`) is plain HTML/JS using Leaflet. No build step and no API keys.

## Add another city

Add an entry to `regions.json`, for example:

```json
{
  "id": "olathe-ks",
  "name": "Olathe, KS",
  "state": "KS",
  "stateFips": "20",
  "placeName": "Olathe",
  "bbox": [-94.90, 38.78, -94.70, 38.95],
  "center": [38.88, -94.80],
  "zoom": 12
}
```

`placeName` must match the Census name of the city, `stateFips` is the state's FIPS code (Kansas = 20, Missouri = 29), and `bbox` is `[west, south, east, north]` around the city. Commit to `main` and the workflow does the rest. With more than one region, an area picker appears in the header.

Cameras outside Kansas would need another source added to the script (KanDrive only covers Kansas).

## Run locally

```sh
node scripts/update-cameras.mjs   # Node 20+
python3 -m http.server            # then open http://localhost:8000
```

Camera images belong to KDOT, KC Scout and MoDOT and are shown from their public feeds.
