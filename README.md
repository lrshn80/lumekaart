# Lumekaart

A single-page snow depth map of Estonia (in Estonian and English), built on open data from the Estonian Environment Agency (Keskkonnaagentuur).

## How it works

- The page is static: `index.html`, `style.css` and `app.js`, plus d3 in `vendor/` and the Estonia outline in `data/`. There is no build step and no server.
- The browser reads the open-data API at `keskkonnaandmed.envir.ee` directly. The API allows cross-origin requests.
  - `f_kliima_paev` with `element_kood=eq.DSND` gives snow depth, measured once a day at 06:00 UTC. The page asks for the last 5 days.
  - `f_kliima_jaam_vaatlus` gives the station coordinates.
- The page checks for new data every hour while it is open, and again when you return to the tab after an hour or more.
- The last good response is saved in `localStorage`. If the API can't be reached, the page shows that data with a warning.

### Live weather in the station popups

- Current air temperature, wind speed and weather (e.g. "Nõrk lumesadu") come from the Estonian Weather Service's live observations feed: `https://www.ilmateenistus.ee/ilma_andmed/xml/observations.php`.
- That feed doesn't allow browsers on other sites to read it (no CORS), so `.github/workflows/weather.yml` runs `scripts/fetch_weather.py` every 20 minutes. The script writes `data/weather.json` with the fetch time and commits it on every run, and each commit redeploys GitHub Pages.
- The page reloads `data/weather.json` every 10 minutes. Snow stations are matched to observation sites by name, falling back to a site within 3 km.
- Weather older than 1 hour is hidden rather than shown as if it were current.
- GitHub sometimes starts scheduled runs a few minutes late. You can also run the workflow by hand: Actions → "Update live weather" → Run workflow.

### Data rules

| Case | Handling |
|---|---|
| `vaartus` is `null`, empty, not a number or negative | Missing. The station is left off the map and listed under "Andmed puuduvad" in the footer. |
| `vaartus = 0` | Real zero, meaning no snow. Shown as 0 cm. |
| A station's newest reading is more than 1 day older than the newest reading overall | Left out (`MAX_LAG_DAYS`). |
| A station's newest reading is exactly 1 day older than the newest reading overall | Shown with a dashed outline and a "previous day reading" note. |
| The newest measurement day is older than yesterday | Amber "data is more than a day old" badge. |

The colour surface is a thin-plate spline through the station values, clipped to land. It matches each station's value exactly, with 5 cm contour lines (10 cm when depths go above 30 cm).

## Run locally

```bash
python3 -m http.server 8000
```

Then open http://localhost:8000.

## Publish on GitHub Pages

1. In the repository, go to Settings → Pages.
2. Under "Build and deployment", set Source to "Deploy from a branch", then choose the branch and `/ (root)`.
3. The site will be served at **https://lrshn80.github.io/lumekaart/**.

Pages on a private repository requires a paid GitHub plan. On a free plan, make the repository public.

## Credits

- Data: Keskkonnaagentuur, https://keskkonnaandmed.envir.ee/ (snow depth) and https://www.ilmateenistus.ee/ (live weather)
- Country outline: Natural Earth 1:10m (public domain)
- [d3](https://d3js.org/) v7 (ISC licence, see `vendor/d3.LICENSE`)
