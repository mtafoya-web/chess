import { Chess } from 'chess.js';
import { normalizedFen, playUci } from '../chess';
import { DEFAULT_REVIEW_PREFERENCES } from '../review-scoring';
import { recordAssessment, validPreferences } from '../review-library';
import { loadExecutionSettings } from '../settings';
import type { AnalysisEvent, MoveAnalysisRequest } from '../types';
import type { ReviewEvent, ReviewRequest, ReviewSession } from '../review-types';
import { bindCapturedSnapshot, resolveReviewPly } from '../site-review';
import type { ReviewCoordinator } from '../review-coordinator';
import type { ReviewStore } from './review-store';
import type { SiteAccess } from './site-access';
import { SafeRequestError } from './errors';
interface JobDependencies {
    store: ReviewStore;
    site: SiteAccess;
    coordinator: ReviewCoordinator;
    broadcast(event: AnalysisEvent | ReviewEvent, manual: boolean): void;
}

/** Owns engine jobs, cancellation, and serialized delivery of current results. */
export function createAnalysisJobs(dependencies: JobDependencies) {
    const {
        store,
        site,
        coordinator,
        broadcast
    } = dependencies;
    let creating: Promise<void> | undefined;
    let serial = Promise.resolve();
    let generation = 0;
    let pendingTabId: number | undefined;
    let active: {
        requestId: string;
        tabId: number;
        manual: boolean;
        sessionId?: string;
    } | undefined;
    const reviewJobs = new Map<string, {
        tabId: number;
        sessionId: string;
        ai: boolean;
    }>();
    async function cancelReviewJob(requestId: string) {
        reviewJobs.delete(requestId);
        if (active?.requestId === requestId) {
            active = undefined;
            pendingTabId = undefined;
            generation++;
            await chrome.storage.session.remove('activeAnalysis');
        }
        await chrome.runtime.sendMessage({
            target: 'offscreen',
            type: 'REVIEW_CANCEL',
            requestId
        }).catch(() => {});
    }
    async function ensureOffscreen() {
        const contexts = await chrome.runtime.getContexts({
            contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT]
        });
        if (contexts.length) return;
        if (!creating) creating = chrome.offscreen.createDocument({
            url: 'offscreen.html',
            reasons: [chrome.offscreen.Reason.WORKERS],
            justification: 'Run locally packaged Stockfish in a Web Worker.'
        }).finally(() => {
            creating = undefined;
        });
        await creating;
    }
    async function cancel(tabId?: number) {
        for (const id of store.tabIds()) if (tabId === undefined || id === tabId) await coordinator.control(id, 'hide');
        // Closing an unrelated tab must leave the selected job ahead of the sweep.
        if (tabId !== undefined && active?.tabId !== tabId && pendingTabId !== tabId) return;
        coordinator.release();
        if (active?.sessionId) broadcast({
            type: 'REVIEW_ERROR',
            requestId: active.requestId,
            sessionId: active.sessionId,
            tabId: active.tabId,
            text: 'Review paused. Select a move or restart game analysis to continue.'
        }, active.manual);
        reviewJobs.clear();
        generation++;
        active = undefined;
        pendingTabId = undefined;
        await chrome.storage.session.remove('activeAnalysis');
        await chrome.runtime.sendMessage({
            target: 'offscreen',
            type: 'ENGINE_CANCEL'
        }).catch(() => {});
    }
    async function start(request: MoveAnalysisRequest, tabId: number, manual: boolean) {
        if (active?.sessionId) broadcast({
            type: 'REVIEW_ERROR',
            requestId: active.requestId,
            sessionId: active.sessionId,
            tabId: active.tabId,
            text: 'Review paused for position analysis. Select a move to resume.'
        }, active.manual);
        reviewJobs.clear();
        const turn = ++generation;
        pendingTabId = tabId;
        const fen = normalizedFen(request.fen);
        await ensureOffscreen();
        if (turn !== generation) return;
        await chrome.runtime.sendMessage({
            target: 'offscreen',
            type: 'ENGINE_CANCEL'
        });
        const settings = await loadExecutionSettings();
        const savedPreferences = (await chrome.storage.local.get('reviewPreferencesV2')).reviewPreferencesV2;
        const level = validPreferences(savedPreferences) ? savedPreferences.level : DEFAULT_REVIEW_PREFERENCES.level;
        if (turn !== generation) return;
        const nativeEvaluation = !manual && settings.analysisSource !== 'local' ? await site.nativeAdvice(tabId, fen, (await chrome.tabs.get(tabId)).url) : undefined;
        if (turn !== generation) return;
        active = {
            requestId: request.requestId,
            tabId,
            manual
        };
        pendingTabId = undefined;
        await chrome.storage.session.set({
            activeAnalysis: active
        });
        if (turn !== generation) return;
        await chrome.runtime.sendMessage({
            ...request,
            target: 'offscreen',
            type: 'ENGINE_START',
            fen,
            tabId,
            manual,
            settings,
            nativeEvaluation,
            level
        });
    }
    function enqueue(request: MoveAnalysisRequest, tabId: number, manual: boolean) {
        if (active?.manual && !manual) return;
        // Start immediately; generation guards async setup, offscreen cancels the preceding search.
        void coordinator.select(request.requestId, tabId).then(() => start(request, tabId, manual)).catch(() => {
            coordinator.settled(request.requestId);
            broadcast({
                type: 'ERROR',
                requestId: request.requestId,
                tabId,
                text: 'Unable to start analysis.'
            }, manual);
        });
    }
    async function startReview(request: ReviewRequest, tabId: number, turn = ++generation) {
        pendingTabId = tabId;
        if (typeof request.sessionId !== 'string' || request.sessionId.length > 120 || typeof request.requestId !== 'string' || request.requestId.length > 120 || !Array.isArray(request.moves) || request.moves.length > 1500 || !Number.isInteger(request.ply) || request.ply < 0 || request.ply > request.moves.length) throw new SafeRequestError('Invalid review request.');
        // History was captured and replayed when the trusted session was created.
        // Offscreen validates the requested branch before each engine job.
        const current = () => turn === generation && (!request.background || coordinator.owns(request.requestId));
        await ensureOffscreen();
        if (!current()) return;
        if (!request.background) {
            reviewJobs.clear();
            await chrome.runtime.sendMessage({
                target: 'offscreen',
                type: 'ENGINE_CANCEL'
            });
        }
        const settings = await loadExecutionSettings();
        if (!current()) return;
        const reviewState = await store.stateFor(tabId);
        if (!current()) return;
        request = {
            ...request,
            level: reviewState?.preferences.level ?? 'beginner'
        };
        reviewJobs.set(request.requestId, {
            tabId,
            sessionId: request.sessionId,
            ai: request.ai !== false && !request.attempt
        });
        active = {
            requestId: request.requestId,
            tabId,
            manual: false,
            sessionId: request.sessionId
        };
        pendingTabId = undefined;
        await chrome.storage.session.set({
            activeAnalysis: active
        });
        if (!current()) return;
        await chrome.runtime.sendMessage({
            target: 'offscreen',
            type: 'REVIEW_START',
            request,
            tabId,
            manual: false,
            settings
        });
    }
    async function analyzeReview(request: ReviewRequest, tab: chrome.tabs.Tab & {
        id: number;
    }) {
        if (request.background) throw new SafeRequestError('Whole-game analysis is managed automatically. Use the review pause or resume control.');
        await coordinator.select(request.requestId, tab.id!);
        const turn = ++generation;
        pendingTabId = tab.id;
        const key = `siteReview:${tab.id}`;
        const saved = (await chrome.storage.session.get(key))[key] as ReviewSession | undefined;
        if (turn !== generation) return {
            ok: true
        };
        if (!saved || saved.id !== request.sessionId || saved.initialFen !== request.initialFen || JSON.stringify(saved.moves.map(move => move.uci)) !== JSON.stringify(request.moves)) throw new SafeRequestError('Start review for this selected game first.');
        const native = bindCapturedSnapshot(saved, await site.snapshotFor(tab));
        if (turn !== generation) return {
            ok: true
        };
        if (!native?.allowed || resolveReviewPly(saved, native) === undefined) throw new SafeRequestError('Waiting for a verified position on the website board.');
        // Full-game jobs may evaluate other plies but never navigate the native board.
        if (request.attempt) {
            const selected = resolveReviewPly(saved, native);
            if (!request.ply || selected !== request.ply && selected !== request.ply - 1) throw new SafeRequestError('Return to the exercise position before checking your answer.');
            const board = new Chess(saved.moves[request.ply - 1].beforeFen);
            playUci(board, request.attempt);
        }
        if (!request.attempt && !request.background && resolveReviewPly(saved, native) !== request.ply) throw new SafeRequestError('The selected move changed.');
        await startReview(request as ReviewRequest, tab.id!, turn);
        return {
            ok: true
        };
    }
    function handleEvent(event: AnalysisEvent | ReviewEvent, manual: boolean) {
        const eventGeneration = generation;
        serial = serial.then(async () => {
            const incoming = event;
            if (eventGeneration !== generation && !reviewJobs.has(incoming.requestId)) return;
            const saved = (await chrome.storage.session.get('activeAnalysis')).activeAnalysis as typeof active;
            if (eventGeneration !== generation && !reviewJobs.has(incoming.requestId)) return;
            if (!active && saved && typeof saved.requestId === 'string' && typeof saved.tabId === 'number' && typeof saved.manual === 'boolean') active = saved;
            const reviewJob = reviewJobs.get(event.requestId);
            const authorizedReview = 'sessionId' in event && reviewJob?.tabId === event.tabId && reviewJob.sessionId === event.sessionId && manual === false;
            if (authorizedReview || active?.requestId === event.requestId && active.tabId === event.tabId && active.manual === manual && (!('sessionId' in event) || event.sessionId === active.sessionId)) {
                if (event.type === 'REVIEW_RESULT') {
                    const state = await store.stateFor(event.tabId);
                    if (state?.session.id === event.sessionId) {
                        recordAssessment(state, event);
                        store.notifyReview(event.tabId, coordinator.requested(event.tabId));
                    }
                }
                if (event.type === 'REVIEW_OPENING') {
                    const state = await store.stateFor(event.tabId);
                    const assessment = state?.assessments.find(a => a.ply === event.ply);
                    if (state?.session.id === event.sessionId && assessment) {
                        assessment.opening = event.opening;
                        state.updatedAt = Date.now();
                        store.saveReview(event.tabId);
                    }
                }
                broadcast(event, authorizedReview ? false : active!.manual);
                if (event.type === 'REVIEW_EXPLANATION_STATE' && event.state !== 'pending' || event.type === 'REVIEW_ERROR' || event.type === 'REVIEW_PRACTICE_RESULT') reviewJobs.delete(event.requestId);
                if (event.type === 'REVIEW_ENGINE_COMPLETE' && reviewJob && !reviewJob.ai) reviewJobs.delete(event.requestId);
                if (event.type === 'REVIEW_ENGINE_COMPLETE' || event.type === 'REVIEW_ERROR' || event.type === 'REVIEW_PRACTICE_RESULT') coordinator.settled(event.requestId, event.type === 'REVIEW_ERROR' ? event.text : undefined);
                if (active?.manual && !active.sessionId && (event.type === 'ERROR' || event.type === 'ENGINE_RESULT' && event.result.terminal || event.type === 'EXPLANATION_STATE' && event.state !== 'pending')) {
                    active = undefined;
                    await chrome.storage.session.remove('activeAnalysis');
                    coordinator.release(event.requestId);
                }
            }
        }).catch(() => {});
    }
    async function cancelSelection(tabId: number, requestId?: string) {
        if (requestId) {
            const id = requestId;
            if (coordinator.ownsSelection(id, tabId)) {
                if (pendingTabId === tabId) {
                    generation++;
                    pendingTabId = undefined;
                }
                await cancelReviewJob(id);
                coordinator.release(id);
            } else if (reviewJobs.get(id)?.tabId === tabId && !id.startsWith('sweep-') || active?.requestId === id && active.tabId === tabId && !active.manual) await cancelReviewJob(id);
        } else {
            const ids = [...reviewJobs].filter(([id, job]) => job.tabId === tabId && !id.startsWith('sweep-')).map(([id]) => id);
            if (active && active.tabId === tabId && !active.manual && !active.sessionId) ids.push(active.requestId);
            for (const id of ids) {
                await cancelReviewJob(id);
                coordinator.release(id);
            }
        }
    }
    return {
        ensureOffscreen,
        cancelReviewJob,
        cancel,
        enqueue,
        startReview,
        analyzeReview,
        handleEvent,
        cancelSelection,
        isManual: () => !!active?.manual,
        isManualReview: () => !!active?.sessionId && active.manual
    };
}
export type AnalysisJobs = ReturnType<typeof createAnalysisJobs>;
