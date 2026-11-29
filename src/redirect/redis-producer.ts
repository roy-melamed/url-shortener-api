import { createConnection } from 'node:net';
import type { ClickMessage, ClickProducer } from './service.ts';

/** Explicit loopback-only fixture adapter; never wired to the default runtime. */
export class LocalRedisClickProducer implements ClickProducer {
  readonly metrics = { confirmed: 0, failed: 0 };
  private readonly port: number;
  private readonly stream: string;
  private readonly monotonic: () => number;

  constructor(options: { port: number; stream: string; monotonic?: () => number }) {
    if (
      !Number.isInteger(options.port) ||
      options.port < 1024 ||
      options.port > 65535 ||
      !/^fixture:[a-f0-9]{32}:clicks$/.test(options.stream)
    )
      throw new Error('Invalid local Redis fixture.');
    this.port = options.port;
    this.stream = options.stream;
    this.monotonic = options.monotonic ?? (() => performance.now());
  }

  async enqueue(message: ClickMessage): Promise<void> {
    const fields = [
      'XADD',
      this.stream,
      '*',
      'eventId',
      message.eventId,
      'linkId',
      message.linkId,
      'day',
      message.day,
      'referrerHost',
      message.referrerHost,
      'countryCode',
      message.countryCode,
    ];
    const command = `*${fields.length}\r\n${fields.map((field) => `$${Buffer.byteLength(field)}\r\n${field}\r\n`).join('')}`;
    const deadline = this.monotonic() + 1000;
    try {
      await new Promise<void>((resolve, reject) => {
        const socket = createConnection({ host: '127.0.0.1', port: this.port });
        let response = '';
        let confirmed = false;
        let expired = false;
        const timer = setTimeout(() => {
          expired = true;
          socket.destroy();
        }, 1000);
        socket.on('error', () => {});
        socket.on('connect', () => {
          if (this.monotonic() >= deadline) socket.destroy();
          else socket.write(command);
        });
        socket.on('data', (data: Buffer) => {
          response += data.toString('ascii');
          if (response.length > 128 || response.startsWith('-')) socket.destroy();
          else if (/^\$\d+\r\n\d+-\d+\r\n$/.test(response)) {
            const [header, value] = response.split('\r\n');
            confirmed =
              !expired &&
              this.monotonic() < deadline &&
              Number(header!.slice(1)) === Buffer.byteLength(value!);
            socket.destroy();
          }
        });
        // Settle only after the connection is actually closed, including on
        // deadline. Never retry an append whose result may be ambiguous.
        socket.on('close', () => {
          clearTimeout(timer);
          if (confirmed) resolve();
          else reject(new Error('Redis append unavailable.'));
        });
      });
      this.metrics.confirmed++;
    } catch {
      this.metrics.failed++;
      throw new Error('Redis append unavailable.');
    }
  }
}
