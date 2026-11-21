// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * Geo points: parsing, geohashes and distances.
 *
 * Points are indexed by their 12-character geohash (about 3.7cm precision). Nearby points share
 * a geohash prefix, so area queries become a few prefix scans of the index, followed by an exact
 * distance check.
 */

export interface GeoPoint {
  lat: number;
  lon: number;
}

export const GEOHASH_PRECISION = 12;
const BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';
const BASE32_INDEX = new Map([...BASE32].map((c, i) => [c, i]));
const GEOHASH = /^[0-9b-hjkmnp-z]{1,12}$/;
/** Mean Earth radius in meters (as Elasticsearch) */
const EARTH_RADIUS = 6371008.7714;
const METERS_PER_DEGREE = (Math.PI * EARTH_RADIUS) / 180;

export function geohashEncode(lat: number, lon: number, precision = GEOHASH_PRECISION): string {
  let latMin = -90, latMax = 90, lonMin = -180, lonMax = 180;
  let hash = '';
  let bit = 0;
  let ch = 0;
  let even = true;
  while (hash.length < precision) {
    if (even) {
      const mid = (lonMin + lonMax) / 2;
      if (lon >= mid) {
        ch = (ch << 1) | 1;
        lonMin = mid;
      } else {
        ch <<= 1;
        lonMax = mid;
      }
    } else {
      const mid = (latMin + latMax) / 2;
      if (lat >= mid) {
        ch = (ch << 1) | 1;
        latMin = mid;
      } else {
        ch <<= 1;
        latMax = mid;
      }
    }
    even = !even;
    if (++bit === 5) {
      hash += BASE32[ch];
      bit = 0;
      ch = 0;
    }
  }
  return hash;
}

/** Centre of a geohash cell */
export function geohashDecode(hash: string): GeoPoint {
  let latMin = -90, latMax = 90, lonMin = -180, lonMax = 180;
  let even = true;
  for (const c of hash) {
    const v = BASE32_INDEX.get(c);
    if (v === undefined) throw new Error(`Invalid geohash "${hash}"`);
    for (let b = 4; b >= 0; b--) {
      const on = (v >> b) & 1;
      if (even) {
        const mid = (lonMin + lonMax) / 2;
        if (on) lonMin = mid;
        else lonMax = mid;
      } else {
        const mid = (latMin + latMax) / 2;
        if (on) latMin = mid;
        else latMax = mid;
      }
      even = !even;
    }
  }
  return { lat: (latMin + latMax) / 2, lon: (lonMin + lonMax) / 2 };
}

/** Size of a geohash cell in degrees */
function cellSize(precision: number): { lat: number; lon: number } {
  const bits = precision * 5;
  return { lat: 180 / 2 ** Math.floor(bits / 2), lon: 360 / 2 ** Math.ceil(bits / 2) };
}

function checkPoint(lat: number, lon: number, what: string): GeoPoint {
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    throw new Error(`${what}: latitude must be -90..90 and longitude -180..180`);
  }
  return { lat, lon };
}

/**
 * One point in any of the usual forms: { lat, lon }, [lon, lat] (GeoJSON order),
 * "lat,lon", a geohash, or GeoJSON { type: "Point", coordinates: [lon, lat] }
 */
export function parseGeoPoint(value: unknown, what = 'geo point'): GeoPoint {
  if (Array.isArray(value) && value.length === 2 && value.every(n => typeof n === 'number')) {
    return checkPoint(value[1], value[0], what);
  }
  if (typeof value === 'string') {
    const parts = value.split(',');
    if (parts.length === 2) return checkPoint(Number(parts[0]), Number(parts[1]), what);
    if (GEOHASH.test(value)) return geohashDecode(value);
  }
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    if (o.type === 'Point' && Array.isArray(o.coordinates)) return parseGeoPoint(o.coordinates, what);
    const lat = Number(o.lat);
    const lon = Number(o.lon ?? o.lng);
    if (o.lat !== undefined && (o.lon !== undefined || o.lng !== undefined)) return checkPoint(lat, lon, what);
  }
  throw new Error(`${what}: expected { lat, lon }, [lon, lat], "lat,lon" or a geohash`);
}

/** One or more points (an array of points is several) */
export function parseGeoPoints(value: unknown, field: string): GeoPoint[] {
  const what = `Geo field "${field}"`;
  if (Array.isArray(value) && !(value.length === 2 && value.every(n => typeof n === 'number'))) {
    return value.filter(v => v !== null && v !== undefined).map(v => parseGeoPoint(v, what));
  }
  return [parseGeoPoint(value, what)];
}

const UNITS: Record<string, number> = {
  mm: 0.001, cm: 0.01, m: 1, km: 1000, in: 0.0254, ft: 0.3048, yd: 0.9144, mi: 1609.344, nmi: 1852,
  meters: 1, kilometers: 1000, miles: 1609.344,
};

/** "12km", "500m", "3.5mi" or a number of meters */
export function parseDistance(value: unknown): number {
  if (typeof value === 'number' && value >= 0) return value;
  const m = /^\s*([\d.]+)\s*([a-z]*)\s*$/i.exec(String(value));
  const unit = m ? UNITS[(m[2] || 'm').toLowerCase()] : undefined;
  if (!m || unit === undefined || !Number.isFinite(Number(m[1]))) throw new Error(`Invalid distance "${value}"`);
  return Number(m[1]) * unit;
}

/** Meters per unit, for sorting by distance in a unit */
export function distanceUnit(unit: string | undefined): number {
  const factor = UNITS[(unit ?? 'm').toLowerCase()];
  if (factor === undefined) throw new Error(`Unknown distance unit "${unit}"`);
  return factor;
}

/** Great-circle distance in meters */
export function haversine(a: GeoPoint, b: GeoPoint): number {
  const toRad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * toRad;
  const dLon = (b.lon - a.lon) * toRad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * toRad) * Math.cos(b.lat * toRad) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS * Math.asin(Math.min(1, Math.sqrt(h)));
}

const wrapLon = (lon: number) => ((((lon + 180) % 360) + 360) % 360) - 180;

/**
 * Geohash prefixes that together cover a circle: the finest cell size at least as big as the
 * radius, the cell holding the centre and its 8 neighbours. null = too big, scan everything.
 */
export function cellsForCircle(center: GeoPoint, radius: number): string[] | null {
  const maxLat = Math.min(89.999, Math.abs(center.lat) + radius / METERS_PER_DEGREE);
  const shrink = Math.cos((maxLat * Math.PI) / 180);
  for (let p = GEOHASH_PRECISION; p >= 1; p--) {
    const size = cellSize(p);
    if (size.lat * METERS_PER_DEGREE < radius || size.lon * METERS_PER_DEGREE * shrink < radius) continue;
    const cells = new Set<string>();
    for (const dLat of [-1, 0, 1]) {
      const lat = center.lat + dLat * size.lat;
      if (lat < -90 || lat > 90) continue;
      for (const dLon of [-1, 0, 1]) cells.add(geohashEncode(lat, wrapLon(center.lon + dLon * size.lon), p));
    }
    return [...cells];
  }
  return null;
}

/** Geohash prefixes covering a box (at most about 64 cells) */
export function cellsForBox(top: number, left: number, bottom: number, right: number): string[] {
  if (left > right) return [...cellsForBox(top, left, bottom, 180), ...cellsForBox(top, -180, bottom, right)];
  for (let p = GEOHASH_PRECISION; p >= 1; p--) {
    const size = cellSize(p);
    const lat0 = Math.floor((bottom + 90) / size.lat);
    const lat1 = Math.min(Math.floor((top + 90) / size.lat), Math.round(180 / size.lat) - 1);
    const lon0 = Math.floor((left + 180) / size.lon);
    const lon1 = Math.min(Math.floor((right + 180) / size.lon), Math.round(360 / size.lon) - 1);
    if ((lat1 - lat0 + 1) * (lon1 - lon0 + 1) > 64 && p > 1) continue;
    const cells: string[] = [];
    for (let i = lat0; i <= lat1; i++) {
      for (let j = lon0; j <= lon1; j++) {
        cells.push(geohashEncode((i + 0.5) * size.lat - 90, (j + 0.5) * size.lon - 180, p));
      }
    }
    return cells;
  }
  return [''];
}
