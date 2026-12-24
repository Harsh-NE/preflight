// One job at a time (an attack run or a repo scan), first come first served. Each waiting visitor sees their position; a visitor
// who leaves is dropped from the queue, or stops receiving a run already under way (the run still
// finishes, so the mock provider's counters are never left mid-attack for the next visitor).

export type Emit = (event: string, data: unknown) => void;

export interface Job {
  id: number;
  /** What to do when this job's turn comes. */
  task: (job: Job) => Promise<void>;
  emit: Emit;
  aborted: boolean;
  close: () => void;
}

export class Queue {
  private waiting: Job[] = [];
  private current: Job | null = null;
  private seq = 0;
  private timeoutMs: number;

  constructor(timeoutMs: number) {
    this.timeoutMs = timeoutMs;
  }

  get length() {
    return this.waiting.length;
  }
  get busy() {
    return this.current !== null;
  }

  add(task: (job: Job) => Promise<void>, emit: Emit, close: () => void): Job {
    const job: Job = { id: ++this.seq, task, emit, aborted: false, close };
    this.waiting.push(job);
    this.positions();
    void this.pump();
    return job;
  }

  cancel(job: Job) {
    job.aborted = true;
    const i = this.waiting.indexOf(job);
    if (i >= 0) {
      this.waiting.splice(i, 1);
      this.positions();
    }
  }

  private positions() {
    this.waiting.forEach((j, i) => j.emit("queue", { position: i + 1, running: this.current !== null }));
  }

  private async pump() {
    if (this.current || !this.waiting.length) return;
    const job = this.waiting.shift()!;
    this.current = job;
    this.positions();
    // a job that has left still runs to the end, but nothing more is sent to it
    const quiet: Emit = (e, d) => {
      if (!job.aborted) job.emit(e, d);
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      job.emit("queue", { position: 0, running: true });
      await Promise.race([
        job.task({ ...job, emit: quiet, get aborted() { return job.aborted; } } as Job),
        new Promise((_, reject) => (timer = setTimeout(() => reject(new Error("The run took too long and was stopped.")), this.timeoutMs))),
      ]);
    } catch (e) {
      quiet("error", { message: (e as Error).message });
    } finally {
      clearTimeout(timer);
      job.close();
      this.current = null;
      void this.pump();
    }
  }
}
