import { loadExecutionSettings, loadPanelSettings, savePanelSettings } from '../settings';
import type { ReviewCoordinator } from '../review-coordinator';
import type { AnalysisJobs } from './analysis-jobs';
import { SafeRequestError } from './errors';
import type { RequestHandlers } from './requests';

export function createSettingsHandlers({ jobs, coordinator }: { jobs: AnalysisJobs; coordinator: ReviewCoordinator }) {
    return {
        GET_SETTINGS: loadPanelSettings,
        SAVE_SETTINGS: savePanelSettings,
        async TEST_AI(_request, { tab }) {
            if (tab?.id) await coordinator.control(tab.id, 'pause');
            await jobs.ensureOffscreen();
            return chrome.runtime.sendMessage({
                target: 'offscreen',
                type: 'EXPLANATION_TEST',
                settings: await loadExecutionSettings(),
            });
        },
        async GET_OVERLAY_PREFERENCES() {
            const saved = (await chrome.storage.local.get('overlayPreferences')).overlayPreferences as {
                heatmap?: boolean;
                arrows?: boolean;
            } | undefined;
            return { heatmap: saved?.heatmap !== false, arrows: saved?.arrows !== false };
        },
        async SET_OVERLAY_PREFERENCES(request, { panel, contentTab }) {
            if (panel || contentTab) {
                if (typeof request.heatmap !== 'boolean' || typeof request.arrows !== 'boolean') {
                    throw new SafeRequestError('Invalid overlay preferences.');
                }
                await chrome.storage.local.set({
                    overlayPreferences: { heatmap: request.heatmap, arrows: request.arrows },
                });
            }
            return { ok: true };
        },
        async SETTINGS_CHANGED(_request, { panel }) {
            if (!panel) return { ok: true };
            // Refresh boards after retiring jobs and cached explanations that used the old settings.
            await jobs.cancel();
            await chrome.runtime.sendMessage({ target: 'offscreen', type: 'EXPLANATION_RESET' }).catch(() => {});
            const tabs = await chrome.tabs.query({ url: ['https://www.chess.com/*', 'https://lichess.org/*'] });
            await Promise.allSettled(tabs.filter(tab => tab.id !== undefined).map(tab => chrome.tabs.sendMessage(tab.id!, { type: 'REFRESH' })));
            return { ok: true };
        },
    } satisfies Partial<RequestHandlers>;
}
