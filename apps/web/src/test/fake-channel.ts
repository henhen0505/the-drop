import { vi } from 'vitest';

export interface PostedMessage {
  channel: string;
  data: unknown;
}

export interface FakeChannels {
  /** Every message posted on any channel, in order, delivered or not. */
  posted: PostedMessage[];
  /** While muted, posts are recorded but never delivered (a missed broadcast). */
  mute(muted: boolean): void;
  uninstall(): void;
}

/**
 * Stubs BroadcastChannel with same-process channels: a post reaches every other open channel of
 * the same name in a microtask, as a structured clone, never the sender itself.
 */
export function installFakeChannels(): FakeChannels {
  const open = new Set<FakeBroadcastChannel>();
  const posted: PostedMessage[] = [];
  let muted = false;

  class FakeBroadcastChannel {
    onmessage: ((event: MessageEvent) => void) | null = null;
    private readonly listeners = new Set<(event: MessageEvent) => void>();

    constructor(readonly name: string) {
      open.add(this);
    }

    postMessage(data: unknown): void {
      posted.push({ channel: this.name, data });
      if (muted) return;
      for (const other of open) {
        if (other === this || other.name !== this.name) continue;
        const copy: unknown = structuredClone(data);
        queueMicrotask(() => other.deliver(copy));
      }
    }

    addEventListener(type: string, listener: (event: MessageEvent) => void): void {
      if (type === 'message') this.listeners.add(listener);
    }

    removeEventListener(type: string, listener: (event: MessageEvent) => void): void {
      if (type === 'message') this.listeners.delete(listener);
    }

    close(): void {
      open.delete(this);
    }

    private deliver(data: unknown): void {
      if (!open.has(this)) return;
      const event = new MessageEvent('message', { data });
      this.onmessage?.(event);
      for (const listener of this.listeners) listener(event);
    }
  }

  vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);

  return {
    posted,
    mute: (next) => {
      muted = next;
    },
    uninstall: () => {
      open.clear();
      vi.unstubAllGlobals();
    },
  };
}
