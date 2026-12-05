import { DEFAULT_REVIEW_PREFERENCES } from '../review-scoring';
import { recordPractice } from '../review-library';
import { normalizedFen } from '../chess';
import { loadExecutionSettings, loadPanelSettings, savePanelSettings } from '../settings';
import type { BackgroundRequest } from '../messages';
import { isSiteTheme, themePageUrl } from '../theme';
import { parseLichessGameUrl } from '../site-game-route';
import type { ReviewCoordinator } from '../review-coordinator';
import type { ReviewStore } from './review-store';
import type { AnalysisJobs } from './analysis-jobs';
import type { GameCaptureService } from './game-capture-service';
import { currentTab, type SiteAccess } from './site-access';
import { SafeRequestError } from './errors';
interface RequestDependencies {
    store: ReviewStore;
    site: SiteAccess;
    jobs: AnalysisJobs;
    capture: GameCaptureService;
    coordinator: ReviewCoordinator;
    hasPanels(): boolean;
    publish(message: object): void;
}

/** Dispatches trusted requests; authorization remains at the runtime boundary. */
export function createRequestHandler(dependencies: RequestDependencies) {
    const {
        store,
        site,
        jobs,
        capture,
        coordinator,
        hasPanels,
        publish
    } = dependencies;
    return async (request: BackgroundRequest, sender: chrome.runtime.MessageSender, panel: boolean) => {
        const tab = await currentTab();
        if (!panel && tab?.id !== sender.tab?.id) return {
            error: 'Unauthorized request.'
        };
        if (request.type === 'REVIEW_RUN_CONTROL') {
            if (!tab?.id) return {
                error: 'Open the reviewed game first.'
            };
            const state = await store.stateFor(tab.id);
            if (state?.session.id !== request.sessionId) return {
                error: 'The selected game changed.'
            };
            await coordinator.control(tab.id, request.action);
            return {
                ok: true
            };
        }
        if (request.type === 'GET_REVIEW_PREFERENCES') return {
            preferences: (await chrome.storage.local.get('reviewPreferencesV2')).reviewPreferencesV2 ?? DEFAULT_REVIEW_PREFERENCES
        };
        if (request.type === 'SET_REVIEW_PREFERENCES') {
            await chrome.storage.local.set({
                reviewPreferencesV2: request.preferences
            });
            if (tab?.id) {
                const state = await store.stateFor(tab.id);
                if (state) {
                    state.preferences = request.preferences;
                    store.saveReview(tab.id);
                    await chrome.tabs.sendMessage(tab.id, {
                        type: 'REVIEW_CONTROL',
                        sessionId: state.session.id,
                        action: 'preferences',
                        preferences: request.preferences
                    }).catch(() => {});
                }
            }
            return {
                ok: true
            };
        }
        if (request.type === 'DISMISS_LEVEL_SUGGESTION') {
            await chrome.storage.local.set({
                levelSuggestionAfter: request.after
            });
            return {
                ok: true
            };
        }
        if (request.type === 'GET_REVIEW_STATE') {
            const state = tab?.id ? await store.stateFor(tab.id) : undefined;
            if (!state || !tab?.url || !state.session.source) return {};
            const page = new URL(tab.url),
                source = new URL(state.session.source.url);
            if (page.origin !== source.origin) return {};
            const currentGame = parseLichessGameUrl(page),
                savedGame = parseLichessGameUrl(source);
            if (currentGame || savedGame) return currentGame && savedGame && currentGame.gameId === savedGame.gameId && currentGame.gameId === state.session.source.gameId ? {
                state
            } : {};
            return page.pathname === source.pathname ? {
                state
            } : {};
        }
        if (request.type === 'GET_LEARNING_HISTORY') return {
            history: await store.history(),
            suggestionAfter: (await chrome.storage.local.get('levelSuggestionAfter')).levelSuggestionAfter ?? 0
        };
        if (request.type === 'DELETE_LEARNING_HISTORY') {
            await store.removeHistory(request.key);
            return {
                ok: true
            };
        }
        if (request.type === 'REVIEW_VIEW' || request.type === 'REVIEW_PRACTICE_RECORD' || request.type === 'REVIEW_CONTROL') {
            if (!tab?.id) return {
                error: 'Open the reviewed game first.'
            };
            const state = await store.stateFor(tab.id);
            if (!state || state.session.id !== request.sessionId) return {
                error: 'The selected game changed. Start its review again.'
            };
            if (request.type === 'REVIEW_VIEW') {
                if (request.ply > state.session.moves.length) return {
                    error: 'Invalid selected move.'
                };
                if (request.practicePly !== undefined && request.practicePly > state.session.moves.length) return {
                    error: 'Invalid exercise.'
                };
                state.session.selectedPly = request.ply;
                state.practicePly = request.practicePly;
                if (request.active === false) await coordinator.control(tab.id, 'stop');else if (request.practicePly !== undefined) await coordinator.control(tab.id, 'pause');
                store.notifyReview(tab.id, coordinator.requested(tab.id));
                return {
                    ok: true
                };
            }
            if (request.type === 'REVIEW_PRACTICE_RECORD') {
                if (request.ply > state.session.moves.length) return {
                    error: 'Invalid exercise.'
                };
                recordPractice(state, {
                    ply: request.ply,
                    outcome: request.outcome,
                    at: Date.now()
                });
                store.saveReview(tab.id);
                return {
                    ok: true
                };
            }
            if (request.action === 'sweep') {
                await coordinator.control(tab.id, coordinator.requested(tab.id) ? 'pause' : 'resume');
                return {
                    ok: true
                };
            }
            if (request.action === 'preferences' && request.preferences) {
                state.preferences = request.preferences;
                await chrome.storage.local.set({
                    reviewPreferencesV2: request.preferences
                });
                store.saveReview(tab.id);
            }
            await chrome.tabs.sendMessage(tab.id, request);
            return {
                ok: true
            };
        }
        if (request.type === 'GET_SETTINGS') return loadPanelSettings();
        if (request.type === 'TEST_AI') {
            if (tab?.id) await coordinator.control(tab.id, 'pause');
            await jobs.ensureOffscreen();
            return chrome.runtime.sendMessage({
                target: 'offscreen',
                type: 'EXPLANATION_TEST',
                settings: await loadExecutionSettings()
            });
        }
        if (request.type === 'SAVE_SETTINGS') return savePanelSettings(request);
        if (request.type === 'GET_OVERLAY_PREFERENCES') {
            const saved = (await chrome.storage.local.get('overlayPreferences')).overlayPreferences as {
                heatmap?: boolean;
                arrows?: boolean;
            } | undefined;
            return {
                heatmap: saved?.heatmap !== false,
                arrows: saved?.arrows !== false
            };
        }
        if (request.type === 'SET_OVERLAY_PREFERENCES' && (panel || sender.frameId === 0 && tab?.id === sender.tab?.id)) {
            if (typeof request.heatmap !== 'boolean' || typeof request.arrows !== 'boolean') throw new SafeRequestError('Invalid overlay preferences.');
            await chrome.storage.local.set({
                overlayPreferences: {
                    heatmap: request.heatmap,
                    arrows: request.arrows
                }
            });
            return {
                ok: true
            };
        }
        if (!panel && request.type === 'SITE_THEME' && sender.frameId === 0 && tab?.id === sender.tab?.id && isSiteTheme(request.theme)) {
            if (!sender.url || !tab.url || themePageUrl(sender.url) !== themePageUrl(tab.url)) return {
                ok: false
            };
            const url = themePageUrl(sender.url);
            await chrome.storage.session.set({
                [`siteTheme:${tab.id}`]: {
                    url,
                    theme: request.theme
                }
            });
            publish({
                type: 'SITE_THEME',
                tabId: tab.id,
                url,
                theme: request.theme
            });
            return {
                ok: true
            };
        }
        if (panel && request.type === 'GET_SITE_THEME') {
            const saved = (tab?.id ? (await chrome.storage.session.get(`siteTheme:${tab.id}`))[`siteTheme:${tab.id}`] : undefined) as {
                url?: string;
                theme?: unknown;
            } | undefined;
            const url = themePageUrl(tab?.url ?? '');
            return {
                tabId: tab?.id ?? -1,
                url,
                theme: saved?.url && themePageUrl(saved.url) === url && isSiteTheme(saved.theme) ? saved.theme : undefined
            };
        }
        if (panel && request.type === 'CAPTURE_GAME') return {
            session: await capture.captureGame(tab)
        };
        if (panel && (request.type === 'START_PAGE_REVIEW' || request.type === 'IMPORT_PAGE_REVIEW')) {
            if (!tab?.id || !tab.url || !/^https:\/\/(www\.chess\.com|lichess\.org)\//.test(tab.url)) throw new SafeRequestError('Open a supported completed game or study board first.');
            const session = request.type === 'IMPORT_PAGE_REVIEW' ? await capture.importGame({
                ...tab,
                id: tab.id,
                url: tab.url
            }, request.pgn) : await capture.captureGame(tab);
            await chrome.tabs.sendMessage(tab.id, {
                type: 'REVIEW_LOADED',
                session
            });
            return {
                ok: true,
                title: session.title
            };
        }
        if (!panel && request.type === 'REVIEW_AVAILABILITY' && tab?.id === sender.tab!.id && sender.frameId === 0) {
            return capture.availability(tab);
        }
        if (!panel && request.type === 'OPEN_REVIEW' && tab?.id === sender.tab!.id && sender.frameId === 0) {
            return {
                session: await capture.captureGame(tab)
            };
        }
        if (!panel && request.type === 'NATIVE_REVIEW_REQUEST' && tab?.id === sender.tab!.id && sender.frameId === 0) {
            return {
                snapshot: await site.snapshotFor(tab)
            };
        }
        if (!panel && request.type === 'NATIVE_REVIEW_NAVIGATE' && tab?.id === sender.tab!.id && sender.frameId === 0) {
            return site.navigate(request, tab.id!, sender.url!);
        }
        if (!panel && request.type === 'REVIEW_ANALYZE' && tab?.id === sender.tab!.id && sender.frameId === 0) {
            return jobs.analyzeReview(request, {
                ...tab,
                id: tab.id!
            });
        }
        if (request.type === 'POSITION_REQUEST' && !panel && tab?.id === sender.tab!.id && sender.frameId === 0) {
            const {
                fen
            } = await site.snapshotFor(tab);
            return {
                fen: fen ? normalizedFen(fen) : undefined
            };
        } else if (request.type === 'ANALYSIS_REQUEST') {
            if (typeof request.requestId !== 'string' || typeof request.fen !== 'string' || request.fen.length > 200) throw new SafeRequestError('Invalid analysis request.');
            if (panel) {
                if (!hasPanels()) throw new SafeRequestError('Open the side panel first.');
                jobs.enqueue(request, tab?.id ?? -1, true);
            } else if (tab?.id === sender.tab!.id && sender.frameId === 0) jobs.enqueue(request, sender.tab!.id!, false);
        } else if (request.type === 'CANCEL') {
            if (panel && jobs.isManual()) await jobs.cancel();else if (!panel) await jobs.cancelSelection(sender.tab!.id!, request.requestId);
        } else if (panel && request.type === 'REOPEN' && tab?.id) await chrome.tabs.sendMessage(tab.id, {
            type: 'REOPEN'
        });else if (panel && request.type === 'SETTINGS_CHANGED') {
            await jobs.cancel();
            await chrome.runtime.sendMessage({
                target: 'offscreen',
                type: 'EXPLANATION_RESET'
            }).catch(() => {});
            const tabs = await chrome.tabs.query({
                url: ['https://www.chess.com/*', 'https://lichess.org/*']
            });
            await Promise.allSettled(tabs.filter(t => t.id !== undefined).map(t => chrome.tabs.sendMessage(t.id!, {
                type: 'REFRESH'
            })));
        }
        return {
            ok: true
        };
    };
}
