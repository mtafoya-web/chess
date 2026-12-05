import { captureSession, completeGameSnapshot } from '../game-capture';
import { matchingGame } from '../review-model';
import { sessionFromPgn } from '../review-session';
import type { ReviewSession } from '../review-types';
import { readNativeReview, resolveReviewPly, bindCapturedSnapshot } from '../site-review';
import { parseLichessGameUrl } from '../site-game-route';
import { loadPanelSettings } from '../settings';
import type { ReviewCoordinator } from '../review-coordinator';
import type { ReviewStore } from './review-store';
import { pageIdentity, gameIdentity, type SiteAccess } from './site-access';
import { SafeRequestError } from './errors';
interface CaptureDependencies {
    site: SiteAccess;
    store: ReviewStore;
    coordinator: ReviewCoordinator;
}

/** Validates completed game identity before attaching captured or imported history. */
export function createGameCaptureService(dependencies: CaptureDependencies) {
    const {
        site,
        store,
        coordinator
    } = dependencies;
    const captures = new Map<number, Promise<ReviewSession>>();
    const automaticFailures = new Map<string, {
        count: number;
        error: string;
    }>();
    async function captureGame(tab: chrome.tabs.Tab | undefined, automatic = false): Promise<ReviewSession> {
        if (!tab?.id || !tab.url || !/^https:\/\/(www\.chess\.com|lichess\.org)\//.test(tab.url)) throw new SafeRequestError('Open a completed Chess.com or Lichess game first.');
        const pending = captures.get(tab.id);
        if (pending) return pending;
        const work = captureSelectedGame(tab, automatic).finally(() => captures.delete(tab.id!));
        captures.set(tab.id, work);
        return work;
    }
    async function captureSelectedGame(tab: chrome.tabs.Tab, automatic: boolean): Promise<ReviewSession> {
        const identity = pageIdentity(tab.url!);
        let snapshot = await site.snapshotFor(tab, true);
        if (!snapshot.gameId || !snapshot.completed) throw new SafeRequestError('A finished game is not ready on this page. Wait for its result, or import its PGN.');
        if (!automatic) automaticFailures.delete(gameIdentity(snapshot));
        const control = await store.runControl(tab.id!);
        if (automatic && control?.gameId === snapshot.gameId && control.active === false) throw new SafeRequestError('Automatic review dismissed. Choose Review with Kibitz to restart.');
        snapshot = {
            ...snapshot,
            ...(await completeGameSnapshot({
                ...snapshot,
                moves: snapshot.pgn ? snapshot.moves : undefined
            }))
        };
        const session = captureSession(snapshot);
        const fresh = await site.snapshotFor(tab, true);
        const after = await chrome.tabs.get(tab.id!);
        if (pageIdentity(after.url ?? '') !== identity || !fresh.completed || gameIdentity(fresh) !== gameIdentity(snapshot) || fresh.result !== snapshot.result) throw new SafeRequestError('The selected game changed. Try again.');
        // Compare legal history, not PGN formatting or optional metadata. A site
        // navigation may leave the previous board/export alive briefly.
        if (fresh.pgn || fresh.moves) {
            let confirmed: ReviewSession;
            try {
                confirmed = captureSession(fresh);
            } catch {
                throw new SafeRequestError('The game history changed during capture. Try again.');
            }
            if (confirmed.result !== session.result || !matchingGame(session, confirmed)) throw new SafeRequestError('The game history changed during capture. Try again.');
        } else if (new URL(snapshot.url).hostname === 'www.chess.com' && snapshot.pgn) {
            throw new SafeRequestError('The game export is still loading. Try again.');
        }
        const previous = await store.stateFor(tab.id!);
        if (previous?.session.source && previous.session.source.gameId === snapshot.gameId && new URL(previous.session.source.url).origin === new URL(snapshot.url).origin && previous.session.result === session.result && matchingGame(previous.session, session)) {
            if (!automatic) {
                await store.allow(previous.session);
                await coordinator.control(tab.id!, 'resume');
            } else if (previous.active === false || (await store.isDeleted(previous.session))) throw new SafeRequestError('Automatic review dismissed. Choose Review with Kibitz to restart.');
            previous.session.source.url = parseLichessGameUrl(snapshot.pageUrl)?.publicUrl ?? snapshot.pageUrl;
            previous.session.source.canonicalGameUrl = snapshot.canonicalGameUrl;
            await chrome.storage.session.set({
                [`siteReview:${tab.id}`]: previous.session
            });
            await coordinator.control(tab.id!, 'show');
            return previous.session;
        }
        if (automatic && (await store.isDeleted(session))) throw new SafeRequestError('This review was deleted. Choose Review with Kibitz to restart.');
        if (!automatic) {
            await store.allow(session);
        }
        session.source = {
            ...session.source!,
            tabId: tab.id
        };
        await coordinator.remove(tab.id!);
        await chrome.storage.session.set({
            [`siteReview:${tab.id}`]: session,
            [`reviewRun:${tab.id}`]: {
                sessionId: session.id,
                gameId: session.source.gameId,
                requested: true,
                active: true
            }
        });
        await store.waitForLoad(tab.id!);
        const state = await store.stateFor(tab.id!);
        if (state) await coordinator.control(tab.id!, 'show');
        return state?.session ?? session;
    }
    async function importGame(tab: chrome.tabs.Tab & {
        id: number;
        url: string;
    }, pgn: string) {
        const results = await chrome.scripting.executeScript({
            target: {
                tabId: tab.id
            },
            world: 'MAIN',
            func: readNativeReview
        });
        let native = results[0]?.result;
        if (!native?.allowed) throw new SafeRequestError('Open a completed game or study board before applying a PGN.');
        const session = sessionFromPgn(pgn, {
            url: tab.url,
            gameId: native.gameId ?? 'study',
            tabId: tab.id
        });
        native = {
            ...native,
            ...bindCapturedSnapshot(session, native)
        };
        if (resolveReviewPly(session, native) === undefined) throw new SafeRequestError('This PGN does not match the position selected on the website. Select a matching mainline move and try again.');
        await store.allow(session);
        await coordinator.remove(tab.id);
        await chrome.storage.session.set({
            [`siteReview:${tab.id}`]: session,
            [`reviewRun:${tab.id}`]: {
                gameId: session.source?.gameId,
                requested: true,
                active: true
            }
        });
        await store.waitForLoad(tab.id);
        await store.stateFor(tab.id);
        await coordinator.control(tab.id, 'show');
        return session;
    }
    async function availability(tab: chrome.tabs.Tab) {
        const snapshot = await site.snapshotFor(tab);
        if (!snapshot.completed) return {
            completed: false,
            url: snapshot.pageUrl,
            gameId: snapshot.gameId
        };
        const {
            settings
        } = await loadPanelSettings();
        if (settings.autoReviewFinishedGames === false) return {
            completed: true,
            url: snapshot.pageUrl,
            gameId: snapshot.gameId
        };
        const key = gameIdentity(snapshot),
            previous = automaticFailures.get(key);
        if (previous && previous.count >= 3) return {
            completed: true,
            url: snapshot.pageUrl,
            gameId: snapshot.gameId,
            error: previous.error
        };
        try {
            return {
                completed: true,
                url: snapshot.pageUrl,
                gameId: snapshot.gameId,
                session: await captureGame(tab, true)
            };
        } catch (error) {
            const text = error instanceof SafeRequestError ? error.message : 'Game history could not be read. Retry review or import its PGN.';
            if (automaticFailures.size >= 50) automaticFailures.delete(automaticFailures.keys().next().value!);
            automaticFailures.set(key, {
                count: (previous?.count ?? 0) + 1,
                error: text
            });
            return {
                completed: true,
                url: snapshot.pageUrl,
                gameId: snapshot.gameId,
                error: text
            };
        }
    }
    return {
        captureGame,
        importGame,
        availability
    };
}
export type GameCaptureService = ReturnType<typeof createGameCaptureService>;
