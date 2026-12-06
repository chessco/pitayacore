import { WhatsappWebProvider } from './whatsapp-web.provider';
import { MessageMedia } from 'whatsapp-web.js';

jest.mock('whatsapp-web.js', () => ({
  Client: jest.fn(),
  LocalAuth: jest.fn(),
  MessageMedia: { fromUrl: jest.fn() },
}));

describe('WhatsappWebProvider outgoing messages', () => {
  const tenantId = 'tenant-1';
  const channelId = 'channel-1';
  const key = `${tenantId}:${channelId}`;
  let provider: WhatsappWebProvider;

  const makeClient = () => ({
    getNumberId: jest.fn(),
    sendMessage: jest.fn(),
    pupPage: { evaluate: jest.fn() },
  });

  const registerClient = (client: ReturnType<typeof makeClient>) => {
    (provider as any).clients.set(key, client);
  };

  beforeEach(() => {
    provider = new WhatsappWebProvider(
      { getSessionDataPath: jest.fn() } as any,
      { publish: jest.fn() } as any,
    );
    jest.clearAllMocks();
  });

  it('fails clearly when the channel is not connected', async () => {
    await expect(
      provider.sendMessage(tenantId, channelId, '6442221844', 'Hola'),
    ).rejects.toThrow('No active WhatsApp client');
  });

  it('does not expose a stale READY status without a live client', () => {
    (provider as any).clientStatuses.set(key, 'READY');

    expect(provider.getFirstReadyChannel(tenantId)).toBeUndefined();

    registerClient(makeClient());
    expect(provider.getFirstReadyChannel(tenantId)).toBe(channelId);
  });

  it('rejects a recipient without digits before calling WhatsApp', async () => {
    const client = makeClient();
    registerClient(client);

    await expect(
      provider.sendMessage(tenantId, channelId, 'sin-numero', 'Hola'),
    ).rejects.toThrow('Número de teléfono inválido');
    expect(client.getNumberId).not.toHaveBeenCalled();
  });

  it('normalizes a Mexican number and accepts the message without waiting for a late acknowledgement', async () => {
    const client = makeClient();
    client.getNumberId.mockResolvedValue({
      _serialized: '203396917276682@lid',
    });
    client.sendMessage.mockResolvedValue({
      id: { _serialized: 'message-1' },
      to: '203396917276682@lid',
    });
    registerClient(client);

    await expect(
      provider.sendMessage(tenantId, channelId, '6442221844', 'Hola'),
    ).resolves.toEqual({
      id: { _serialized: 'message-1' },
      to: '203396917276682@lid',
      accepted: true,
    });
    expect(client.getNumberId).toHaveBeenCalledWith('526442221844');
    expect(client.sendMessage).toHaveBeenCalledWith(
      '203396917276682@lid',
      'Hola',
    );
  });

  it('tries the legacy Mexican prefix if the current prefix is not resolved', async () => {
    const client = makeClient();
    client.getNumberId
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ _serialized: 'legacy@c.us' });
    client.sendMessage.mockResolvedValue({
      id: { _serialized: 'message-2' },
      to: 'legacy@c.us',
    });
    registerClient(client);

    await provider.sendMessage(tenantId, channelId, '6442221844', 'Hola');

    expect(client.getNumberId).toHaveBeenNthCalledWith(1, '526442221844');
    expect(client.getNumberId).toHaveBeenNthCalledWith(2, '5216442221844');
  });

  it('reports an unregistered number and does not send a message', async () => {
    const client = makeClient();
    client.getNumberId.mockResolvedValue(null);
    registerClient(client);

    await expect(
      provider.sendMessage(tenantId, channelId, '6442221844', 'Hola'),
    ).rejects.toThrow('no está registrado en WhatsApp');
    expect(client.sendMessage).not.toHaveBeenCalled();
  });

  it('propagates a real provider failure so the caller can notify the user', async () => {
    const client = makeClient();
    client.getNumberId.mockResolvedValue({ _serialized: 'client@lid' });
    client.sendMessage.mockRejectedValue(
      new Error('WhatsApp Web disconnected'),
    );
    registerClient(client);

    await expect(
      provider.sendMessage(tenantId, channelId, '6442221844', 'Hola'),
    ).rejects.toThrow('WhatsApp Web disconnected');
  });

  it('recovers an accepted message when whatsapp-web.js returns undefined', async () => {
    const client = makeClient();
    const recoveredMessage = {
      id: { _serialized: 'recovered-1' },
      to: 'client@lid',
      body: 'Hola',
      timestamp: Math.floor(Date.now() / 1000),
    };
    client.getNumberId.mockResolvedValue({ _serialized: 'client@lid' });
    client.sendMessage.mockResolvedValue(undefined);
    client.pupPage.evaluate.mockResolvedValue({
      id: recoveredMessage.id,
      to: recoveredMessage.to,
    });
    registerClient(client);

    await expect(
      provider.sendMessage(tenantId, channelId, '6442221844', 'Hola'),
    ).resolves.toEqual({
      id: recoveredMessage.id,
      to: recoveredMessage.to,
      accepted: true,
    });
    expect(client.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('recovers the provider id from message_create when sendMessage returns undefined', async () => {
    const client = makeClient();
    const createdMessage = {
      id: { _serialized: 'created-1', fromMe: true },
      to: 'client@lid',
      body: 'Hola',
      timestamp: Math.floor(Date.now() / 1000),
    };
    client.getNumberId.mockResolvedValue({ _serialized: 'client@lid' });
    client.sendMessage.mockImplementation(async () => {
      (provider as any).handleCreatedOutboundMessage(key, createdMessage);
      return undefined;
    });
    client.pupPage.evaluate.mockResolvedValue(null);
    registerClient(client);

    await expect(
      provider.sendMessage(tenantId, channelId, '6442221844', 'Hola'),
    ).resolves.toEqual({
      id: createdMessage.id,
      to: createdMessage.to,
      accepted: true,
    });
    expect(client.pupPage.evaluate).not.toHaveBeenCalled();
    expect(client.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('correlates message_create when WhatsApp exposes fromMe on the message and rewrites the destination id', async () => {
    const client = makeClient();
    const createdMessage = {
      id: { _serialized: 'true_526441003039@c.us_created-2' },
      fromMe: true,
      to: '526441003039@c.us',
      body: 'Hola',
    };
    client.getNumberId.mockResolvedValue({ _serialized: 'client@lid' });
    client.sendMessage.mockImplementation(async () => {
      (provider as any).handleCreatedOutboundMessage(key, createdMessage);
      return undefined;
    });
    client.pupPage.evaluate.mockResolvedValue(null);
    registerClient(client);

    await expect(
      provider.sendMessage(tenantId, channelId, '6442221844', 'Hola'),
    ).resolves.toMatchObject({
      id: createdMessage.id,
      accepted: true,
    });
    expect(client.pupPage.evaluate).not.toHaveBeenCalled();
  });

  it('fails media sends without an image before trying WhatsApp', async () => {
    const client = makeClient();
    registerClient(client);

    await expect(
      provider.sendMedia(tenantId, channelId, '6442221844', {}),
    ).rejects.toThrow('No image provided');
  });

  it('sends native media with its caption and reports acceptance', async () => {
    const client = makeClient();
    const media = { mimetype: 'image/png' };
    (MessageMedia.fromUrl as jest.Mock).mockResolvedValue(media);
    client.getNumberId.mockResolvedValue({ _serialized: 'client@lid' });
    client.sendMessage.mockResolvedValue({
      id: { _serialized: 'image-1' },
      to: 'client@lid',
    });
    registerClient(client);

    await expect(
      provider.sendMedia(tenantId, channelId, '6442221844', {
        imageUrl: 'https://example.test/qr.png',
        caption: 'Tu orden',
      }),
    ).resolves.toEqual({
      id: { _serialized: 'image-1' },
      to: 'client@lid',
      accepted: true,
    });
    expect(client.sendMessage).toHaveBeenCalledWith('client@lid', media, {
      caption: 'Tu orden',
    });
  });

  it('recovers an accepted media message when sendMessage returns undefined', async () => {
    const client = makeClient();
    const media = { mimetype: 'image/png' };
    (MessageMedia.fromUrl as jest.Mock).mockResolvedValue(media);
    client.getNumberId.mockResolvedValue({ _serialized: 'client@lid' });
    client.sendMessage.mockResolvedValue(undefined);
    client.pupPage.evaluate.mockResolvedValue({
      id: { _serialized: 'media-recovered-1' },
      to: 'client@lid',
    });
    registerClient(client);

    await expect(
      provider.sendMedia(tenantId, channelId, '6442221844', {
        imageUrl: 'https://example.test/qr.png',
        caption: 'Tu orden',
      }),
    ).resolves.toEqual({
      id: { _serialized: 'media-recovered-1' },
      to: 'client@lid',
      accepted: true,
    });
  });

  it('verifies previously sent outbound messages against live WhatsApp chat history', async () => {
    const client = {
      ...makeClient(),
      getChatById: jest.fn().mockResolvedValue({
        fetchMessages: jest.fn().mockResolvedValue([
          {
            id: { _serialized: 'true_client@lid_msg1', fromMe: true },
            fromMe: true,
            body: 'Hola, tu orden REP-131 está lista https://cared.pitayacode.io/track/abc123',
            ack: 2,
            timestamp: 1796540000,
          },
        ]),
      }),
    };
    client.getNumberId.mockResolvedValue({ _serialized: 'client@lid' });
    registerClient(client as any);

    await expect(
      provider.verifyOutboundMessages(tenantId, channelId, '6441238763', [
        {
          id: 'log-1',
          content: 'Otro texto\nhttps://cared.pitayacode.io/track/abc123',
        },
        {
          id: 'log-2',
          content: 'Mensaje que nunca se envió',
        },
      ]),
    ).resolves.toEqual([
      {
        id: 'log-1',
        found: true,
        ack: 2,
        messageId: 'true_client@lid_msg1',
        timestamp: 1796540000,
      },
      {
        id: 'log-2',
        found: false,
      },
    ]);
  });
});
