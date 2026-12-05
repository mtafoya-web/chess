import { ReviewLibrary, validPreferences } from '../review-library';
import { reviewFingerprint, type ReviewState } from '../review-model';
import { record } from '../messages';
import type { ReviewSession } from '../review-types';
interface StoreHooks {
    attach(tabId: number, state: ReviewState, requested: boolean): Promise<void>;
    stop(tabId: number): Promise<void>;
    changed(message: {
        type: 'REVIEW_STATE_CHANGED';
        sessionId: string;
        tabId: number;
    }): void;
    saveFailed(tabId: number, sessionId: string): void;
}
interface StoredReviewRun {
    gameId?: string;
    requested: boolean;
    active: boolean;
    selectedPly?: number;
}

/** Owns review state and persistence; scheduling and UI delivery are supplied by hooks. */
export function createReviewStore(hooks: StoreHooks) {
    const library = new ReviewLibrary();
    const reviewStates = new Map<number, ReviewState>();
    const stateLoads = new Map<number, Promise<ReviewState | undefined>>();
    const deletedReviews = new Set<string>();
    const lastSaved = new Map<number, number>();
    const saveTimers = new Map<number, ReturnType<typeof setTimeout>>();
    async function runControl(tabId: number): Promise<StoredReviewRun | undefined> {
        const value = (await chrome.storage.session.get(`reviewRun:${tabId}`))[`reviewRun:${tabId}`];
        if (!record(value) || typeof value.requested !== 'boolean' || value.gameId !== undefined && typeof value.gameId !== 'string') return;
        return {
            gameId: value.gameId as string | undefined,
            requested: value.requested,
            active: value.active !== false,
            selectedPly: Number.isInteger(value.selectedPly) && Number(value.selectedPly) >= 0 && Number(value.selectedPly) <= 1500 ? Number(value.selectedPly) : undefined
        };
    }
    function notifyReview(tabId: number, requested: boolean, flush = false) {
        const state = reviewStates.get(tabId);
        if (!state) return;
        void chrome.storage.session.set({
            [`reviewRun:${tabId}`]: {
                sessionId: state.session.id,
                gameId: state.session.source?.gameId,
                requested,
                active: state.active,
                selectedPly: state.session.selectedPly
            }
        });
        const message = {
            type: 'REVIEW_STATE_CHANGED',
            sessionId: state.session.id,
            tabId
        };
        hooks.changed({
            ...message,
            type: 'REVIEW_STATE_CHANGED'
        });
        saveReview(tabId, flush);
    }
    async function stateFor(tabId: number): Promise<ReviewState | undefined> {
        const loading = stateLoads.get(tabId);
        if (loading) return loading;
        const work = loadState(tabId).finally(() => stateLoads.delete(tabId));
        stateLoads.set(tabId, work);
        return work;
    }
    async function loadState(tabId: number): Promise<ReviewState | undefined> {
        const saved = (await chrome.storage.session.get(`siteReview:${tabId}`))[`siteReview:${tabId}`] as ReviewSession | undefined;
        if (!saved) return;
        let state = reviewStates.get(tabId);
        if (!state || state.session.id !== saved.id) {
            state = await library.open(saved);
            const preferences = (await chrome.storage.local.get('reviewPreferencesV2')).reviewPreferencesV2;
            if (validPreferences(preferences)) state.preferences = preferences;
            reviewStates.set(tabId, state);
            const control = await runControl(tabId);
            const compatible = !!control && control.gameId === saved.source?.gameId;
            if (compatible) {
                state.active = control.active !== false;
                state.session.selectedPly = control.selectedPly ?? state.session.selectedPly;
            }
            await hooks.attach(tabId, state, compatible ? control.requested !== false && control.active !== false : true);
        }
        return state;
    }
    function saveReview(tabId: number, flush = false) {
        if (!flush && saveTimers.has(tabId)) return;
        clearTimeout(saveTimers.get(tabId));
        const write = () => {
            lastSaved.set(tabId, Date.now());
            saveTimers.delete(tabId);
            const state = reviewStates.get(tabId);
            if (state && !deletedReviews.has(reviewFingerprint(state.session))) void library.save(state).catch(() => {
                hooks.saveFailed(tabId, state.session.id);
            });
        };
        if (flush) write();
        else saveTimers.set(tabId, setTimeout(write, Math.max(0, 2000 - (lastSaved.get(tabId) ?? 0))));
    }
    async function allow(session: ReviewSession) {
        deletedReviews.delete(reviewFingerprint(session));
        await library.allow(session);
    }
    async function isDeleted(session: ReviewSession) {
        return deletedReviews.has(reviewFingerprint(session)) || (await library.isDeleted(session));
    }
    async function removeHistory(key?: string) {
        for (const [id, state] of reviewStates) {
            const fingerprint = reviewFingerprint(state.session);
            if (!key || fingerprint === key) {
                await hooks.stop(id);
                deletedReviews.add(fingerprint);
                clearTimeout(saveTimers.get(id));
                saveTimers.delete(id);
                state.attempts = [];
            }
        }
        await library.remove(key);
    }
    function forget(tabId: number) {
        lastSaved.delete(tabId);
        reviewStates.delete(tabId);
        clearTimeout(saveTimers.get(tabId));
        saveTimers.delete(tabId);
    }
    return {
        stateFor,
        saveReview,
        notifyReview,
        runControl,
        allow,
        isDeleted,
        removeHistory,
        forget,
        peek: (tabId: number) => reviewStates.get(tabId),
        tabIds: () => reviewStates.keys(),
        waitForLoad: (tabId: number) => stateLoads.get(tabId),
        history: () => library.list()
    };
}
export type ReviewStore = ReturnType<typeof createReviewStore>;
