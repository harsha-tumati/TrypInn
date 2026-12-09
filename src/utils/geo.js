// src/utils/geo.js
// A trip's startingPoint / endingPoint may be one of two shapes:
//   • a geocoded place — { name, lat, lng, placeId }  (picked from Google)
//   • a typed-only label — { name }  (captured when Maps is unavailable)
// Map markers and route endpoints can only consume the geocoded shape.
// Guard with hasCoords() before reading .lat / .lng so a typed-only label
// is never used as a coordinate — it would otherwise become {lat: undefined}.
export function hasCoords(point) {
    return !!point && Number.isFinite(point.lat) && Number.isFinite(point.lng);
}

/** Straight-line distance in km between two { lat, lng } points. */
export function haversineKm(a, b) {
    const rad = (d) => (d * Math.PI) / 180;
    const dLat = rad(b.lat - a.lat);
    const dLng = rad(b.lng - a.lng);
    const h = Math.sin(dLat / 2) ** 2
        + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 2 * 6371 * Math.asin(Math.sqrt(h));
}

/** Distance in km from a place to the nearest segment of a polyline path. */
export function kmFromPath(place, path) {
    if (!hasCoords(place) || !path?.length) return Infinity;
    if (path.length === 1) return hasCoords(path[0]) ? haversineKm(place, path[0]) : Infinity;
    const kx = 111.32 * Math.cos((place.lat * Math.PI) / 180);
    const ky = 110.57;
    let best = Infinity;
    for (let i = 0; i < path.length - 1; i++) {
        const ax = (path[i].lng - place.lng) * kx;
        const ay = (path[i].lat - place.lat) * ky;
        const bx = (path[i + 1].lng - place.lng) * kx;
        const by = (path[i + 1].lat - place.lat) * ky;
        const dx = bx - ax;
        const dy = by - ay;
        const len2 = dx * dx + dy * dy;
        const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
        best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
    }
    return best;
}
