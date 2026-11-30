export class AiConnectionUnavailable extends Error {
  constructor() { super('Database evidence is unavailable because the connection is disconnected. Reconnect it first.'); }
}
interface ConnectionState { connected: boolean; explicitlyDisconnected: boolean }

/** Track connection intent independently of pools, including privileged standalone sessions. */
export class AiConnectionAccess {
  private states = new WeakMap<object, ConnectionState>();
  capture(connection: object): ConnectionState {
    let state = this.states.get(connection);
    if (!state) { state = { connected: false, explicitlyDisconnected: false }; this.states.set(connection, state); }
    return state;
  }
  markConnected(connection: object, expected = this.capture(connection)): boolean {
    if (this.capture(connection) !== expected || expected.explicitlyDisconnected) return false;
    expected.connected = true;
    return true;
  }
  markReconnected(connection: object, expected = this.capture(connection)): boolean {
    if (this.capture(connection) !== expected) return false;
    expected.explicitlyDisconnected = false;
    expected.connected = true;
    return true;
  }
  async acceptConnection<Session>(connection: object, expected: ConnectionState, session: Session, drop: (session: Session) => Promise<void>): Promise<Session> {
    if (this.markConnected(connection, expected)) return session;
    await drop(session);
    throw new AiConnectionUnavailable();
  }
  disconnect(connection: object): void { this.states.set(connection, { connected: false, explicitlyDisconnected: true }); }
  assertConnected(connection: object, expected = this.capture(connection)): void {
    if (this.capture(connection) !== expected || !expected.connected) throw new AiConnectionUnavailable();
  }
  async withConnection<Session, Result>(connection: object, open: () => Promise<Session>, read: (session: Session) => Promise<Result>, close: (session: Session, drop: boolean) => Promise<void>, signal?: AbortSignal): Promise<Result> {
    signal?.throwIfAborted();
    const state = this.capture(connection);
    this.assertConnected(connection, state); // No acquisition, pool creation or inference may reopen an idle target.
    const session = await open();
    try {
      signal?.throwIfAborted();
      this.assertConnected(connection, state);
      const result = await read(session);
      signal?.throwIfAborted();
      this.assertConnected(connection, state);
      return result;
    } finally { await close(session, this.capture(connection) !== state || !state.connected || !!signal?.aborted); }
  }
}
