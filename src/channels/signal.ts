import { spawn } from 'child_process';
import type { ChildProcess } from 'child_process';
import { createInterface } from 'readline';
import { logger } from '../logger.js';
import type { Channel, NewMessage } from '../types.js';
import { registerChannel } from './registry.js';
import type { ChannelOpts } from './registry.js';

const SIGNAL_JID_PREFIX = 'signal:';
const GROUP_JID_INFIX = 'group.';
const CONNECT_TIMEOUT_MS = 3000;

interface RpcResponse {
  jsonrpc: '2.0';
  id?: number;
  result?: unknown;
  error?: { code: number; message: string };
  method?: string;
  params?: unknown;
}

interface SignalEnvelope {
  sourceNumber?: string;
  sourceUuid?: string;
  sourceName?: string;
  timestamp?: number;
  dataMessage?: {
    message?: string;
    groupInfo?: {
      groupId?: string;
    };
  };
}

export class SignalChannel implements Channel {
  name = 'signal';

  private proc: ChildProcess | null = null;
  private connected = false;
  private requestId = 0;
  private pendingRequests = new Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void }
  >();

  constructor(
    private readonly phoneNumber: string,
    private readonly opts: ChannelOpts,
  ) {}

  async connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const proc = spawn(
        'signal-cli',
        ['--account', this.phoneNumber, 'daemon', '--json-rpc'],
        { stdio: ['pipe', 'pipe', 'inherit'] },
      );

      this.proc = proc;

      // Give signal-cli time to start its daemon
      const timer = setTimeout(() => {
        this.connected = true;
        resolve();
      }, CONNECT_TIMEOUT_MS);

      proc.on('error', (err: Error) => {
        clearTimeout(timer);
        if (!this.connected) {
          reject(
            new Error(
              `Failed to start signal-cli: ${err.message}. Make sure signal-cli is installed and on PATH.`,
            ),
          );
        } else {
          logger.error({ err }, '[signal] process error');
          this.connected = false;
        }
      });

      proc.on('exit', (code, signal) => {
        if (this.connected) {
          logger.warn({ code, signal }, '[signal] process exited unexpectedly');
        }
        this.connected = false;
        // Reject all pending requests
        for (const [, pending] of this.pendingRequests) {
          pending.reject(new Error('[signal] process exited'));
        }
        this.pendingRequests.clear();
      });

      const rl = createInterface({ input: proc.stdout! });
      rl.on('line', (line: string) => {
        if (!line.trim()) return;
        try {
          this.handleRpcLine(JSON.parse(line) as RpcResponse);
        } catch {
          // ignore non-JSON output (e.g. startup banner)
        }
      });
    });
  }

  private handleRpcLine(msg: RpcResponse): void {
    // JSON-RPC response to one of our requests
    if (msg.id !== undefined && this.pendingRequests.has(msg.id)) {
      const pending = this.pendingRequests.get(msg.id)!;
      this.pendingRequests.delete(msg.id);
      if (msg.error) {
        pending.reject(new Error(msg.error.message));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Incoming message notification
    if (msg.method === 'receive') {
      this.handleReceive(msg.params as Record<string, unknown>);
    }
  }

  private handleReceive(params: Record<string, unknown>): void {
    const envelope = params?.envelope as SignalEnvelope | undefined;
    if (!envelope) return;

    const dataMessage = envelope.dataMessage;
    if (!dataMessage?.message) return;

    const source = envelope.sourceNumber ?? envelope.sourceUuid ?? 'unknown';
    const groupId = dataMessage.groupInfo?.groupId;
    const chatJid = groupId
      ? `${SIGNAL_JID_PREFIX}${GROUP_JID_INFIX}${groupId}`
      : `${SIGNAL_JID_PREFIX}${source}`;

    const timestamp = envelope.timestamp
      ? new Date(envelope.timestamp).toISOString()
      : new Date().toISOString();

    const newMsg: NewMessage = {
      id: String(envelope.timestamp ?? Date.now()),
      chat_jid: chatJid,
      sender: source,
      sender_name: envelope.sourceName ?? source,
      content: dataMessage.message,
      timestamp,
    };

    this.opts.onMessage(chatJid, newMsg);
    this.opts.onChatMetadata(
      chatJid,
      timestamp,
      undefined,
      'signal',
      !!groupId,
    );
  }

  private sendRpc(
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!this.proc?.stdin || !this.connected) {
        reject(new Error('[signal] not connected'));
        return;
      }
      const id = ++this.requestId;
      this.pendingRequests.set(id, { resolve, reject });
      const request =
        JSON.stringify({ jsonrpc: '2.0', method, params, id }) + '\n';
      this.proc.stdin.write(request, (err) => {
        if (err) {
          this.pendingRequests.delete(id);
          reject(err);
        }
      });
    });
  }

  async sendMessage(jid: string, text: string): Promise<void> {
    const recipient = jid.slice(SIGNAL_JID_PREFIX.length);
    if (recipient.startsWith(GROUP_JID_INFIX)) {
      const groupId = recipient.slice(GROUP_JID_INFIX.length);
      await this.sendRpc('send', { groupId, message: text });
    } else {
      await this.sendRpc('send', { recipient: [recipient], message: text });
    }
  }

  isConnected(): boolean {
    return this.connected;
  }

  ownsJid(jid: string): boolean {
    return jid.startsWith(SIGNAL_JID_PREFIX);
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    if (this.proc) {
      this.proc.kill();
      this.proc = null;
    }
  }
}

registerChannel('signal', (opts: ChannelOpts) => {
  const phone = process.env.SIGNAL_PHONE_NUMBER;
  if (!phone) return null;
  return new SignalChannel(phone, opts);
});
