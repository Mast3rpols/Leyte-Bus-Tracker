// Coastal Highway Route: Sogod (Southern Leyte) -> Ormoc City (Leyte)
export const COASTAL_STOPS = [
  { id: 'sogod', name: 'Sogod Terminal', lat: 10.3869, lng: 124.9806 },
  { id: 'bontoc', name: 'Bontoc', lat: 10.3548, lng: 124.9682 },
  { id: 'tomas-oppus', name: 'Tomas Oppus', lat: 10.2520, lng: 124.9854 },
  { id: 'malitbog', name: 'Malitbog', lat: 10.1583, lng: 124.9998 },
  { id: 'padre-burgos', name: 'Padre Burgos', lat: 10.0361, lng: 125.0169 },
  { id: 'macrohon', name: 'Macrohon', lat: 10.0785, lng: 124.9431 },
  { id: 'maasin', name: 'Maasin City Terminal', lat: 10.1325, lng: 124.8447 },
  { id: 'matalom', name: 'Matalom', lat: 10.2831, lng: 124.7869 },
  { id: 'bato', name: 'Bato', lat: 10.3267, lng: 124.7917 },
  { id: 'hilongos', name: 'Hilongos', lat: 10.3764, lng: 124.7492 },
  { id: 'hindang', name: 'Hindang', lat: 10.4353, lng: 124.7264 },
  { id: 'inopacan', name: 'Inopacan', lat: 10.4997, lng: 124.7419 },
  { id: 'baybay', name: 'Baybay City Terminal', lat: 10.6786, lng: 124.8006 },
  { id: 'albuera', name: 'Albuera', lat: 10.9167, lng: 124.6961 },
  { id: 'ormoc', name: 'Ormoc City Terminal', lat: 11.0050, lng: 124.6075 },
];

// Shorter Inland Mountain Route: Sogod -> Mahaplag -> Baybay -> Ormoc
export const INLAND_STOPS = [
  { id: 'sogod', name: 'Sogod Terminal', lat: 10.3869, lng: 124.9806 },
  { id: 'mahaplag', name: 'Mahaplag Junction', lat: 10.6022, lng: 124.9614 },
  { id: 'baybay', name: 'Baybay City Terminal', lat: 10.6786, lng: 124.8006 },
  { id: 'albuera', name: 'Albuera', lat: 10.9167, lng: 124.6961 },
  { id: 'ormoc', name: 'Ormoc City Terminal', lat: 11.0050, lng: 124.6075 },
];

export const BUS_OPERATORS = [
  'Davao Metro Shuttle',
  'Bachelor Express',
  'Ceres / Vallacar Transit',
  'Local Bus / Mini-Bus',
  'Van / UV Express',
];

// Haversine distance in kilometers
export function getDistanceKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function findNearestStop(lat, lng, stops = COASTAL_STOPS) {
  let nearest = stops[0];
  let minDist = Infinity;
  for (const stop of stops) {
    const d = getDistanceKm(lat, lng, stop.lat, stop.lng);
    if (d < minDist) {
      minDist = d;
      nearest = stop;
    }
  }
  return { stop: nearest, distanceKm: minDist };
}

// Merge passenger pings within 100 meters moving in the same direction into 1 verified bus
export function clusterPassengerPings(pings) {
  const now = Date.now();
  const validPings = pings.filter((p) => now - p.updatedAt < 180000); // 3 min expiry
  const clusters = [];

  for (const ping of validPings) {
    let matched = false;
    for (const cluster of clusters) {
      const distMeters = getDistanceKm(ping.lat, ping.lng, cluster.lat, cluster.lng) * 1000;
      if (distMeters <= 100 && ping.direction === cluster.direction) {
        const total = cluster.passengerCount + 1;
        cluster.lat = (cluster.lat * cluster.passengerCount + ping.lat) / total;
        cluster.lng = (cluster.lng * cluster.passengerCount + ping.lng) / total;
        cluster.speedKmh = Math.max(cluster.speedKmh, ping.speedKmh || 0);
        cluster.passengerCount = total;
        cluster.updatedAt = Math.max(cluster.updatedAt, ping.updatedAt);
        if (ping.crowdLevel === 'FULL') cluster.crowdLevel = 'FULL';
        matched = true;
        break;
      }
    }
    if (!matched) {
      clusters.push({
        id: ping.id,
        operator: ping.operator,
        direction: ping.direction,
        routeVariant: ping.routeVariant || 'COASTAL',
        crowdLevel: ping.crowdLevel || 'SEATS_AVAILABLE',
        lat: ping.lat,
        lng: ping.lng,
        speedKmh: ping.speedKmh || 42,
        passengerCount: 1,
        updatedAt: ping.updatedAt,
        isSimulated: !!ping.isSimulated,
      });
    }
  }
  return clusters;
}

export function estimateEtaMinutes(bus, targetStop) {
  // Multiply straight-line distance by ~1.35 road curvature factor
  const roadKm = getDistanceKm(bus.lat, bus.lng, targetStop.lat, targetStop.lng) * 1.35;
  const effectiveSpeed = bus.speedKmh > 12 ? bus.speedKmh : 40; // fallback avg highway speed
  return Math.max(1, Math.round((roadKm / effectiveSpeed) * 60));
}
