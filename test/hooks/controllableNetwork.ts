import {
  AuthenticationNoOp,
  dehydrateFact,
  dehydrateReference,
  FactEnvelope,
  FactManager,
  FactReference,
  FeedResponse,
  FeedsResponse,
  Jinaga,
  MemoryStore,
  ObservableSource,
  PassThroughFork,
  Specification,
} from "jinaga";
import type { Network } from "jinaga";

// A Network double that stands in for a replicator. It reports configured feed
// hashes and per-feed distribution decisions, as POST /feeds does. It can also
// refuse connections (`failing`) or hold every request until released (`hold`).
// JinagaTest's in-process network can do neither.
export class ControllableNetwork implements Network {
  public response: FeedsResponse = { feeds: ["f"], decisions: [{ feed: "f", decision: "authorized", reason: "" }] };
  public failing = false;
  // Answers POST /feeds with this error, as a replicator's 401 or 403 does.
  public feedsError: Error | null = null;
  // The number of requests waiting on `hold`.
  public held = 0;
  private gate: Promise<void> | null = null;
  private readonly pages = new Map<string, FactReference[]>();
  private readonly graphs = new Map<string, FactEnvelope[]>();

  // The next fetch of this feed announces the fact. Jinaga then asks load()
  // for the fact and its predecessors, as it would from a replicator.
  deliver(feed: string, fact: object) {
    const reference = dehydrateReference(fact);
    this.pages.set(feed, [reference]);
    this.graphs.set(reference.hash, dehydrateFact(fact).map(fact => ({ fact, signatures: [] })));
  }

  hold(): () => void {
    let release!: () => void;
    this.gate = new Promise<void>(resolve => { release = resolve; });
    return () => { this.gate = null; release(); };
  }

  private async respond<T>(value: () => T): Promise<T> {
    if (this.gate) {
      this.held++;
      await this.gate;
      this.held--;
    }
    if (this.failing) throw new Error("connect ECONNREFUSED");
    return value();
  }

  feeds(_start: FactReference[], _specification: Specification): Promise<FeedsResponse> {
    return this.respond(() => {
      if (this.feedsError) throw this.feedsError;
      return this.response;
    });
  }

  fetchFeed(feed: string, bookmark: string): Promise<FeedResponse> {
    return this.respond(() => {
      const references = this.pages.get(feed) ?? [];
      this.pages.delete(feed);
      return { references, bookmark: references.length ? "1" : bookmark };
    });
  }

  streamFeed(
    _feed: string,
    bookmark: string,
    onResponse: (factReferences: FactReference[], nextBookmark: string) => Promise<void>,
    _onError: (err: Error) => void,
    _feedRefreshIntervalSeconds: number
  ): () => void {
    Promise.resolve().then(() => onResponse([], bookmark));
    return () => {};
  }

  load(factReferences: FactReference[]): Promise<FactEnvelope[]> {
    return Promise.resolve(factReferences.flatMap(ref => this.graphs.get(ref.hash) ?? []));
  }

  intersectForSubscribe(start: FactReference[], specification: Specification) {
    return Promise.resolve([{ start, specification }]);
  }
}

export function makeJinaga(network: Network, store = new MemoryStore()): Jinaga {
  const factManager = new FactManager(new PassThroughFork(store), new ObservableSource(store), store, network, []);
  return new Jinaga(new AuthenticationNoOp(), factManager, null);
}
