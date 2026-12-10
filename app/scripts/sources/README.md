# Pack source tables

Small, hand-checked tables that the pack scripts read. The boundary data itself is fetched into `scripts/.pack-sources/` (gitignored) by the scripts.

## Uttar Pradesh (`scripts/add-up-pack.mjs`)

### Ward boundaries

The ward boundaries come from the Swachh Bharat Mission (Urban) ward map: MoHUA, drawn and approved by each body's nodal officer, with records dated Oct 2021 to Jan 2025.

- It was compiled into one layer by DataMeet / ramSeraph [indianopenmaps](https://github.com/ramSeraph/indianopenmaps) under CC0 1.0.
- It is served by [bharatlas](https://bharatlas.com/view/sbm_wards), whose export API the script reads.
- The project owner first pointed to [bharatlas' Kanpur ward map](https://bharatlas.com/view/wards_kanpur). That one is DataMeet's older 58-ward Kanpur file; the Swachh Bharat map has all 110 wards.

### `up-ulbs.csv`

This file gives the name and type of each body, keyed by the map's body code.

- **Source:** each code is matched to the [Local Government Directory](https://lgdirectory.gov.in) (GODL-India), using the urban local bodies export of 08 Dec 2026 via the [ramSeraph/opendata](https://github.com/ramSeraph/opendata/releases/tag/lgd-latest) daily mirror.
- **Fallback:** where LGD has no census code, the code is matched to [CityFinance](https://cityfinance.in) (via bharatlas `cityfinance_ulbs`).
- **Conflicts:** where the map's own name contradicts both (its code belongs to another town), the map's name is kept, with its type taken from the name's suffix (NPP, NP).
- **The `from` column** records which source decided the row.

### `up-zones.json`

This file maps the zone of each ward, per Nagar Nigam, with its source. Every entry names its source.

- **Kanpur:** Kanpur Nagar Nigam's "Delimitation of Zones-2017", supplied by the project owner.
- **Prayagraj, Ghaziabad, Bareilly and Jhansi:** the Nagar Nigams' own published lists.
- **Lucknow, Varanasi, Aligarh and Ayodhya:** the map predates their 2023 re-delimitation, so the app names the corporation with no ward number.
- **Other cities:** the file records what was searched and why no zones are printed.
