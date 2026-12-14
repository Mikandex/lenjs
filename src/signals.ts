export interface SignalEvent {
  sender: unknown;
  instance: Record<string, unknown>;
  created?: boolean;
  using: unknown;
  updateFields?: string[];
}
type Receiver = (event: SignalEvent) => unknown | Promise<unknown>;
export class Signal {
  private readonly receivers = new Set<{
    receiver: Receiver;
    sender?: unknown;
  }>();
  connect(receiver: Receiver, options: { sender?: unknown } = {}): () => void {
    const binding = { receiver, ...options };
    this.receivers.add(binding);
    return () => this.receivers.delete(binding);
  }
  send(event: SignalEvent): void {
    for (const { receiver, sender } of this.receivers)
      if (sender === undefined || sender === event.sender) {
        if (receiver.constructor.name === 'AsyncFunction')
          throw new Error('Use async CRUD with async signal receivers');
        const result = receiver(event);
        if (result && typeof result === 'object' && 'then' in result)
          throw new Error('Synchronous signal returned a promise');
      }
  }
  async sendAsync(event: SignalEvent): Promise<void> {
    for (const { receiver, sender } of this.receivers)
      if (sender === undefined || sender === event.sender)
        await receiver(event);
  }
}
export const preSave = new Signal(),
  postSave = new Signal(),
  preDelete = new Signal(),
  postDelete = new Signal();
