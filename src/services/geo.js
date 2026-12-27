import { redis } from '../redis.js';
import { config } from '../config.js';

const GEO = 'riders:geo';     // rider positions
const SEEN = 'riders:seen';   // rider id -> last ping (ms)
export const activeKey = (riderId) => `rider:${riderId}:orders`;
export const posKey = (riderId) => `rider:${riderId}:pos`;

export async function recordPing(riderId, lat, lng) {
  const at = Date.now();
  const replies = await redis.multi()
    .geoadd(GEO, lng, lat, riderId)
    .zadd(SEEN, at, riderId)
    .set(posKey(riderId), JSON.stringify({ lat, lng, at }), 'EX', config.riderOfflineSec)
    .smembers(activeKey(riderId))
    .exec();
  return { at, orderIds: replies[3][1] };
}

export async function position(riderId) {
  const raw = await redis.get(posKey(riderId));
  return raw ? JSON.parse(raw) : null;
}

/** Online riders within the radius, nearest first. */
export async function nearbyRiders(lat, lng) {
  const found = await redis.geosearch(GEO, 'FROMLONLAT', lng, lat, 'BYRADIUS', config.radiusKm, 'km', 'ASC', 'COUNT', 200);
  if (!found.length) return [];
  const seen = await redis.zmscore(SEEN, ...found);
  const cutoff = Date.now() - config.riderOfflineSec * 1000;
  return found.filter((_, i) => Number(seen[i]) >= cutoff);
}

export async function pruneOffline() {
  const cutoff = Date.now() - config.riderOfflineSec * 1000;
  const stale = await redis.zrangebyscore(SEEN, '-inf', cutoff, 'LIMIT', 0, 1000);
  if (stale.length) await redis.multi().zrem(GEO, ...stale).zrem(SEEN, ...stale).exec();
}

export function km(a, b) {
  const rad = (d) => (d * Math.PI) / 180;
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}
