import fs from "node:fs";
import path from "node:path";

/**
 * Crash-safe episodic memory store modeled after future-agi/omega FileMemoryStore.
 * Remembers waived rules and human-reviewed false-positive dismissals across runs.
 * Passing filePath = null creates an isolated empty in-memory store with no disk I/O.
 */
export class EpisodicMemoryStore {
  constructor(filePath = null) {
    this.filePath = filePath || null;
    this.data = this._load();
  }

  _load() {
    if (!this.filePath || !fs.existsSync(this.filePath)) {
      return { version: 1, episodes: [], waivers: [] };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      return {
        version: 1,
        episodes: Array.isArray(parsed.episodes) ? parsed.episodes : [],
        waivers: Array.isArray(parsed.waivers) ? parsed.waivers : []
      };
    } catch {
      return { version: 1, episodes: [], waivers: [] };
    }
  }

  _persist() {
    if (!this.filePath) return;
    fs.mkdirSync(path.dirname(path.resolve(this.filePath)), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, this.filePath);
  }

  addWaiver({ ruleId, filePath, reason, approvedBy = "human-reviewer" }) {
    const exists = this.data.waivers.some(
      (w) => w.ruleId === ruleId && w.filePath === filePath
    );
    if (!exists) {
      this.data.waivers.push({
        ruleId,
        filePath,
        reason,
        approvedBy,
        createdAt: new Date().toISOString()
      });
      this._persist();
    }
  }

  findWaiver(ruleId, filePath) {
    return (
      this.data.waivers.find(
        (w) => w.ruleId === ruleId && (w.filePath === "*" || w.filePath === filePath)
      ) || null
    );
  }

  recordEpisode(episode) {
    this.data.episodes.push({
      timestamp: new Date().toISOString(),
      ...episode
    });
    if (this.data.episodes.length > 200) {
      this.data.episodes = this.data.episodes.slice(-200);
    }
    this._persist();
  }

  getSummary() {
    return {
      totalEpisodes: this.data.episodes.length,
      activeWaivers: this.data.waivers.length,
      recentDecisions: this.data.episodes.slice(-5)
    };
  }
}
