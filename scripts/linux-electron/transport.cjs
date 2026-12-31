// SPDX-License-Identifier: AGPL-3.0-only
// One private socket, with newline-delimited requests and length-prefixed
// replies. Read complete frames even when the kernel splits or combines writes.
module.exports = function transport(socket, event, disconnected) {
  const pending = new Map();
  let next = 0, closed = false, size = null;
  function close(err = new Error('Launcher backend disconnected')) {
    if (closed) return;
    closed = true;
    for (const { reject } of pending.values()) reject(err);
    pending.clear();
    socket.destroy();
    disconnected(err);
  }
  socket.on('error', close).on('end', () => close()).on('close', () => close());
  socket.on('readable', () => {
    try {
      while (!closed) {
        if (!size) {
          const prefix = socket.read(8);
          if (!prefix) return;
          const json = prefix.readUInt32LE(0), raw = prefix.readUInt32LE(4);
          if (!json || json > (32 << 20) || raw > (512 << 20)) throw Error('Invalid launcher reply size');
          size = { json, raw };
        }
        const frame = socket.read(size.json + size.raw);
        if (!frame) return;
        const meta = JSON.parse(frame.toString('utf8', 0, size.json));
        const data = frame.subarray(size.json);
        size = null;
        if (meta.event) { event(meta.event, meta.value); continue; }
        const job = pending.get(meta.id);
        if (!job) throw Error('Unmatched launcher reply');
        pending.delete(meta.id);
        if (meta.error != null) job.reject(new Error(meta.error));
        else if (meta.status) job.resolve({ ...meta, data });
        else if (meta.binary) job.resolve(data.buffer.slice(data.byteOffset, data.byteOffset + data.length));
        else job.resolve(meta.value);
      }
    } catch (e) { close(e); }
  });
  function send(message) {
    if (closed || socket.writableEnded) throw Error('Launcher backend closed');
    const line = JSON.stringify(message) + '\n';
    if (Buffer.byteLength(line) > (32 << 20)) throw Error('Launcher request too large');
    socket.write(line);
  }
  return {
    request(message) {
      return new Promise((resolve, reject) => {
        const id = ++next;
        send({ ...message, id });
        pending.set(id, { resolve, reject });
      });
    },
    state(state) { if (!closed && !socket.writableEnded) send({ op: 'window', ...state }); },
    end() { socket.end(); }
  };
};
