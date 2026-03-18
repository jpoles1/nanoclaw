import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';

// ── Mocks ──────────────────────────────────────────────────────────────────

vi.mock('../logger.js', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

// We need to intercept `spawn` before the module is imported.
const mockProc = new EventEmitter() as EventEmitter & {
  stdin: PassThrough;
  stdout: PassThrough;
  kill: ReturnType<typeof vi.fn>;
};
mockProc.stdin = new PassThrough();
mockProc.stdout = new PassThrough();
mockProc.kill = vi.fn();
// Each connect() call adds an error listener; raise the limit to suppress the warning.
mockProc.setMaxListeners(50);

vi.mock('child_process', () => ({
  spawn: vi.fn(() => mockProc),
}));

// ── Helpers ────────────────────────────────────────────────────────────────

function emitLine(line: string) {
  mockProc.stdout.push(line + '\n');
}

function readStdinLines(): string[] {
  const data: Buffer[] = [];
  const chunks: string[] = [];
  // Collect everything that has already been written to the mocked stdin
  let chunk: Buffer | null;
  while ((chunk = (mockProc.stdin as PassThrough).read()) !== null) {
    data.push(chunk);
  }
  return data
    .map((b) => b.toString())
    .join('')
    .split('\n')
    .filter(Boolean);
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe('SignalChannel', () => {
  let onMessage: import('../types.js').OnInboundMessage &
    ReturnType<typeof vi.fn>;
  let onChatMetadata: import('../types.js').OnChatMetadata &
    ReturnType<typeof vi.fn>;
  let channel: import('./signal.js').SignalChannel;

  beforeEach(async () => {
    vi.useFakeTimers();

    onMessage = vi.fn() as import('../types.js').OnInboundMessage &
      ReturnType<typeof vi.fn>;
    onChatMetadata = vi.fn() as import('../types.js').OnChatMetadata &
      ReturnType<typeof vi.fn>;

    // Import fresh instance each time
    const { SignalChannel } = await import('./signal.js');
    channel = new SignalChannel('+15550001234', {
      onMessage,
      onChatMetadata,
      registeredGroups: () => ({}),
    });
  });

  afterEach(async () => {
    await channel.disconnect();
    vi.useRealTimers();
    vi.resetModules();
  });

  // ── connect ──────────────────────────────────────────────────────────────

  it('connects after timeout resolves', async () => {
    const connectPromise = channel.connect();
    await vi.advanceTimersByTimeAsync(3000);
    await connectPromise;
    expect(channel.isConnected()).toBe(true);
  });

  it('rejects when the process emits an error before connecting', async () => {
    const connectPromise = channel.connect();
    // emit error synchronously (before the timer fires)
    mockProc.emit('error', new Error('ENOENT'));
    await expect(connectPromise).rejects.toThrow('Failed to start signal-cli');
    // timer must have been cleared — isConnected stays false
    await vi.advanceTimersByTimeAsync(3000);
    expect(channel.isConnected()).toBe(false);
  });

  // ── ownsJid ───────────────────────────────────────────────────────────────

  it('ownsJid returns true for signal: prefix', () => {
    expect(channel.ownsJid('signal:+15559876543')).toBe(true);
    expect(channel.ownsJid('signal:group.ABC123')).toBe(true);
  });

  it('ownsJid returns false for other prefixes', () => {
    expect(channel.ownsJid('tg:123456')).toBe(false);
    expect(channel.ownsJid('slack:C123456')).toBe(false);
    expect(channel.ownsJid('+15551234567')).toBe(false);
  });

  // ── inbound messages ──────────────────────────────────────────────────────

  it('calls onMessage for a direct message notification', async () => {
    const connectPromise = channel.connect();
    await vi.advanceTimersByTimeAsync(3000);
    await connectPromise;

    const notification = JSON.stringify({
      jsonrpc: '2.0',
      method: 'receive',
      params: {
        account: '+15550001234',
        envelope: {
          sourceNumber: '+15559876543',
          sourceName: 'Alice',
          timestamp: 1700000000000,
          dataMessage: {
            message: 'Hello!',
          },
        },
      },
    });
    emitLine(notification);
    // give readline a tick to process
    await vi.advanceTimersByTimeAsync(0);

    expect(onMessage).toHaveBeenCalledOnce();
    const [jid, msg] = onMessage.mock.calls[0];
    expect(jid).toBe('signal:+15559876543');
    expect(msg.content).toBe('Hello!');
    expect(msg.sender).toBe('+15559876543');
    expect(msg.sender_name).toBe('Alice');
    expect(msg.chat_jid).toBe('signal:+15559876543');
  });

  it('calls onMessage for a group message notification', async () => {
    const connectPromise = channel.connect();
    await vi.advanceTimersByTimeAsync(3000);
    await connectPromise;

    const notification = JSON.stringify({
      jsonrpc: '2.0',
      method: 'receive',
      params: {
        account: '+15550001234',
        envelope: {
          sourceNumber: '+15559876543',
          sourceName: 'Bob',
          timestamp: 1700000001000,
          dataMessage: {
            message: 'Hey group',
            groupInfo: { groupId: 'R1NDSUdOQUxHUk9VUA==' },
          },
        },
      },
    });
    emitLine(notification);
    await vi.advanceTimersByTimeAsync(0);

    expect(onMessage).toHaveBeenCalledOnce();
    const [jid, msg] = onMessage.mock.calls[0];
    expect(jid).toBe('signal:group.R1NDSUdOQUxHUk9VUA==');
    expect(msg.content).toBe('Hey group');
    expect(onChatMetadata).toHaveBeenCalledWith(
      'signal:group.R1NDSUdOQUxHUk9VUA==',
      expect.any(String),
      undefined,
      'signal',
      true,
    );
  });

  it('ignores notifications without a message body', async () => {
    const connectPromise = channel.connect();
    await vi.advanceTimersByTimeAsync(3000);
    await connectPromise;

    emitLine(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'receive',
        params: {
          envelope: {
            sourceNumber: '+15559876543',
            timestamp: 1700000002000,
            dataMessage: {},
          },
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(onMessage).not.toHaveBeenCalled();
  });

  it('ignores non-JSON lines', async () => {
    const connectPromise = channel.connect();
    await vi.advanceTimersByTimeAsync(3000);
    await connectPromise;

    emitLine('signal-cli 0.13.0 starting…');
    await vi.advanceTimersByTimeAsync(0);
    expect(onMessage).not.toHaveBeenCalled();
  });

  // ── sendMessage ───────────────────────────────────────────────────────────

  it('sends a direct message via JSON-RPC', async () => {
    const connectPromise = channel.connect();
    await vi.advanceTimersByTimeAsync(3000);
    await connectPromise;

    const sendPromise = channel.sendMessage('signal:+15559876543', 'Hi there');

    // The request should have been written to stdin; respond with a success
    const lines = readStdinLines();
    expect(lines).toHaveLength(1);
    const req = JSON.parse(lines[0]);
    expect(req.method).toBe('send');
    expect(req.params.recipient).toEqual(['+15559876543']);
    expect(req.params.message).toBe('Hi there');

    // Simulate success response
    emitLine(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: {} }));
    await vi.advanceTimersByTimeAsync(0);
    await sendPromise; // should resolve without throwing
  });

  it('sends a group message via JSON-RPC', async () => {
    const connectPromise = channel.connect();
    await vi.advanceTimersByTimeAsync(3000);
    await connectPromise;

    const sendPromise = channel.sendMessage(
      'signal:group.R1NDSUdOQUxHUk9VUA==',
      'Hello group',
    );

    const lines = readStdinLines();
    const req = JSON.parse(lines[0]);
    expect(req.method).toBe('send');
    expect(req.params.groupId).toBe('R1NDSUdOQUxHUk9VUA==');
    expect(req.params.message).toBe('Hello group');

    emitLine(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: {} }));
    await vi.advanceTimersByTimeAsync(0);
    await sendPromise;
  });

  it('rejects sendMessage when the daemon returns an RPC error', async () => {
    const connectPromise = channel.connect();
    await vi.advanceTimersByTimeAsync(3000);
    await connectPromise;

    const sendPromise = channel.sendMessage('signal:+15559876543', 'Oops');
    // Attach rejection handler immediately to prevent unhandled-rejection warnings
    const assertion = expect(sendPromise).rejects.toThrow('not registered');

    const lines = readStdinLines();
    const req = JSON.parse(lines[0]);

    emitLine(
      JSON.stringify({
        jsonrpc: '2.0',
        id: req.id,
        error: { code: -1, message: 'not registered' },
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    await assertion;
  });

  it('rejects sendMessage when not connected', async () => {
    // channel is freshly created but connect() has not been called
    await expect(
      channel.sendMessage('signal:+15559876543', 'Hi'),
    ).rejects.toThrow('not connected');
  });

  // ── disconnect ────────────────────────────────────────────────────────────

  it('disconnect kills the process and marks as not connected', async () => {
    const connectPromise = channel.connect();
    await vi.advanceTimersByTimeAsync(3000);
    await connectPromise;

    await channel.disconnect();
    expect(channel.isConnected()).toBe(false);
    expect(mockProc.kill).toHaveBeenCalled();
  });

  // ── registry ──────────────────────────────────────────────────────────────

  it('registers with the channel registry', async () => {
    const { getChannelFactory } = await import('./registry.js');
    expect(getChannelFactory('signal')).toBeDefined();
  });

  it('factory returns null when SIGNAL_PHONE_NUMBER is not set', async () => {
    const saved = process.env.SIGNAL_PHONE_NUMBER;
    delete process.env.SIGNAL_PHONE_NUMBER;
    try {
      const { getChannelFactory } = await import('./registry.js');
      const factory = getChannelFactory('signal');
      const result = factory?.({
        onMessage,
        onChatMetadata,
        registeredGroups: () => ({}),
      });
      expect(result).toBeNull();
    } finally {
      if (saved !== undefined) process.env.SIGNAL_PHONE_NUMBER = saved;
    }
  });

  it('factory returns a SignalChannel when SIGNAL_PHONE_NUMBER is set', async () => {
    process.env.SIGNAL_PHONE_NUMBER = '+15550001234';
    try {
      const { getChannelFactory } = await import('./registry.js');
      const { SignalChannel } = await import('./signal.js');
      const factory = getChannelFactory('signal');
      const result = factory?.({
        onMessage,
        onChatMetadata,
        registeredGroups: () => ({}),
      });
      expect(result).toBeInstanceOf(SignalChannel);
    } finally {
      delete process.env.SIGNAL_PHONE_NUMBER;
    }
  });
});
