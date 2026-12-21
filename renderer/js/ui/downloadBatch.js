// SPDX-License-Identifier: AGPL-3.0-only
export const ACTIVE = new Set(['starting', 'queued', 'downloading', 'installing', 'paused']);

// A queue update and a successful completion can arrive in either order. Never infer
// success from a disappearing row. A new job joins the batch until the countdown begins.
export class DownloadBatch {
  pending = new Set();
  completed = new Set();
  active = new Set();

  update(items) {
    const next = new Set();
    for (const { appid, status } of items) {
      if (ACTIVE.has(status)) {
        if (!appid) return 'failed';
        next.add(appid);
        if (!this.active.has(appid)) {
          this.completed.delete(appid);
          this.pending.add(appid);
        }
      } else if (this.active.has(appid) || this.pending.has(appid)) {
        return 'failed';
      }
    }
    this.active = next;
    return this.status();
  }

  finish(appid) {
    if (this.pending.delete(appid)) this.completed.add(appid);
    return this.status();
  }

  status() {
    for (const id of this.pending) if (!this.active.has(id)) return 'unconfirmed';
    if (this.active.size) return 'busy';
    return this.completed.size ? 'ready' : 'empty';
  }
}
