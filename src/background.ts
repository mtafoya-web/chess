import { diagnostic } from './diagnostics';
import type { BackgroundRequest } from './messages';
import { record, publicTypes, isBackgroundRequest, isAnalysisEvent, contextFor, canSendRequest } from './messages';
import { ORIGINS, type AnalysisEvent } from './types';
import type { ReviewEvent } from './review-types';
import { ReviewCoordinator } from './review-coordinator';
import { SafeRequestError } from './background/errors';
import { createSiteAccess, currentTab, pageIdentity } from './background/site-access';
import { createReviewStore } from './background/review-store';
import { createGameCaptureService } from './background/game-capture-service';
import { createAnalysisJobs } from './background/analysis-jobs';
import { createRequestHandler } from './background/requests';
const panels = new Set<chrome.runtime.Port>();
function publish(message: object) {
    for (const panel of panels) {
        try {
            panel.postMessage(message);
        } catch {
            panels.delete(panel);
        }
    }
}
function broadcast(event: AnalysisEvent | ReviewEvent, manual: boolean) {
    if (!manual) void chrome.tabs.sendMessage(event.tabId, event).catch(() => {});
    publish({
        ...event,
        manual
    });
}
const site = createSiteAccess();
// Hooks are invoked after construction, keeping scheduling out of persistence.
const store = createReviewStore({
    attach: (tabId, state, requested) => coordinator.attach(tabId, state, requested),
    stop: tabId => coordinator.control(tabId, 'stop'),
    changed: message => {
        void chrome.tabs.sendMessage(message.tabId, message).catch(() => {});
        publish(message);
    },
    saveFailed: (tabId, sessionId) => publish({
        type: 'REVIEW_ERROR',
        sessionId,
        requestId: 'storage',
        tabId,
        manual: false,
        text: 'Review is ready, but history could not be saved. Free storage or clear old reviews.'
    })
});
const coordinator = new ReviewCoordinator({
    cancel: requestId => jobs.cancelReviewJob(requestId),
    changed: store.notifyReview,
    dispatch: async (request, tabId) => {
        const tab = await chrome.tabs.get(tabId),
            snapshot = await site.snapshotFor(tab);
        const state = store.peek(tabId);
        if (!state || !coordinator.owns(request.requestId)) return;
        if (snapshot.gameId && snapshot.gameId !== state.session.source?.gameId || snapshot.running && !snapshot.completed || !snapshot.gameId && pageIdentity(snapshot.pageUrl) !== pageIdentity(state.session.source?.url ?? '')) throw new SafeRequestError('The selected game changed.');
        await jobs.startReview(request, tabId);
    }
});
const jobs = createAnalysisJobs({
    store,
    site,
    coordinator,
    broadcast
});
const capture = createGameCaptureService({
    site,
    store,
    coordinator
});
const handleRequest = createRequestHandler({
    store,
    site,
    jobs,
    capture,
    coordinator,
    publish,
    hasPanels: () => panels.size > 0
});
void chrome.storage.local.setAccessLevel({
    accessLevel: 'TRUSTED_CONTEXTS'
});
void chrome.storage.sync.setAccessLevel({
    accessLevel: 'TRUSTED_CONTEXTS'
});
void chrome.storage.session.setAccessLevel({
    accessLevel: 'TRUSTED_CONTEXTS'
});
void chrome.sidePanel.setPanelBehavior({
    openPanelOnActionClick: true
});
chrome.action.onClicked.addListener(tab => {
    if (tab.id) void chrome.tabs.sendMessage(tab.id, {
        type: 'REOPEN'
    }).catch(() => {});
});
chrome.runtime.onConnect.addListener(port => {
    if (port.name !== 'panel' || !port.sender || contextFor(port.sender) !== 'panel') return;
    panels.add(port);
    port.onDisconnect.addListener(() => {
        panels.delete(port);
        if (!panels.size && jobs.isManual()) void jobs.cancel();
    });
});
chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (!record(message)) {
        respond({
            error: 'Invalid request.',
            diagnostic: diagnostic('PROTOCOL_INVALID')
        });
        return;
    }
    if (message.target === 'offscreen') return;
    const context = contextFor(sender);
    const panel = context === 'panel';
    const offscreen = context === 'offscreen';
    if (message.type === 'PROVIDER_PERMISSION') {
        if (!offscreen) {
            respond({
                error: 'Unauthorized request.',
                diagnostic: diagnostic('PROTOCOL_UNAUTHORIZED')
            });
            return;
        }
        if (typeof message.origin !== 'string' || !Object.values(ORIGINS).includes(message.origin)) {
            respond({
                error: 'Invalid request.',
                diagnostic: diagnostic('PROTOCOL_INVALID')
            });
            return;
        }
        void chrome.permissions.contains({
            origins: [message.origin]
        }).then(granted => respond({
            granted
        }), () => respond({
            granted: false
        }));
        return true;
    }
    if (message.target === 'background' && message.event) {
        if (!offscreen) {
            respond({
                error: 'Unauthorized request.',
                diagnostic: diagnostic('PROTOCOL_UNAUTHORIZED')
            });
            return;
        }
        if (!isAnalysisEvent(message.event) || typeof message.manual !== 'boolean') {
            respond({
                error: 'Invalid request.',
                diagnostic: diagnostic('PROTOCOL_INVALID')
            });
            return;
        }
        jobs.handleEvent(message.event, message.manual);
        return;
    }
    if (typeof message.type !== 'string' || !publicTypes.has(message.type)) return;
    if (!isBackgroundRequest(message)) {
        respond({
            error: 'Invalid request.',
            diagnostic: diagnostic('PROTOCOL_INVALID')
        });
        return;
    }
    if (context !== 'panel' && context !== 'content' || !canSendRequest(message, context)) {
        respond({
            error: 'Unauthorized request.',
            diagnostic: diagnostic('PROTOCOL_UNAUTHORIZED')
        });
        return;
    }
    const request = message as BackgroundRequest;    void handleRequest(request, sender, panel).then(respond, error => {
        if (request.type === 'REVIEW_ANALYZE' || request.type === 'ANALYSIS_REQUEST') coordinator.settled(request.requestId);
        respond({
            error: error instanceof SafeRequestError ? error.message : request.type === 'SAVE_SETTINGS' ? 'Could not save settings. Try again.' : 'Request failed. Try again.',
            diagnostic: diagnostic(request.type === 'SAVE_SETTINGS' ? 'SETTINGS_SAVE_FAILED' : 'PROTOCOL_INVALID')
        });
    });
    return true;
});
function refreshActiveTab() {
    if (jobs.isManualReview()) return;
    void jobs.cancel().then(async () => {
        const tab = await currentTab();
        if (tab?.id) await chrome.tabs.sendMessage(tab.id, {
            type: 'REFRESH'
        }).catch(() => {});
    });
}
chrome.tabs.onActivated.addListener(refreshActiveTab);
chrome.windows.onFocusChanged.addListener(refreshActiveTab);
chrome.tabs.onRemoved.addListener(tabId => {
    void coordinator.remove(tabId);
    void jobs.cancel(tabId);
    site.forget(tabId);
    store.forget(tabId);
    void chrome.storage.session.remove([`siteReview:${tabId}`, `reviewRun:${tabId}`, `siteTheme:${tabId}`]);
});
