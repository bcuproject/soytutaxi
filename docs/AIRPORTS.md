# Airports

Every airport is configuration in the database, not code. An airport is offered on WhatsApp, by Sofía on the phone,
on the booking page, on the flights board and in dispatch as soon as it has:

1. a row in `airports` (with the settings below),
2. its zones in `zones`, with `city` equal to the airport's `city`,
3. fares in `fare_rules` for each zone, vehicle and direction (`from_airport` and `to_airport`).

An airport only serves the zones of its own city. A Mendoza address is never priced from Ezeiza: the quote returns
`zone_not_served_from_airport`. Addresses are looked up on Google Maps in the airport's city.

## Airport settings (`airports` columns)

| Column | Meaning | Example (Mendoza) |
| --- | --- | --- |
| `iata` | Airport code | `MDZ` |
| `name` | Full name, shown on the booking summary | `Aeropuerto Internacional El Plumerillo` |
| `city` | City it serves; must match its zones' `city` | `Mendoza` |
| `short_name` | WhatsApp button text, up to 20 characters | `Mendoza (MDZ)` |
| `aliases` | Words passengers use, lower case without accents. Avoid a bare city name that is also a Buenos Aires street (`cordoba`, `mendoza`) | `{mdz, el plumerillo, aeropuerto de mendoza}` |
| `meeting_point_es` / `meeting_point_en` | Where the driver waits | `Hall de arribos…` |
| `lat`, `lng` | Airport position (map pin, address search bias) | `-32.8317`, `-68.7929` |
| `arrival_buffer_minutes` | Minutes after landing the driver meets them, if the policy has no value for this code | `30` |
| `departure_lead_minutes` | Minutes before a departing flight we suggest the pickup | `120` |
| `mostly_international` | Longer check-in when the flight isn't known | `false` |
| `sort_order` | Order in lists (Buenos Aires is 10 and 20) | `40` |
| `active` | `false` hides the airport everywhere without deleting anything | `true` |

## Demo data (2 Dec)

Migration `20261202000045_more_airports.sql` adds Bariloche (BRC), Mendoza (MDZ) and Córdoba (COR) through
`app.ensure_regional_airports(operator_id)`. It creates 3 sample zones per city (rough rectangles) and demo prices
in USD (`is_demo = true`). It is idempotent.

| City | Zone | Sedan | Minivan | TaxiBus |
| --- | --- | --- | --- | --- |
| Bariloche | Bariloche Centro | 25 | 38 | 90 |
| Bariloche | Av. Bustillo (km 1 a 8) | 32 | 46 | 100 |
| Bariloche | Cerro Catedral | 40 | 55 | 120 |
| Mendoza | Mendoza Centro | 20 | 30 | 80 |
| Mendoza | Godoy Cruz | 24 | 34 | 85 |
| Mendoza | Chacras de Coria / Luján | 32 | 45 | 100 |
| Córdoba | Córdoba Centro / Nueva Córdoba | 22 | 32 | 85 |
| Córdoba | Cerro de las Rosas / Urca | 18 | 28 | 80 |
| Córdoba | Villa Carlos Paz | 55 | 75 | 150 |

Same price both ways. Before going live, replace the zones and prices with real ones, and add drivers who cover
each city.

To switch a city off: `update airports set active = false where iata = 'BRC';`

## Sofía on the phone

Sofía reads the airports and zones (with their city) from the operator facts on every call. Her Fish-hosted agent
keeps its own copy of the booking tool: after this change press **Actualizar agente** on the Central (Sofía's voice
settings) once, so the tool accepts airport codes other than EZE and AEP. New airports later need no update.
