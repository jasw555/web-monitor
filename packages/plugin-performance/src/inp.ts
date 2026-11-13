/** 每次插件安装独立维护 INP；不支持原生交互总数时跳过，避免近似分母。 */
interface Interaction {
  readonly id: number;
  readonly startTime: number;
  duration: number;
}

export interface InpSnapshot {
  readonly value: number;
  readonly startTime: number;
  readonly interactionCount: number;
}

function interactionCount(performanceObject: Performance): number | null {
  try {
    if (!('interactionCount' in performanceObject)) return null;
    const value = performanceObject.interactionCount;
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

/** 按全量 interactionCount 选择 p98 候选；最多保留十个交互的最长事件用于排序。 */
export class InpTracker {
  private readonly slowest: Interaction[] = [];
  private countBaseline = 0;
  private startTime = 0;
  private lastReported: number | null = null;

  public constructor(private readonly performanceObject: Performance) {}

  public isSupported(): boolean {
    return interactionCount(this.performanceObject) !== null;
  }

  public consume(entry: PerformanceEntry): void {
    if (!('interactionId' in entry)) return;
    const id = entry.interactionId;
    if (
      typeof id !== 'number' ||
      !Number.isFinite(id) ||
      id <= 0 ||
      !Number.isFinite(entry.duration) ||
      entry.duration < 0 ||
      !Number.isFinite(entry.startTime) ||
      entry.startTime < this.startTime
    ) {
      return;
    }
    const existing = this.slowest.find((interaction) => interaction.id === id);
    if (existing) {
      existing.duration = Math.max(existing.duration, entry.duration);
    } else {
      this.slowest.push({ id, startTime: entry.startTime, duration: entry.duration });
    }
    this.slowest.sort((left, right) => right.duration - left.duration);
    this.slowest.length = Math.min(this.slowest.length, 10);
  }

  public snapshot(): InpSnapshot | null {
    const total = interactionCount(this.performanceObject);
    if (total === null) return null;
    const count = Math.max(0, total - this.countBaseline);
    if (count === 0) return null;
    const candidate = this.slowest[Math.min(this.slowest.length - 1, Math.floor(count / 50))];
    if (!candidate || candidate.duration === this.lastReported) return null;
    this.lastReported = candidate.duration;
    return { value: candidate.duration, startTime: candidate.startTime, interactionCount: count };
  }

  public reset(startTime: number): void {
    this.slowest.length = 0;
    this.countBaseline = interactionCount(this.performanceObject) ?? 0;
    this.startTime = startTime;
    this.lastReported = null;
  }
}
