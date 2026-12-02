// Component tests provide their own events when a server-sent update is part of the scenario.
globalThis.EventSource = class TestEventSource extends EventTarget {
  constructor(url) {
    super();
    this.url = String(url);
    this.readyState = 0;
  }

  close() {
    this.readyState = 2;
  }
};
