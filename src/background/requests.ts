import type { BackgroundRequest } from '../messages';
import type { ReviewCoordinator } from '../review-coordinator';
import type { ReviewStore } from './review-store';
import type { AnalysisJobs } from './analysis-jobs';
import type { GameCaptureService } from './game-capture-service';
import { currentTab, type SiteAccess } from './site-access';
import { SafeRequestError } from './errors';
import { createReviewHandlers } from './review-requests';
import { createSettingsHandlers } from './settings-requests';
import { createSiteHandlers } from './site-requests';

interface RequestDependencies {
    store: ReviewStore;
    site: SiteAccess;
    jobs: AnalysisJobs;
    capture: GameCaptureService;
    coordinator: ReviewCoordinator;
    hasPanels(): boolean;
    publish(message: object): void;
}

type RequestType = BackgroundRequest['type'];
export type RequestOf<Type extends RequestType> = BackgroundRequest & { type: Type };

export interface RequestContext {
    tab?: chrome.tabs.Tab;
    contentTab?: chrome.tabs.Tab & { id: number };
    sender: chrome.runtime.MessageSender;
    panel: boolean;
}

export type RequestHandlers = {
    [Type in RequestType]: (request: RequestOf<Type>, context: RequestContext) => unknown;
};

/** Dispatches trusted requests after the service worker validates the message and sender. */
export function createRequestHandler(dependencies: RequestDependencies) {
    const { jobs, hasPanels } = dependencies;
    // Every request type must have a handler for its payload.
    const handlers: RequestHandlers = {
        ...createReviewHandlers(dependencies),
        ...createSettingsHandlers(dependencies),
        ...createSiteHandlers(dependencies),
        ANALYSIS_REQUEST(request, { tab, contentTab, panel }) {
            if (typeof request.requestId !== 'string' || typeof request.fen !== 'string' || request.fen.length > 200) {
                throw new SafeRequestError('Invalid analysis request.');
            }
            if (panel) {
                if (!hasPanels()) throw new SafeRequestError('Open the side panel first.');
                jobs.enqueue(request, tab?.id ?? -1, true);
            } else if (contentTab) jobs.enqueue(request, contentTab.id, false);
            return { ok: true };
        },
        async CANCEL(request, { contentTab, panel }) {
            if (panel && jobs.isManual()) await jobs.cancel();
            else if (contentTab) await jobs.cancelSelection(contentTab.id, request.requestId);
            return { ok: true };
        },
    };

    function dispatch<Type extends RequestType>(request: RequestOf<Type>, context: RequestContext) {
        const type: Type = request.type;
        return handlers[type](request, context);
    }

    return async (request: BackgroundRequest, sender: chrome.runtime.MessageSender, panel: boolean) => {
        const tab: chrome.tabs.Tab | undefined = await currentTab();
        if (!panel && tab?.id !== sender.tab?.id) return { error: 'Unauthorized request.' };
        // Site commands run only against the active top-level content tab.
        const contentTab = !panel && tab?.id !== undefined && sender.frameId === 0 ? { ...tab, id: tab.id } : undefined;
        return dispatch(request, { tab, contentTab, sender, panel });
    };
}
