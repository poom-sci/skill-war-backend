// Nearest BMA health / cooling centers from data/bma_services.json (real data with a source per row).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ROOT } from '../config.js';
import { haversineKm } from '../lib/util.js';

const TYPES = ['health_center', 'cooling_center'];

export function loadServices(file, log) {
  const rows = JSON.parse(readFileSync(resolve(ROOT, file), 'utf8'));
  const ok = rows.filter((r, i) => {
    const valid = r && typeof r.name === 'string' && TYPES.includes(r.type)
      && typeof r.lat === 'number' && typeof r.lon === 'number' && typeof r.source === 'string' && r.source;
    if (!valid) log.warn('skipping invalid service row', { file, index: i });
    return valid;
  });
  if (!ok.length) log.warn('no BMA services loaded: nearest-center advice is disabled', { file });
  return ok;
}

export function createNearbyService({ config, log, services }) {
  const rows = services ?? loadServices(config.data.services_file, log);
  return {
    nearest(lat, lon, n = config.context.nearby_services) {
      return rows
        .map((r) => ({ ...r, distance_km: Math.round(haversineKm(lat, lon, r.lat, r.lon) * 10) / 10 }))
        .sort((a, b) => a.distance_km - b.distance_km)
        .slice(0, n)
        // source stays in the data file and README; it is left out here to keep the LLM prompt short
        .map(({ name, type, address, distance_km }) => ({ name, type, address, distance_km }));
    },
    count: () => rows.length,
  };
}
