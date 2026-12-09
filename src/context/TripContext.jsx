// src/context/TripContext.jsx
import { createContext, useCallback, useContext, useState, useEffect, useMemo } from 'react';
import { isTripClaimed } from '../utils/draftTrips';
import { useAuth } from './AuthContext';

const TripContext = createContext(null);
const EMPTY = [];

async function loadFirebase() {
    const [{ db }, { collection, doc, onSnapshot, query, where, orderBy, getDoc }] =
        await Promise.all([
            import('../config/firebase').then((m) => m.getFirebase()),
            import('firebase/firestore'),
        ]);
    return { db, collection, doc, onSnapshot, query, where, orderBy, getDoc };
}

export function TripProvider({ children }) {
    const { user } = useAuth();
    const [selectedTrip, setSelectedTrip] = useState(null);
    const [placesState, setPlacesState] = useState({ tripId: null, items: EMPTY });
    const [pollsState, setPollsState] = useState({ tripId: null, items: EMPTY });
    const [messagesState, setMessagesState] = useState({ tripId: null, items: EMPTY });
    const [expensesState, setExpensesState] = useState({ tripId: null, items: EMPTY });
    const [membersState, setMembersState] = useState({ tripId: null, members: EMPTY, joinRequests: EMPTY });
    const [routeState, setRouteState] = useState({ tripId: null, value: null });

    const currentTripId = selectedTrip?.id ?? null;
    const collaborationReady = isTripClaimed(selectedTrip);

    const places = currentTripId && placesState.tripId === currentTripId ? placesState.items : EMPTY;
    const members = currentTripId && collaborationReady && membersState.tripId === currentTripId ? membersState.members : EMPTY;
    const joinRequests = currentTripId && collaborationReady && membersState.tripId === currentTripId ? membersState.joinRequests : EMPTY;
    const membersReady = !collaborationReady || membersState.tripId === currentTripId;

    const isTripMember = !!user && !!selectedTrip && (
        selectedTrip.createdBy === user.uid || members.some(m => m.uid === user.uid)
    );
    const collabContentReady = collaborationReady && isTripMember;

    const polls = currentTripId && collabContentReady && pollsState.tripId === currentTripId ? pollsState.items : EMPTY;
    const messages = currentTripId && collabContentReady && messagesState.tripId === currentTripId ? messagesState.items : EMPTY;
    const expenses = currentTripId && collabContentReady && expensesState.tripId === currentTripId ? expensesState.items : EMPTY;
    const routeResult = currentTripId && routeState.tripId === currentTripId ? routeState.value : null;

    const setMembers = useCallback((next) => {
        setMembersState(prev => ({
            ...prev,
            tripId: currentTripId,
            members: typeof next === 'function' ? next(prev.tripId === currentTripId ? prev.members : EMPTY) : next,
        }));
    }, [currentTripId]);

    const setRouteResult = useCallback((next) => {
        setRouteState(prev => ({
            tripId: currentTripId,
            value: typeof next === 'function' ? next(prev.tripId === currentTripId ? prev.value : null) : next,
        }));
    }, [currentTripId]);

    // Real-time listener for places in the selected trip
    useEffect(() => {
        if (!currentTripId) return;
        let unsub = null;
        let cancelled = false;
        (async () => {
            const { db, collection, query, where, onSnapshot } = await loadFirebase();
            if (cancelled) return;
            const q = query(
                collection(db, 'places'),
                where('tripId', '==', currentTripId)
            );
            unsub = onSnapshot(q, (snap) => {
                setPlacesState({ tripId: currentTripId, items: snap.docs.map((d) => ({ id: d.id, ...d.data() })) });
            });
        })();
        return () => { cancelled = true; if (unsub) unsub(); };
    }, [currentTripId]);

    // Keyed on the order's contents, not the array: the trip doc is live, and
    // every snapshot hands over a fresh placeOrder array even when nothing in
    // it changed — which would re-sort and re-render every page using places.
    const placeOrderKey = selectedTrip?.placeOrder?.join(',') ?? '';
    const sortedPlaces = useMemo(() => {
        if (!places.length) return EMPTY;
        const copy = [...places];
        const placeOrder = placeOrderKey ? placeOrderKey.split(',') : [];
        if (placeOrder.length > 0) {
            copy.sort((a, b) => {
                const idxA = placeOrder.indexOf(a.id);
                const idxB = placeOrder.indexOf(b.id);
                if (idxA !== -1 && idxB !== -1) return idxA - idxB;
                if (idxA !== -1) return -1;
                if (idxB !== -1) return 1;
                return 0;
            });
        }
        return copy;
    }, [places, placeOrderKey]);

    // Real-time listener for polls
    useEffect(() => {
        if (!currentTripId || !collabContentReady) return;
        let unsub = null;
        let cancelled = false;
        (async () => {
            const { db, collection, query, where, orderBy, onSnapshot } = await loadFirebase();
            if (cancelled) return;
            const q = query(
                collection(db, 'polls'),
                where('tripId', '==', currentTripId),
                orderBy('createdAt', 'desc')
            );
            unsub = onSnapshot(q, (snap) => {
                setPollsState({ tripId: currentTripId, items: snap.docs.map((d) => ({ id: d.id, ...d.data() })) });
            });
        })();
        return () => { cancelled = true; if (unsub) unsub(); };
    }, [currentTripId, collabContentReady]);

    // Real-time listener for chat messages
    useEffect(() => {
        if (!currentTripId || !collabContentReady) return;
        let unsub = null;
        let cancelled = false;
        (async () => {
            const { db, collection, query, where, orderBy, onSnapshot } = await loadFirebase();
            if (cancelled) return;
            const q = query(
                collection(db, 'messages'),
                where('tripId', '==', currentTripId),
                orderBy('timestamp', 'asc')
            );
            unsub = onSnapshot(q, (snap) => {
                setMessagesState({ tripId: currentTripId, items: snap.docs.map((d) => ({ id: d.id, ...d.data() })) });
            });
        })();
        return () => { cancelled = true; if (unsub) unsub(); };
    }, [currentTripId, collabContentReady]);

    // Real-time listener for expenses
    useEffect(() => {
        if (!currentTripId || !collabContentReady) return;
        let unsub = null;
        let cancelled = false;
        (async () => {
            const { db, collection, query, where, orderBy, onSnapshot } = await loadFirebase();
            if (cancelled) return;
            const q = query(
                collection(db, 'expenses'),
                where('tripId', '==', currentTripId),
                orderBy('timestamp', 'desc')
            );
            unsub = onSnapshot(q, (snap) => {
                setExpensesState({ tripId: currentTripId, items: snap.docs.map((d) => ({ id: d.id, ...d.data() })) });
            });
        })();
        return () => { cancelled = true; if (unsub) unsub(); };
    }, [currentTripId, collabContentReady]);

    // Real-time listener for trip members (includes live location)
    useEffect(() => {
        if (!currentTripId || !collaborationReady) return;
        let isMounted = true;
        let unsub = null;
        const userCache = {};

        (async () => {
            const { db, collection, query, where, onSnapshot, getDoc, doc } = await loadFirebase();
            if (!isMounted) return;
            const q = query(
                collection(db, 'tripMembers'),
                where('tripId', '==', currentTripId)
            );

            unsub = onSnapshot(q, async (snap) => {
                const memberDocs = snap.docs.map((d) => d.data());
                const enrichedMembers = await Promise.all(
                    memberDocs.map(async (m) => {
                        if (!userCache[m.uid]) {
                            const userSnap = await getDoc(doc(db, 'users', m.uid));
                            if (userSnap.exists()) {
                                userCache[m.uid] = userSnap.data();
                            } else {
                                userCache[m.uid] = { displayName: 'Unknown User', photoURL: null };
                            }
                        }
                        return {
                            ...userCache[m.uid],
                            role: m.role,
                            requestedAt: m.requestedAt || null,
                            currentLocation: m.currentLocation,
                            locationUpdatedAt: m.locationUpdatedAt,
                            uid: m.uid,
                        };
                    })
                );

                if (!isMounted) return;
                setMembersState({
                    tripId: currentTripId,
                    members: enrichedMembers.filter((m) => m.role !== 'pending'),
                    joinRequests: enrichedMembers.filter((m) => m.role === 'pending'),
                });
            });
        })();

        return () => {
            isMounted = false;
            if (unsub) unsub();
        };
    }, [currentTripId, collaborationReady]);

    return (
        <TripContext.Provider
            value={{
                selectedTrip,
                setSelectedTrip,
                places: sortedPlaces,
                polls,
                messages,
                expenses,
                members,
                membersReady,
                setMembers,
                joinRequests,
                routeResult,
                setRouteResult,
            }}
        >
            {children}
        </TripContext.Provider>
    );
}

export function useTrip() {
    const context = useContext(TripContext);
    if (!context) throw new Error('useTrip must be used within TripProvider');
    return context;
}
