import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContentRuntime } from "../src/content-runtime";

describe("ContentRuntime", () => {
  let runtime: ContentRuntime;
  const sendMessage = vi.fn();

  let mockRuntime: {
    id: string | undefined;
    sendMessage: typeof sendMessage;
  };

  beforeEach(() => {
    sendMessage.mockReset();

    mockRuntime = {
      id: "test-extension-id",
      sendMessage,
    };

    vi.stubGlobal("chrome", {
      runtime: mockRuntime,
    });

    runtime = new ContentRuntime();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe("availability", () => {
    it("reports availability when the runtime ID exists", () => {
      expect(runtime.available).toBe(true);
    });

    it("reports unavailability when the runtime ID is missing", () => {
      mockRuntime.id = undefined;

      expect(runtime.available).toBe(false);
    });

    it("reports unavailability when runtime access throws", () => {
      vi.stubGlobal("chrome", {
        get runtime() {
          throw new Error("Extension context invalidated.");
        },
      });

      expect(runtime.available).toBe(false);
    });

    it("remains unavailable even if the runtime ID is restored", () => {
      mockRuntime.id = undefined;
      expect(runtime.available).toBe(false);

      mockRuntime.id = "restored-extension-id";
      expect(runtime.available).toBe(false);
    });
  });

  describe("messaging", () => {
    it("sends a message and returns the background response", async () => {
      const message = { type: "POSITION_REQUEST" };
      const response = { fen: "example-fen" };

      sendMessage.mockResolvedValue(response);

      expect(await runtime.send(message)).toEqual(response);
      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(sendMessage).toHaveBeenCalledWith(message);
      expect(runtime.available).toBe(true);
    });

    it("handles a synchronous extension invalidation error", async () => {
      sendMessage.mockImplementation(() => {
        throw new Error("Extension context invalidated.");
      });

      expect(await runtime.send({ type: "POSITION_REQUEST" })).toEqual({
        error: "Kibitz was reloaded. Refresh this chess tab to reconnect.",
      });

      expect(runtime.available).toBe(false);
    });

    it("handles an asynchronous extension invalidation error", async () => {
      sendMessage.mockRejectedValue(
        new Error("Extension context invalidated."),
      );

      expect(await runtime.send({ type: "POSITION_REQUEST" })).toEqual({
        error: "Kibitz was reloaded. Refresh this chess tab to reconnect.",
      });

      expect(runtime.available).toBe(false);
    });

    it("invalidates when the runtime ID disappears during messaging", async () => {
      sendMessage.mockImplementation(async () => {
        mockRuntime.id = undefined;
        throw new Error("Connection lost.");
      });

      expect(await runtime.send({ type: "POSITION_REQUEST" })).toEqual({
        error: "Kibitz was reloaded. Refresh this chess tab to reconnect.",
      });

      expect(runtime.available).toBe(false);
    });

    it("remains available after a temporary messaging failure", async () => {
      sendMessage.mockRejectedValue(
        new Error("Could not establish connection."),
      );

      expect(await runtime.send({ type: "POSITION_REQUEST" })).toEqual({
        error: "Kibitz could not connect. Try again or refresh this chess tab.",
      });

      expect(runtime.available).toBe(true);
    });

    it("can send another message after a temporary failure", async () => {
      const message = { type: "POSITION_REQUEST" };
      const response = { fen: "example-fen" };

      sendMessage
        .mockRejectedValueOnce(new Error("Connection lost."))
        .mockResolvedValueOnce(response);

      expect(await runtime.send(message)).toEqual({
        error: "Kibitz could not connect. Try again or refresh this chess tab.",
      });

      expect(runtime.available).toBe(true);

      expect(await runtime.send(message)).toEqual(response);
      expect(sendMessage).toHaveBeenCalledTimes(2);
    });

    it("does not attempt to send messages after invalidation", async () => {
      mockRuntime.id = undefined;
      expect(runtime.available).toBe(false);

      mockRuntime.id = "restored-extension-id";

      expect(await runtime.send({ type: "POSITION_REQUEST" })).toEqual({
        error: "Kibitz was reloaded. Refresh this chess tab to reconnect.",
      });

      expect(sendMessage).not.toHaveBeenCalled();
      expect(runtime.available).toBe(false);
    });
  });

  describe("resource cleanup", () => {
    it("executes the cleanup callback when invalidated", () => {
      const dispose = vi.fn();

      runtime.onInvalidated(dispose);

      expect(dispose).not.toHaveBeenCalled();

      mockRuntime.id = undefined;

      expect(runtime.available).toBe(false);
      expect(dispose).toHaveBeenCalledTimes(1);
    });

    it("executes cleanup only once despite repeated invalidation checks", async () => {
      const dispose = vi.fn();

      runtime.onInvalidated(dispose);

      mockRuntime.id = undefined;

      expect(runtime.available).toBe(false);
      expect(runtime.available).toBe(false);

      await runtime.send({ type: "POSITION_REQUEST" });

      expect(dispose).toHaveBeenCalledTimes(1);
    });

    it("immediately executes cleanup registered after invalidation", () => {
      mockRuntime.id = undefined;

      expect(runtime.available).toBe(false);

      const dispose = vi.fn();

      runtime.onInvalidated(dispose);

      expect(dispose).toHaveBeenCalledTimes(1);
    });
  });
});
