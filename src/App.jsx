import React, { useEffect, useRef, useState, useMemo } from 'react';
import L from 'leaflet';
import { supabase, isSupabaseConfigured } from './lib/supabaseClient';
import {
  COASTAL_STOPS,
  INLAND_STOPS,
  BUS_OPERATORS,
  findNearestStop,
  clusterPassengerPings,
  estimateEtaMinutes,
} from './data/leyteRoute';

const STORAGE_KEY = 'leyte_bus_tracker_pings_v1';

function rowToPing(row) {
  return {
    id: row.id,
    operator: row.operator,
    direction: row.direction,
    routeVariant: row.route_variant || 'COASTAL',
    crowdLevel: row.crowd_level || 'SEATS_AVAILABLE',
    lat: Number(row.lat),
    lng: Number(row.lng),
    speedKmh: Number(row.speed_kmh || 0),
    updatedAt: Number(row.updated_at || Date.now()),
    isSimulated: false,
  };
}

function pingToRow(ping) {
  return {
    id: ping.id,
    operator: ping.operator,
    direction: ping.direction,
    route_variant: ping.routeVariant || 'COASTAL',
    crowd_level: ping.crowdLevel || 'SEATS_AVAILABLE',
    lat: ping.lat,
    lng: ping.lng,
    speed_kmh: ping.speedKmh || 0,
    updated_at: ping.updatedAt,
  };
}

export default function App() {
  const mapContainerRef = useRef(null);
  const mapRef = useRef(null);
  const markersLayerRef = useRef(null);
  const watchIdRef = useRef(null);
  const wakeLockRef = useRef(null);

  const [mode, setMode] = useState('WAITING'); // 'WAITING' | 'ON_BUS'
  const [directionFilter, setDirectionFilter] = useState('ALL'); // 'ALL' | 'SOGOD_TO_ORMOC' | 'ORMOC_TO_SOGOD'
  const [routeVariant, setRouteVariant] = useState('COASTAL'); // 'COASTAL' | 'INLAND'
  const [selectedStopId, setSelectedStopId] = useState('baybay');
  const [simulateBuses, setSimulateBuses] = useState(!isSupabaseConfigured);
  const [isOnline, setIsOnline] = useState(navigator.onLine);

  const [userLocation, setUserLocation] = useState(null);
  const [gpsError, setGpsError] = useState('');

  const [isSharing, setIsSharing] = useState(false);
  const [shareDirection, setShareDirection] = useState('SOGOD_TO_ORMOC');
  const [shareOperator, setShareOperator] = useState(BUS_OPERATORS[0]);
  const [shareCrowd, setShareCrowd] = useState('SEATS_AVAILABLE');
  const [mySessionId] = useState(() => 'pax-' + Math.random().toString(36).slice(2, 9));

  const [rawPings, setRawPings] = useState(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      return saved ? JSON.parse(saved) : [];
    } catch {
      return [];
    }
  });

  const [simProgress, setSimProgress] = useState(0.28);

  const activeStops = routeVariant === 'COASTAL' ? COASTAL_STOPS : INLAND_STOPS;
  const targetStop = activeStops.find((s) => s.id === selectedStopId) || activeStops[0];

  useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(rawPings));
    } catch {}
  }, [rawPings]);

  useEffect(() => {
    const onStorage = (e) => {
      if (e.key === STORAGE_KEY && e.newValue) {
        setRawPings(JSON.parse(e.newValue));
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  // Fetch & subscribe to Supabase Realtime pings
  useEffect(() => {
    if (!isSupabaseConfigured || !supabase) return;

    const cutoff = Date.now() - 180000;

    const fetchActivePings = async () => {
      const { data, error } = await supabase
        .from('active_pings')
        .select('*')
        .gte('updated_at', cutoff);

      if (!error && Array.isArray(data)) {
        const mapped = data.map(rowToPing);
        setRawPings((prev) => {
          const keptSim = prev.filter((p) => p.isSimulated);
          return [...keptSim, ...mapped];
        });
      }
    };

    fetchActivePings();
    const pollInterval = setInterval(fetchActivePings, 10000);

    const channel = supabase
      .channel('public:active_pings')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'active_pings' },
        (payload) => {
          if (payload.eventType === 'DELETE' && payload.old?.id) {
            setRawPings((prev) => prev.filter((p) => p.id !== payload.old.id));
            return;
          }
          if (payload.new?.id) {
            const incoming = rowToPing(payload.new);
            if (Date.now() - incoming.updatedAt > 180000) return;
            setRawPings((prev) => {
              const withoutId = prev.filter((p) => p.id !== incoming.id);
              return [...withoutId, incoming];
            });
          }
        }
      )
      .subscribe();

    return () => {
      clearInterval(pollInterval);
      supabase.removeChannel(channel);
    };
  }, []);

  // Simulated buses loop
  useEffect(() => {
    if (!simulateBuses) return;
    const timer = setInterval(() => {
      setSimProgress((prev) => (prev >= 0.95 ? 0.05 : prev + 0.008));
    }, 2500);
    return () => clearInterval(timer);
  }, [simulateBuses]);

  const getPointAlongStops = (stops, progress) => {
    const scaled = progress * (stops.length - 1);
    const idx = Math.min(Math.floor(scaled), stops.length - 2);
    const frac = scaled - idx;
    const a = stops[idx];
    const b = stops[idx + 1];
    return {
      lat: a.lat + (b.lat - a.lat) * frac,
      lng: a.lng + (b.lng - a.lng) * frac,
    };
  };

  const activeBuses = useMemo(() => {
    const combined = [...rawPings];
    if (simulateBuses) {
      const now = Date.now();
      const northPos = getPointAlongStops(COASTAL_STOPS, simProgress);
      const southPos = getPointAlongStops(COASTAL_STOPS, 1 - simProgress * 0.85);
      const inlandPos = getPointAlongStops(INLAND_STOPS, (simProgress + 0.2) % 0.9);

      combined.push(
        {
          id: 'sim-1',
          operator: 'Davao Metro Shuttle',
          direction: 'SOGOD_TO_ORMOC',
          routeVariant: 'COASTAL',
          crowdLevel: 'SEATS_AVAILABLE',
          lat: northPos.lat,
          lng: northPos.lng,
          speedKmh: 48,
          updatedAt: now,
          isSimulated: true,
        },
        {
          id: 'sim-2',
          operator: 'Davao Metro Shuttle',
          direction: 'SOGOD_TO_ORMOC',
          routeVariant: 'COASTAL',
          crowdLevel: 'SEATS_AVAILABLE',
          lat: northPos.lat + 0.0003,
          lng: northPos.lng + 0.0002,
          speedKmh: 48,
          updatedAt: now,
          isSimulated: true,
        },
        {
          id: 'sim-3',
          operator: 'Bachelor Express',
          direction: 'ORMOC_TO_SOGOD',
          routeVariant: 'COASTAL',
          crowdLevel: 'STANDING',
          lat: southPos.lat,
          lng: southPos.lng,
          speedKmh: 52,
          updatedAt: now,
          isSimulated: true,
        },
        {
          id: 'sim-4',
          operator: 'Ceres / Vallacar Transit',
          direction: 'SOGOD_TO_ORMOC',
          routeVariant: 'INLAND',
          crowdLevel: 'SEATS_AVAILABLE',
          lat: inlandPos.lat,
          lng: inlandPos.lng,
          speedKmh: 44,
          updatedAt: now,
          isSimulated: true,
        }
      );
    }

    return clusterPassengerPings(combined).filter((b) =>
      directionFilter === 'ALL' ? true : b.direction === directionFilter
    );
  }, [rawPings, simulateBuses, simProgress, directionFilter]);

  useEffect(() => {
    if (mapRef.current || !mapContainerRef.current) return;
    const map = L.map(mapContainerRef.current, {
      center: [10.65, 124.8],
      zoom: 9,
      zoomControl: false,
    });

    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '&copy; OpenStreetMap',
      maxZoom: 18,
    }).addTo(map);

    markersLayerRef.current = L.layerGroup().addTo(map);
    mapRef.current = map;

    return () => {
      map.remove();
      mapRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!('geolocation' in navigator)) return;
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const coords = { lat: pos.coords.latitude, lng: pos.coords.longitude };
        setUserLocation(coords);
        const nearest = findNearestStop(coords.lat, coords.lng, activeStops);
        if (nearest.distanceKm < 50) {
          setSelectedStopId(nearest.stop.id);
        }
      },
      () => {},
      { enableHighAccuracy: false, timeout: 6000 }
    );
  }, []);

  useEffect(() => {
    const layer = markersLayerRef.current;
    if (!layer) return;
    layer.clearLayers();

    const latLngs = activeStops.map((s) => [s.lat, s.lng]);
    L.polyline(latLngs, {
      color: routeVariant === 'COASTAL' ? '#38bdf8' : '#a855f7',
      weight: 4,
      opacity: 0.75,
    }).addTo(layer);

    activeStops.forEach((stop) => {
      const isSelected = stop.id === selectedStopId;
      L.circleMarker([stop.lat, stop.lng], {
        radius: isSelected ? 7 : 4,
        color: isSelected ? '#facc15' : '#cbd5e1',
        fillColor: isSelected ? '#eab308' : '#1e293b',
        fillOpacity: 1,
        weight: 2,
      })
        .bindPopup(`<b>${stop.name}</b>`)
        .addTo(layer);
    });

    if (userLocation) {
      L.circleMarker([userLocation.lat, userLocation.lng], {
        radius: 8,
        color: '#ffffff',
        fillColor: '#22c55e',
        fillOpacity: 1,
        weight: 3,
      })
        .bindPopup('<b>You are here</b>')
        .addTo(layer);
    }

    activeBuses.forEach((bus) => {
      const isNorth = bus.direction === 'SOGOD_TO_ORMOC';
      const badgeColor = isNorth ? '#2563eb' : '#ea580c';
      const arrow = isNorth ? '↑ Ormoc' : '↓ Sogod';

      const icon = L.divIcon({
        className: 'custom-bus-pin',
        html: `<div style="background:${badgeColor};color:#fff;padding:3px 7px;border-radius:999px;font-size:11px;font-weight:700;border:2px solid #fff;white-space:nowrap;box-shadow:0 2px 6px rgba(0,0,0,0.45);">
          🚌 ${arrow} (${bus.passengerCount})
        </div>`,
        iconSize: [96, 26],
        iconAnchor: [48, 13],
      });

      const eta = estimateEtaMinutes(bus, targetStop);
      L.marker([bus.lat, bus.lng], { icon })
        .bindPopup(
          `<div style="color:#0f172a;font-size:13px;">
            <b>${bus.operator}</b><br/>
            Route: ${isNorth ? 'Sogod → Ormoc' : 'Ormoc → Sogod'}<br/>
            Speed: ${Math.round(bus.speedKmh)} km/h<br/>
            Verified by: <b>${bus.passengerCount} passenger(s)</b><br/>
            ETA to ${targetStop.name}: <b>~${eta} mins</b>
          </div>`
        )
        .addTo(layer);
    });
  }, [activeStops, routeVariant, selectedStopId, userLocation, activeBuses, targetStop]);

  const publishPing = async (pingObj) => {
    setRawPings((prev) => {
      const others = prev.filter((p) => p.id !== pingObj.id);
      return [...others, pingObj];
    });

    if (isSupabaseConfigured && supabase && navigator.onLine) {
      await supabase.from('active_pings').upsert(pingToRow(pingObj), { onConflict: 'id' });
    }
  };

  const startSharingGps = async () => {
    setGpsError('');
    if (!('geolocation' in navigator)) {
      setGpsError('Geolocation is not supported by your browser.');
      return;
    }

    try {
      if ('wakeLock' in navigator) {
        wakeLockRef.current = await navigator.wakeLock.request('screen');
      }
    } catch {}

    setIsSharing(true);

    watchIdRef.current = navigator.geolocation.watchPosition(
      (pos) => {
        const { latitude, longitude, speed } = pos.coords;
        const speedKmh = speed != null ? Math.min(130, Math.max(0, speed * 3.6)) : 40;
        setUserLocation({ lat: latitude, lng: longitude });

        publishPing({
          id: mySessionId,
          operator: shareOperator,
          direction: shareDirection,
          routeVariant,
          crowdLevel: shareCrowd,
          lat: latitude,
          lng: longitude,
          speedKmh,
          updatedAt: Date.now(),
          isSimulated: false,
        });
      },
      (err) => {
        setGpsError(
          `GPS Error (${err.message}). Make sure Location is ON and you are on localhost or HTTPS.`
        );
        setIsSharing(false);
      },
      { enableHighAccuracy: true, maximumAge: 4000, timeout: 15000 }
    );
  };

  const stopSharingGps = async () => {
    if (watchIdRef.current !== null) {
      navigator.geolocation.clearWatch(watchIdRef.current);
      watchIdRef.current = null;
    }
    if (wakeLockRef.current) {
      wakeLockRef.current.release().catch(() => {});
      wakeLockRef.current = null;
    }
    setRawPings((prev) => prev.filter((p) => p.id !== mySessionId));
    setIsSharing(false);

    if (isSupabaseConfigured && supabase && navigator.onLine) {
      await supabase.from('active_pings').delete().eq('id', mySessionId);
    }
  };

  useEffect(() => {
    return () => {
      if (watchIdRef.current !== null) navigator.geolocation.clearWatch(watchIdRef.current);
      if (wakeLockRef.current) wakeLockRef.current.release().catch(() => {});
    };
  }, []);

  return (
    <div className="flex flex-col h-screen w-screen overflow-hidden bg-slate-950 text-slate-100 font-sans">
      <header className="px-3 py-2.5 bg-slate-900 border-b border-slate-800 flex items-center justify-between z-20">
        <div className="flex items-center gap-2">
          <div className="p-1.5 bg-sky-500/20 text-sky-400 rounded-lg text-base leading-none">
            🚌
          </div>
          <div>
            <h1 className="text-sm font-bold leading-tight">Leyte Bus Tracker</h1>
            <p className="text-[11px] text-slate-400">
              Sogod ↔ Ormoc • {isSupabaseConfigured ? 'Supabase Cloud' : 'Local Mode'}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={() => setSimulateBuses((s) => !s)}
            className={`px-2 py-1 rounded text-[11px] font-semibold border transition ${
              simulateBuses
                ? 'bg-amber-500/20 border-amber-500/50 text-amber-300'
                : 'bg-slate-800 border-slate-700 text-slate-400'
            }`}
          >
            {simulateBuses ? 'Sim: ON' : 'Sim: OFF'}
          </button>

          <span
            className={`flex items-center gap-1 text-[11px] px-2 py-1 rounded-full ${
              isOnline ? 'bg-emerald-500/15 text-emerald-400' : 'bg-rose-500/20 text-rose-400'
            }`}
          >
            {isOnline ? '● Live' : '○ Offline'}
          </span>
        </div>
      </header>

      <div className="grid grid-cols-2 gap-1.5 p-2 bg-slate-900/90 border-b border-slate-800 z-20">
        <button
          onClick={() => setMode('WAITING')}
          className={`py-2 px-3 rounded-lg text-xs font-bold flex items-center justify-center gap-1.5 transition ${
            mode === 'WAITING'
              ? 'bg-sky-600 text-white shadow'
              : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
          }`}
        >
          <span>🧭</span>
          I am Waiting (View)
        </button>

        <button
          onClick={() => setMode('ON_BUS')}
          className={`py-2 px-3 rounded-lg text-xs font-bold flex items-center justify-center gap-1.5 transition ${
            mode === 'ON_BUS'
              ? 'bg-emerald-600 text-white shadow'
              : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
          }`}
        >
          <span className={isSharing ? 'animate-ping' : ''}>📡</span>
          {isSharing ? 'Sharing Live GPS...' : 'I am On a Bus'}
        </button>
      </div>

      <div className="px-3 py-2 bg-slate-900/70 border-b border-slate-800 flex flex-wrap items-center justify-between gap-2 text-xs z-20">
        <div className="flex gap-1">
          {[
            { id: 'ALL', label: 'All' },
            { id: 'SOGOD_TO_ORMOC', label: '→ Ormoc' },
            { id: 'ORMOC_TO_SOGOD', label: '→ Sogod' },
          ].map((tab) => (
            <button
              key={tab.id}
              onClick={() => setDirectionFilter(tab.id)}
              className={`px-2.5 py-1 rounded-md font-medium ${
                directionFilter === tab.id
                  ? 'bg-slate-700 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <select
          value={routeVariant}
          onChange={(e) => setRouteVariant(e.target.value)}
          className="bg-slate-800 border border-slate-700 rounded-md px-2 py-1 text-xs text-slate-200"
        >
          <option value="COASTAL">Coastal (Maasin–Baybay)</option>
          <option value="INLAND">Inland (Mahaplag Bypass)</option>
        </select>
      </div>

      <div className="relative flex-1 min-h-[220px]">
        <div ref={mapContainerRef} className="h-full w-full z-10" />
      </div>

      <div className="bg-slate-900 border-t border-slate-800 p-3 max-h-[44vh] overflow-y-auto z-20">
        {mode === 'WAITING' ? (
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <label className="text-xs text-slate-400 flex items-center gap-1">
                <span>📍</span>
                My Stop:
              </label>
              <select
                value={selectedStopId}
                onChange={(e) => setSelectedStopId(e.target.value)}
                className="flex-1 bg-slate-800 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs font-semibold text-white"
              >
                {activeStops.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </div>

            {activeBuses.length === 0 ? (
              <p className="text-xs text-slate-400 text-center py-4">
                No active passenger-tracked buses on this filter right now.
              </p>
            ) : (
              <div className="space-y-2">
                {activeBuses.map((bus) => {
                  const isNorth = bus.direction === 'SOGOD_TO_ORMOC';
                  const eta = estimateEtaMinutes(bus, targetStop);
                  const secAgo = Math.max(1, Math.round((Date.now() - bus.updatedAt) / 1000));
                  return (
                    <div
                      key={bus.id}
                      onClick={() => mapRef.current?.flyTo([bus.lat, bus.lng], 13)}
                      className="p-2.5 rounded-xl bg-slate-800/90 border border-slate-700/80 flex items-center justify-between active:scale-[0.99] cursor-pointer"
                    >
                      <div className="space-y-1">
                        <div className="flex items-center gap-1.5">
                          <span
                            className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                              isNorth
                                ? 'bg-blue-500/20 text-blue-300 border border-blue-500/40'
                                : 'bg-orange-500/20 text-orange-300 border border-orange-500/40'
                            }`}
                          >
                            {isNorth ? 'SOGOD → ORMOC' : 'ORMOC → SOGOD'}
                          </span>
                          <span className="text-[11px] text-emerald-400 flex items-center gap-0.5 font-medium">
                            ✓ {bus.passengerCount} pax
                          </span>
                        </div>
                        <div className="text-xs font-bold text-white">{bus.operator}</div>
                        <div className="text-[11px] text-slate-400 flex items-center gap-2">
                          <span>{Math.round(bus.speedKmh)} km/h</span>
                          <span>•</span>
                          <span>{bus.crowdLevel.replace('_', ' ')}</span>
                          <span>•</span>
                          <span>{secAgo}s ago</span>
                        </div>
                      </div>

                      <div className="text-right pl-2">
                        <div className="text-base font-extrabold text-amber-400 flex items-center justify-end gap-1">
                          <span>⏱</span>
                          {eta}m
                        </div>
                        <div className="text-[10px] text-slate-400">to {targetStop.name}</div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : (
          <div className="space-y-2.5">
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Direction</label>
                <select
                  disabled={isSharing}
                  value={shareDirection}
                  onChange={(e) => setShareDirection(e.target.value)}
                  className="w-full bg-slate-800 border border-slate-700 rounded-lg px-2 py-1.5 text-xs"
                >
                  <option value="SOGOD_TO_ORMOC">Sogod → Ormoc</option>
                  <option value="ORMOC_TO_SOGOD">Ormoc → Sogod</option>
                </select>
              </div>

              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Bus / Shuttle</label>
                <select
                  disabled={isSharing}
                  value={shareOperator}
                  onChange={(e) => setShareOperator(e.target.value)}
                  className="w-full bg-slate-800 border border-slate-700 rounded-lg px-2 py-1.5 text-xs"
                >
                  {BUS_OPERATORS.map((op) => (
                    <option key={op} value={op}>
                      {op}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div>
              <label className="block text-[11px] text-slate-400 mb-1">
                👥 Seat Availability
              </label>
              <div className="grid grid-cols-3 gap-1.5">
                {[
                  { id: 'SEATS_AVAILABLE', label: 'Seats Open' },
                  { id: 'STANDING', label: 'Standing' },
                  { id: 'FULL', label: 'Full' },
                ].map((lvl) => (
                  <button
                    key={lvl.id}
                    type="button"
                    onClick={() => setShareCrowd(lvl.id)}
                    className={`py-1.5 rounded-lg text-xs font-semibold border ${
                      shareCrowd === lvl.id
                        ? 'bg-sky-600/30 border-sky-400 text-sky-200'
                        : 'bg-slate-800 border-slate-700 text-slate-400'
                    }`}
                  >
                    {lvl.label}
                  </button>
                ))}
              </div>
            </div>

            {gpsError && (
              <div className="p-2 rounded-lg bg-rose-500/20 border border-rose-500/40 text-[11px] text-rose-200">
                {gpsError}
              </div>
            )}

            {!isSharing ? (
              <button
                onClick={startSharingGps}
                className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs flex items-center justify-center gap-2 shadow-lg"
              >
                <span>▶</span>
                Start Broadcasting Bus GPS
              </button>
            ) : (
              <button
                onClick={stopSharingGps}
                className="w-full py-2.5 rounded-xl bg-rose-600 hover:bg-rose-500 text-white font-bold text-xs flex items-center justify-center gap-2 shadow-lg"
              >
                <span>⏹</span>
                I Got Off / Stop Sharing
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
