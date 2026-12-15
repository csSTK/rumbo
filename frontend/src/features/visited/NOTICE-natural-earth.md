# Natural Earth country shapes

`countries110m.json` is derived from Natural Earth "Admin 0 - Countries", 1:110m scale, version 4.1.0
(https://www.naturalearthdata.com/downloads/110m-cultural-vectors/). Natural Earth is in the public
domain (https://www.naturalearthdata.com/about/terms-of-use/); no attribution is required, it is
given here as a courtesy.

How the file was made (one-off, not part of the build):

- Source: the `world-atlas@2.0.2` npm package (`countries-110m.json`, TopoJSON redistribution of
  Natural Earth 4.1.0), converted to GeoJSON with `topojson-client`.
- Properties reduced to `code` (ISO 3166-1 alpha-2, from the feature's ISO numeric id) and `name`.
- Entries without an id: Kosovo is `XK` (what `country_for_point` in
  `backend/src/rumbo/integrations/country.py` returns), Northern Cyprus is merged into `CY` and
  Somaliland into `SO`, so every code is unique and none is `-99`.
- Coordinates rounded to 2 decimals (about 1 km), consecutive duplicates removed.

The file is loaded only through `loadCountryShapes()` (dynamic import, own chunk, excluded from the
Workbox precache in `frontend/vite.config.ts`).
