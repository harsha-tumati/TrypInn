// Must-visit stops on the drive between two places, fetched ahead of time
// and kept. The itinerary starts loading every real drive of the trip in the
// background when it opens, so "Find stops on my route" (and the Plan tab's
// "See must-visits on the way") show them at once instead of a spinner.
//
// Kept in localStorage per leg, since the places along a road don't change.
// A failed fetch is forgotten, so the next click simply asks again.

import { hasCoords, haversineKm as km, kmFromPath } from './geo';

const STORE = 'trypinn_route_stops_v2'; // v2: off-route places dropped
const pending = new Map(); // key → Promise<places[]>
const MIN_KM = 25; // shorter hops (inside a town or region) have nothing "on the way"

const keyOf = (from, to) => `${(from || '').trim().toLowerCase()}→${(to || '').trim().toLowerCase()}`;

const NEAR_ROAD_KM = 30; // a short side trip off the road still counts

/**
 * The road Google would drive from `from` to `to`, as a list of points, or
 * null when Maps isn't loaded or has no route.
 */
function roadPath(from, to) {
    const maps = typeof window !== 'undefined' ? window.google?.maps : null;
    if (!maps?.DirectionsService) return Promise.resolve(null);
    return new Promise((resolve) => {
        new maps.DirectionsService().route(
            { origin: { lat: from.lat, lng: from.lng }, destination: { lat: to.lat, lng: to.lng }, travelMode: maps.TravelMode.DRIVING },
            (result, status) => {
                const path = status === 'OK' ? result.routes?.[0]?.overview_path : null;
                resolve(path?.length ? path.map(p => ({ lat: p.lat(), lng: p.lng() })) : null);
            },
        );
    });
}

/**
 * Whether a place is actually along the drive from `from` to `to`. With the
 * road known, it must be within ~30 km of it: the AI sometimes names
 * Lucknow's sights for Kanpur → Chandigarh, a road that doesn't go there.
 * Without it, going via the place may add at most 40 km (or 15% of a long
 * drive) to the straight line. Places without coordinates are kept.
 */
export function isAlongRoute(place, from, to, path = null) {
    if (!hasCoords(place)) return true;
    if (path?.length > 1) return kmFromPath(place, path) <= NEAR_ROAD_KM;
    if (!hasCoords(from) || !hasCoords(to)) return true;
    const direct = km(from, to);
    const detour = km(from, place) + km(place, to) - direct;
    return detour <= Math.max(40, direct * 0.15);
}

/** Drops places that aren't along the road from `from` to `to`. */
export async function keepAlongRoute(places, from, to) {
    if (!hasCoords(from) || !hasCoords(to)) return places;
    const path = await roadPath(from, to).catch(() => null);
    return places.filter(p => isAlongRoute(p, from, to, path));
}

function readStore() {
    try { return JSON.parse(localStorage.getItem(STORE) || '{}'); } catch { return {}; }
}

function remember(key, places) {
    try {
        const all = readStore();
        all[key] = places;
        // Keep the newest 60 legs; old trips' roads fall off.
        const keys = Object.keys(all);
        keys.slice(0, Math.max(0, keys.length - 60)).forEach(k => delete all[k]);
        localStorage.setItem(STORE, JSON.stringify(all));
    } catch { /* storage full or blocked — the in-memory copy still works */ }
}

/**
 * The drives worth asking about: from the start to the first stop, between
 * consecutive stops that aren't in the same region, and on to the end.
 * Each is { from, to } with names and coordinates.
 */
export function routeLegs(stops, start = null, end = null) {
    const points = [
        ...(hasCoords(start) ? [{ ...start, group: null }] : []),
        ...stops.filter(hasCoords),
        ...(hasCoords(end) ? [{ ...end, group: null }] : []),
    ];
    const legs = [];
    for (let i = 0; i < points.length - 1; i++) {
        const a = points[i], b = points[i + 1];
        if (a.group && a.group === b.group) continue;
        if (km(a, b) < MIN_KM) continue;
        legs.push({ from: a, to: b });
    }
    return legs;
}

async function fetchLegStops(from, to, excludeNames = []) {
    const [{ getRouteMustVisits }, { enrichPlacesWithGoogle }] = await Promise.all([
        import('../config/openai'),
        import('../services/placesService'),
    ]);
    const r = await getRouteMustVisits(from.name, to.name, excludeNames);
    const aiPlaces = r?.suggestions || [];
    if (!aiPlaces.length) return { places: [], askedNames: [] };
    // Anchored halfway between the two, wide enough to reach both.
    const near = hasCoords(from) && hasCoords(to)
        ? { lat: (from.lat + to.lat) / 2, lng: (from.lng + to.lng) / 2, km: km(from, to) }
        : null;
    const enriched = await enrichPlacesWithGoogle(aiPlaces, from.name, { near }).catch(() => aiPlaces);
    const places = await keepAlongRoute(enriched, from, to);
    return { places, askedNames: aiPlaces.map(a => a.name).filter(Boolean) };
}

/** Starts loading one leg's stops (once); resolves to them. */
export function routeStopsFor(from, to) {
    const key = keyOf(from?.name, to?.name);
    if (pending.has(key)) return pending.get(key);
    const stored = readStore()[key];
    if (Array.isArray(stored)) {
        const ready = Promise.resolve(stored);
        pending.set(key, ready);
        return ready;
    }
    const loading = (async () => {
        const { places, askedNames } = await fetchLegStops(from, to, []);
        if (!askedNames.length) throw new Error('No places came back');
        // Kept even when nothing's left: that drive simply has no stops to
        // offer, and asking again on every visit wouldn't change it.
        remember(key, places);
        return places;
    })();
    pending.set(key, loading);
    loading.catch(() => pending.delete(key));
    return loading;
}

/** Fetches additional must-visit stops along a leg, excluding already-seen names. */
export async function moreRouteStopsFor(from, to, excludeNames = []) {
    return fetchLegStops(from, to, excludeNames);
}

/** The leg's stops if they were fetched ahead, else null. */
export function prefetchedRouteStops(fromName, toName) {
    const key = keyOf(fromName, toName);
    if (pending.has(key)) return pending.get(key);
    const stored = readStore()[key];
    return Array.isArray(stored) ? Promise.resolve(stored) : null;
}

/** Warms every leg in the background, a couple at a time. */
export async function prefetchRouteLegs(legs) {
    for (let i = 0; i < legs.length; i += 2) {
        await Promise.allSettled(legs.slice(i, i + 2).map(l => routeStopsFor(l.from, l.to)));
    }
}
