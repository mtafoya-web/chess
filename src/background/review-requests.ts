import { DEFAULT_REVIEW_PREFERENCES } from '../review-scoring';
import { recordPractice } from '../review-library';
import { parseLichessGameUrl } from '../site-game-route';
import type { ReviewCoordinator } from '../review-coordinator';
import type { ReviewStore } from './review-store';
import type { RequestContext, RequestHandlers, RequestOf } from './requests';

export function createReviewHandlers({ store, coordinator }: { store: ReviewStore; coordinator: ReviewCoordinator }) {
    // Board view, practice records, and review controls share the active session check.
    async function updateReview(request: RequestOf<'REVIEW_VIEW' | 'REVIEW_PRACTICE_RECORD' | 'REVIEW_CONTROL'>, { tab }: RequestContext) {
        if (!tab?.id) return { error: 'Open the reviewed game first.' };
        const state = await store.stateFor(tab.id);
        if (!state || state.session.id !== request.sessionId) {
            return { error: 'The selected game changed. Start its review again.' };
        }
        if (request.type === 'REVIEW_VIEW') {
            if (request.ply > state.session.moves.length) return { error: 'Invalid selected move.' };
            if (request.practicePly !== undefined && request.practicePly > state.session.moves.length) {
                return { error: 'Invalid exercise.' };
            }
            state.session.selectedPly = request.ply;
            state.practicePly = request.practicePly;
            if (request.active === false) await coordinator.control(tab.id, 'stop');
            else if (request.practicePly !== undefined) await coordinator.control(tab.id, 'pause');
            store.notifyReview(tab.id, coordinator.requested(tab.id));
            return { ok: true };
        }
        if (request.type === 'REVIEW_PRACTICE_RECORD') {
            if (request.ply > state.session.moves.length) return { error: 'Invalid exercise.' };
            recordPractice(state, { ply: request.ply, outcome: request.outcome, at: Date.now() });
            store.saveReview(tab.id);
            return { ok: true };
        }
        if (request.action === 'sweep') {
            await coordinator.control(tab.id, coordinator.requested(tab.id) ? 'pause' : 'resume');
            return { ok: true };
        }
        if (request.action === 'preferences' && request.preferences) {
            state.preferences = request.preferences;
            await chrome.storage.local.set({ reviewPreferencesV2: request.preferences });
            store.saveReview(tab.id);
        }
        await chrome.tabs.sendMessage(tab.id, request);
        return { ok: true };
    }

    return {
        async REVIEW_RUN_CONTROL(request, { tab }) {
            if (!tab?.id) return { error: 'Open the reviewed game first.' };
            const state = await store.stateFor(tab.id);
            if (state?.session.id !== request.sessionId) return { error: 'The selected game changed.' };
            await coordinator.control(tab.id, request.action);
            return { ok: true };
        },
        async GET_REVIEW_PREFERENCES() {
            return { preferences: (await chrome.storage.local.get('reviewPreferencesV2')).reviewPreferencesV2 ?? DEFAULT_REVIEW_PREFERENCES };
        },
        async SET_REVIEW_PREFERENCES(request, { tab }) {
            await chrome.storage.local.set({ reviewPreferencesV2: request.preferences });
            if (tab?.id) {
                const state = await store.stateFor(tab.id);
                if (state) {
                    state.preferences = request.preferences;
                    store.saveReview(tab.id);
                    await chrome.tabs.sendMessage(tab.id, {
                        type: 'REVIEW_CONTROL',
                        sessionId: state.session.id,
                        action: 'preferences',
                        preferences: request.preferences,
                    }).catch(() => {});
                }
            }
            return { ok: true };
        },
        async DISMISS_LEVEL_SUGGESTION(request) {
            await chrome.storage.local.set({ levelSuggestionAfter: request.after });
            return { ok: true };
        },
        async GET_REVIEW_STATE(_request, { tab }) {
            const state = tab?.id ? await store.stateFor(tab.id) : undefined;
            if (!state || !tab?.url || !state.session.source) return {};
            const page = new URL(tab.url);
            const source = new URL(state.session.source.url);
            if (page.origin !== source.origin) return {};
            const currentGame = parseLichessGameUrl(page);
            const savedGame = parseLichessGameUrl(source);
            if (currentGame || savedGame) {
                return currentGame && savedGame && currentGame.gameId === savedGame.gameId
                    && currentGame.gameId === state.session.source.gameId ? { state } : {};
            }
            return page.pathname === source.pathname ? { state } : {};
        },
        async GET_LEARNING_HISTORY() {
            return {
                history: await store.history(),
                suggestionAfter: (await chrome.storage.local.get('levelSuggestionAfter')).levelSuggestionAfter ?? 0,
            };
        },
        async DELETE_LEARNING_HISTORY(request) {
            await store.removeHistory(request.key);
            return { ok: true };
        },
        REVIEW_VIEW: updateReview,
        REVIEW_PRACTICE_RECORD: updateReview,
        REVIEW_CONTROL: updateReview,
    } satisfies Partial<RequestHandlers>;
}
