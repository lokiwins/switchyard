/*
 * Stand-ins for browser APIs the tests drive by hand. Test code only.
 */

/** Just enough of EventSource: listeners by event name, and a way to send one. */
export class FakeEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static last: FakeEventSource | null = null;
  readyState = FakeEventSource.CONNECTING;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private listeners = new Map<string, (event: MessageEvent<string>) => void>();
  readonly url: string;
  constructor(url: string) {
    this.url = url;
    FakeEventSource.last = this;
  }
  addEventListener(name: string, listener: (event: MessageEvent<string>) => void) {
    this.listeners.set(name, listener);
  }
  close() {
    this.readyState = FakeEventSource.CLOSED;
  }
  /** Deliver a `name` event with `data`, as the server would. */
  send(name: string, data: string) {
    this.listeners.get(name)?.(new MessageEvent(name, { data }));
  }
}
