// backend/src/routing/RoutingAdapter.js
// Provider-independent routing adapter (Part C).
// Initial provider: OSRM. Future providers (openrouteservice, here, google_routes)
// plug in without changing Leaflet, driver tracking, or trip progress logic.

const { haversineMeters } = require('./gpsConfig');

class RoutingAdapter {
  constructor(options = {}) {
    this.provider = (options.provider || process.env.ROUTING_PROVIDER || 'osrm').toLowerCase();
    this.osrmBaseUrl = (options.osrmBaseUrl || process.env.OSRM_BASE_URL || 'https://router.project-osrm.org').replace(/\/+$/, '');
    this.timeoutMs = Number(options.timeoutMs || process.env.ROUTING_TIMEOUT_MS || 8000);
    this.fetchFn = options.fetchFn || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
  }

  /**
   * Compute road route geometry normalized to:
   *   { provider, geometry: [[lat, lng], ...], distance_m, duration_s, fetched_at }
   */
  async computeRoute(origin, destination) {
    const startLat = Number(origin?.lat);
    const startLng = Number(origin?.lng);
    const destLat = Number(destination?.lat);
    const destLng = Number(destination?.lng);

    if (
      !Number.isFinite(startLat) || !Number.isFinite(startLng) ||
      !Number.isFinite(destLat) || !Number.isFinite(destLng)
    ) {
      throw new Error('Invalid origin or destination coordinates for routing.');
    }

    if (this.provider === 'osrm') {
      return this._fetchOsrmRoute(startLat, startLng, destLat, destLng);
    }

    // Extension points for future provider migrations
    if (['openrouteservice', 'here', 'google_routes'].includes(this.provider)) {
      throw new Error(`Routing provider '${this.provider}' adapter hook is registered but not yet configured.`);
    }

    throw new Error(`Unsupported routing provider: '${this.provider}'`);
  }

  async _fetchOsrmRoute(startLat, startLng, destLat, destLng) {
    if (!this.fetchFn) {
      throw new Error('No fetch implementation available for RoutingAdapter.');
    }

    // OSRM expects lon,lat ordering
    const url = `${this.osrmBaseUrl}/route/v1/driving/${startLng},${startLat};${destLng},${destLat}?overview=full&geometries=geojson&steps=false`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const res = await this.fetchFn(url, { method: 'GET', signal: controller.signal });
      if (!res || !res.ok) {
        const status = res ? res.status : 'NO_RESPONSE';
        throw new Error(`OSRM routing failed with status ${status}`);
      }
      const data = await res.json();
      if (!data || data.code !== 'Ok' || !Array.isArray(data.routes) || !data.routes[0]?.geometry?.coordinates) {
        throw new Error(`OSRM returned invalid route payload (${data?.code || 'unknown'})`);
      }

      const route = data.routes[0];
      // Normalize OSRM [lng, lat] GeoJSON into internal [[lat, lng], ...] format for Leaflet
      const geometry = route.geometry.coordinates
        .filter((c) => Array.isArray(c) && c.length >= 2 && Number.isFinite(Number(c[0])) && Number.isFinite(Number(c[1])))
        .map((c) => [Number(c[1]), Number(c[0])]);

      if (geometry.length < 2) {
        throw new Error('OSRM returned fewer than 2 valid route points.');
      }

      let distanceM = Number(route.distance);
      if (!Number.isFinite(distanceM) || distanceM <= 0) {
        distanceM = 0;
        for (let i = 1; i < geometry.length; i++) {
          distanceM += haversineMeters(geometry[i - 1][0], geometry[i - 1][1], geometry[i][0], geometry[i][1]);
        }
      }

      return {
        provider: 'osrm',
        geometry,
        distance_m: Math.round(distanceM * 10) / 10,
        duration_s: Number.isFinite(Number(route.duration)) ? Math.round(Number(route.duration)) : null,
        fetched_at: new Date().toISOString()
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

const defaultRoutingAdapter = new RoutingAdapter();

module.exports = {
  RoutingAdapter,
  defaultRoutingAdapter
};
