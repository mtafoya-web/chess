import { normalizedFen } from '../chess';
import { readNativeReview, resolveReviewPly, navigateNativeReview, bindCapturedSnapshot } from '../site-review';
import { readNativeEngine } from '../site-engine';
import { normalizeNativeEngine } from '../analysis-sources';
import { readSiteSnapshot, type SiteSnapshot } from '../site-snapshot';
import type { BackgroundRequest } from '../messages';
import type { ReviewSession } from '../review-types';
import { SafeRequestError } from './errors';
export const pageIdentity = (url: string) => url.split('#')[0];
export const gameIdentity = (snapshot: {
    url: string;
    gameId?: string;
}) => `${new URL(snapshot.url).hostname}:${snapshot.gameId}`;
export async function currentTab() {
    return (await chrome.tabs.query({
        active: true,
        lastFocusedWindow: true
    }))[0];
}

/** All page-world reads, native navigation, and optional native engine advice. */
export function createSiteAccess() {
    const snapshotReads = new Map<number, {
        url?: string;
        at: number;
        work: Promise<SiteSnapshot>;
    }>();
    async function snapshotFor(tab: chrome.tabs.Tab, fresh = false): Promise<SiteSnapshot> {
        const previous = snapshotReads.get(tab.id!);
        if (!fresh && previous && previous.url === tab.url && Date.now() - previous.at < 200) return previous.work;
        const work = chrome.scripting.executeScript({
            target: {
                tabId: tab.id!
            },
            world: 'MAIN',
            func: readSiteSnapshot
        }).then(results => {
            const value = results[0]?.result;
            if (!value || pageIdentity(value.pageUrl) !== pageIdentity(tab.url ?? '')) throw new SafeRequestError('The selected page changed. Try again.');
            return value;
        });
        snapshotReads.set(tab.id!, {
            url: tab.url,
            at: Date.now(),
            work
        });
        return work;
    }
    async function nativeAdvice(tabId: number, fen: string, url?: string) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            return await Promise.race([readNativeAdvice(tabId, fen, url), new Promise<undefined>(resolve => {
                timer = setTimeout(() => resolve(undefined), 500);
            })]);
        } finally {
            clearTimeout(timer);
        }
    }
    async function readNativeAdvice(tabId: number, fen: string, url?: string) {
        if (!url?.startsWith('https://lichess.org/')) return;
        try {
            const before = (await chrome.scripting.executeScript({
                target: {
                    tabId
                },
                world: 'MAIN',
                func: readNativeReview
            }))[0]?.result;
            if (!before?.allowed || before.url !== url || !before.fen || normalizedFen(before.fen) !== fen) return;
            const raw = (await chrome.scripting.executeScript({
                target: {
                    tabId
                },
                world: 'MAIN',
                func: readNativeEngine
            }))[0]?.result;
            if (!raw) return;
            const after = (await chrome.scripting.executeScript({
                target: {
                    tabId
                },
                world: 'MAIN',
                func: readNativeReview
            }))[0]?.result;
            if (!after?.allowed || after.url !== url || !after.fen || normalizedFen(after.fen) !== fen || after.path !== before.path) return;
            return normalizeNativeEngine(raw, {
                fen,
                url,
                path: after.path
            })?.evaluation;
        } catch {
            return;
        }
    }
    async function navigate(request: Extract<BackgroundRequest, {
        type: 'NATIVE_REVIEW_NAVIGATE';
    }>, tabId: number, expectedUrl: string) {
        if (!['previous', 'next', 'first', 'last', 'select'].includes(request.direction)) throw new SafeRequestError('Invalid native navigation request.');
        const saved = (await chrome.storage.session.get(`siteReview:${tabId}`))[`siteReview:${tabId}`] as ReviewSession | undefined;
        const result = await chrome.scripting.executeScript({
            target: {
                tabId: tabId
            },
            world: 'MAIN',
            func: navigateNativeReview,
            args: [{
                direction: request.direction,
                ply: request.ply,
                expectedUrl: expectedUrl,
                initialFen: saved?.initialFen,
                moves: saved?.moves.map(move => move.san),
                gameId: saved?.source?.gameId
            }]
        });
        if (!result[0]?.result?.ok) return {
            ok: false
        };
        for (let attempt = 0; attempt < 6; attempt++) {
            const snapshot = (await chrome.scripting.executeScript({
                target: {
                    tabId: tabId
                },
                world: 'MAIN',
                func: readNativeReview
            }))[0]?.result;
            if (saved && snapshot && resolveReviewPly(saved, bindCapturedSnapshot(saved, snapshot)) === (request.direction === 'first' ? 0 : request.ply)) return {
                ok: true
            };
            await new Promise(resolve => setTimeout(resolve, 60));
        }
        return {
            ok: false
        };
    }
    return {
        snapshotFor,
        nativeAdvice,
        navigate,
        forget: (tabId: number) => snapshotReads.delete(tabId)
    };
}
export type SiteAccess = ReturnType<typeof createSiteAccess>;
