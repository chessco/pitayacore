import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { CommunicationProvider } from '../communication-provider.interface';
import { FilesystemSessionStorageProvider } from '../session-storage/filesystem-session-storage.provider';
import { CommunicationEventBusService } from '../../events/communication-event-bus.service';
import {
  COMMUNICATION_EVENTS,
  MessageReceivedEvent,
  SessionStatusEvent,
} from '../../events/communication.events';
import { Client, LocalAuth, Message, MessageMedia } from 'whatsapp-web.js';
import * as qrcode from 'qrcode-terminal';
import * as path from 'path';
import * as fs from 'fs';

@Injectable()
export class WhatsappWebProvider
  implements CommunicationProvider, OnModuleDestroy
{
  private readonly logger = new Logger(WhatsappWebProvider.name);
  private clients: Map<string, Client> = new Map(); // key = `${tenantId}:${channelId}`
  private clientStatuses: Map<string, string> = new Map(); // key = `${tenantId}:${channelId}` → status
  private clientQrs: Map<string, string> = new Map(); // key = `${tenantId}:${channelId}` → qr // key = `${tenantId}:${channelId}` → status
  private deliveryAckWaiters = new Map<
    string,
    { resolve: (delivered: boolean) => void; timeout: NodeJS.Timeout }
  >();
  private outboundMessageWaiters = new Map<
    string,
    Array<{
      chatId: string;
      content: string;
      resolve: (message?: Message) => void;
      timeout: NodeJS.Timeout;
    }>
  >();
  private readonly PROVIDER_NAME = 'whatsapp';

  constructor(
    private readonly sessionStorage: FilesystemSessionStorageProvider,
    private readonly eventBus: CommunicationEventBusService,
  ) {}

  async connect(tenantId: string, channelId: string): Promise<void> {
    const clientKey = `${tenantId}:${channelId}`;
    if (this.clients.has(clientKey)) {
      this.logger.warn(
        `Client for tenant ${tenantId}, channel ${channelId} is already connected or connecting.`,
      );
      const currentStatus = this.clientStatuses.get(clientKey);
      if (currentStatus) {
        this.eventBus.publish(
          COMMUNICATION_EVENTS.SESSION_STATUS_CHANGED,
          new SessionStatusEvent(
            tenantId,
            this.PROVIDER_NAME,
            channelId,
            currentStatus as any,
          ),
        );
        const currentQr = this.clientQrs.get(clientKey);
        if (currentQr && currentStatus === 'QR_READY') {
          this.eventBus.publish(
            COMMUNICATION_EVENTS.QR_CODE_GENERATED,
            new SessionStatusEvent(
              tenantId,
              this.PROVIDER_NAME,
              channelId,
              'QR_READY',
              { qr: currentQr },
            ),
          );
        }
      }
      return;
    }

    const dataPath = this.sessionStorage.getSessionDataPath(
      tenantId,
      `${this.PROVIDER_NAME}_${channelId}`,
    );

    // Clean up Chromium singleton locks left from previous containers/crashes
    const sessionDir = path.join(dataPath, `session-channel_${channelId}`);
    try {
      if (fs.existsSync(sessionDir)) {
        const files = fs.readdirSync(sessionDir);
        for (const file of files) {
          if (file.startsWith('Singleton')) {
            try {
              fs.unlinkSync(path.join(sessionDir, file));
              this.logger.log(`Removed Chromium singleton lock: ${file}`);
            } catch {}
          }
        }
      }
    } catch (err: any) {
      if (err.code !== 'ENOENT') {
        this.logger.warn(
          `Failed to clean Chromium singleton files at ${sessionDir}: ${err.message}`,
        );
      }
    }

    this.logger.log(
      `Initializing WhatsApp Web client for tenant: ${tenantId}, channel: ${channelId} at ${dataPath}`,
    );

    const client = new Client({
      authStrategy: new LocalAuth({
        clientId: `channel_${channelId}`,
        dataPath: dataPath,
      }),
      puppeteer: {
        headless: true,
        executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-gpu',
          '--no-first-run',
          '--no-zygote',
        ],
      },
    });

    this.clients.set(clientKey, client);
    this.clientStatuses.set(clientKey, 'AUTHENTICATING');
    this.registerEvents(tenantId, channelId, client);

    // Emit AUTHENTICATING immediately so the UI shows connecting state
    this.eventBus.publish(
      COMMUNICATION_EVENTS.SESSION_STATUS_CHANGED,
      new SessionStatusEvent(
        tenantId,
        this.PROVIDER_NAME,
        channelId,
        'AUTHENTICATING',
      ),
    );

    // Fire-and-forget: initialize() is event-driven (qr → ready → disconnected).
    // Do NOT await — awaiting causes it to emit AUTHENTICATING AFTER QR_READY,
    // which hides the QR panel on the frontend.
    client.initialize().catch((error) => {
      this.logger.error(
        `Failed to initialize WhatsApp client for ${tenantId}, channel ${channelId}`,
        error,
      );
      this.clients.delete(clientKey);
      this.clientStatuses.delete(clientKey);
      this.clientQrs.delete(clientKey);
      this.eventBus.publish(
        COMMUNICATION_EVENTS.SESSION_STATUS_CHANGED,
        new SessionStatusEvent(
          tenantId,
          this.PROVIDER_NAME,
          channelId,
          'DISCONNECTED',
          { error: error.message },
        ),
      );
    });
  }

  async disconnect(tenantId: string, channelId: string): Promise<void> {
    const clientKey = `${tenantId}:${channelId}`;
    const client = this.clients.get(clientKey);
    if (!client) {
      this.logger.warn(
        `No active client found for tenant: ${tenantId}, channel ${channelId}`,
      );
      this.eventBus.publish(
        COMMUNICATION_EVENTS.SESSION_STATUS_CHANGED,
        new SessionStatusEvent(
          tenantId,
          this.PROVIDER_NAME,
          channelId,
          'DISCONNECTED',
        ),
      );
      return;
    }

    try {
      await client.destroy();
      this.clients.delete(clientKey);
      this.clientStatuses.delete(clientKey);
      this.clientQrs.delete(clientKey);
      this.logger.log(
        `Disconnected client for tenant: ${tenantId}, channel ${channelId}`,
      );

      this.eventBus.publish(
        COMMUNICATION_EVENTS.SESSION_STATUS_CHANGED,
        new SessionStatusEvent(
          tenantId,
          this.PROVIDER_NAME,
          channelId,
          'DISCONNECTED',
        ),
      );
    } catch (error) {
      this.logger.error(
        `Error destroying client for tenant ${tenantId}, channel ${channelId}`,
        error,
      );
    }
  }

  async sendMessage(
    tenantId: string,
    channelId: string,
    to: string,
    content: string,
  ): Promise<any> {
    const clientKey = `${tenantId}:${channelId}`;
    const client = this.clients.get(clientKey);
    if (!client) {
      throw new Error(
        `No active WhatsApp client for tenant ${tenantId}, channel ${channelId}`,
      );
    }

    try {
      // Resolve the real WhatsApp id (WID/LID) instead of building "<n>@c.us"
      // by hand — recent WhatsApp Web versions reject unresolved ids with
      // "No LID for user".
      const chatId = await this.resolveChatId(client, to);
      const sentAfter = Math.floor(Date.now() / 1000) - 2;
      // Register before sending: message_create may fire before sendMessage's
      // promise settles, and recent WhatsApp Web builds sometimes settle it
      // with undefined even though the message was accepted.
      const createdMessageWaiter = this.waitForCreatedOutboundMessage(
        clientKey,
        chatId,
        content,
      );
      const message = await client.sendMessage(chatId, content);
      if (message) {
        createdMessageWaiter.cancel();
        // sendMessage confirms that WhatsApp Web accepted the message locally.
        // Delivery acknowledgements are asynchronous and can arrive before this
        // promise resolves (especially for LID chats), so they must not turn an
        // accepted message into a false failed notification.
        return { id: message.id, to: message.to, accepted: true };
      }
      return await this.recoverAcceptedOutboundMessage(
        client,
        chatId,
        content,
        sentAfter,
        createdMessageWaiter,
      );
    } catch (error) {
      this.logger.error(
        `Failed to send message for tenant ${tenantId}, channel ${channelId}`,
        error,
      );
      throw error;
    }
  }

  /**
   * Resolves the addressable chat id for a recipient. If it already contains a
   * domain (e.g. "…@c.us"/"…@lid") it is used as-is; otherwise the real WID is
   * looked up via getNumberId so WhatsApp can route the message.
   */
  private async resolveChatId(client: Client, to: string): Promise<string> {
    if (to.includes('@')) return to;
    const digits = to.replace(/\D/g, '');
    if (!digits) throw new Error('Número de teléfono inválido');

    // Mexican numbers (country code 52): Prioritize 52 + 10 digits (current WA standard)
    // before trying legacy 521 + 10 digits prefix.
    const candidates: string[] = [];
    if (/^(?:\d{10}|521?\d{10})$/.test(digits)) {
      const clean10 = digits.replace(/^521?/, '');
      candidates.push(`52${clean10}`);
      candidates.push(`521${clean10}`);
    } else {
      candidates.push(digits);
    }

    for (const candidate of candidates) {
      try {
        const numberId = await client.getNumberId(candidate);
        if (numberId) return numberId._serialized;
      } catch {
        /* try the next candidate */
      }
    }
    throw new Error(`El número ${to} no está registrado en WhatsApp`);
  }

  /**
   * Sends an image (with optional caption) to a number using the given
   * channel's live session. Accepts either a data URL / raw base64 payload
   * (imageBase64) or a public URL (imageUrl).
   */
  async sendMedia(
    tenantId: string,
    channelId: string,
    to: string,
    opts: { imageBase64?: string; imageUrl?: string; caption?: string },
  ): Promise<any> {
    const clientKey = `${tenantId}:${channelId}`;
    const client = this.clients.get(clientKey);
    if (!client) {
      throw new Error(
        `No active WhatsApp client for tenant ${tenantId}, channel ${channelId}`,
      );
    }

    let media: MessageMedia;
    if (opts.imageUrl) {
      media = await MessageMedia.fromUrl(opts.imageUrl, { unsafeMime: true });
    } else if (opts.imageBase64) {
      // Accept "data:<mime>;base64,<data>" or raw base64 (assume png).
      const match = /^data:([^;]+);base64,(.*)$/s.exec(opts.imageBase64);
      if (match) {
        media = new MessageMedia(match[1], match[2]);
      } else {
        media = new MessageMedia('image/png', opts.imageBase64);
      }
    } else {
      throw new Error('No image provided');
    }

    const chatId = await this.resolveChatId(client, to);
    const caption = opts.caption || '';
    const sentAfter = Math.floor(Date.now() / 1000) - 2;
    const createdMessageWaiter = this.waitForCreatedOutboundMessage(
      clientKey,
      chatId,
      caption,
    );
    const message = await client.sendMessage(chatId, media, {
      caption: opts.caption || undefined,
    });
    if (message) {
      createdMessageWaiter.cancel();
      return { id: message.id, to: message.to, accepted: true };
    }
    return await this.recoverAcceptedOutboundMessage(
      client,
      chatId,
      caption,
      sentAfter,
      createdMessageWaiter,
    );
  }

  /**
   * Returns the channelId of the first session currently in READY state for
   * the tenant, or undefined if no WhatsApp line is connected.
   */
  getFirstReadyChannel(tenantId: string): string | undefined {
    const prefix = `${tenantId}:`;
    for (const [key, status] of this.clientStatuses.entries()) {
      if (
        key.startsWith(prefix) &&
        status === 'READY' &&
        this.clients.has(key)
      ) {
        return key.slice(prefix.length);
      }
    }
    return undefined;
  }

  /**
   * Checks whether a phone number is registered on WhatsApp using the given
   * channel's live session. Returns the resolved WhatsApp id when registered.
   */
  async getNumberId(
    tenantId: string,
    channelId: string,
    phone: string,
  ): Promise<{ registered: boolean; serialized?: string }> {
    const clientKey = `${tenantId}:${channelId}`;
    const client = this.clients.get(clientKey);
    if (!client) {
      throw new Error(
        `No active WhatsApp client for tenant ${tenantId}, channel ${channelId}`,
      );
    }

    let digits = phone.replace(/\D/g, '');
    if (!digits) {
      throw new Error('Invalid phone number');
    }

    // Contacts are usually stored as bare 10-digit Mexican nationals
    // (e.g. 6622125390) with no country code, which WhatsApp can't resolve.
    // Prepend Mexico's country code (52). Numbers that already include a
    // country code (52..., legacy 521...) are left untouched.
    if (digits.length === 10) {
      digits = `52${digits}`;
    }

    // getNumberId resolves the real WhatsApp WID (or null if not registered),
    // and normalizes country-specific quirks (e.g. the legacy MX "1" mobile
    // prefix) better than a raw isRegisteredUser check.
    const numberId = await client.getNumberId(digits);
    return numberId
      ? { registered: true, serialized: numberId._serialized }
      : { registered: false };
  }

  /**
   * Read-only check against the live WhatsApp Web chat history to verify
   * whether previously sent outbound messages exist on WhatsApp and their ACK.
   */
  async verifyOutboundMessages(
    tenantId: string,
    channelId: string,
    to: string,
    items: Array<{ id: string; content: string }>,
  ): Promise<
    Array<{
      id: string;
      found: boolean;
      ack?: number;
      messageId?: string;
      timestamp?: number;
    }>
  > {
    const clientKey = `${tenantId}:${channelId}`;
    const client = this.clients.get(clientKey);
    if (!client) {
      throw new Error(
        `No active WhatsApp client for tenant ${tenantId}, channel ${channelId}`,
      );
    }

    let chatId: string;
    try {
      chatId = await this.resolveChatId(client, to);
    } catch {
      return items.map((item) => ({ id: item.id, found: false }));
    }

    let messages: Message[] = [];
    try {
      const chat = await client.getChatById(chatId);
      messages = await chat.fetchMessages({ limit: 50 });
    } catch {
      return items.map((item) => ({ id: item.id, found: false }));
    }

    const outbound = messages.filter((msg) => {
      const msgId = msg?.id?._serialized || '';
      return (
        Boolean((msg as any)?.fromMe) ||
        Boolean(msg?.id?.fromMe) ||
        msgId.startsWith('true_')
      );
    });

    const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();

    return items.map((item) => {
      const expected = normalize(item.content || '');
      if (!expected) return { id: item.id, found: false };

      const trackMatch = expected.match(/https?:\/\/\S+\/track\/[a-z0-9]+/i);
      const trackUrl = trackMatch ? trackMatch[0].toLowerCase() : null;

      const match = [...outbound].reverse().find((msg) => {
        const body = normalize(msg.body || (msg as any).caption || '');
        if (!body) return false;
        if (body === expected) return true;
        if (trackUrl && body.toLowerCase().includes(trackUrl)) return true;
        return false;
      });

      if (!match) return { id: item.id, found: false };
      return {
        id: item.id,
        found: true,
        ack: typeof match.ack === 'number' ? match.ack : 1,
        messageId: match.id?._serialized,
        timestamp: match.timestamp,
      };
    });
  }

  private registerEvents(tenantId: string, channelId: string, client: Client) {
    const clientKey = `${tenantId}:${channelId}`;

    client.on('qr', (qr) => {
      this.logger.log(
        `QR Code generated for tenant ${tenantId}, channel ${channelId}`,
      );
      qrcode.generate(qr, { small: true });

      this.clientStatuses.set(clientKey, 'QR_READY');
      this.clientQrs.set(clientKey, qr);

      this.eventBus.publish(
        COMMUNICATION_EVENTS.SESSION_STATUS_CHANGED,
        new SessionStatusEvent(
          tenantId,
          this.PROVIDER_NAME,
          channelId,
          'QR_READY',
        ),
      );

      this.eventBus.publish(
        COMMUNICATION_EVENTS.QR_CODE_GENERATED,
        new SessionStatusEvent(
          tenantId,
          this.PROVIDER_NAME,
          channelId,
          'QR_READY',
          { qr },
        ),
      );
    });

    client.on('ready', () => {
      this.logger.log(
        `WhatsApp client is ready for tenant ${tenantId}, channel ${channelId}`,
      );
      this.clientStatuses.set(clientKey, 'READY');
      this.clientQrs.delete(clientKey);
      this.eventBus.publish(
        COMMUNICATION_EVENTS.SESSION_STATUS_CHANGED,
        new SessionStatusEvent(
          tenantId,
          this.PROVIDER_NAME,
          channelId,
          'READY',
        ),
      );
    });

    client.on('authenticated', () => {
      this.logger.log(
        `WhatsApp client authenticated for tenant ${tenantId}, channel ${channelId}`,
      );
    });

    client.on('auth_failure', (msg) => {
      this.logger.error(
        `WhatsApp authentication failed for tenant ${tenantId}, channel ${channelId}: ${msg}`,
      );
      this.clientStatuses.delete(clientKey);
      this.clientQrs.delete(clientKey);
      this.eventBus.publish(
        COMMUNICATION_EVENTS.SESSION_STATUS_CHANGED,
        new SessionStatusEvent(
          tenantId,
          this.PROVIDER_NAME,
          channelId,
          'DISCONNECTED',
          { error: msg },
        ),
      );
    });

    client.on('disconnected', (reason) => {
      this.logger.warn(
        `WhatsApp client disconnected for tenant ${tenantId}, channel ${channelId}: ${reason}`,
      );
      this.clients.delete(clientKey);
      this.clientStatuses.delete(clientKey);
      this.clientQrs.delete(clientKey);
      this.eventBus.publish(
        COMMUNICATION_EVENTS.SESSION_STATUS_CHANGED,
        new SessionStatusEvent(
          tenantId,
          this.PROVIDER_NAME,
          channelId,
          'DISCONNECTED',
          { reason },
        ),
      );
    });

    client.on('message', async (message: Message) => {
      let senderPhone: string | undefined;
      try {
        const contact = await message.getContact();
        if (contact && contact.number) {
          senderPhone = contact.number;
        }
      } catch (err) {
        this.logger.debug(
          `Could not resolve contact for ${message.from}: ${err}`,
        );
      }

      this.logger.debug(
        `Received message for tenant ${tenantId}, channel ${channelId} from ${message.from} (phone: ${senderPhone || 'none'})`,
      );

      this.eventBus.publish(
        COMMUNICATION_EVENTS.MESSAGE_RECEIVED,
        new MessageReceivedEvent(
          tenantId,
          this.PROVIDER_NAME,
          channelId,
          message.from,
          message.body,
          message,
          senderPhone,
        ),
      );
    });

    client.on('message_create', (message: Message) => {
      this.handleCreatedOutboundMessage(clientKey, message);
    });

    client.on('message_ack', (message: Message, ack: number) => {
      // Some WhatsApp Web builds expose the outbound model first through ACK
      // and rewrite @lid to @c.us. Reuse it to resolve a pending send.
      this.handleCreatedOutboundMessage(clientKey, message);
      const messageId = message?.id?._serialized;
      if (!messageId) return;
      if (message?.id?.fromMe && (ack === -1 || ack >= 1)) {
        void this.forwardAckToLuxuryOS(tenantId, messageId, ack);
      }
      const key = `${clientKey}:${messageId}`;
      const waiter = this.deliveryAckWaiters.get(key);
      if (!waiter) return;

      // whatsapp-web.js: -1 failed, 0 pending, 1 accepted by server,
      // 2 received on device, 3 read, 4 played.
      if (ack === -1 || ack >= 1) {
        clearTimeout(waiter.timeout);
        this.deliveryAckWaiters.delete(key);
        waiter.resolve(ack >= 1);
      }
    });
  }

  private async recoverAcceptedOutboundMessage(
    client: Client,
    chatId: string,
    content: string,
    sentAfter: number,
    createdMessageWaiter: {
      promise: Promise<Message | undefined>;
      cancel: () => void;
    },
  ): Promise<{ id: { _serialized: string }; to: string; accepted: true }> {
    const createdMessage = await createdMessageWaiter.promise;
    if (createdMessage?.id?._serialized) {
      return {
        id: createdMessage.id,
        to: (createdMessage.to as any) || chatId,
        accepted: true,
      };
    }

    // whatsapp-web.js can return undefined after WhatsApp has already
    // accepted the message. Recover it from the live chat (or global Msg
    // collection when WhatsApp rewrites @c.us <-> @lid) instead of retrying.
    await new Promise((resolve) => setTimeout(resolve, 250));
    const recovery = await (client as any).pupPage.evaluate(
      (
        targetChatId: string,
        expectedContent: string,
        minimumTime: number,
      ) => {
        const collections = (window as any).require('WAWebCollections');
        const matchesCandidate = (candidate: any) => {
          const isFromMe = Boolean(
            candidate?.id?.fromMe ||
              candidate?.fromMe ||
              candidate?.id?._serialized?.startsWith?.('true_'),
          );
          if (!isFromMe) return false;
          if (typeof candidate?.t === 'number' && candidate.t < minimumTime) {
            return false;
          }
          if (!expectedContent) return true;
          return (
            candidate.body === expectedContent ||
            candidate.caption === expectedContent
          );
        };

        const chat = collections.Chat.get(targetChatId);
        const chatMessages = chat?.msgs?.getModelsArray?.() || [];
        let match = [...chatMessages].reverse().find(matchesCandidate);

        const allMessages = collections.Msg?.getModelsArray?.() || [];
        if (!match && allMessages.length > 0) {
          match = [...allMessages].reverse().find(matchesCandidate);
        }

        const extractSerializedId = (m: any): string | null => {
          const direct =
            m?.id?._serialized ||
            m?.__x_id?._serialized ||
            (typeof m?.id?.toString === 'function' ? m.id.toString() : null);
          if (direct && direct !== '[object Object]') return String(direct);
          if (m?.id?.id) {
            const remote =
              m.id.remote?._serialized ||
              m.id.remote ||
              m.to?._serialized ||
              m.to ||
              targetChatId;
            const prefix = m.id.fromMe || m.fromMe ? 'true' : 'false';
            return `${prefix}_${remote}_${m.id.id}`;
          }
          return null;
        };

        if (!match) {
          const recentFromMe = [...allMessages]
            .reverse()
            .filter(
              (m: any) =>
                m?.id?.fromMe ||
                m?.fromMe ||
                m?.id?._serialized?.startsWith?.('true_'),
            )
            .slice(0, 3)
            .map((m: any) => ({
              id: extractSerializedId(m),
              t: m?.t,
              to: m?.to?._serialized || m?.to,
              bodyPrefix: String(m?.body || m?.caption || '').slice(0, 40),
            }));
          return {
            recovered: null,
            diag: {
              targetChatId,
              chatFound: Boolean(chat),
              chatMsgsCount: chatMessages.length,
              totalMsgsCount: allMessages.length,
              minimumTime,
              recentFromMe,
            },
          };
        }
        const resolvedId =
          extractSerializedId(match) ||
          `local_${targetChatId}_${match.t || Date.now()}`;
        return {
          recovered: {
            id: { _serialized: resolvedId },
            to: match.to?._serialized || targetChatId,
          },
          diag: null,
        };
      },
      chatId,
      content,
      sentAfter,
    );
    const recoveredMessage = recovery?.recovered ?? (recovery?.id ? recovery : null);
    if (!recoveredMessage) {
      if (recovery?.diag) {
        this.logger.warn(
          `Outbound recovery missed: ${JSON.stringify(recovery.diag)}`,
        );
      }
      throw new Error('WhatsApp no devolvió confirmación del mensaje enviado');
    }
    return {
      id: recoveredMessage.id,
      to: recoveredMessage.to,
      accepted: true,
    };
  }

  private waitForCreatedOutboundMessage(
    clientKey: string,
    chatId: string,
    content: string,
  ): { promise: Promise<Message | undefined>; cancel: () => void } {
    let waiter: {
      chatId: string;
      content: string;
      resolve: (message?: Message) => void;
      timeout: NodeJS.Timeout;
    };
    const remove = () => {
      const waiters = this.outboundMessageWaiters.get(clientKey) || [];
      const remaining = waiters.filter((candidate) => candidate !== waiter);
      if (remaining.length)
        this.outboundMessageWaiters.set(clientKey, remaining);
      else this.outboundMessageWaiters.delete(clientKey);
    };
    const promise = new Promise<Message | undefined>((resolve) => {
      waiter = {
        chatId,
        content,
        resolve,
        timeout: setTimeout(() => {
          remove();
          resolve(undefined);
        }, 1000),
      };
      const waiters = this.outboundMessageWaiters.get(clientKey) || [];
      waiters.push(waiter);
      this.outboundMessageWaiters.set(clientKey, waiters);
    });
    return {
      promise,
      cancel: () => {
        clearTimeout(waiter.timeout);
        remove();
      },
    };
  }

  private handleCreatedOutboundMessage(
    clientKey: string,
    message: Message,
  ): void {
    const messageId = message?.id?._serialized;
    const fromMe =
      Boolean((message as any)?.fromMe) ||
      Boolean(message?.id?.fromMe) ||
      Boolean(messageId?.startsWith('true_'));
    if (!fromMe || !messageId) return;
    const waiters = this.outboundMessageWaiters.get(clientKey) || [];
    const destination =
      typeof message.to === 'string'
        ? message.to
        : (message.to as any)?._serialized;
    const content = message.body || (message as any).caption;
    // The destination can change from a resolved @lid to @c.us between send
    // and message_create/message_ack. Exact content is the stable correlation
    // key; use destination only when the model omits its body/caption.
    const waiter = content
      ? waiters.find((candidate) => candidate.content === content)
      : waiters.find((candidate) => candidate.chatId === destination) ||
        (waiters.length === 1 ? waiters[0] : undefined);
    if (!waiter) return;
    clearTimeout(waiter.timeout);
    const remaining = waiters.filter((candidate) => candidate !== waiter);
    if (remaining.length) this.outboundMessageWaiters.set(clientKey, remaining);
    else this.outboundMessageWaiters.delete(clientKey);
    waiter.resolve(message);
  }

  private async forwardAckToLuxuryOS(
    tenantId: string,
    messageId: string,
    ack: number,
  ): Promise<void> {
    const inboundUrl = process.env.LUXURYOS_INBOUND_WEBHOOK_URL;
    const apiKey = process.env.INTERNAL_API_KEY;
    if (!inboundUrl || !apiKey || !inboundUrl.endsWith('/incoming')) return;
    const url = `${inboundUrl.slice(0, -'/incoming'.length)}/ack`;
    for (const delay of [0, 1000, 2000, 4000]) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey },
          body: JSON.stringify({ tenantId, messageId, ack }),
          signal: AbortSignal.timeout(5000),
        });
        if (!response.ok) return;
        const result = (await response.json()) as { status?: string };
        if (result.status !== 'pending') return;
      } catch (error) {
        if (delay === 4000)
          this.logger.warn(
            `LuxuryOS ACK callback failed for ${messageId}: ${error}`,
          );
      }
    }
  }

  private waitForDeliveryAck(
    clientKey: string,
    message: Message,
  ): Promise<boolean> {
    const messageId = message?.id?._serialized;
    if (!messageId) return Promise.resolve(false);
    const key = `${clientKey}:${messageId}`;

    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        this.deliveryAckWaiters.delete(key);
        this.logger.warn(
          `WhatsApp delivery acknowledgement timed out for message ${messageId}`,
        );
        resolve(false);
      }, 15_000);
      this.deliveryAckWaiters.set(key, { resolve, timeout });
    });
  }

  getActiveStatuses(tenantId: string): { channelId: string; status: string }[] {
    const prefix = `${tenantId}:`;
    const statuses: { channelId: string; status: string }[] = [];
    for (const [key, status] of this.clientStatuses.entries()) {
      if (key.startsWith(prefix)) {
        const channelId = key.slice(prefix.length);
        statuses.push({ channelId, status });
      }
    }
    return statuses;
  }

  getActiveClientStatus(
    tenantId: string,
    channelId: string,
  ): string | undefined {
    return this.clientStatuses.get(`${tenantId}:${channelId}`);
  }

  getActiveClientQr(tenantId: string, channelId: string): string | undefined {
    return this.clientQrs.get(`${tenantId}:${channelId}`);
  }

  async onModuleDestroy() {
    this.logger.log('Destroying all WhatsApp Web clients on module destroy...');
    for (const [clientKey, client] of this.clients.entries()) {
      try {
        await client.destroy();
        this.logger.debug(`Destroyed client ${clientKey}`);
      } catch (error) {
        this.logger.error(`Failed to destroy client ${clientKey}`, error);
      }
    }
    this.clients.clear();
    this.clientStatuses.clear();
  }
}
