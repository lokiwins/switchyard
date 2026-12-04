/**
 * A queue per key: work given under one key runs one after another, in the order given; under different keys,
 * side by side. Each call resolves or rejects as its own work does; a failure doesn't stop the next in line.
 * @returns {<T>(key: string, work: () => Promise<T>) => Promise<T>}
 */
export function createKeyedQueue() {
  const queues = new Map();
  return (key, work) => {
    const run = (queues.get(key) ?? Promise.resolve()).then(work);
    const settled = run.catch(() => {});
    queues.set(key, settled);
    settled.then(() => {
      if (queues.get(key) === settled) queues.delete(key);
    });
    return run;
  };
}
