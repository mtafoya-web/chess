import { normalizedFen } from '../chess';
import { isSiteTheme, themePageUrl } from '../theme';
import type { AnalysisJobs } from './analysis-jobs';
import { SafeRequestError } from './errors';
import type { GameCaptureService } from './game-capture-service';
import type { RequestContext, RequestHandlers, RequestOf } from './requests';
import type { SiteAccess } from './site-access';

interface SiteDependencies {
    site: SiteAccess;
    capture: GameCaptureService;
    jobs: AnalysisJobs;
    publish(message: object): void;
}

export function createSiteHandlers({ site, capture, jobs, publish }: SiteDependencies) {
    // Captured games and imported PGNs enter the page through the same review message.
    async function startPageReview(request: RequestOf<'START_PAGE_REVIEW' | 'IMPORT_PAGE_REVIEW'>, { panel, tab }: RequestContext) {
        if (!panel) return { ok: true };
        if (!tab?.id || !tab.url || !/^https:\/\/(www\.chess\.com|lichess\.org)\//.test(tab.url)) {
            throw new SafeRequestError('Open a supported completed game or study board first.');
        }
        const session = request.type === 'IMPORT_PAGE_REVIEW'
            ? await capture.importGame({ ...tab, id: tab.id, url: tab.url }, request.pgn)
            : await capture.captureGame(tab);
        await chrome.tabs.sendMessage(tab.id, { type: 'REVIEW_LOADED', session });
        return { ok: true, title: session.title };
    }

    return {
        async SITE_THEME(request, { contentTab, sender }) {
            if (!contentTab || !isSiteTheme(request.theme)) return { ok: true };
            if (!sender.url || !contentTab.url || themePageUrl(sender.url) !== themePageUrl(contentTab.url)) return { ok: false };
            const url = themePageUrl(sender.url);
            await chrome.storage.session.set({ [`siteTheme:${contentTab.id}`]: { url, theme: request.theme } });
            publish({ type: 'SITE_THEME', tabId: contentTab.id, url, theme: request.theme });
            return { ok: true };
        },
        async GET_SITE_THEME(_request, { panel, tab }) {
            if (!panel) return { ok: true };
            const key = `siteTheme:${tab?.id}`;
            const saved = (tab?.id ? (await chrome.storage.session.get(key))[key] : undefined) as {
                url?: string;
                theme?: unknown;
            } | undefined;
            const url = themePageUrl(tab?.url ?? '');
            return {
                tabId: tab?.id ?? -1,
                url,
                theme: saved?.url && themePageUrl(saved.url) === url && isSiteTheme(saved.theme) ? saved.theme : undefined,
            };
        },
        async CAPTURE_GAME(_request, { panel, tab }) {
            if (!panel) return { ok: true };
            return { session: await capture.captureGame(tab) };
        },
        START_PAGE_REVIEW: startPageReview,
        IMPORT_PAGE_REVIEW: startPageReview,
        REVIEW_AVAILABILITY(_request, { contentTab }) {
            return contentTab ? capture.availability(contentTab) : { ok: true };
        },
        async OPEN_REVIEW(_request, { contentTab }) {
            if (!contentTab) return { ok: true };
            return { session: await capture.captureGame(contentTab) };
        },
        async NATIVE_REVIEW_REQUEST(_request, { contentTab }) {
            if (!contentTab) return { ok: true };
            return { snapshot: await site.snapshotFor(contentTab) };
        },
        NATIVE_REVIEW_NAVIGATE(request, { contentTab, sender }) {
            return contentTab ? site.navigate(request, contentTab.id, sender.url!) : { ok: true };
        },
        REVIEW_ANALYZE(request, { contentTab }) {
            return contentTab ? jobs.analyzeReview(request, contentTab) : { ok: true };
        },
        async POSITION_REQUEST(_request, { contentTab }) {
            if (!contentTab) return { ok: true };
            const { fen } = await site.snapshotFor(contentTab);
            return { fen: fen ? normalizedFen(fen) : undefined };
        },
        async REOPEN(_request, { panel, tab }) {
            if (panel && tab?.id) await chrome.tabs.sendMessage(tab.id, { type: 'REOPEN' });
            return { ok: true };
        },
    } satisfies Partial<RequestHandlers>;
}
