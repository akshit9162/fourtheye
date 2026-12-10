/**
 * Named channels between the daemon and connected Claude Code sessions.
 * A `channel` action publishes here; `fourtheye mcp --channel <name>` subscribes
 * over GET /events and pushes each message into its session. Messages published
 * while no session is connected wait (up to 100) for the next one.
 */
const QUEUE_CAP = 100;
const channels = new Map(); // name -> { subscribers: Set<fn>, queue: [] }

const get = (name) => {
  if (!channels.has(name)) channels.set(name, { subscribers: new Set(), queue: [] });
  return channels.get(name);
};

export function publish(name, message) {
  const ch = get(name);
  if (ch.subscribers.size) for (const fn of ch.subscribers) fn(message);
  else {
    ch.queue.push(message);
    if (ch.queue.length > QUEUE_CAP) ch.queue.shift();
  }
}

/** Receive messages on `name`, starting with any that waited. Returns an unsubscribe function. */
export function subscribe(name, fn) {
  const ch = get(name);
  for (const m of ch.queue.splice(0)) fn(m);
  ch.subscribers.add(fn);
  return () => ch.subscribers.delete(fn);
}
