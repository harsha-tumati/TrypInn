// src/pages/ItineraryPage.jsx
import { Fragment, useState, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useTrip } from '../context/TripContext';
import { getOptimizedRoute, computeLegDurations } from '../services/routeService';
import { hasCoords } from '../utils/geo';
import { getPlaceVisitDurations } from '../config/openai';
import { addPlaces, updatePlaceOrder, updatePlaceDuration, updateRouteConfig, updateTrip } from '../services/firestoreService';
import { useGuestMode } from '../context/GuestModeContext';
import LocationAutocomplete from '../components/LocationAutocomplete';
import { GripVertical, Clock, MapPin, ArrowRight, ChevronUp, ChevronDown, Map as MapIcon, Pencil, RotateCcw, Compass, ExternalLink } from 'lucide-react';
import { useNavigate, useParams } from 'react-router-dom';
import DraftClaimBanner from '../components/DraftClaimBanner';
import { useMapsLibrary } from '@vis.gl/react-google-maps';
import MapsProvider from '../components/MapsProvider';
import { MAPS_ENABLED } from '../config/maps';
import Modal from '../components/Modal';
import { useIsMobile } from '../hooks/useIsMobile';
import MapView from './TripDetailPage';
import PlaceThumb from '../components/PlaceThumb';
import TimePicker from '../components/TimePicker';
import { formatBestTime, isWithinBestTime } from '../utils/bestTime';
import usePageSeo from '../hooks/usePageSeo';
import { isAmong } from '../utils/placeMatch';
import { routeLegs, routeStopsFor, moreRouteStopsFor, prefetchRouteLegs } from '../utils/routeStopsPrefetch';
import { prefetchRegion } from '../utils/regionPrefetch';
import { googleMapsRouteUrl } from '../utils/googleMapsRoute';
import { findPlaceIdNear } from '../services/placesService';

const ROUTE_QUICK_TAGS = [
    { id: 'cafes', label: 'Cafes', icon: '☕', query: 'cafe' },
    { id: 'restaurants', label: 'Restaurants', icon: '🍽️', query: 'restaurant' },
    { id: 'bunks', label: 'Bunks', icon: '⛽', query: 'petrol bunk' },
    { id: 'hotels', label: 'Hotels', icon: '🏨', query: 'hotel' },
    { id: 'atms', label: 'ATMs', icon: '🏧', query: 'ATM' },
    { id: 'pharmacy', label: 'Pharmacy', icon: '💊', query: 'pharmacy' },
    { id: 'restrooms', label: 'Restrooms', icon: '🚻', query: 'restroom' },
];

// ── Keeping the schedule steady ─────────────────────────────────────────────
// Leaving this tab unmounts the page. Without help it came back blank and
// rebuilt itself — default durations, no route, then the route and AI timings
// landing a moment later — so breaks appeared, moved and vanished, and every
// edit was lost. Two things fix that:
//   • sessionState / routeCache keep everything for the session, so coming
//     back to the tab restores the page exactly, with no recalculation;
//   • the person's edits are saved on the trip (trip.schedule), so they also
//     survive a reload and reach the trip's other members.

const sessionState = new Map(); // tripId -> last state of this page
const routeCache = new Map();   // route signature -> directions result
const ROUTE_CACHE_LIMIT = 30;

const asSet = (list) => new Set(list || []);
const asFlags = (list) => Object.fromEntries((list || []).map(k => [k, true]));
const flagsOf = (obj) => Object.keys(obj || {}).filter(k => obj[k]).sort();

/** JSON with sorted keys — Firestore doesn't keep map keys in order. */
function stableJson(value) {
    if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(',')}}`;
    }
    return JSON.stringify(value ?? null);
}

// Times the person set by hand, overriding the estimates:
//   drives     — "<fromId>><toId>" → minutes behind the wheel for that leg
//   mealTimes  — break id → "HH:MM" the meal starts
//   visitTimes — place id → "HH:MM" they arrive there
const EMPTY_TIME_EDITS = { drives: {}, mealTimes: {}, visitTimes: {} };
const timeEditsOf = (t) => ({ drives: { ...(t?.drives || {}) }, mealTimes: { ...(t?.mealTimes || {}) }, visitTimes: { ...(t?.visitTimes || {}) } });
/** `base`'s calendar day at the clock time "HH:MM". */
function atClock(base, hhmm) {
    const [h, m] = hhmm.split(':').map(Number);
    const d = new Date(base);
    d.setHours(h, m, 0, 0);
    return d;
}
const toHHMM = (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

/** The schedule edits a person has made, in the shape saved on the trip. */
function scheduleOf({ dayStartTime, placeDurations, userOverrides, cancelledBreaks, deletedBreaks, manualBreaks, forcedDayBreaks, forcedDayMerges, removedNightStays, timeEdits }) {
    const durations = {};
    Object.keys(userOverrides).forEach(id => {
        if (userOverrides[id] && placeDurations[id] != null) durations[id] = placeDurations[id];
    });
    return {
        dayStartTime,
        durations,
        cancelledBreaks: flagsOf(cancelledBreaks),
        deletedBreaks: flagsOf(deletedBreaks),
        manualBreaks: manualBreaks || {},
        forcedDayBreaks: [...forcedDayBreaks].sort(),
        forcedDayMerges: [...forcedDayMerges].sort(),
        removedNightStays: [...removedNightStays].sort(),
        timeEdits: timeEditsOf(timeEdits),
    };
}

/** Page state seeded from what's saved on the trip. */
function stateFromTrip(trip) {
    const saved = trip?.schedule || {};
    const durations = saved.durations || {};
    return {
        dayStartTime: saved.dayStartTime || '09:00',
        placeDurations: { ...durations },
        userOverrides: asFlags(Object.keys(durations)),
        cancelledBreaks: asFlags(saved.cancelledBreaks),
        deletedBreaks: asFlags(saved.deletedBreaks),
        manualBreaks: saved.manualBreaks || {},
        forcedDayBreaks: asSet(saved.forcedDayBreaks),
        forcedDayMerges: asSet(saved.forcedDayMerges),
        removedNightStays: asSet(saved.removedNightStays),
        timeEdits: timeEditsOf(saved.timeEdits),
    };
}

const savedScheduleJson = (trip) => (trip ? stableJson(scheduleOf(stateFromTrip(trip))) : null);

/** Identifies a route by its stops, in order — the same stops reuse it. */
function routeSignature(places, trip) {
    const pt = (p) => (hasCoords(p) ? `${Number(p.lat).toFixed(5)},${Number(p.lng).toFixed(5)}` : '-');
    return [pt(trip?.startingPoint), ...places.filter(p => p.lat).map(p => `${p.id}:${pt(p)}`), pt(trip?.endingPoint)].join('|');
}

function rememberRoute(sig, result) {
    routeCache.set(sig, result);
    if (routeCache.size > ROUTE_CACHE_LIMIT) routeCache.delete(routeCache.keys().next().value);
}

/**
 * "Drive 14 hr 26 mins" — tap to set your own drive time for a leg; once
 * changed, a reset puts back the road estimate.
 */
function DriveTime({ minutes, expected, edited, distance, format, readOnly, onChange }) {
    const [editing, setEditing] = useState(false);
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    const set = (hours, mins) => onChange(Math.max(0, hours) * 60 + Math.min(59, Math.max(0, mins)));
    const icon = <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><polygon points="3 11 22 2 13 21 11 13 3 11"></polygon></svg>;
    const dist = distance && <span className="itin-drive-dist">({distance})</span>;

    if (readOnly) {
        return <span className="itin-drive-label">{icon} Drive {format(minutes)} {dist}</span>;
    }
    if (editing) {
        return (
            <span className="itin-drive-label itin-drive-editor">
                {icon} Drive
                <input type="number" min="0" inputMode="numeric" value={h} aria-label="Drive hours"
                    onChange={(e) => set(parseInt(e.target.value, 10) || 0, m)} />
                <span>h</span>
                <input type="number" min="0" max="59" step="5" inputMode="numeric" value={m} aria-label="Drive minutes"
                    onChange={(e) => set(h, parseInt(e.target.value, 10) || 0)} />
                <span>m</span>
                <button type="button" className="itin-drive-done" onClick={() => setEditing(false)}>Done</button>
                {edited && (
                    <button type="button" className="itin-time-reset" onClick={() => { onChange(null); setEditing(false); }}>
                        <RotateCcw size={12} aria-hidden="true" /> Reset to {format(expected)}
                    </button>
                )}
            </span>
        );
    }
    return (
        <span className="itin-drive-label">
            <button type="button" className="itin-drive-edit" onClick={() => setEditing(true)} title="Change the drive time">
                {icon} Drive {format(minutes)} <Pencil size={12} aria-hidden="true" className="itin-edit-icon" />
            </button>
            {dist}
            {edited && (
                <button type="button" className="itin-time-reset" onClick={() => onChange(null)} title={`Back to the road estimate (${format(expected)})`}>
                    <RotateCcw size={12} aria-hidden="true" /> Reset
                </button>
            )}
        </span>
    );
}

function ItineraryContent({ onOpenMap }) {
    const { selectedTrip, setSelectedTrip, places } = useTrip();
    const isGuest = useGuestMode();
    const navigate = useNavigate();
    const { tripId } = useParams();
    // Where this page starts: as it was left this session, else as saved on
    // the trip, else defaults (the trip itself may still be loading).
    const [initial] = useState(() => {
        const session = sessionState.get(tripId);
        if (session) return session;
        const trip = selectedTrip?.id === tripId ? selectedTrip : null;
        return {
            ...stateFromTrip(trip),
            aiDaysMeta: {},
            openLegs: new Set(),
            activeView: 'full',
            remoteJson: savedScheduleJson(trip),
            lastWrittenJson: null,
        };
    });
    const [activeView, setActiveView] = useState(initial.activeView); // 'full' | 0 | 1 | 2 ...
    const isMobile = useIsMobile();
    // Below 1024px the right sidebar folds into a bar under the timeline instead
    // of taking a third of a tablet's width. (isMobile still drives the
    // phone-sized spacing and type.)
    const isNarrow = useIsMobile(1024);

    // Smart Timeline States
    const [dayStartTime, setDayStartTime] = useState(initial.dayStartTime);
    const [placeDurations, setPlaceDurations] = useState(initial.placeDurations); // placeId -> duration in minutes
    // Drive legs whose breaks are expanded; all are folded by default.
    const [openLegs, setOpenLegs] = useState(initial.openLegs);
    const toggleLeg = (key) => setOpenLegs(prev => {
        const next = new Set(prev);
        if (next.has(key)) next.delete(key); else next.add(key);
        return next;
    });
    const [userOverrides, setUserOverrides] = useState(initial.userOverrides); // placeIds the user has manually edited
    const [aiDaysMeta, setAiDaysMeta] = useState(initial.aiDaysMeta); // placeId -> recommended days (from AI)
    // AI visit-length estimates are only suggestions. A stop's own
    // estimatedMinutes — the number shown and edited on the Plan tab — is what
    // the itinerary uses, so both tabs always agree.
    const [aiDurations, setAiDurations] = useState(initial.aiDurations || {}); // placeId -> AI minutes
    // Edits typed here, shown at once until the saved stop catches up.
    const [pendingDurations, setPendingDurations] = useState({});
    const [loadingDurations, setLoadingDurations] = useState(false);
    const [cancelledBreaks, setCancelledBreaks] = useState(initial.cancelledBreaks);
    const [deletedBreaks, setDeletedBreaks] = useState(initial.deletedBreaks); // breakId -> true (permanently removed)
    const [manualBreaks, setManualBreaks] = useState(initial.manualBreaks); // transitIdx -> [{id, name, type, duration}]
    const [routeState, setRouteState] = useState(null); // { sig, result } — latest route fetched here
    const [forcedDayBreaks, setForcedDayBreaks] = useState(initial.forcedDayBreaks); // placeIds forced to next day
    const [forcedDayMerges, setForcedDayMerges] = useState(initial.forcedDayMerges); // placeIds where midnight split is suppressed
    const [removedNightStays, setRemovedNightStays] = useState(initial.removedNightStays); // placeIds where hotel night-stay is manually removed
    const [timeEdits, setTimeEdits] = useState(initial.timeEdits || EMPTY_TIME_EDITS); // hand-set drive, meal and visit times
    /** Set (or with null, clear) one hand-set time. */
    const setTimeEdit = (kind, key, value) => setTimeEdits(prev => {
        const next = { ...prev[kind] };
        if (value == null || value === '') delete next[key]; else next[key] = value;
        return { ...prev, [kind]: next };
    });

    // ── Schedule sync with the trip ──────────────────────────────────────────
    // remoteJson: the saved schedule this page has caught up with.
    // lastWrittenJson: the last schedule this page saved itself.
    const [remoteJson, setRemoteJson] = useState(initial.remoteJson);
    const [lastWrittenJson, setLastWrittenJson] = useState(initial.lastWrittenJson);
    const tripReady = selectedTrip?.id === tripId;
    const currentRemoteJson = tripReady ? savedScheduleJson(selectedTrip) : null;
    if (tripReady && currentRemoteJson !== remoteJson) {
        // The saved schedule changed (first load, or another member edited
        // it). Adopt it — unless it's just our own save coming back.
        setRemoteJson(currentRemoteJson);
        if (currentRemoteJson !== lastWrittenJson) {
            const saved = stateFromTrip(selectedTrip);
            setDayStartTime(saved.dayStartTime);
            setUserOverrides(saved.userOverrides);
            // Keep AI estimates for everything the saved edits don't cover.
            setPlaceDurations(prev => {
                const next = {};
                Object.entries(prev).forEach(([id, mins]) => { if (!userOverrides[id]) next[id] = mins; });
                return { ...next, ...saved.placeDurations };
            });
            setCancelledBreaks(saved.cancelledBreaks);
            setDeletedBreaks(saved.deletedBreaks);
            setManualBreaks(saved.manualBreaks);
            setForcedDayBreaks(saved.forcedDayBreaks);
            setForcedDayMerges(saved.forcedDayMerges);
            setRemovedNightStays(saved.removedNightStays);
            setTimeEdits(saved.timeEdits);
        }
    }

    const schedule = useMemo(
        () => scheduleOf({ dayStartTime, placeDurations, userOverrides, cancelledBreaks, deletedBreaks, manualBreaks, forcedDayBreaks, forcedDayMerges, removedNightStays, timeEdits }),
        [dayStartTime, placeDurations, userOverrides, cancelledBreaks, deletedBreaks, manualBreaks, forcedDayBreaks, forcedDayMerges, removedNightStays, timeEdits],
    );
    const scheduleJson = stableJson(schedule);

    // Save edits to the trip shortly after they're made. Only once the saved
    // schedule has been read (never overwrite it with defaults), and only
    // when something actually differs from it.
    const canSave = tripReady && !isGuest && remoteJson === currentRemoteJson;
    useEffect(() => {
        if (!canSave || scheduleJson === currentRemoteJson) return;
        const t = setTimeout(() => {
            setLastWrittenJson(scheduleJson);
            updateTrip(tripId, { schedule }).catch(e => console.error('Saving the schedule failed', e));
        }, 800);
        return () => clearTimeout(t);
        // schedule is captured with scheduleJson; it carries no other changes.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [canSave, scheduleJson, currentRemoteJson, tripId]);

    const [sidebarTab, setSidebarTab] = useState(initial.sidebarTab === 'nearby' ? 'nearby' : 'onway'); // 'onway' | 'nearby'
    const [sidebarMinimized, setSidebarMinimized] = useState(true);
    const [nearbyQuery, setNearbyQuery] = useState(initial.nearbyQuery || '');
    const [activeRouteQuery, setActiveRouteQuery] = useState(
        initial.activeRouteQuery || (initial.nearbyResults?.length ? initial.nearbyQuery || '' : ''),
    );
    const [nearbyResults, setNearbyResults] = useState(initial.nearbyResults || []);
    const [loadingNearby, setLoadingNearby] = useState(false);
    const [nearbySearched, setNearbySearched] = useState(Boolean(initial.nearbyResults?.length));
    const nearbyReqRef = useRef(0);
    const routeSearchCacheRef = useRef(new Map());
    const [onWayResults, setOnWayResults] = useState(initial.onWayResults || []);
    const [onWayExcluded, setOnWayExcluded] = useState(initial.onWayExcluded || []);
    const [loadingOnWay, setLoadingOnWay] = useState(false);
    const [loadingMoreOnWay, setLoadingMoreOnWay] = useState(false);
    const [onWayError, setOnWayError] = useState(false);
    const [onWayNoMore, setOnWayNoMore] = useState(false);
    const [addingKeys, setAddingKeys] = useState(() => new Set());
    const [editingBreak, setEditingBreak] = useState(null); // { isNew, id, transitIdx, type, duration, afterDriveMinutes, maxTransitMinutes }

    // Remember the page for this session, so a tab switch restores it as is.
    useEffect(() => {
        sessionState.set(tripId, {
            dayStartTime, placeDurations, userOverrides, aiDaysMeta, aiDurations, cancelledBreaks, deletedBreaks,
            manualBreaks, forcedDayBreaks, forcedDayMerges, removedNightStays, timeEdits, openLegs, activeView,
            remoteJson, lastWrittenJson,
            sidebarTab, nearbyQuery, activeRouteQuery, nearbyResults, onWayResults, onWayExcluded,
        });
    }, [tripId, dayStartTime, placeDurations, userOverrides, aiDaysMeta, aiDurations, cancelledBreaks, deletedBreaks,
        manualBreaks, forcedDayBreaks, forcedDayMerges, removedNightStays, timeEdits, openLegs, activeView, remoteJson, lastWrittenJson,
        sidebarTab, nearbyQuery, activeRouteQuery, nearbyResults, onWayResults, onWayExcluded]);

    // Sort places by saved order. Memoised so its identity is stable across
    // renders — effects can depend on it directly without signature hacks.
    const placeOrderKey = selectedTrip?.placeOrder?.join(',') ?? '';
    // Includes each stop's minutes: a visit length changed on the Plan tab must
    // re-time the itinerary straight away, not after a reload.
    const placesKey = places.map(p => `${p.id}:${p.lat ?? ''}:${p.estimatedMinutes ?? ''}`).join(',');
    const orderedPlaces = useMemo(() => {
        const list = places.filter(p => p.lat);
        if (selectedTrip?.placeOrder) {
            list.sort((a, b) => {
                const indexA = selectedTrip.placeOrder.indexOf(a.id);
                const indexB = selectedTrip.placeOrder.indexOf(b.id);
                if (indexA === -1 && indexB === -1) return 0;
                if (indexA === -1) return 1;
                if (indexB === -1) return -1;
                return indexA - indexB;
            });
        }
        return list;
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [placesKey, placeOrderKey]);

    // A place planned twice (the hotel you come back to, a city on the way
    // there and back): id → 2 for its second visit, 3 for its third…
    const repeatVisit = useMemo(() => {
        const seen = new Map();
        const out = {};
        orderedPlaces.forEach(p => {
            const key = (p.name || '').trim().toLowerCase();
            const n = (seen.get(key) || 0) + 1;
            seen.set(key, n);
            if (n > 1) out[p.id] = n;
        });
        return out;
    }, [orderedPlaces]);
    // Regions from the Plan tab ("Kalpa", "Chandigarh"): each place in one
    // maps to its run of consecutive places there, so the timeline can open
    // each region with a small heading, as the Plan tab groups them.
    const regionOf = useMemo(() => {
        const out = {};
        let run = null;
        orderedPlaces.forEach(p => {
            const name = (p.group || '').trim();
            if (!name) { run = null; return; }
            if (!run || run.key !== name.toLowerCase()) run = { key: name.toLowerCase(), name, count: 0 };
            run.count++;
            out[p.id] = run;
        });
        return out;
    }, [orderedPlaces]);

    const visitTag = (place) => repeatVisit[place.id] ? (
        <span style={{ fontSize: 10, color: '#92400e', fontWeight: 600, background: '#fef3c7', padding: '1px 6px', borderRadius: 4, marginLeft: 8, verticalAlign: 'middle' }}>
            {repeatVisit[place.id] === 2 ? '2nd' : repeatVisit[place.id] === 3 ? '3rd' : `${repeatVisit[place.id]}th`} visit
        </span>
    ) : null;

    // The trip the sidebar's results belong to. Restored results already
    // belong to this trip, so coming back to the tab doesn't wipe them.
    const sidebarTripRef = useRef(sessionState.has(tripId) ? tripId : null);
    const onWayResultsRef = useRef(onWayResults);
    const onWayExcludedRef = useRef(onWayExcluded);
    const autoLoadedKeyRef = useRef(sessionState.has(tripId) && initial.onWayResults?.length ? `${tripId}:restored` : null);

    useEffect(() => {
        onWayResultsRef.current = onWayResults;
    }, [onWayResults]);
    useEffect(() => {
        onWayExcludedRef.current = onWayExcluded;
    }, [onWayExcluded]);

    useEffect(() => {
        if (!selectedTrip?.id) return;
        // Clear suggestions left over from a different trip
        if (sidebarTripRef.current && sidebarTripRef.current !== selectedTrip.id) {
            onWayResultsRef.current = [];
            onWayExcludedRef.current = [];
            autoLoadedKeyRef.current = null;
            setOnWayResults([]);
            setOnWayExcluded([]);
            setOnWayError(false);
            setOnWayNoMore(false);
            setLoadingOnWay(false);
            setLoadingMoreOnWay(false);
            setNearbyResults([]);
            setNearbyQuery('');
            setNearbySearched(false);
        }
        sidebarTripRef.current = selectedTrip.id;
    }, [selectedTrip?.id]);

    // The trip's real drives (start → first stop, region → region, → end).
    // Their must-visit stops load immediately when the itinerary opens, and
    // any newly added legs warm in the background.
    const routeLegsList = useMemo(
        () => routeLegs(orderedPlaces, selectedTrip?.startingPoint, selectedTrip?.endingPoint || selectedTrip?.startingPoint),
        [orderedPlaces, selectedTrip?.startingPoint, selectedTrip?.endingPoint],
    );
    const legsKey = routeLegsList.map(l => `${l.from.name}>${l.to.name}`).join('|');
    const fallbackArea = useMemo(
        () => orderedPlaces.find(p => p.group)?.group || selectedTrip?.destination || selectedTrip?.startingPoint?.name || orderedPlaces[0]?.name || '',
        [orderedPlaces, selectedTrip?.destination, selectedTrip?.startingPoint?.name],
    );
    const placesLoaded = tripReady && (orderedPlaces.length > 0 || !(selectedTrip?.placeOrder?.length));

    useEffect(() => {
        if (isGuest || !routeLegsList.length) return;
        const t = setTimeout(() => { prefetchRouteLegs(routeLegsList); }, 1500);
        return () => clearTimeout(t);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isGuest, legsKey]);

    const appendUniqueOnWay = (incoming, askedNames = []) => {
        const prev = onWayResultsRef.current;
        const added = [];
        for (const item of incoming) {
            if (!isAmong(item, prev) && !isAmong(item, added)) added.push(item);
        }
        const nextResults = added.length ? [...prev, ...added] : prev;
        if (added.length) {
            onWayResultsRef.current = nextResults;
            setOnWayResults(nextResults);
        }
        const extraExcluded = [...askedNames, ...incoming.map(p => p.name)].filter(Boolean);
        if (extraExcluded.length) {
            const merged = [...new Set([...onWayExcludedRef.current, ...extraExcluded])];
            onWayExcludedRef.current = merged;
            setOnWayExcluded(merged);
        }
        return added.filter(item => !isAmong(item, orderedPlaces)).length;
    };

    const buildExcludeNames = () => {
        const seen = new Set();
        const names = [];
        for (const raw of [
            ...orderedPlaces.map(p => p.name),
            ...onWayResultsRef.current.map(p => p.name),
            ...onWayExcludedRef.current,
        ]) {
            const name = (raw || '').trim();
            const key = name.toLowerCase();
            if (!name || seen.has(key)) continue;
            seen.add(key);
            names.push(name);
        }
        return names;
    };

    const loadMustVisits = async ({ initialLoad = false, tripIdAtStart = selectedTrip?.id } = {}) => {
        if (!tripIdAtStart) return;
        if (!routeLegsList.length && !fallbackArea) return;
        if (initialLoad) setLoadingOnWay(true);
        else setLoadingMoreOnWay(true);
        setOnWayError(false);
        setOnWayNoMore(false);
        try {
            if (routeLegsList.length > 0) {
                const excludeNames = initialLoad ? [] : buildExcludeNames();
                const perLeg = await Promise.allSettled(
                    routeLegsList.map(l => (initialLoad ? routeStopsFor(l.from, l.to) : moreRouteStopsFor(l.from, l.to, excludeNames))),
                );
                if (sidebarTripRef.current && sidebarTripRef.current !== tripIdAtStart) return;
                const incoming = [];
                const askedNames = [];
                let anyFulfilled = false;
                perLeg.forEach((res, i) => {
                    if (res.status !== 'fulfilled') return;
                    anyFulfilled = true;
                    const { from, to } = routeLegsList[i];
                    const list = initialLoad ? res.value : (res.value?.places || []);
                    list.forEach(s => incoming.push({ ...s, between: `${from.name} → ${to.name}` }));
                    if (initialLoad) {
                        list.forEach(s => s?.name && askedNames.push(s.name));
                    } else if (res.value?.askedNames?.length) {
                        askedNames.push(...res.value.askedNames);
                    }
                });
                if (!anyFulfilled) {
                    setOnWayError(true);
                    return;
                }
                const newCount = appendUniqueOnWay(incoming, askedNames);
                if (!initialLoad && newCount === 0) setOnWayNoMore(true);
            } else if (fallbackArea) {
                if (initialLoad) {
                    const list = await prefetchRegion(fallbackArea);
                    if (sidebarTripRef.current && sidebarTripRef.current !== tripIdAtStart) return;
                    appendUniqueOnWay(list, list.map(p => p.name));
                } else {
                    const excludeNames = buildExcludeNames();
                    const [{ getRegionPlaces }, { enrichPlacesWithGoogle }] = await Promise.all([
                        import('../config/openai'),
                        import('../services/placesService'),
                    ]);
                    const r = await getRegionPlaces(fallbackArea, excludeNames);
                    const aiPlaces = r?.places || [];
                    const anchor = orderedPlaces[0] || selectedTrip?.startingPoint;
                    const near = hasCoords(anchor) ? { lat: anchor.lat, lng: anchor.lng, km: 40 } : null;
                    const enriched = aiPlaces.length
                        ? await enrichPlacesWithGoogle(aiPlaces, fallbackArea, { near }).catch(() => aiPlaces)
                        : [];
                    if (sidebarTripRef.current && sidebarTripRef.current !== tripIdAtStart) return;
                    const newCount = appendUniqueOnWay(enriched, aiPlaces.map(p => p.name));
                    if (newCount === 0) setOnWayNoMore(true);
                }
            }
        } catch (e) {
            console.error('Failed to load must-visit stops:', e);
            setOnWayError(true);
        } finally {
            if (initialLoad) setLoadingOnWay(false);
            else setLoadingMoreOnWay(false);
        }
    };

    useEffect(() => {
        if (isGuest || !tripReady || !selectedTrip?.id || !placesLoaded) return;
        if (onWayResultsRef.current.length > 0) return;
        const loadKey = `${selectedTrip.id}:${legsKey}:${fallbackArea}`;
        if (autoLoadedKeyRef.current === loadKey) return;

        const delay = orderedPlaces.length === 0 && routeLegsList.length === 0 ? 350 : 0;
        let cancelled = false;
        const timer = setTimeout(() => {
            if (cancelled) return;
            autoLoadedKeyRef.current = loadKey;
            loadMustVisits({ initialLoad: true, tripIdAtStart: selectedTrip.id });
        }, delay);
        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isGuest, tripReady, selectedTrip?.id, placesLoaded, legsKey, fallbackArea]);

    // Stops already in the trip don't show up again, and a place on two
    // drives (out and back) is listed once.
    const shownOnWay = useMemo(() => onWayResults.filter((r, i) =>
        !isAmong(r, orderedPlaces) && !isAmong(r, onWayResults.slice(0, i))), [onWayResults, orderedPlaces]);

    // Fetch AI-suggested visit durations whenever the place list changes
    useEffect(() => {
        let isMounted = true;
        const visitable = orderedPlaces.filter(p => !p.isStartingPoint && !p.isEndingPoint && p.lat);
        if (!visitable.length) return;

        // ⚠️  Exclude hotel/accommodation places — they have smart night-stay logic (840 min)
        // that must never be overridden by the AI duration estimate.
        const isHotel = (p) =>
            p.name.toLowerCase().includes('hotel') ||
            p.category?.toLowerCase() === 'accommodation' ||
            p.category?.toLowerCase() === 'hotel' ||
            p.name.toLowerCase().includes('resort') ||
            p.name.toLowerCase().includes('lodge') ||
            p.name.toLowerCase().includes('hostel') ||
            p.name.toLowerCase().includes('inn');

        // Estimates are only suggestions now, so ask about every non-hotel
        // stop. The cache key is the stop ids alone, so editing a visit length
        // never triggers another AI request.
        const placesToQuery = visitable.filter(p => !isHotel(p));
        if (!placesToQuery.length) return;

        async function fetchDurations() {
            try {
                const cacheKey = `ai_durations_v2_${placesToQuery.map(p => p.id).join('-')}`;
                let result = null;
                const cached = localStorage.getItem(cacheKey);
                if (cached) {
                    try { result = JSON.parse(cached); } catch { /* invalid JSON, ignore */ }
                }
                if (!result) {
                    // Only a real request shows "AI timing…" — a cache hit
                    // would just flash it.
                    setLoadingDurations(true);
                    result = await getPlaceVisitDurations(placesToQuery);
                    try { localStorage.setItem(cacheKey, JSON.stringify(result)); } catch { /* quota or storage unavailable */ }
                }
                if (isMounted) {
                    // result = { durations: { [id]: mins }, daysMeta: { [id]: days } }
                    setAiDurations(prev => ({ ...prev, ...(result.durations || result) }));
                    if (result.daysMeta) {
                        setAiDaysMeta(prev => ({ ...prev, ...result.daysMeta }));
                    }
                }
            } catch (e) {
                console.error('AI duration fetch failed:', e);
            } finally {
                if (isMounted) setLoadingDurations(false);
            }
        }

        fetchDurations();
        return () => { isMounted = false; };
        // Re-run only when the set of places changes; the localStorage cache
        // keeps reruns for the same stops from calling the AI again.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [orderedPlaces]);

    const placeKeyOf = (p) => p.googlePlaceId || p.placeId || (p.name || '').trim().toLowerCase();

    // Add a sidebar suggestion directly to the trip's Firestore place list
    const addToItinerary = async (place) => {
        if (!tripId) return;
        const key = placeKeyOf(place);
        if (addingKeys.has(key)) return;
        setAddingKeys(prev => new Set(prev).add(key));
        try {
            const toSave = [{
                name: place.name,
                description: place.description || '',
                category: place.category || 'place',
                lat: place.lat || null,
                lng: place.lng || null,
                imageUrl: place.imageUrl || null,
                estimatedMinutes: place.estimatedMinutes || 60,
                ...(place.googlePlaceId || place.placeId ? { googlePlaceId: place.googlePlaceId || place.placeId } : {}),
                ...(place.bestTime ? { bestTime: place.bestTime, bestTimeReason: place.bestTimeReason || null } : {}),
            }];
            const ids = await addPlaces(tripId, toSave);
            const currentOrder = selectedTrip?.placeOrder || orderedPlaces.map(p => p.id);
            const newOrder = [...currentOrder, ...ids.filter(id => !currentOrder.includes(id))];
            await updatePlaceOrder(tripId, newOrder);
        } catch (e) {
            console.error('Failed to add place to itinerary', e);
        } finally {
            setAddingKeys(prev => {
                const next = new Set(prev);
                next.delete(key);
                return next;
            });
        }
    };

    // ── Reordering: drag a stop by its handle, or nudge it with ▲ / ▼ ────────
    // Cards glide to their new places (FLIP): note where every card is just
    // before the order changes, then animate each from there once it moves.
    const flipFrom = useRef(null);
    const captureCardPositions = () => {
        flipFrom.current = new Map(
            [...document.querySelectorAll('[data-stop-id]')].map(el => [el.dataset.stopId, el.getBoundingClientRect().top]),
        );
    };
    useLayoutEffect(() => {
        const from = flipFrom.current;
        flipFrom.current = null;
        if (!from || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
        document.querySelectorAll('[data-stop-id]').forEach(el => {
            const before = from.get(el.dataset.stopId);
            if (before == null) return;
            const delta = before - el.getBoundingClientRect().top;
            if (Math.abs(delta) < 1) return;
            el.style.transition = 'none';
            el.style.transform = `translateY(${delta}px)`;
            requestAnimationFrame(() => {
                el.style.transition = 'transform 280ms cubic-bezier(0.2, 0.8, 0.2, 1)';
                el.style.transform = '';
            });
        });
    }, [placeOrderKey]);

    const reorderPlace = async (fromIndex, toIndex) => {
        if (fromIndex < 0 || toIndex < 0 || toIndex >= orderedPlaces.length || fromIndex === toIndex) return;
        const newPlaces = [...orderedPlaces];
        const [moved] = newPlaces.splice(fromIndex, 1);
        newPlaces.splice(toIndex, 0, moved);
        const newOrder = newPlaces.map(p => p.id);
        captureCardPositions();

        // Optimistic UI update for immediate visual feedback
        setSelectedTrip(prev => ({
            ...prev,
            placeOrder: newOrder,
            routeConfig: { ...prev.routeConfig, optimize: false }
        }));

        await updatePlaceOrder(selectedTrip.id, newOrder, newPlaces);
        await updateRouteConfig(selectedTrip.id, { optimize: false });
    };

    const handleMovePlace = (index, direction) => reorderPlace(index, index + direction);

    // Drag: a floating copy of the card follows the pointer (mouse or touch),
    // a line marks where it will land, and the list scrolls near its edges.
    // All of it is plain DOM work outside React, so dragging stays smooth.
    const [draggingId, setDraggingId] = useState(null);
    const startDrag = (e, place) => {
        if (e.button > 0 || e.target.closest('button')) return; // the ▲ / ▼ still click
        const card = e.currentTarget.closest('[data-stop-id]');
        const scroller = document.querySelector('.itinerary-main');
        const fromIndex = orderedPlaces.findIndex(p => p.id === place.id);
        if (!card || fromIndex === -1) return;
        e.preventDefault();

        const rect = card.getBoundingClientRect();
        const grabOffset = e.clientY - rect.top;
        const ghost = card.cloneNode(true);
        ghost.removeAttribute('data-stop-id');
        Object.assign(ghost.style, {
            position: 'fixed', left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`,
            margin: 0, zIndex: 3000, pointerEvents: 'none', transition: 'none',
            transform: 'scale(1.02)', boxShadow: '0 24px 48px rgba(15,23,42,0.22)', opacity: '0.96',
        });
        const line = document.createElement('div');
        line.className = 'itin-drop-line';
        document.body.append(ghost, line);
        document.body.classList.add('is-dragging-stop');
        setDraggingId(place.id);

        let toIndex = fromIndex;
        let lastY = e.clientY;
        let scrollSpeed = 0;

        const locate = (y) => {
            // Other visible cards, in trip order. In a single-day view only
            // that day's stops are on screen.
            const others = [...document.querySelectorAll('[data-stop-id]')]
                .filter(el => el.dataset.stopId !== place.id)
                .map(el => ({ el, rect: el.getBoundingClientRect(), index: orderedPlaces.findIndex(p => p.id === el.dataset.stopId) }))
                .filter(o => o.index !== -1)
                .sort((a, b) => a.index - b.index);
            if (!others.length) return;
            const below = others.find(o => y < o.rect.top + o.rect.height / 2);
            const without = (i) => (i > fromIndex ? i - 1 : i);
            const anchor = below || others[others.length - 1];
            toIndex = below ? without(below.index) : without(anchor.index) + 1;
            const lineY = below ? below.rect.top - 9 : anchor.rect.bottom + 1;
            Object.assign(line.style, { top: `${lineY}px`, left: `${anchor.rect.left}px`, width: `${anchor.rect.width}px` });
            line.classList.toggle('is-noop', toIndex === fromIndex);
        };

        const move = (ev) => {
            lastY = ev.clientY;
            ghost.style.top = `${ev.clientY - grabOffset}px`;
            locate(ev.clientY);
            const box = scroller?.getBoundingClientRect();
            if (!box) return;
            const edge = 90;
            scrollSpeed = ev.clientY < box.top + edge ? -Math.ceil((box.top + edge - ev.clientY) / 6)
                : ev.clientY > box.bottom - edge ? Math.ceil((ev.clientY - (box.bottom - edge)) / 6) : 0;
        };
        const tick = setInterval(() => {
            if (!scrollSpeed || !scroller) return;
            scroller.scrollTop += scrollSpeed;
            locate(lastY);
        }, 16);

        const finish = (commit) => {
            clearInterval(tick);
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', onUp);
            window.removeEventListener('pointercancel', onCancel);
            window.removeEventListener('keydown', onKey);
            ghost.remove();
            line.remove();
            document.body.classList.remove('is-dragging-stop');
            setDraggingId(null);
            if (commit && toIndex !== fromIndex) reorderPlace(fromIndex, toIndex);
        };
        const onUp = () => finish(true);
        const onCancel = () => finish(false);
        const onKey = (ev) => { if (ev.key === 'Escape') finish(false); };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onCancel);
        window.addEventListener('keydown', onKey);
        locate(e.clientY);
    };

    const formatShort = (m) => (m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}`);
    const formatDuration = (totalMinutes) => {
        if (totalMinutes < 60) return `${totalMinutes} mins`;
        const hrs = Math.floor(totalMinutes / 60);
        const mins = totalMinutes % 60;
        return mins > 0 ? `${hrs} hr ${mins} mins` : `${hrs} hr`;
    };

    const routesLibrary = useMapsLibrary('routes');

    // Route for the current sequence (no optimization). Cached by its stops,
    // so returning to this tab — or the trip doc updating for any other
    // reason — reuses it instead of fetching and redrawing the schedule.
    const routeSig = routeSignature(places, selectedTrip);
    const itineraryRoute = (routeState?.sig === routeSig ? routeState.result : routeCache.get(routeSig)) || routeState?.result || null;

    const runRouteSearch = async (rawQuery) => {
        const query = (rawQuery || '').trim();
        if (!query) return;
        const points = [
            ...(hasCoords(selectedTrip?.startingPoint) ? [selectedTrip.startingPoint] : []),
            ...orderedPlaces.filter(hasCoords),
            ...(hasCoords(selectedTrip?.endingPoint) ? [selectedTrip.endingPoint] : []),
        ];
        if (!points.length) return;
        const cacheKey = `${routeSig}::${query.toLowerCase()}`;
        const reqId = ++nearbyReqRef.current;
        setActiveRouteQuery(query);
        setNearbySearched(true);
        if (routeSearchCacheRef.current.has(cacheKey)) {
            setNearbyResults(routeSearchCacheRef.current.get(cacheKey));
            setLoadingNearby(false);
            return;
        }
        setLoadingNearby(true);
        try {
            const path = itineraryRoute?.routes?.[0]?.overview_path?.map(pt => ({ lat: pt.lat(), lng: pt.lng() })) || null;
            const { searchAlongRoute } = await import('../services/placesService');
            const r = await searchAlongRoute({ points, path, query });
            routeSearchCacheRef.current.set(cacheKey, r);
            if (nearbyReqRef.current === reqId) setNearbyResults(r);
        } catch (e) {
            console.error(e);
        } finally {
            if (nearbyReqRef.current === reqId) setLoadingNearby(false);
        }
    };
    useEffect(() => {
        let isMounted = true;
        const sig = routeSig;
        if (routeCache.has(sig)) return;
        const fetchRoute = async () => {
            if (!routesLibrary || !places || places.length === 0) return;
            const validPlaces = places.filter(p => p.lat);

            const sortedValid = [...validPlaces];
            if (selectedTrip?.placeOrder) {
                sortedValid.sort((a, b) => {
                    const idxA = selectedTrip.placeOrder.indexOf(a.id);
                    const idxB = selectedTrip.placeOrder.indexOf(b.id);
                    if (idxA !== -1 && idxB !== -1) return idxA - idxB;
                    if (idxA !== -1) return -1;
                    if (idxB !== -1) return 1;
                    return 0;
                });
            }

            try {
                // optimize = false ensures we get transit times for the EXACT sequence user arranged
                const res = await getOptimizedRoute(sortedValid, selectedTrip?.startingPoint || null, false, selectedTrip?.endingPoint || null);
                if (res) {
                    rememberRoute(sig, res.directionsResult);
                    if (isMounted) setRouteState({ sig, result: res.directionsResult });
                }
            } catch (e) {
                console.error('Failed to fetch route for itinerary, falling back to RouteMatrix', e);
                const placesToMap = [];
                if (hasCoords(selectedTrip?.startingPoint)) placesToMap.push(selectedTrip.startingPoint);
                placesToMap.push(...sortedValid);
                if (hasCoords(selectedTrip?.endingPoint)) placesToMap.push(selectedTrip.endingPoint);

                if (placesToMap.length >= 2) {
                    const metrics = await computeLegDurations(placesToMap);
                    if (metrics.length) {
                        const legs = metrics.map((m) => ({
                            duration: { value: m.duration || 0 },
                            distance: {
                                text: m.ok && m.distanceMeters != null
                                    ? `${(m.distanceMeters / 1000).toFixed(1)} km`
                                    : 'Unroutable',
                            },
                        }));
                        const result = { routes: [{ legs }] };
                        rememberRoute(sig, result);
                        if (isMounted) setRouteState({ sig, result });
                    }
                }
            }
        };

        fetchRoute();
        return () => { isMounted = false; };
        // routeSig captures every input that changes the route.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [routeSig, routesLibrary]);

    // Calculate intelligent timeline
    const timeline = useMemo(() => {
        let currentTime = new Date();
        const [hours, minutes] = dayStartTime.split(':').map(Number);
        currentTime.setHours(hours, minutes, 0, 0);

        const placesToMap = [];
        // Only geocoded endpoints can be placed on the map / timed in a route.
        if (hasCoords(selectedTrip?.startingPoint)) {
            placesToMap.push({ ...selectedTrip.startingPoint, id: 'start-point', isStartingPoint: true, name: selectedTrip.startingPoint.name || 'Starting Point' });
        }
        placesToMap.push(...orderedPlaces);
        if (hasCoords(selectedTrip?.endingPoint)) {
            placesToMap.push({ ...selectedTrip.endingPoint, id: 'end-point', isEndingPoint: true, name: selectedTrip.endingPoint.name || 'Ending Point' });
        }

        return placesToMap.map((place, idx) => {
            const isHotelType = place.name.toLowerCase().includes('hotel') || place.category?.toLowerCase() === 'accommodation' || place.category?.toLowerCase() === 'hotel' || place.name.toLowerCase().includes('resort') || place.name.toLowerCase().includes('hostel') || place.name.toLowerCase().includes('inn') || place.name.toLowerCase().includes('lodge');

            // Daytime-only categories — not suitable after 10 PM
            const DAYTIME_ONLY = ['temple', 'museum', 'nature', 'viewpoint', 'beach', 'heritage', 'market', 'park', 'garden', 'historical', 'wildlife'];
            const isDaytimeOnly = !isHotelType && DAYTIME_ONLY.some(c =>
                place.category?.toLowerCase().includes(c) ||
                place.name.toLowerCase().includes(c)
            );

            // Force next-day: smart advance to 08:00 AM
            if (forcedDayBreaks.has(place.id)) {
                if (currentTime.getHours() < 8) {
                    currentTime.setHours(8, 0, 0, 0);
                } else {
                    currentTime.setDate(currentTime.getDate() + 1);
                    currentTime.setHours(8, 0, 0, 0);
                }
            }

            // "Pull to Day" merge: if this place crossed midnight and user merged it into prev day,
            // reset back to 8 AM of the SAME calendar day (current day, before midnight).
            if (forcedDayMerges.has(place.id)) {
                // Only reset if we've crossed midnight (i.e. it's very early morning)
                if (currentTime.getHours() < 8) {
                    currentTime.setHours(8, 0, 0, 0);
                }
            }

            // A visit time set by hand wins over the estimate. It's taken on the
            // estimate's day, or the neighbouring one when that's closer
            // (estimate 23:40, set 00:30 → just after midnight).
            const estimatedArrival = new Date(currentTime);
            const visitAt = !place.isStartingPoint ? timeEdits.visitTimes[place.id] : null;
            if (visitAt) {
                const target = atClock(currentTime, visitAt);
                const diff = target - currentTime;
                if (diff < -12 * 3600e3) target.setDate(target.getDate() + 1);
                else if (diff > 12 * 3600e3) target.setDate(target.getDate() - 1);
                currentTime = target;
            }

            const arrivalTime = new Date(currentTime);
            const arrivalHour = arrivalTime.getHours();

            // Flag if a daytime place is visited after 10 PM or before 5 AM
            const isAfterHours = isDaytimeOnly && (arrivalHour >= 22 || arrivalHour < 5);

            // Smart Hotel Logic: If arriving after 4 PM, it's a night stay. If arriving earlier, it's just a check-in/lunch stop.
            // Allow user to manually remove night-stay classification via removedNightStays.
            const isNightStay = isHotelType && arrivalHour >= 16 && !removedNightStays.has(place.id);
            const isCheckInStop = isHotelType && (arrivalHour < 16 || removedNightStays.has(place.id));

            // User defined duration, or smart defaults
            const isStartOrEnd = place.isStartingPoint || place.isEndingPoint;
            const defaultDuration = isNightStay ? 840 : (isCheckInStop ? 60 : (isStartOrEnd ? 0 : 120));

            // Real stops: the stop's own minutes — the number the Plan tab
            // shows, with the same 60-minute fallback — so both tabs agree.
            // (AI estimates are offered as a suggestion, never applied
            // silently.) Start/end points have no stop record, so their edits
            // live in the schedule.
            let durationMinutes = isStartOrEnd
                ? (placeDurations[place.id] ?? place.estimatedMinutes ?? defaultDuration)
                : (pendingDurations[place.id] ?? place.estimatedMinutes ?? (isHotelType ? defaultDuration : 60));

            // Force night stay to 840 unless the user explicitly edited the duration THIS session
            if (isNightStay && !userOverrides[place.id]) {
                durationMinutes = 840;
            }

            const arrivalDateNum = arrivalTime.getDate();
            currentTime.setMinutes(currentTime.getMinutes() + durationMinutes);
            // Check if this stop's duration caused us to cross midnight into the next calendar day
            const isSpansMidnight = !isNightStay && currentTime.getDate() !== arrivalDateNum;

            const startHour = arrivalTime.getHours();
            const endHour = currentTime.getHours();

            let addedMealTime = 0;
            let potentialPlaceMeal = 0;
            const placeMealBreakId = `place-meal-${place.id}`;
            const placeMealCancelled = !!cancelledBreaks[placeMealBreakId];

            // Add lunch break if crossing 1 PM - 2 PM
            if (startHour <= 13 && endHour >= 13 && !isStartOrEnd && durationMinutes > 30) potentialPlaceMeal = 60;
            // Add dinner break if crossing 8 PM - 9 PM
            else if (startHour <= 20 && endHour >= 20 && !isStartOrEnd && durationMinutes > 30) potentialPlaceMeal = 60;

            if (potentialPlaceMeal > 0) {
                const finalPlaceMeal = placeDurations[placeMealBreakId] !== undefined ? placeDurations[placeMealBreakId] : potentialPlaceMeal;
                potentialPlaceMeal = finalPlaceMeal;
                if (!placeMealCancelled) addedMealTime = potentialPlaceMeal;
            }

            currentTime.setMinutes(currentTime.getMinutes() + addedMealTime);

            const departureTime = new Date(currentTime);

            let transitMinutes = 0;
            let transitDistance = "";
            let transitEvents = [];
            const legId = `${place.id}>${placesToMap[idx + 1]?.id || ''}`;
            let expectedTransitMinutes = 0;
            const driveEdited = timeEdits.drives[legId] != null;

            // Check if we have route data for transit to NEXT place
            if (itineraryRoute?.routes?.[0]?.legs?.[idx]) {
                const leg = itineraryRoute.routes[0].legs[idx];
                const transitSeconds = leg.duration.value;
                transitMinutes = Math.ceil(transitSeconds / 60);
                transitDistance = leg.distance?.text || "";

                // Smart transit buffers
                if (transitMinutes > 30) transitMinutes += 5;
                if (transitMinutes > 120) transitMinutes += 15;
                expectedTransitMinutes = transitMinutes;
                // The person knows this road better than the estimate.
                if (driveEdited) transitMinutes = Math.max(0, Number(timeEdits.drives[legId]) || 0);

                const rawTransitMinutes = transitMinutes;
                const driveStart = new Date(departureTime);

                // Identify when during the drive we'd hit meal times & rest intervals
                const suggestedBreaks = [];

                // Tea breaks: one every 3 hours of driving, never at the moment
                // of arrival (a 6-hour drive gets one, at the 3-hour mark).
                const numRests = Math.max(0, Math.ceil(rawTransitMinutes / 180) - 1);
                for (let i = 0; i < numRests; i++) {
                    const restAt = new Date(driveStart);
                    restAt.setMinutes(restAt.getMinutes() + (i + 1) * 180);
                    suggestedBreaks.push({ id: `transit-${idx}-rest-${i}`, name: 'Rest Stop', type: 'rest', defaultDuration: 15, scheduledAt: restAt });
                }

                // Meal breaks at breakfast, lunch and dinner time on every day the
                // drive spans — a 14-hour overnight drive gets dinner and the next
                // morning's breakfast. The first day keeps its original ids so
                // edits saved against them still apply.
                if (rawTransitMinutes >= 60) {
                    const driveEnd = new Date(driveStart);
                    driveEnd.setMinutes(driveEnd.getMinutes() + rawTransitMinutes);
                    const MEALS = [
                        ['breakfast', 'Breakfast Stop', 8, 30],
                        ['lunch', 'Lunch Stop', 13, 60],
                        ['dinner', 'Dinner Stop', 20, 60],
                    ];
                    for (let d = 0; d < 7; d++) {
                        const day = new Date(driveStart);
                        day.setDate(day.getDate() + d);
                        day.setHours(0, 0, 0, 0);
                        if (day > driveEnd) break;
                        for (const [key, name, hour, minutes] of MEALS) {
                            const at = new Date(day);
                            at.setHours(hour, 0, 0, 0);
                            if (at > driveStart && at < driveEnd) {
                                const id = `transit-${idx}-${key}${d ? `-d${d}` : ''}`;
                                const fixedAt = timeEdits.mealTimes[id];
                                suggestedBreaks.push({ id, name, type: 'meal', defaultDuration: minutes, scheduledAt: fixedAt ? atClock(at, fixedAt) : at, fixed: !!fixedAt });
                            }
                        }
                    }
                }

                // Sort breaks by scheduled time within the drive
                suggestedBreaks.sort((a, b) => a.scheduledAt - b.scheduledAt);

                // Append manual breaks (placed based on afterDriveMinutes or end of drive)
                const manualForLeg = (manualBreaks[idx] || []);
                const allBreaks = [
                    ...suggestedBreaks,
                    ...manualForLeg.map(b => {
                        const at = new Date(driveStart.getTime() + (b.afterDriveMinutes !== undefined ? b.afterDriveMinutes : rawTransitMinutes) * 60000);
                        const fixedAt = timeEdits.mealTimes[b.id];
                        return { ...b, scheduledAt: fixedAt ? atClock(at, fixedAt) : at, fixed: !!fixedAt };
                    })
                ];
                allBreaks.sort((a, b) => a.scheduledAt - b.scheduledAt);

                // Calculate break arrival times: scheduled position + preceding break durations
                let totalBreakTime = 0;
                for (const brk of allBreaks) {
                    if (deletedBreaks[brk.id]) continue;
                    const isCancelled = !!cancelledBreaks[brk.id];
                    let finalDuration = placeDurations[brk.id] !== undefined ? placeDurations[brk.id] : brk.defaultDuration;

                    // A meal time set by hand is a wall-clock time, kept within
                    // the drive; others sit at their point in the drive, pushed
                    // back by the breaks before them.
                    let eventArrival;
                    if (brk.fixed) {
                        const lo = driveStart.getTime();
                        const hi = lo + (rawTransitMinutes + totalBreakTime) * 60000;
                        eventArrival = new Date(Math.min(hi, Math.max(lo, brk.scheduledAt.getTime())));
                    } else {
                        eventArrival = new Date(brk.scheduledAt);
                        eventArrival.setMinutes(eventArrival.getMinutes() + totalBreakTime);
                    }

                    if (brk.type === 'night_stay' && !isCancelled && !brk.isManual && placeDurations[brk.id] === undefined) {
                        const nextMorning = new Date(eventArrival);
                        if (nextMorning.getHours() < 8) {
                            nextMorning.setHours(8, 0, 0, 0);
                        } else {
                            nextMorning.setDate(nextMorning.getDate() + 1);
                            nextMorning.setHours(8, 0, 0, 0);
                        }
                        finalDuration = Math.round((nextMorning - eventArrival) / 60000);
                        if (finalDuration < 0) finalDuration = 480; // fallback
                    }

                    const eventDeparture = new Date(eventArrival);
                    if (!isCancelled) {
                        eventDeparture.setMinutes(eventDeparture.getMinutes() + finalDuration);
                        totalBreakTime += finalDuration;
                    }

                    transitEvents.push({
                        id: brk.id,
                        name: brk.name,
                        type: brk.type,
                        duration: finalDuration,
                        arrivalTime: eventArrival,
                        departureTime: eventDeparture,
                        isCancelled,
                        isManual: !!brk.isManual,
                        timeEdited: !!brk.fixed,
                        afterDriveMinutes: brk.afterDriveMinutes !== undefined ? brk.afterDriveMinutes : Math.max(0, Math.round((brk.scheduledAt - driveStart) / 60000)),
                        maxTransitMinutes: rawTransitMinutes
                    });
                }

                // Sort by arrival time again to ensure correct display order after dynamic duration calculations
                transitEvents.sort((a, b) => a.arrivalTime - b.arrivalTime);

                // Advance currentTime by drive + all active breaks
                currentTime = new Date(driveStart);
                currentTime.setMinutes(currentTime.getMinutes() + rawTransitMinutes + totalBreakTime);
            }

            return {
                place,
                transitIdx: idx,
                arrivalTime,
                estimatedArrival,
                visitTimeEdited: !!visitAt,
                legId,
                expectedTransitMinutes,
                driveEdited,
                departureTime,
                durationMinutes,
                transitMinutes,
                transitDistance,
                isNightStay,
                isCheckInStop,
                isAfterHours,
                isSpansMidnight,
                addedMealTime,
                potentialPlaceMeal,
                placeMealBreakId,
                placeMealCancelled,
                transitEvents
            };
        });
    }, [orderedPlaces, dayStartTime, placeDurations, pendingDurations, itineraryRoute, cancelledBreaks, deletedBreaks, manualBreaks, forcedDayBreaks, forcedDayMerges, removedNightStays, userOverrides, timeEdits, selectedTrip?.startingPoint, selectedTrip?.endingPoint]);

    const handleDurationChange = (placeId, minutes) => {
        setUserOverrides(prev => ({ ...prev, [placeId]: true }));
        setPlaceDurations(prev => ({ ...prev, [placeId]: minutes }));
        if (!placeId.startsWith('transit-') && !placeId.startsWith('place-meal-') && !placeId.startsWith('manual-') && !placeId.startsWith('start-point') && !placeId.startsWith('end-point')) {
            // A real stop: save it on the stop itself, so the Plan tab shows
            // the same number.
            setPendingDurations(prev => ({ ...prev, [placeId]: minutes }));
            updatePlaceDuration(placeId, minutes).catch((e) => {
                console.error(e);
                setPendingDurations(prev => { const n = { ...prev }; delete n[placeId]; return n; });
            });
        }
    };

    // Drop typed values once the saved stop shows them.
    const pendingCaughtUp = Object.keys(pendingDurations).length > 0
        && Object.entries(pendingDurations).every(([id, mins]) => places.find(p => p.id === id)?.estimatedMinutes === mins);
    if (pendingCaughtUp) setPendingDurations({});

    const toggleBreak = (breakId) => {
        setCancelledBreaks(prev => ({ ...prev, [breakId]: !prev[breakId] }));
    };

    const deleteBreak = (breakId) => {
        setDeletedBreaks(prev => ({ ...prev, [breakId]: true }));
        // Also clear cancel state if any
        setCancelledBreaks(prev => { const n = { ...prev }; delete n[breakId]; return n; });
    };

    const addManualBreak = (transitIdx, type) => {
        if (transitIdx == null || transitIdx < 0) return;
        setEditingBreak({
            isNew: true,
            id: null,
            transitIdx,
            type,
            name: type === 'night_stay' ? 'Night Stay' : type === 'meal' ? 'Meal Break' : 'Rest Stop',
            duration: String(type === 'night_stay' ? 480 : type === 'meal' ? 60 : 15),
            afterDriveMinutes: '0',
        });
    };

    const handleSaveBreak = () => {
        if (!editingBreak) return;
        const { id, isNew, transitIdx, type, name, duration, afterDriveMinutes } = editingBreak;
        if (transitIdx == null || transitIdx < 0) {
            setEditingBreak(null);
            return;
        }
        const defaultDuration = type === 'night_stay' ? 480 : type === 'meal' ? 60 : 15;
        const parsedDuration = parseInt(String(duration), 10);
        const safeDuration = Number.isFinite(parsedDuration) && parsedDuration > 0 ? parsedDuration : defaultDuration;
        const parsedAfter = parseInt(String(afterDriveMinutes), 10);
        const safeAfter = Number.isFinite(parsedAfter) && parsedAfter >= 0 ? parsedAfter : 0;
        const safeName = (name || '').trim() || (type === 'night_stay' ? 'Night Stay' : type === 'meal' ? 'Meal Break' : 'Rest Stop');

        if (isNew) {
            const newBreak = {
                id: `manual-${transitIdx}-${Date.now()}`,
                name: safeName,
                type,
                defaultDuration: safeDuration,
                afterDriveMinutes: safeAfter,
                isManual: true
            };
            setManualBreaks(prev => ({
                ...prev,
                [transitIdx]: [...(prev[transitIdx] || []), newBreak]
            }));
        } else {
            if (id.startsWith('manual-')) {
                setManualBreaks(prev => ({
                    ...prev,
                    [transitIdx]: (prev[transitIdx] || []).map(b => b.id === id ? { ...b, type, name: safeName, defaultDuration: safeDuration, afterDriveMinutes: safeAfter } : b)
                }));
                setPlaceDurations(prev => {
                    if (prev[id] !== undefined) return { ...prev, [id]: safeDuration };
                    return prev;
                });
            } else {
                setDeletedBreaks(prev => ({ ...prev, [id]: true }));
                const newBreak = {
                    id: `manual-${transitIdx}-${Date.now()}`,
                    name: safeName,
                    type,
                    defaultDuration: safeDuration,
                    afterDriveMinutes: safeAfter,
                    isManual: true
                };
                setManualBreaks(prev => ({
                    ...prev,
                    [transitIdx]: [...(prev[transitIdx] || []), newBreak]
                }));
            }
        }
        setEditingBreak(null);
    };

    // Split full timeline into per-day groups based on night stays, isSpansMidnight, AND midnight crossings
    const dayGroups = useMemo(() => {
        if (!timeline.length) return [];
        const groups = [];
        let current = [];
        let currentDateNum = timeline[0]?.arrivalTime?.getDate();
        timeline.forEach((item) => {
            const itemDate = item.arrivalTime?.getDate();
            // Midnight crossing split — suppressed if user has merged this place to previous day
            const crossedMidnight = currentDateNum !== undefined
                && itemDate !== currentDateNum
                && !item.isCarryOver
                && !forcedDayMerges.has(item.place.id);
            if (crossedMidnight) {
                if (current.length) groups.push(current);
                current = [item];
                currentDateNum = itemDate;
            } else {
                current.push(item);
                // Split day after a night stay OR after a stop that spans midnight (e.g. 960 min)
                if (item.isNightStay || item.isSpansMidnight) {
                    groups.push(current);
                    current = [];
                    const nextDay = new Date(item.departureTime || item.arrivalTime);
                    currentDateNum = nextDay.getDate();
                }
            }
        });
        if (current.length) groups.push(current);
        return groups;
    }, [timeline, forcedDayMerges]);

    // Which day each stop falls on, and whether it opens that day — for the
    // "Next day" / "Previous day" buttons on the cards.
    const dayOf = useMemo(() => {
        const out = {};
        dayGroups.forEach((group, d) => group.forEach((item, i) => {
            if (!item.isCarryOver) out[item.place.id] = { day: d, first: i === 0 };
        }));
        return out;
    }, [dayGroups]);

    // Start a new day at this stop (it and the stops after it move on a day).
    const moveToNextDay = (placeId) => {
        setForcedDayMerges(prev => { const n = new Set(prev); n.delete(placeId); return n; });
        setForcedDayBreaks(prev => new Set([...prev, placeId]));
    };
    // Put the first stop of a day back on the day before: undo a push, drop
    // the night's hotel stay that ended that day, or stop the midnight split.
    const moveToPreviousDay = (placeId) => {
        if (forcedDayBreaks.has(placeId)) {
            setForcedDayBreaks(prev => { const n = new Set(prev); n.delete(placeId); return n; });
            return;
        }
        const prevDay = dayGroups[(dayOf[placeId]?.day ?? 0) - 1] || [];
        const lastBefore = prevDay[prevDay.length - 1];
        if (lastBefore?.isNightStay) setRemovedNightStays(prev => new Set([...prev, lastBefore.place.id]));
        else setForcedDayMerges(prev => new Set([...prev, placeId]));
    };

    const visibleTimeline = useMemo(() => {
        if (activeView === 'full') {
            const full = [];
            for (let i = 0; i < dayGroups.length; i++) {
                let hasCarryOver = false;
                if (i > 0) {
                    const prevDayItems = dayGroups[i - 1] || [];
                    const prevNightStay = prevDayItems[prevDayItems.length - 1];
                    if (prevNightStay?.isNightStay || prevNightStay?.isSpansMidnight) {
                        full.push({ ...prevNightStay, isCarryOver: true, dayBoundaryDayIndex: i });
                        hasCarryOver = true;
                    }
                }
                dayGroups[i].forEach((item, innerIdx) => {
                    full.push({
                        ...item,
                        dayBoundaryDayIndex: (i > 0 && innerIdx === 0 && !hasCarryOver) ? i : -1
                    });
                });
            }
            return full;
        }

        const dayItems = dayGroups[activeView] || [];
        if (activeView === 0) return dayItems.map(item => ({ ...item, dayBoundaryDayIndex: -1 }));
        
        const prevDayItems = dayGroups[activeView - 1] || [];
        const prevNightStay = prevDayItems[prevDayItems.length - 1];
        if (prevNightStay?.isNightStay || prevNightStay?.isSpansMidnight) {
            return [
                { ...prevNightStay, isCarryOver: true, dayBoundaryDayIndex: activeView }, 
                ...dayItems.map(item => ({ ...item, dayBoundaryDayIndex: -1 }))
            ];
        }
        return dayItems.map((item, idx) => ({
            ...item, 
            dayBoundaryDayIndex: idx === 0 ? activeView : -1
        }));
    }, [activeView, timeline, dayGroups]);

    const mapsRouteArgs = useMemo(() => {
        if (activeView === 'full') {
            const start = selectedTrip?.startingPoint ? { ...selectedTrip.startingPoint, id: 'start-point' } : null;
            const end = selectedTrip?.endingPoint ? { ...selectedTrip.endingPoint, id: 'end-point' } : start;
            return { start, stops: orderedPlaces, end };
        }
        return { start: null, stops: visibleTimeline.map(it => it.place), end: null };
    }, [activeView, selectedTrip?.startingPoint, selectedTrip?.endingPoint, orderedPlaces, visibleTimeline]);

    const [foundPlaceIds, setFoundPlaceIds] = useState({});
    const idLookupKey = JSON.stringify(
        [mapsRouteArgs.start, ...mapsRouteArgs.stops, mapsRouteArgs.end]
            .filter(p => p && p.lat != null && p.name && !p.googlePlaceId && !p.placeId)
            .slice(0, 10)
            .map(p => ({ id: p.id, name: p.name, lat: p.lat, lng: p.lng })),
    );
    useEffect(() => {
        const missing = JSON.parse(idLookupKey);
        if (!missing.length) return;
        let alive = true;
        Promise.all(missing.map(async p => [p.id, await findPlaceIdNear(p).catch(() => null)]))
            .then(pairs => {
                const ids = Object.fromEntries(pairs.filter(([, v]) => v));
                if (alive && Object.keys(ids).length) setFoundPlaceIds(prev => ({ ...prev, ...ids }));
            });
        return () => { alive = false; };
    }, [idLookupKey]);
    const mapsRoute = googleMapsRouteUrl({ ...mapsRouteArgs, placeIds: foundPlaceIds });

    const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const formatTabDate = (d) => d ? `${MONTHS_SHORT[d.getMonth()]} ${d.getDate()} · ${WEEKDAYS[d.getDay()]}` : '';

    return (
        <div className="itinerary-page" style={{ flexDirection: isNarrow ? 'column' : 'row', overflowX: 'hidden' }}>
            {/* Left Main Area */}
            <div className="itinerary-main" style={{ padding: isMobile ? '20px 16px' : '36px 44px', overflowX: 'hidden' }}>
                <DraftClaimBanner returnTo={`/trip/${tripId}/itinerary`} />
                <div className="trip-head" style={isMobile ? { flexDirection: 'column', alignItems: 'stretch' } : undefined}>
                    <div className="trip-head-text">
                        <span className="eyebrow" style={{ color: 'var(--color-teal)' }}>Day by day</span>
                        <h1 className="trip-head-title">Your itinerary.</h1>
                        <p className="trip-head-sub">Smart scheduling with intelligent breaks, driving times, and automatic day splits.</p>
                    </div>
                    {(mapsRoute.url || onOpenMap) && (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0, flexWrap: 'wrap' }}>
                            {mapsRoute.url && (
                                <a
                                    className="trip-map-btn"
                                    href={mapsRoute.url}
                                    target="_blank"
                                    rel="noreferrer"
                                    title={mapsRoute.truncated
                                        ? `Google Maps takes 10 points — this opens the first 10 of ${mapsRoute.total}. Switch to a Day tab to open that day's stops.`
                                        : 'Open these stops in Google Maps'}
                                    style={{ textDecoration: 'none' }}
                                >
                                    <ExternalLink size={15} aria-hidden="true" />
                                    {mapsRoute.truncated ? 'Google Maps (first 10)' : 'Open in Google Maps'}
                                </a>
                            )}
                            {onOpenMap && (
                                <button type="button" className="trip-map-btn" onClick={onOpenMap} aria-label="Open map view">
                                    <MapIcon size={16} aria-hidden="true" /> Map
                                </button>
                            )}
                        </div>
                    )}
                </div>

                {/* View Tabs */}
                <div style={{ display: 'flex', gap: 10, marginBottom: 28, overflowX: 'auto', paddingBottom: 6, flexWrap: 'nowrap' }} role="tablist">
                    <button
                        type="button"
                        onClick={() => setActiveView('full')}
                        role="tab"
                        aria-selected={activeView === 'full'}
                        style={{
                            background: activeView === 'full' ? 'linear-gradient(135deg, #0b1220, #1e293b)' : 'rgba(255,255,255,0.85)',
                            color: activeView === 'full' ? '#fff' : 'var(--text-secondary)',
                            border: activeView === 'full' ? '1px solid transparent' : '1px solid var(--border-subtle)',
                            padding: isMobile ? '10px 16px' : '12px 22px', borderRadius: 14, cursor: 'pointer', whiteSpace: 'nowrap',
                            display: 'flex', flexDirection: 'column', alignItems: 'center', transition: 'transform var(--transition-fast), box-shadow var(--transition-fast)',
                            boxShadow: activeView === 'full' ? '0 8px 20px rgba(11,18,32,0.22)' : 'var(--shadow-xs)',
                            minWidth: isMobile ? 96 : 120, fontFamily: 'inherit',
                            backdropFilter: activeView === 'full' ? 'none' : 'blur(12px)',
                            WebkitBackdropFilter: activeView === 'full' ? 'none' : 'blur(12px)',
                        }}
                    >
                        <span style={{ fontSize: 14, fontWeight: 800, marginBottom: 2, letterSpacing: '-0.2px' }}>🗺️ Full Trip</span>
                        <span style={{ fontSize: 11, opacity: 0.82, fontWeight: 600 }}>{timeline.length} stops</span>
                    </button>

                    {dayGroups.map((group, i) => (
                        <button
                            key={i}
                            type="button"
                            onClick={() => setActiveView(i)}
                            role="tab"
                            aria-selected={activeView === i}
                            style={{
                                background: activeView === i ? 'linear-gradient(135deg, var(--color-indigo), var(--color-violet))' : 'rgba(255,255,255,0.85)',
                                color: activeView === i ? '#fff' : 'var(--text-secondary)',
                                border: activeView === i ? '1px solid transparent' : '1px solid var(--border-subtle)',
                                padding: isMobile ? '10px 16px' : '12px 22px', borderRadius: 14, cursor: 'pointer', whiteSpace: 'nowrap',
                                display: 'flex', flexDirection: 'column', alignItems: 'center', transition: 'transform var(--transition-fast), box-shadow var(--transition-fast)',
                                boxShadow: activeView === i ? '0 8px 20px rgba(91,92,246,0.32)' : 'var(--shadow-xs)',
                                minWidth: isMobile ? 96 : 120, fontFamily: 'inherit',
                                backdropFilter: activeView === i ? 'none' : 'blur(12px)',
                                WebkitBackdropFilter: activeView === i ? 'none' : 'blur(12px)',
                            }}
                        >
                            <span style={{ fontSize: 14, fontWeight: 800, marginBottom: 2, letterSpacing: '-0.2px' }}>Day {i + 1}</span>
                            <span style={{ fontSize: 11, opacity: 0.85, fontWeight: 600 }}>{formatTabDate(group[0]?.arrivalTime)}</span>
                        </button>
                    ))}
                </div>

                {/* Itinerary List */}
                <div style={{ display: 'flex', flexDirection: 'column', paddingLeft: 8 }}>
                    {/* Start Time Header Node */}
                    <div style={{ display: 'flex', alignItems: 'center', marginBottom: 16 }}>
                        <div style={{ width: 32, height: 32, borderRadius: '50%', background: '#0f172a', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 2 }}>
                            ▶
                        </div>
                        <div style={{ marginLeft: 16, display: 'flex', alignItems: 'center', gap: 12, background: 'rgba(255,255,255,0.8)', padding: isMobile ? '10px 16px' : '12px 24px', borderRadius: 12, border: '1px solid rgba(255,255,255,0.5)', boxShadow: '0 8px 32px rgba(15,23,42,0.08), inset 0 1px 0 rgba(255,255,255,0.6)', flex: 1, backdropFilter: 'blur(16px)', WebkitBackdropFilter: 'blur(16px)' }}>
                            <span style={{ fontSize: isMobile ? 14 : 15, fontWeight: 700, color: '#0f172a' }}>Day Starts At:</span>
                            {isGuest ? (
                                <span style={{ fontSize: isMobile ? 14 : 15, fontWeight: 700, color: '#0f172a' }}>
                                    {atClock(new Date(), dayStartTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                                </span>
                            ) : (
                                <TimePicker
                                    value={dayStartTime}
                                    onChange={setDayStartTime}
                                    label="Day starts at"
                                    className="tp-daystart"
                                />
                            )}
                        </div>
                    </div>
                    {/* Prompt to add places in Plan tab */}
                    {!isGuest && (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 18, padding: '12px 16px', background: 'rgba(91,92,246,0.06)', borderRadius: 14, border: '1px solid rgba(91,92,246,0.18)' }}>
                            <MapPin size={16} color="var(--color-indigo)" aria-hidden="true" />
                            <span style={{ fontSize: 13, color: 'var(--color-indigo-deep)', fontWeight: 600, flex: 1 }}>
                                Want to add stops? Use the Plan tab.
                            </span>
                            <button type="button" onClick={() => navigate(`/trip/${tripId}`)} className="btn btn-accent btn-sm">
                                Open Plan <ArrowRight size={12} aria-hidden="true" />
                            </button>
                        </div>
                    )}

                    {visibleTimeline.length === 0 ? (
                        <div className="glass-card-static" style={{ textAlign: 'center', padding: 56, border: '2px dashed rgba(91,92,246,0.25)', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 14 }}>
                            <div style={{ fontSize: 56, animation: 'floatSoft 4s ease-in-out infinite', filter: 'drop-shadow(0 6px 16px rgba(91,92,246,0.18))' }} aria-hidden="true">📍</div>
                            <div style={{ fontSize: 20, fontWeight: 800, color: 'var(--text-primary)', letterSpacing: '-0.4px' }}>No itinerary yet</div>
                            <div style={{ fontSize: 14.5, color: 'var(--text-tertiary)', maxWidth: 380, lineHeight: 1.55 }}>Head to the Plan tab to add stops — we'll automatically schedule them across days with smart drive times.</div>
                            <button type="button" onClick={() => navigate(`/trip/${tripId}`)} className="btn btn-accent btn-md">
                                Go to Plan <ArrowRight size={16} aria-hidden="true" />
                            </button>
                        </div>
                    ) : (
                        visibleTimeline.map((item, visibleIdx) => {
                            const { place, arrivalTime, departureTime, durationMinutes,
                                transitMinutes, transitDistance, isNightStay, isCheckInStop, isAfterHours,
                                isSpansMidnight,
                                potentialPlaceMeal, placeMealBreakId, placeMealCancelled,
                                transitEvents } = item;
                            const idx = item.transitIdx; // real global index for break IDs
                            const isCarryOver = !!item.isCarryOver; // night-stay from prev day shown as starting point
                            const dayBoundaryDayIndex = item.dayBoundaryDayIndex !== undefined ? item.dayBoundaryDayIndex : -1;

                            const canReorder = !place.isStartingPoint && !place.isEndingPoint && !isCarryOver && !isGuest;
                            // A heading where a region starts (or where a day
                            // view picks up partway through one).
                            const region = !isCarryOver ? regionOf[place.id] : null;
                            // (Last night's hotel, repeated at the top of a day, doesn't count.)
                            const prevItem = visibleTimeline.slice(0, visibleIdx).filter(it => !it.isCarryOver).pop();
                            const showRegion = region && (!prevItem || regionOf[prevItem.place.id] !== region);
                            const dragHandle = canReorder ? (
                                                <div
                                                    className="itin-drag-handle"
                                                    onPointerDown={(e) => startDrag(e, place)}
                                                    title="Drag to reorder"
                                                    style={isMobile
                                                        ? { display:'flex', flexDirection:'row', alignItems:'center', color:'#94a3b8', flexShrink:0, marginLeft:'auto' }
                                                        : { display:'flex', flexDirection:'column', paddingRight: 16, borderRight:'1px solid #f1f5f9', color:'#94a3b8', alignItems:'center', justifyContent:'center' }}
                                                >
                                                    <button type="button" onClick={() => handleMovePlace(orderedPlaces.findIndex(p => p.id === place.id), -1)} disabled={orderedPlaces.findIndex(p => p.id === place.id) === 0} style={{ background: 'none', border: 'none', cursor: orderedPlaces.findIndex(p => p.id === place.id) === 0 ? 'default' : 'pointer', color: orderedPlaces.findIndex(p => p.id === place.id) === 0 ? '#e2e8f0' : '#6b7280', minWidth: isMobile ? 30 : 44, minHeight: isMobile ? 32 : 22, display:'flex', alignItems:'center', justifyContent:'center', fontSize: isMobile ? 13 : 16 }} aria-label={`Move ${place.name} earlier`}>▲</button>
                                                    <GripVertical size={isMobile ? 16 : 18} style={{ margin: isMobile ? '0 2px' : '4px 0' }} aria-hidden="true" />
                                                    <button type="button" onClick={() => handleMovePlace(orderedPlaces.findIndex(p => p.id === place.id), 1)} disabled={orderedPlaces.findIndex(p => p.id === place.id) === orderedPlaces.length - 1} style={{ background: 'none', border: 'none', cursor: orderedPlaces.findIndex(p => p.id === place.id) === orderedPlaces.length - 1 ? 'default' : 'pointer', color: orderedPlaces.findIndex(p => p.id === place.id) === orderedPlaces.length - 1 ? '#e2e8f0' : '#6b7280', minWidth: isMobile ? 30 : 44, minHeight: isMobile ? 32 : 22, display:'flex', alignItems:'center', justifyContent:'center', fontSize: isMobile ? 13 : 16 }} aria-label={`Move ${place.name} later`}>▼</button>
                                                </div>
                            ) : null;
                            return (
                                <Fragment key={`${place.id}-${isCarryOver ? 'carry' : 'main'}`}>
                                    {/* Day boundary banner — shown before first item of Day 2+ */}
                                    {dayBoundaryDayIndex > 0 && (
                                        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginLeft: 48, marginBottom: 10, marginTop: 4 }}>
                                            <div style={{ flex: 1, height: 2, background: 'linear-gradient(90deg, #1E3A8A, #e2e8f0)', borderRadius: 2 }} />
                                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, background: '#EEF3FC', border: '1px solid #BFD0F0', borderRadius: 20, padding: '5px 12px', fontSize: 11, fontWeight: 700, color: '#1E3A8A', whiteSpace: 'nowrap' }}>
                                                📅 Day {dayBoundaryDayIndex + 1} starts here
                                                {/* Pull/Push controls — hidden for guests */}
                                                {!isGuest && forcedDayMerges.has(place.id) ? (
                                                    <button type="button"
                                                        onClick={() => setForcedDayMerges(prev => { const n = new Set(prev); n.delete(place.id); return n; })}
                                                        title="Undo merge"
                                                        style={{ background: '#fff', border: '1px solid #BFD0F0', borderRadius: 10, padding: '1px 7px', fontSize: 10, fontWeight: 700, color: '#1E3A8A', cursor: 'pointer' }}
                                                    >↩ Undo</button>
                                                ) : !isGuest ? (
                                                    <button type="button"
                                                        onClick={() => {
                                                            if (forcedDayBreaks.has(place.id)) {
                                                                setForcedDayBreaks(prev => { const n = new Set(prev); n.delete(place.id); return n; });
                                                            } else {
                                                                setForcedDayMerges(prev => new Set([...prev, place.id]));
                                                            }
                                                        }}
                                                        title={`Pull into Day ${dayBoundaryDayIndex}`}
                                                        style={{ background: '#1E3A8A', border: 'none', borderRadius: 10, padding: '1px 7px', fontSize: 10, fontWeight: 700, color: '#fff', cursor: 'pointer' }}
                                                    >← Pull to Day {dayBoundaryDayIndex}</button>
                                                ) : null}
                                                {!isGuest && forcedDayBreaks.has(place.id) ? (
                                                    <button type="button"
                                                        onClick={() => setForcedDayBreaks(prev => { const n = new Set(prev); n.delete(place.id); return n; })}
                                                        title="Undo push"
                                                        style={{ background: '#fff', border: '1px solid #BFD0F0', borderRadius: 10, padding: '1px 7px', fontSize: 10, fontWeight: 700, color: '#1E3A8A', cursor: 'pointer' }}
                                                    >↩ Undo push</button>
                                                ) : null}
                                            </div>
                                            <div style={{ flex: 1, height: 2, background: 'linear-gradient(90deg, #e2e8f0, transparent)', borderRadius: 2 }} />
                                        </div>
                                    )}
                                    {showRegion && (
                                        <div className="itin-region-head">
                                            <Compass size={14} aria-hidden="true" />
                                            <span className="itin-region-name">{region.name}</span>
                                            <span className="itin-region-meta">· {region.count} place{region.count > 1 ? 's' : ''}</span>
                                        </div>
                                    )}
                                    <div style={{ display: 'flex', position: 'relative' }}>
                                        {/* Timeline Node & Line */}
                                        <div style={{ width: 32, display: 'flex', flexDirection: 'column', alignItems: 'center', marginRight: 16 }}>
                                            <div style={{
                                                width: 32, height: 32, borderRadius: '50%',
                                                background: isCarryOver ? '#172E6E' : '#3b82f6',
                                                color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 700, fontSize: 14, zIndex: 2
                                            }}>
                                                {isCarryOver ? '🏨' : String.fromCharCode(65 + visibleIdx - (typeof activeView === 'number' && activeView > 0 ? 1 : 0))}
                                            </div>
                                            <div style={{ width: 2, flex: 1, background: '#94a3b8', margin: '4px 0' }} />
                                        </div>

                                        <div data-stop-id={(!place.isStartingPoint && !place.isEndingPoint && !isCarryOver) ? place.id : undefined} style={{
                                            flex: 1, minWidth: 0, display: 'flex', background: isCarryOver ? 'rgba(245,243,255,0.85)' : 'rgba(255,255,255,0.8)',
                                            border: `1px solid ${isCarryOver ? 'rgba(221,214,254,0.6)' : 'rgba(255,255,255,0.5)'}`, borderRadius: isMobile ? 18 : 16, padding: '16px',
                                            boxShadow: '0 8px 32px rgba(15,23,42,0.08), inset 0 1px 0 rgba(255,255,255,0.6)', position: 'relative', marginBottom: 16,
                                            opacity: draggingId === place.id ? 0.35 : (place.isStartingPoint || place.isEndingPoint) ? 0.9 : 1,
                                            flexWrap: isMobile ? 'wrap' : 'nowrap', gap: isMobile ? 8 : 0,
                                            alignItems: isMobile ? 'flex-start' : 'center',
                                            backdropFilter: 'blur(16px)', WebkitBackdropFilter: 'blur(16px)'
                                        }} className={`itin-card${isMobile ? ' is-compact' : ''}${region ? ' in-region' : ''}`}>
                                            {/* Drag Handle (Hidden for start/end and guests) — on phones it sits beside the time */}
                                            {!isMobile && dragHandle}

                                            {/* Image (on phones it sits in the header, beside the name) */}
                                            {!isMobile && <div style={{ marginLeft: (!place.isStartingPoint && !place.isEndingPoint) ? 16 : 0, flexShrink: 0 }}>
                                                <PlaceThumb
                                                    place={(place.isStartingPoint || place.isEndingPoint)
                                                        ? { ...place, category: place.isStartingPoint ? 'start' : 'end' }
                                                        : place}
                                                    size={80}
                                                    radius={12}
                                                />
                                            </div>}

                                            {/* Content */}
                                            <div style={{ flex: isMobile ? '1 1 100%' : 1, marginLeft: isMobile ? 0 : 16, minWidth: 0 }}>
                                                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: isMobile ? 'wrap' : 'nowrap', gap: isMobile ? 8 : 0 }}>
                                                    <div style={{ flex: isMobile ? '1 1 100%' : 1, minWidth: 0 }}>
                                                        {isCarryOver && (
                                                            <div style={{ fontSize: 11, fontWeight: 700, color: '#172E6E', background: '#E5EDFB', padding: '2px 8px', borderRadius: 4, display: 'inline-block', marginBottom: 6 }}>
                                                                🌙 Previous night — starting from here
                                                            </div>
                                                        )}
                                                        {isAfterHours && (
                                                            <div style={{ fontSize: 11, fontWeight: 700, color: '#92400e', background: '#fef3c7', border: '1px solid #fbbf24', padding: '6px 10px', borderRadius: 6, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 6, width: '100%' }}>
                                                                <span>⚠️ Likely closed/unsafe at this hour</span>
                                                                {forcedDayBreaks.has(place.id) ? (
                                                                    <button type="button"
                                                                        onClick={() => setForcedDayBreaks(prev => { const n = new Set(prev); n.delete(place.id); return n; })}
                                                                        style={{ background: '#fff', border: '1px solid #fbbf24', borderRadius: 5, padding: '2px 8px', fontSize: 10, fontWeight: 700, color: '#92400e', cursor: 'pointer', whiteSpace: 'nowrap' }}
                                                                    >↩ Undo</button>
                                                                ) : (
                                                                    <button type="button"
                                                                        onClick={() => setForcedDayBreaks(prev => new Set([...prev, place.id]))}
                                                                        style={{ background: '#f59e0b', border: 'none', borderRadius: 5, padding: '2px 8px', fontSize: 10, fontWeight: 700, color: '#fff', cursor: 'pointer', whiteSpace: 'nowrap' }}
                                                                    >→ Move to next day</button>
                                                                )}
                                                            </div>
                                                        )}
                                                        {isMobile ? (
                                                            <div className="itin-card-head">
                                                                <PlaceThumb
                                                                    place={(place.isStartingPoint || place.isEndingPoint)
                                                                        ? { ...place, category: place.isStartingPoint ? 'start' : 'end' }
                                                                        : place}
                                                                    size={60}
                                                                    radius={12}
                                                                />
                                                                <div style={{ minWidth: 0 }}>
                                                                    <div className="itin-card-name">{place.name}{visitTag(place)}</div>
                                                                    <div className="itin-card-desc">{place.description || place.name}</div>
                                                                </div>
                                                            </div>
                                                        ) : (
                                                            <>
                                                                <div style={{ fontSize: 16, fontWeight: 700, color: '#0f172a', marginBottom: 4 }}>{place.name}{visitTag(place)}</div>
                                                                <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: '#64748b', fontSize: 13, marginBottom: 8 }}>
                                                                    <MapPin size={12} /> <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: 250 }}>{place.description || place.name}</span>
                                                                </div>
                                                            </>
                                                        )}
                                                    </div>
                                                    {/* Duration Edit (Hidden for Start/End) */}
                                                    {!place.isStartingPoint && !place.isEndingPoint && (
                                                        <div style={{ display: 'flex', alignItems: 'center', gap: isMobile ? 6 : 8, background: '#f8fafc', padding: isMobile ? '6px 10px' : '6px 12px', borderRadius: isMobile ? 12 : 8, border: '1px solid #e2e8f0', position: 'relative', flexShrink: 0, marginTop: isMobile ? 14 : 0, flexWrap: 'wrap', width: isMobile ? '100%' : 'auto', maxWidth: '100%', boxSizing: 'border-box' }}>
                                                            <Clock size={14} color="#64748b" />
                                                            <span style={{ fontSize: 13, color: '#64748b', fontWeight: 500 }}>{isMobile ? 'Stay' : 'Visit Duration:'}</span>
                                                            {isGuest ? (
                                                                <span style={{ fontSize: 15, fontWeight: 700, color: '#0f172a' }}>{durationMinutes} <span style={{ fontSize: 13, color: '#64748b', fontWeight: 500 }}>min</span></span>
                                                            ) : (
                                                                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', ...(isMobile ? { flex: '1 1 0', minWidth: 0 } : {}) }}>
                                                                    <input
                                                                        type="number"
                                                                        min="0"
                                                                        inputMode="numeric"
                                                                        value={durationMinutes}
                                                                        onChange={(e) => handleDurationChange(place.id, parseInt(e.target.value) || 0)}
                                                                        style={{ width: isMobile ? 64 : 56, padding: isMobile ? '6px' : '4px', borderRadius: 6, border: '1px solid #94a3b8', fontSize: 16, fontWeight: 700, color: '#0f172a', textAlign: 'center', outline: 'none' }}
                                                                    />
                                                                    <span style={{ fontSize: 13, color: '#64748b', fontWeight: 500 }}>min</span>
                                                                    {loadingDurations && aiDurations[place.id] == null && (
                                                                        <span className="itin-ai-thinking" aria-live="polite">
                                                                            <span className="spinner" aria-hidden="true" /> AI timing…
                                                                        </span>
                                                                    )}
                                                                    {aiDurations[place.id] != null && aiDurations[place.id] !== durationMinutes && !isNightStay && (
                                                                        <button
                                                                            type="button"
                                                                            className="itin-ai-suggest"
                                                                            onClick={() => handleDurationChange(place.id, aiDurations[place.id])}
                                                                            title={`Use the AI estimate for ${place.name}${aiDaysMeta[place.id] > 1 ? ` — it suggests ${aiDaysMeta[place.id]} days here` : ''}. Updates the Plan tab too.`}
                                                                        >
                                                                            AI ✦ {isMobile ? formatShort(aiDurations[place.id]) : formatDuration(aiDurations[place.id])}
                                                                            {aiDaysMeta[place.id] > 1 && <span> · {aiDaysMeta[place.id]} days</span>}
                                                                            <span className="itin-ai-use">Use</span>
                                                                        </button>
                                                                    )}
                                                                </div>
                                                            )}
                                                        </div>
                                                    )}
                                                </div>

                                                <div style={{ display: 'flex', alignItems: isMobile ? 'stretch' : 'center', gap: isMobile ? 10 : 12, flexWrap: 'wrap', flexDirection: isMobile ? 'column' : 'row', marginTop: isMobile ? 14 : 0 }}>
                                                    <div style={isMobile ? { display: 'flex', alignItems: 'flex-start', gap: 8 } : { display: 'flex', flexDirection: 'column' }}>
                                                    <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
                                                        {!place.isStartingPoint && !isCarryOver && !isGuest ? (
                                                            <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                                                                <TimePicker
                                                                    value={toHHMM(arrivalTime)}
                                                                    onChange={(t) => setTimeEdit('visitTimes', place.id, t)}
                                                                    label={`Time you get to ${place.name}`}
                                                                    title="Change when you visit"
                                                                    className="tp-visit"
                                                                    onReset={item.visitTimeEdited ? () => setTimeEdit('visitTimes', place.id, null) : undefined}
                                                                    resetLabel={`Estimate (${item.estimatedArrival.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})`}
                                                                />
                                                                {item.visitTimeEdited && (
                                                                    <button type="button" className="itin-time-reset" onClick={() => setTimeEdit('visitTimes', place.id, null)} title={`Back to the estimate (${item.estimatedArrival.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})`} aria-label={`Reset the time for ${place.name}`}>
                                                                        <RotateCcw size={12} aria-hidden="true" />
                                                                    </button>
                                                                )}
                                                            </div>
                                                        ) : (
                                                            <div style={{ color: '#0f172a', fontWeight: 700, fontSize: 15 }}>
                                                                {arrivalTime.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                                                            </div>
                                                        )}
                                                        {item.visitTimeEdited && !isCarryOver && arrivalTime - item.estimatedArrival < -60000 && (
                                                            <div className="itin-time-warn">
                                                                ⚠ By road you’d get here around {item.estimatedArrival.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                                                            </div>
                                                        )}
                                                        {item.visitTimeEdited && !isCarryOver && arrivalTime - item.estimatedArrival > 60000 && (
                                                            <div className="itin-time-note">
                                                                {formatDuration(Math.round((arrivalTime - item.estimatedArrival) / 60000))} free before this
                                                            </div>
                                                        )}
                                                        {formatBestTime(place.bestTime) && !isCarryOver && (
                                                            <div
                                                                className={`itin-best${isWithinBestTime(place.bestTime, arrivalTime) ? ' is-good' : ''}`}
                                                                title={place.bestTimeReason ? `AI: ${place.bestTimeReason}` : 'AI’s best time to visit'}
                                                            >
                                                                ☀ {isWithinBestTime(place.bestTime, arrivalTime) ? 'Good time · ' : ''}best {formatBestTime(place.bestTime)}
                                                            </div>
                                                        )}
                                                        {!place.isStartingPoint && !place.isEndingPoint && (
                                                            <div style={{ color: '#6b7280', fontSize: isMobile ? 12 : 11, fontWeight: 500, marginTop: 2 }}>
                                                                until {departureTime.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                                                            </div>
                                                        )}
                                                        {canReorder && dayOf[place.id] && (dayOf[place.id].first ? dayOf[place.id].day > 0 : !isAfterHours) && (
                                                            <div className="itin-daymove">
                                                                {dayOf[place.id].first ? (
                                                                    <button type="button" onClick={() => moveToPreviousDay(place.id)}
                                                                        aria-label={`Move ${place.name} to Day ${dayOf[place.id].day}`}>
                                                                        ← Day {dayOf[place.id].day}
                                                                    </button>
                                                                ) : (
                                                                    <button type="button" onClick={() => moveToNextDay(place.id)}
                                                                        aria-label={`Move ${place.name} and the stops after it to the next day`}
                                                                        title="Starts the next day here; the stops after it move along">
                                                                        Next day →
                                                                    </button>
                                                                )}
                                                            </div>
                                                        )}
                                                    </div>
                                                    {isMobile && dragHandle}
                                                    </div>

                                                    {potentialPlaceMeal > 0 && !placeMealCancelled && (
                                                        <div className={isMobile ? 'itin-meal-pill' : undefined} style={isMobile ? undefined : { display: 'flex', alignItems: 'center', gap: 6, marginLeft: 12, flexWrap: 'wrap' }}>
                                                            {!isMobile && <span style={{ color: '#94a3b8' }}>•</span>}
                                                            <span style={{ color: '#f59e0b', fontSize: 12, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 4 }}>
                                                                🍽️ meal break
                                                            </span>
                                                            {isGuest ? (
                                                                <span style={{ fontSize: 12, color: '#475569', fontWeight: 600 }}>{potentialPlaceMeal}m</span>
                                                            ) : (
                                                                <>
                                                                    <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginLeft: 4 }}>
                                                                        <input
                                                                            type="number"
                                                                            min="0"
                                                                            value={potentialPlaceMeal}
                                                                            onChange={(e) => handleDurationChange(placeMealBreakId, parseInt(e.target.value) || 0)}
                                                                            style={{ width: isMobile ? 56 : 48, padding: isMobile ? '4px' : '2px', borderRadius: 6, border: '1px solid #94a3b8', fontSize: 16, fontWeight: 700, color: '#0f172a', textAlign: 'center', outline: 'none' }}
                                                                        />
                                                                        <span style={{ fontSize: 11, color: '#64748b', fontWeight: 500 }}>m</span>
                                                                    </div>
                                                                    <button type="button" onClick={() => toggleBreak(placeMealBreakId)} style={{ background: 'none', border: 'none', color: '#ef4444', fontSize: 11, cursor: 'pointer', padding: isMobile ? '4px 8px' : '2px 6px', borderRadius: 4, fontWeight: 600, minHeight:32 }}>Cancel</button>
                                                                </>
                                                            )}
                                                        </div>
                                                    )}
                                                    {potentialPlaceMeal > 0 && placeMealCancelled && !isGuest && (
                                                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginLeft: 12, flexWrap: 'wrap' }}>
                                                            <span style={{ color: '#94a3b8' }}>•</span>
                                                            <span style={{ color: '#6b7280', fontSize: 12, textDecoration: 'line-through' }}>
                                                                🍽️ Meal break ({potentialPlaceMeal}m)
                                                            </span>
                                                            <button type="button" onClick={() => toggleBreak(placeMealBreakId)} style={{ background: 'none', border: 'none', color: '#3b82f6', fontSize: 11, cursor: 'pointer', padding: isMobile ? '4px 8px' : '2px 6px', borderRadius: 4, fontWeight: 600, minHeight:32 }}>Restore</button>
                                                        </div>
                                                    )}

                                                    {isNightStay && (
                                                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginLeft: 'auto', flexWrap: 'wrap' }}>
                                                            <span style={{ color: '#94a3b8' }}>•</span>
                                                            <span style={{ color: '#172E6E', fontSize: 12, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 4 }}>
                                                                🌙 Night Stay
                                                            </span>
                                                            {!isGuest && (
                                                                <button type="button" onClick={() => setRemovedNightStays(prev => new Set([...prev, place.id]))} style={{ background: 'none', border: 'none', color: '#ef4444', fontSize: 11, cursor: 'pointer', padding: isMobile ? '4px 8px' : '2px 6px', borderRadius: 4, fontWeight: 600, minHeight: 32 }}>Cancel</button>
                                                            )}
                                                        </div>
                                                    )}
                                                    {removedNightStays.has(place.id) && (
                                                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginLeft: 'auto', flexWrap: 'wrap' }}>
                                                            <span style={{ color: '#94a3b8' }}>•</span>
                                                            <span style={{ color: '#6b7280', fontSize: 12, textDecoration: 'line-through' }}>
                                                                🌙 Night Stay
                                                            </span>
                                                            <button type="button" onClick={() => setRemovedNightStays(prev => { const n = new Set(prev); n.delete(place.id); return n; })} style={{ background: 'none', border: 'none', color: '#3b82f6', fontSize: 11, cursor: 'pointer', padding: isMobile ? '4px 8px' : '2px 6px', borderRadius: 4, fontWeight: 600, minHeight: 32 }}>Restore</button>
                                                        </div>
                                                    )}
                                                    {isSpansMidnight && (
                                                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginLeft: 'auto' }}>
                                                            <span style={{ color: '#94a3b8' }}>•</span>
                                                            <span style={{ color: '#15803d', fontSize: 12, fontWeight: 600 }}>📅 Spans 2 days</span>
                                                        </div>
                                                    )}
                                                    {isCheckInStop && !removedNightStays.has(place.id) && (
                                                        <span style={{ background: '#fef3c7', color: '#d97706', fontSize: 11, padding: '2px 8px', borderRadius: 4, fontWeight: 600, marginLeft: 'auto' }}>
                                                            Check-in Stop
                                                        </span>
                                                    )}
                                                    {place.isStartingPoint && (
                                                        <span style={{ background: '#d1fae5', color: '#059669', fontSize: 11, padding: '2px 8px', borderRadius: 4, fontWeight: 600, marginLeft: 'auto' }}>
                                                            Starting Point
                                                        </span>
                                                    )}
                                                    {place.isEndingPoint && (
                                                        <span style={{ background: '#fee2e2', color: '#b91c1c', fontSize: 11, padding: '2px 8px', borderRadius: 4, fontWeight: 600, marginLeft: 'auto' }}>
                                                            Ending Point
                                                        </span>
                                                    )}
                                                </div>
                                            </div>
                                        </div>
                                    </div>

                                    {/* Transit Line */}
                                    {visibleIdx < visibleTimeline.length - 1 && (isCarryOver || !(isNightStay || isSpansMidnight)) && (
                                        <div style={{ display: 'flex', alignItems: 'center', marginBottom: 16 }}>
                                            <div style={{ width: 32, display: 'flex', justifyContent: 'center', marginRight: 16 }}>
                                                <div style={{ width: 2, height: 40, background: '#94a3b8' }} />
                                            </div>
                                            {(transitMinutes > 0 || transitDistance === 'Unroutable') && (() => {
                                                // Meals (and night stays) always show under the drive. Tea
                                                // breaks fold into one line ("6 tea breaks · 1 hr 30 mins");
                                                // the arrow opens the full list, in time order, for editing.
                                                const legKey = `${place.id}-${isCarryOver ? 'carry' : 'main'}`;
                                                const open = openLegs.has(legKey);
                                                const events = transitEvents || [];
                                                const teas = events.filter(e => e.type === 'rest');
                                                const activeTeas = teas.filter(e => !e.isCancelled);
                                                const skipped = teas.length - activeTeas.length;
                                                const teaMinutes = activeTeas.reduce((n, e) => n + (e.duration || 0), 0);
                                                const summary = activeTeas.length
                                                    ? `${activeTeas.length} tea break${activeTeas.length > 1 ? 's' : ''} · ${formatDuration(teaMinutes)}`
                                                    : 'Add a break';
                                                const shown = open ? events : events.filter(e => e.type !== 'rest');
                                                return (
                                                <div style={{ display: 'flex', flexDirection: 'column', width: '100%' }}>
                                                    {transitDistance === 'Unroutable' ? (
                                                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#ef4444', fontSize: 13, fontWeight: 600, paddingLeft: 32, marginBottom: 8 }}>
                                                            ⚠️ Route unavailable (Flight or ferry required)
                                                        </div>
                                                    ) : (
                                                        <div className="itin-drive">
                                                            <DriveTime
                                                                minutes={transitMinutes}
                                                                expected={item.expectedTransitMinutes}
                                                                edited={item.driveEdited}
                                                                distance={transitDistance}
                                                                format={formatDuration}
                                                                readOnly={isGuest}
                                                                onChange={(mins) => setTimeEdit('drives', item.legId, mins)}
                                                            />
                                                            {(!isGuest || activeTeas.length > 0) && (
                                                                <button
                                                                    type="button"
                                                                    className={`itin-breaks-toggle${open ? ' is-open' : ''}`}
                                                                    onClick={() => toggleLeg(legKey)}
                                                                    aria-expanded={open}
                                                                    aria-label={`${summary}${skipped ? `, ${skipped} skipped` : ''} — ${open ? 'hide' : 'show'} breaks`}
                                                                >
                                                                    <span aria-hidden="true">{activeTeas.length ? '☕' : '＋'}</span>
                                                                    {summary}
                                                                    {!isGuest && skipped > 0 && <span className="itin-breaks-skipped">· {skipped} skipped</span>}
                                                                    <ChevronDown size={14} className="itin-breaks-chevron" aria-hidden="true" />
                                                                </button>
                                                            )}
                                                        </div>
                                                    )}

                                                    {transitDistance !== 'Unroutable' && ((open && !isGuest) || shown.some(e => !isGuest || !e.isCancelled)) && (
                                                        <div className="itin-breaks">
                                                            {shown.filter(e => !isGuest || !e.isCancelled).map(event => (
                                                                <div key={event.id} style={{ display: 'flex', alignItems: 'center', gap: 6, marginLeft: 22, marginTop: 4, flexWrap: 'wrap' }}>
                                                                    {!event.isCancelled ? (
                                                                        <>
                                                                            <span style={{ color: event.type === 'meal' ? '#f59e0b' : event.type === 'night_stay' ? '#172E6E' : '#10b981', fontSize: 12 }}>
                                                                                {event.type === 'meal' ? '🍽️' : event.type === 'night_stay' ? '🏨' : '☕'}
                                                                            </span>
                                                                            {event.type === 'meal' && !isGuest ? (
                                                                                <>
                                                                                    <TimePicker
                                                                                        value={toHHMM(event.arrivalTime)}
                                                                                        onChange={(t) => setTimeEdit('mealTimes', event.id, t)}
                                                                                        label={`${event.name} time`}
                                                                                        title="Change when you stop to eat"
                                                                                        className="tp-meal"
                                                                                        onReset={event.timeEdited ? () => setTimeEdit('mealTimes', event.id, null) : undefined}
                                                                                        resetLabel="Usual time"
                                                                                    />
                                                                                    {event.timeEdited && (
                                                                                        <button type="button" className="itin-time-reset" onClick={() => setTimeEdit('mealTimes', event.id, null)} title="Back to the usual meal time" aria-label={`Reset ${event.name.toLowerCase()} time`}>
                                                                                            <RotateCcw size={11} aria-hidden="true" />
                                                                                        </button>
                                                                                    )}
                                                                                </>
                                                                            ) : (
                                                                                <span style={{ color: '#475569', fontSize: 12, fontWeight: 600 }}>
                                                                                    {event.arrivalTime.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                                                                                </span>
                                                                            )}
                                                                            {isGuest ? (
                                                                                <span style={{ fontSize: 11, color: '#64748b' }}>
                                                                                    {event.duration}m {event.name.toLowerCase()}
                                                                                </span>
                                                                            ) : (
                                                                                <>
                                                                                    <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                                                                                        <input
                                                                                            type="number"
                                                                                            min="0"
                                                                                            value={event.duration}
                                                                                            onChange={(e) => handleDurationChange(event.id, parseInt(e.target.value) || 0)}
                                                                                            style={{ width: isMobile ? 56 : 48, padding: isMobile ? '3px 4px' : '1px 2px', borderRadius: 4, border: '1px solid #94a3b8', fontSize: 16, fontWeight: 700, color: '#0f172a', textAlign: 'center', outline: 'none' }}
                                                                                        />
                                                                                        <span style={{ fontSize: 11, color: '#64748b' }}>m {event.name.toLowerCase()}</span>
                                                                                    </div>
                                                                                    <button type="button" onClick={() => toggleBreak(event.id)} style={{ background: 'none', border: 'none', color: '#f97316', fontSize: 10, cursor: 'pointer', padding: isMobile ? '4px 8px' : '1px 4px', fontWeight: 600, minHeight:28 }}>Skip</button>
                                                                                    <button type="button" onClick={() => deleteBreak(event.id)} style={{ background: 'none', border: 'none', color: '#ef4444', fontSize: 10, cursor: 'pointer', padding: isMobile ? '4px 8px' : '1px 4px', fontWeight: 600, minHeight:28 }}>✕</button>
                                                                                </>
                                                                            )}
                                                                        </>
                                                                    ) : (
                                                                        <>
                                                                            <span style={{ color: '#6b7280', fontSize: 12, textDecoration: 'line-through' }}>
                                                                                {event.type === 'meal' ? '🍽️' : event.type === 'night_stay' ? '🏨' : '☕'} {event.name} ({event.duration}m)
                                                                            </span>
                                                                            <button type="button" onClick={() => toggleBreak(event.id)} style={{ background: 'none', border: 'none', color: '#3b82f6', fontSize: 10, cursor: 'pointer', padding: isMobile ? '4px 8px' : '1px 4px', fontWeight: 600, minHeight:28 }}>Restore</button>
                                                                            <button type="button" onClick={() => deleteBreak(event.id)} style={{ background: 'none', border: 'none', color: '#ef4444', fontSize: 10, cursor: 'pointer', padding: isMobile ? '4px 8px' : '1px 4px', fontWeight: 600, minHeight:28 }}>✕</button>
                                                                        </>
                                                                    )}
                                                                </div>
                                                            ))}

                                                            {open && !isGuest && (
                                                            <div style={{ display: 'flex', gap: 8, marginLeft: 22, marginTop: 8, marginBottom: 8, flexWrap: 'wrap' }}>
                                                        <button type="button"
                                                            onClick={() => addManualBreak(idx, 'meal')}
                                                            style={{ background: 'none', border: '1px dashed #f59e0b', color: '#f59e0b', fontSize: 10, cursor: 'pointer', padding: isMobile ? '4px 10px' : '2px 8px', borderRadius: 4, fontWeight: 600, minHeight:32 }}
                                                        >+ Meal</button>
                                                        <button type="button"
                                                            onClick={() => addManualBreak(idx, 'rest')}
                                                            style={{ background: 'none', border: '1px dashed #10b981', color: '#10b981', fontSize: 10, cursor: 'pointer', padding: isMobile ? '4px 10px' : '2px 8px', borderRadius: 4, fontWeight: 600, minHeight:32 }}
                                                        >+ Rest</button>
                                                        <button type="button"
                                                            onClick={() => addManualBreak(idx, 'night_stay')}
                                                            style={{ background: 'none', border: '1px dashed #172E6E', color: '#172E6E', fontSize: 10, cursor: 'pointer', padding: isMobile ? '4px 10px' : '2px 8px', borderRadius: 4, fontWeight: 600, minHeight:32 }}
                                                        >+ Night Stay</button>
                                                    </div>
                                                            )}
                                                        </div>
                                                    )}
                                                </div>
                                                );
                                            })()}
                                        </div>
                                    )}
                                </Fragment>
                            );
                        })
                    )}

                    {visibleTimeline.length > 0 && (
                        <div style={{ display: 'flex', alignItems: 'center', marginTop: 0 }}>
                            <div style={{ width: 32, height: 32, borderRadius: '50%', background: '#10b981', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 2 }}>
                                🏁
                            </div>
                            <div style={{ marginLeft: 16, display: 'flex', alignItems: 'center', gap: 12, background: '#fff', padding: isMobile ? '10px 16px' : '12px 24px', borderRadius: 12, border: '1px solid #e2e8f0', boxShadow: '0 2px 4px rgba(0,0,0,0.02)', flex: 1 }}>
                                {(() => {
                                    const lastItem = visibleTimeline[visibleTimeline.length - 1];
                                    const isNightEnd = lastItem?.isNightStay;
                                    const endTime = isNightEnd ? lastItem.arrivalTime : lastItem.departureTime;
                                    const label = activeView === 'full' ? 'Trip' : `Day ${typeof activeView === 'number' ? activeView + 1 : ''}`;
                                    return (
                                        <span style={{ fontSize: isMobile ? 14 : 15, fontWeight: 700, color: '#0f172a' }}>
                                            {label} Ends At: {endTime.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                                            {isNightEnd && <span style={{ fontSize: 12, color: '#172E6E', fontWeight: 600, marginLeft: 8 }}>🏨 Night stay at {lastItem.place.name}</span>}
                                        </span>
                                    );
                                })()}
                            </div>
                        </div>
                    )}
                </div>
            </div>

            {/* Right Sidebar - Tabbed: Must Visits / Search along route (hidden for guests) */}
            {!isGuest && (isNarrow && sidebarMinimized ? (
                /* Mobile Minimized Handle */
                <button type="button"
                    onClick={() => setSidebarMinimized(false)}
                    style={{
                        width: '100%', flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
                        padding: '12px 16px', minHeight: 48, background: 'rgba(255,255,255,0.85)', backdropFilter: 'blur(20px) saturate(180%)',
                        WebkitBackdropFilter: 'blur(20px) saturate(180%)', borderTop: '1px solid rgba(255,255,255,0.5)',
                        border: 'none', cursor: 'pointer', fontSize: 13, fontWeight: 600, color: '#475569'
                    }}
                >
                    <ChevronUp size={16} />
                    <span>{sidebarTab === 'onway' ? '🛣️ Must Visits' : '🔍 Search along route'}</span>
                </button>
            ) : (
            <div style={{ width: isNarrow ? '100%' : 320, background: 'rgba(255,255,255,0.72)', backdropFilter: 'blur(20px) saturate(180%)', WebkitBackdropFilter: 'blur(20px) saturate(180%)', borderLeft: isNarrow ? 'none' : '1px solid rgba(255,255,255,0.5)', borderTop: isNarrow ? '1px solid rgba(255,255,255,0.5)' : 'none', padding: isNarrow ? '16px 0' : '24px 0', overflowY: 'auto', display: 'flex', flexDirection: 'column', boxShadow: '-8px 0 32px rgba(15,23,42,0.08)', flexShrink: 0 }}>
                {/* Sidebar Tabs */}
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '0 16px', marginBottom: 20, overflowX: 'auto', scrollbarWidth: 'none', msOverflowStyle: 'none' }}>
                    {[{ id: 'onway', label: '🛣️ Must Visits' }, { id: 'nearby', label: '🔍 Search along route' }].map(tab => (
                        <button type="button"
                            key={tab.id}
                            onClick={() => setSidebarTab(tab.id)}
                            style={{
                                flex: '0 0 auto', padding: isMobile ? '8px 11px' : '8px 12px', borderRadius: 20, fontSize: isMobile ? 12 : 12.5, fontWeight: 700, cursor: 'pointer', border: '1.5px solid',
                                background: sidebarTab === tab.id ? '#0f172a' : '#fff',
                                color: sidebarTab === tab.id ? '#fff' : '#6b7280',
                                borderColor: sidebarTab === tab.id ? '#0f172a' : '#e2e8f0',
                                transition: 'all 200ms', whiteSpace: 'nowrap', minHeight: 36
                            }}
                        >{tab.label}</button>
                    ))}
                    {isNarrow && (
                        <button type="button"
                            onClick={() => setSidebarMinimized(true)}
                            title="Minimize"
                            style={{
                                marginLeft: 'auto', flexShrink: 0, width: 32, height: 32, borderRadius: '50%',
                                border: '1.5px solid #e2e8f0', background: '#fff', color: '#6b7280',
                                display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer'
                            }}
                        >
                            <ChevronDown size={16} />
                        </button>
                    )}
                </div>

                <div style={{ flex: 1, padding: '0 16px', overflowY: 'auto' }}>
                    {/* Must Visits Tab */}
                    {sidebarTab === 'onway' && (
                        <>
                            <p style={{ fontSize: 13, color: '#64748b', marginBottom: 16, lineHeight: 1.5 }}>
                                {routeLegsList.length > 0 ? 'Must-visit stops between your route checkpoints' : 'Must-visit places for your trip'}
                            </p>
                            {(loadingOnWay || loadingMoreOnWay) && shownOnWay.length === 0 ? (
                                <div style={{ textAlign: 'center', padding: 32 }}>
                                    <div className="spinner spinner-sm" style={{ borderTopColor: '#0f172a', margin: '0 auto 10px' }} />
                                    <div style={{ fontSize: 13, color: '#64748b' }}>Finding must-visits along your route…</div>
                                </div>
                            ) : shownOnWay.length > 0 ? (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                                    {shownOnWay.map((r, i) => {
                                        const isAdding = addingKeys.has(placeKeyOf(r));
                                        return (
                                            <div key={r.googlePlaceId || r.placeId || `${r.name}-${i}`} style={{ display: 'flex', gap: 10, padding: '10px 12px', border: '1px solid #e2e8f0', borderRadius: 10, alignItems: 'flex-start' }}>
                                                <PlaceThumb place={r} size={52} radius={8} />
                                                <div style={{ flex: 1, minWidth: 0 }}>
                                                    {r.between && <div style={{ fontSize: 11, color: '#1E3A8A', fontWeight: 700, marginBottom: 2 }}>🛣️ {r.between}</div>}
                                                    <div style={{ fontSize: 13, fontWeight: 700, color: '#0f172a', lineHeight: 1.3 }}>{r.name}</div>
                                                    {r.description && (
                                                        <div style={{ fontSize: 11, color: '#64748b', marginTop: 2, lineHeight: 1.4, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
                                                            {r.description}
                                                        </div>
                                                    )}
                                                    {(r.rating || r.estimatedMinutes) && (
                                                        <div style={{ display: 'flex', gap: 8, marginTop: 4, fontSize: 11, color: '#64748b', alignItems: 'center' }}>
                                                            {r.rating && <span style={{ color: '#d97706', fontWeight: 600 }}>⭐ {r.rating}</span>}
                                                            {r.estimatedMinutes && <span>⏱ {formatShort(r.estimatedMinutes)}</span>}
                                                        </div>
                                                    )}
                                                </div>
                                                <button type="button"
                                                    disabled={isAdding}
                                                    onClick={() => addToItinerary(r)}
                                                    style={{ flexShrink: 0, background: '#EEF3FC', color: '#1E3A8A', border: 'none', borderRadius: 8, padding: '5px 10px', fontSize: 11, fontWeight: 700, cursor: isAdding ? 'default' : 'pointer', opacity: isAdding ? 0.65 : 1, alignSelf: 'center', whiteSpace: 'nowrap', minHeight: 32 }}
                                                >{isAdding ? 'Adding…' : '+ Add'}</button>
                                            </div>
                                        );
                                    })}
                                    {onWayError && (
                                        <p style={{ fontSize: 12, color: '#64748b', textAlign: 'center', margin: '4px 0 0' }}>Couldn’t load more places just now.</p>
                                    )}
                                    {!onWayError && onWayNoMore && (
                                        <p style={{ fontSize: 12, color: '#64748b', textAlign: 'center', margin: '4px 0 0' }}>No more new stops found along this route.</p>
                                    )}
                                    <button type="button"
                                        className="btn btn-secondary btn-sm"
                                        onClick={() => loadMustVisits({ initialLoad: false })}
                                        disabled={loadingOnWay || loadingMoreOnWay}
                                        style={{ alignSelf: 'center', width: '100%', justifyContent: 'center', marginTop: 4 }}
                                    >
                                        {loadingMoreOnWay ? 'Loading more…' : onWayError ? 'Try again' : '+ Load more'}
                                    </button>
                                </div>
                            ) : !routeLegsList.length && !fallbackArea ? (
                                <p style={{ fontSize: 12, color: '#94a3b8' }}>Add stops to your trip to see must-visit places along your route.</p>
                            ) : (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: 12, textAlign: 'center', padding: '16px 4px' }}>
                                    <div style={{ fontSize: 13, color: '#64748b', lineHeight: 1.5 }}>
                                        {onWayError
                                            ? 'Couldn’t load must-visit stops right now.'
                                            : onWayResults.length > 0
                                                ? 'All loaded stops are already in your trip.'
                                                : 'No must-visit stops found yet.'}
                                    </div>
                                    <button type="button"
                                        className="btn btn-secondary btn-sm"
                                        onClick={() => loadMustVisits({ initialLoad: onWayError && onWayResults.length === 0 })}
                                        disabled={loadingOnWay || loadingMoreOnWay}
                                        style={{ alignSelf: 'center', width: '100%', justifyContent: 'center' }}
                                    >
                                        {onWayError ? 'Try again' : '+ Load more'}
                                    </button>
                                </div>
                            )}
                        </>
                    )}

                    {/* Search along route Tab */}
                    {sidebarTab === 'nearby' && (
                        <>
                            <p style={{ fontSize: 13, color: '#64748b', marginBottom: 10 }}>Search for places along your route</p>
                            <div style={{ display: 'flex', gap: 8, marginBottom: 10, alignItems: 'center' }}>
                                <div style={{ flex: 1 }}>
                                    <LocationAutocomplete
                                        value={nearbyQuery}
                                        onChange={(val) => setNearbyQuery(val)}
                                        onSelect={(p) => { if (p?.name) runRouteSearch(p.name); }}
                                        onEnterText={(q) => runRouteSearch(q)}
                                        placeholder="e.g. cafe, restaurant, petrol bunk..."
                                    />
                                </div>
                                <button type="button"
                                    disabled={loadingNearby || !nearbyQuery.trim()}
                                    onClick={() => runRouteSearch(nearbyQuery)}
                                    style={{ flexShrink: 0, padding: '8px 14px', borderRadius: 8, border: 'none', background: '#0f172a', color: '#fff', fontWeight: 700, cursor: 'pointer', fontSize: 13, minHeight: 36 }}
                                >{loadingNearby ? '…' : '🔍'}</button>
                            </div>
                            <div className="route-quick-tags" role="group" aria-label="Quick categories along route">
                                {ROUTE_QUICK_TAGS.map((tag) => {
                                    const isActive = activeRouteQuery.trim().toLowerCase() === tag.query.toLowerCase();
                                    return (
                                        <button
                                            key={tag.id}
                                            type="button"
                                            className={`route-quick-tag${isActive ? ' is-active' : ''}`}
                                            aria-pressed={isActive}
                                            onClick={() => {
                                                setNearbyQuery(tag.query);
                                                runRouteSearch(tag.query);
                                            }}
                                        >
                                            <span aria-hidden="true">{tag.icon}</span>
                                            <span>{tag.label}</span>
                                        </button>
                                    );
                                })}
                            </div>
                            {loadingNearby && (
                                <div style={{ textAlign: 'center', padding: 20 }}>
                                    <div className="spinner spinner-sm" style={{ borderTopColor: '#0f172a', margin: '0 auto 8px' }} />
                                    <div style={{ fontSize: 12, color: '#64748b' }}>Searching along route…</div>
                                </div>
                            )}
                            {!loadingNearby && nearbySearched && nearbyResults.length === 0 && (
                                <p style={{ fontSize: 12, color: '#64748b', textAlign: 'center', marginTop: 16 }}>No places found along your route for that search.</p>
                            )}
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: nearbyResults.length ? 4 : 0 }}>
                                {nearbyResults.map((r, i) => {
                                    const isAdding = addingKeys.has(placeKeyOf(r));
                                    return (
                                        <div key={r.placeId || `${r.name}-${i}`} style={{ display: 'flex', gap: 10, padding: '10px 12px', border: '1px solid #e2e8f0', borderRadius: 10, alignItems: 'flex-start' }}>
                                            <PlaceThumb place={r} size={52} radius={8} />
                                            <div style={{ flex: 1, minWidth: 0 }}>
                                                <div style={{ fontSize: 13, fontWeight: 700, color: '#0f172a', lineHeight: 1.3 }}>{r.name}</div>
                                                <div style={{ fontSize: 11, color: '#64748b', marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.description}</div>
                                                {(r.rating || r.routeDistanceKm != null) && (
                                                    <div style={{ display: 'flex', gap: 8, marginTop: 3, fontSize: 10, color: '#64748b', alignItems: 'center', flexWrap: 'wrap' }}>
                                                        {r.rating && <span style={{ color: '#d97706', fontWeight: 600 }}>⭐ {r.rating}</span>}
                                                        {r.routeDistanceKm != null && (
                                                            <span>{r.routeDistanceKm < 1 ? 'On route' : `~${r.routeDistanceKm.toFixed(1)} km off route`}</span>
                                                        )}
                                                    </div>
                                                )}
                                            </div>
                                            <button type="button"
                                                disabled={isAdding}
                                                onClick={() => addToItinerary(r)}
                                                style={{ flexShrink: 0, background: '#EEF3FC', color: '#1E3A8A', border: 'none', borderRadius: 8, padding: '5px 10px', fontSize: 11, fontWeight: 700, cursor: isAdding ? 'default' : 'pointer', opacity: isAdding ? 0.65 : 1, alignSelf: 'center', whiteSpace: 'nowrap', minHeight: 32 }}
                                            >{isAdding ? 'Adding…' : '+ Add'}</button>
                                        </div>
                                    );
                                })}
                            </div>
                        </>
                    )}
                </div>
            </div>
            ))}

            {/* Break Edit Modal */}
            <Modal open={!!editingBreak} onClose={() => setEditingBreak(null)} title={editingBreak?.isNew ? 'Add Break' : 'Edit Break'}>
                {editingBreak && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
                        <div>
                            <label style={{ fontSize: 12, fontWeight: 600, color: '#475569', marginBottom: 6, display: 'block' }}>Name</label>
                            <input
                                type="text"
                                value={editingBreak.name}
                                onChange={e => setEditingBreak(p => ({ ...p, name: e.target.value }))}
                                style={{ width: '100%', padding: '10px 12px', borderRadius: 8, border: '1px solid #e2e8f0', fontSize: 15, outline: 'none', boxSizing: 'border-box' }}
                            />
                        </div>
                        <div>
                            <label style={{ fontSize: 12, fontWeight: 600, color: '#475569', marginBottom: 6, display: 'block' }}>Duration (minutes)</label>
                            <input
                                type="number"
                                min={1}
                                step={5}
                                value={editingBreak.duration}
                                onChange={e => setEditingBreak(p => ({ ...p, duration: e.target.value }))}
                                style={{ width: '100%', padding: '10px 12px', borderRadius: 8, border: '1px solid #e2e8f0', fontSize: 15, outline: 'none', boxSizing: 'border-box' }}
                            />
                        </div>
                        <div>
                            <label style={{ fontSize: 12, fontWeight: 600, color: '#475569', marginBottom: 6, display: 'block' }}>After driving (minutes)</label>
                            <input
                                type="number"
                                min={0}
                                step={5}
                                value={editingBreak.afterDriveMinutes}
                                onChange={e => setEditingBreak(p => ({ ...p, afterDriveMinutes: e.target.value }))}
                                style={{ width: '100%', padding: '10px 12px', borderRadius: 8, border: '1px solid #e2e8f0', fontSize: 15, outline: 'none', boxSizing: 'border-box' }}
                            />
                        </div>
                        <div style={{ display: 'flex', gap: 12, marginTop: 8 }}>
                            <button type="button" onClick={handleSaveBreak} style={{ flex: 1, background: '#0f172a', color: '#fff', border: 'none', padding: '12px', borderRadius: 8, fontSize: 14, fontWeight: 600, cursor: 'pointer', minHeight: 44 }}>
                                Save
                            </button>
                            <button type="button" onClick={() => setEditingBreak(null)} style={{ flex: 1, background: '#f1f5f9', color: '#475569', border: '1px solid #e2e8f0', padding: '12px', borderRadius: 8, fontSize: 14, fontWeight: 600, cursor: 'pointer', minHeight: 44 }}>
                                Cancel
                            </button>
                        </div>
                    </div>
                )}
            </Modal>
        </div>
    );
}

export default function ItineraryPage() {
    usePageSeo({ title: 'Trip Itinerary', robots: 'noindex, nofollow' });
    const [showMap, setShowMap] = useState(false);
    // The map needs Google Maps. Without a key, never mount MapView (its
    // <Map> would render outside an APIProvider and crash) or its toggle.
    const mapOpen = showMap && MAPS_ENABLED;
    return (
        <MapsProvider>
            {/* ItineraryContent stays mounted (just hidden) while the map is
                shown so unsaved schedule edits — manual breaks, skipped/deleted
                breaks, day-split adjustments — survive the toggle. */}
            <div style={{ display: mapOpen ? 'none' : 'contents' }}>
                <ItineraryContent onOpenMap={MAPS_ENABLED ? () => setShowMap(true) : null} />
            </div>
            {mapOpen && <MapView onExitMap={() => setShowMap(false)} exitLabel="Itinerary" />}
        </MapsProvider>
    );
}
