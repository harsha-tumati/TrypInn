// Whether two places are the same one, allowing for how differently the AI
// and Google write a name: "Rock Garden of Chandigarh, Chandigarh" is the
// trip's "Rock Garden of Chandigarh"; "Suicide Point, Kalpa" is "Suicide
// Point Kalpa"; "Rakcham" is "Rakhchham Village" (spelt two ways, pinned in
// the same spot). Used to keep places already in the trip out of suggestions.

const core = (name) => (name || '')
    .split(',')[0]
    .toLowerCase()
    .replace(/^the\s+/, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

// Words that say what a place is, not which one: "Rakhchham Village" and
// "Rakcham" are compared on "rakhchham" / "rakcham".
const GENERIC = /\b(village|town|city|temple|fort|point|viewpoint|view|lake|park|garden|gardens|museum|market|valley|dam|monastery|gompa|road|trail|sign|the|of|ka|ki|ke)\b/g;
const bare = (name) => core(name).replace(GENERIC, ' ').replace(/\s+/g, '').trim();

// How alike two spellings are, 0–1 (Dice coefficient over letter pairs).
function likeness(x, y) {
    if (x.length < 2 || y.length < 2) return x === y ? 1 : 0;
    const pairs = (w) => { const m = new Map(); for (let i = 0; i < w.length - 1; i++) { const k = w.slice(i, i + 2); m.set(k, (m.get(k) || 0) + 1); } return m; };
    const px = pairs(x), py = pairs(y);
    let shared = 0;
    for (const [k, n] of px) shared += Math.min(n, py.get(k) || 0);
    return (2 * shared) / (x.length - 1 + y.length - 1);
}

function km(a, b) {
    const rad = (d) => (d * Math.PI) / 180;
    const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2
        + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
    return 2 * 6371 * Math.asin(Math.sqrt(h));
}
const located = (p) => p.lat != null && p.lng != null;

export function samePlace(a, b) {
    if (!a || !b) return false;
    const idA = a.googlePlaceId || a.placeId;
    const idB = b.googlePlaceId || b.placeId;
    if (idA && idB && idA === idB) return true;
    const x = core(a.name), y = core(b.name);
    if (!x || !y) return false;
    if (x === y) return true;
    // One name is the other plus a town ("suicide point" / "suicide point kalpa").
    const [short, long] = x.length <= y.length ? [x, y] : [y, x];
    if (short.length >= 6 && (long.startsWith(`${short} `) || long.endsWith(` ${short}`))) return true;
    // Spelt differently: alike enough on their own, or alike and pinned
    // close together. (Pins for the same village can sit several km apart:
    // the trip's "Rakhchham Village" and Google's "Rakcham" are 7.6 km off.)
    const alike = likeness(bare(a.name) || x, bare(b.name) || y);
    if (alike >= 0.85) return true;
    if (located(a) && located(b)) {
        const apart = km(a, b);
        if (apart <= 2 && alike >= 0.5) return true;
        if (apart <= 10 && alike >= 0.7) return true;
    }
    return false;
}

/** True when `place` is already one of `list`. */
export const isAmong = (place, list) => list.some(p => samePlace(place, p));
