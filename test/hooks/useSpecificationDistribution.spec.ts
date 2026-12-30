import { act, renderHook, waitFor } from "@testing-library/react";
import { DistributionDeniedError, ForbiddenError, MemoryStore } from "jinaga";
import { SpecificationResult, useSpecification } from "../../src";
import { Item, Root, model } from "../model";
import { ControllableNetwork, makeJinaga } from "./controllableNetwork";

const itemsInRoot = model.given(Root).match((root, facts) =>
  facts.ofType(Item).join(item => item.root, root)
);

const root = new Root("root-identifier");
const reactive = (feed: string) => ({ feed, decision: "reactive" as const, reason: "pending authorization" });

// The shape of Jinaga's `HttpError`, which version 6 doesn't export.
const httpError = (message: string, statusCode: number) => Object.assign(new Error(message), { statusCode });

describe("useSpecification distribution decisions", () => {
  it("returns data, loading, failure and pending", async () => {
    const network = new ControllableNetwork();
    const j = makeJinaga(network);

    const { result } = renderHook(() => useSpecification(j, itemsInRoot, root));
    await waitFor(() => expect(result.current.data).not.toBeNull());

    expect(Object.keys(result.current).sort()).toEqual(["data", "failure", "loading", "pending"]);
  });

  it("is the empty state for an authorized feed with no data", async () => {
    const network = new ControllableNetwork();
    const j = makeJinaga(network);

    const { result } = renderHook(() => useSpecification(j, itemsInRoot, root));
    await waitFor(() => expect(result.current.data).not.toBeNull());

    expect(result.current).toEqual({ data: [], loading: false, failure: null, pending: false });
  });

  it("marks an empty answer as pending while a feed awaits authorization", async () => {
    const network = new ControllableNetwork();
    network.response = { feeds: ["f"], decisions: [reactive("f")] };
    const j = makeJinaga(network);

    const { result } = renderHook(() => useSpecification(j, itemsInRoot, root));
    await waitFor(() => expect(result.current.data).toEqual([]));

    expect(result.current).toEqual({ data: [], loading: false, failure: null, pending: true });
  });

  it("does not wait for a principal-excluded denial", async () => {
    const network = new ControllableNetwork();
    network.response = { feeds: [], decisions: [{ feed: "f", decision: "denied", code: "principal-excluded", reason: "excluded" }] };
    const j = makeJinaga(network);

    const { result } = renderHook(() => useSpecification(j, itemsInRoot, root));
    await waitFor(() => expect(result.current.data).not.toBeNull());

    expect(result.current).toEqual({ data: [], loading: false, failure: null, pending: false });
  });

  it.each([false, true])("clears only the delivering feed in the first render with rows (another feed pending: %s)", async otherPending => {
    const network = new ControllableNetwork();
    const other = otherPending ? [reactive("other")] : [];
    const feeds = otherPending ? ["f", "other"] : ["f"];
    // Hold the watch's second registration until we have observed the first.
    let authorize!: () => void;
    const gate = new Promise<void>(resolve => { authorize = resolve; });
    jest.spyOn(network, "feeds")
      .mockResolvedValueOnce({ feeds, decisions: [reactive("f"), ...other] })
      .mockImplementationOnce(async () => {
        await gate;
        return { feeds, decisions: [{ feed: "f", decision: "authorized", reason: "" }, ...other] };
      });
    const j = makeJinaga(network);
    const renders: SpecificationResult<Item>[] = [];
    const { result } = renderHook(() => {
      const state = useSpecification(j, itemsInRoot, root);
      renders.push(state);
      return state;
    });
    await waitFor(() => expect(result.current.pending).toBe(true));
    expect(result.current.loading).toBe(true);

    const beforeDelivery = renders.length;
    network.deliver("f", new Item(root, new Date(1000)));
    await act(async () => authorize());
    await waitFor(() => expect(result.current.data?.length).toBe(1));
    const delivery = renders.slice(beforeDelivery);
    expect(delivery.find(r => r.data?.length)?.pending).toBe(otherPending);
    if (!otherPending) {
      expect(delivery.find(r => !r.pending)?.data).toHaveLength(1);
    }
    expect(result.current).toEqual({ data: [expect.anything()], loading: false, failure: null, pending: otherPending });
  });

  it("starts a new given without the previous watch's pending feeds", async () => {
    const network = new ControllableNetwork();
    network.response = { feeds: ["f"], decisions: [reactive("f")] };
    const j = makeJinaga(network);
    let given = root;
    const { result, rerender } = renderHook(() => useSpecification(j, itemsInRoot, given));
    await waitFor(() => expect(result.current.data).toEqual([]));
    expect(result.current.pending).toBe(true);

    const release = network.hold();
    given = new Root("other");
    rerender();
    expect(result.current.pending).toBe(false);
    await act(async () => release());
    await waitFor(() => expect(result.current.pending).toBe(true));
  });

  it("starts a retry without the failed watch's pending feeds", async () => {
    const network = new ControllableNetwork();
    network.response = { feeds: ["f"], decisions: [reactive("f")] };
    const store = new MemoryStore();
    jest.spyOn(store, "read").mockRejectedValueOnce(new Error("local read failed"));
    const j = makeJinaga(network, store);
    const { result } = renderHook(() => useSpecification(j, itemsInRoot, root));
    await waitFor(() => expect(result.current.failure?.retry).toEqual(expect.any(Function)));
    expect(result.current.pending).toBe(true);

    const release = network.hold();
    act(() => result.current.failure!.retry!());
    expect(result.current.pending).toBe(false);
    await act(async () => release());
    await waitFor(() => expect(result.current.failure).toBeNull());
    expect(result.current.pending).toBe(true);
  });

  it.each([
    ["no-matching-rule"],
    ["spec-more-restrictive-than-rule"],
    ["not-authenticated"],
  ] as const)("is a failure that retrying cannot fix for a %s denial", async (code) => {
    const network = new ControllableNetwork();
    network.response = { feeds: [], decisions: [{ feed: "f", decision: "denied", code, reason: `denied: ${code}` }] };
    const j = makeJinaga(network);

    const { result } = renderHook(() => useSpecification(j, itemsInRoot, root));
    await waitFor(() => expect(result.current.failure).not.toBeNull());

    expect(result.current.failure?.error).toBeInstanceOf(DistributionDeniedError);
    expect(result.current.failure?.retry).toBeNull();
    expect(result.current.data).toBeNull();
    expect(result.current.loading).toBe(false);
    expect(result.current.pending).toBe(false);
  });

  it.each([
    ["403", new ForbiddenError("Not authorized", "Not authorized"), "no-matching-rule"],
    ["401", httpError("Unauthorized", 401), "not-authenticated"],
  ])("is a failure that retrying cannot fix for a registration answered %s", async (_status, error, code) => {
    const network = new ControllableNetwork();
    network.feedsError = error;
    const j = makeJinaga(network);

    const { result } = renderHook(() => useSpecification(j, itemsInRoot, root));
    await waitFor(() => expect(result.current.failure).not.toBeNull());

    expect(result.current.failure?.error).toBeInstanceOf(DistributionDeniedError);
    expect((result.current.failure?.error as DistributionDeniedError).diagnostics.map(d => d.code)).toEqual([code]);
    expect(result.current.failure?.retry).toBeNull();
    expect(result.current.loading).toBe(false);
  });

  it("offers a retry for a registration the replicator could not answer", async () => {
    const network = new ControllableNetwork();
    network.feedsError = httpError("Service Unavailable", 503);
    const j = makeJinaga(network);

    const { result } = renderHook(() => useSpecification(j, itemsInRoot, root));
    await waitFor(() => expect(result.current.failure).not.toBeNull());

    expect(result.current.failure?.retry).not.toBeNull();
  });

  it("reports a structural denial even when a sibling feed is only pending", async () => {
    const network = new ControllableNetwork();
    network.response = {
      feeds: ["pending"],
      decisions: [
        reactive("pending"),
        { feed: "broken", decision: "denied", code: "no-matching-rule", reason: "no rule" },
      ],
    };
    const j = makeJinaga(network);

    const { result } = renderHook(() => useSpecification(j, itemsInRoot, root));
    await waitFor(() => expect(result.current.failure).not.toBeNull());

    expect(result.current.failure?.error).toBeInstanceOf(DistributionDeniedError);
    expect(result.current.failure?.retry).toBeNull();
    expect(result.current.pending).toBe(true);
  });

  it("replaces a retry's failure with a structural denial that arrives during it", async () => {
    const network = new ControllableNetwork();
    network.failing = true;
    const j = makeJinaga(network);

    const { result } = renderHook(() => useSpecification(j, itemsInRoot, root));
    await waitFor(() => expect(result.current.failure).not.toBeNull());

    network.failing = false;
    network.response = { feeds: [], decisions: [{ feed: "f", decision: "denied", code: "no-matching-rule", reason: "no rule" }] };
    act(() => result.current.failure!.retry!());

    await waitFor(() => expect(result.current.failure?.error).toBeInstanceOf(DistributionDeniedError));
    expect(result.current.failure).toEqual({ error: expect.any(DistributionDeniedError), retry: null, retrying: false });
    expect(result.current.loading).toBe(false);
  });

  it("shows rows that arrive after a reactive decision", async () => {
    const network = new ControllableNetwork();
    network.response = { feeds: ["f"], decisions: [reactive("f")] };
    const j = makeJinaga(network);

    const { result } = renderHook(() => useSpecification(j, itemsInRoot, root));
    await waitFor(() => expect(result.current.data).toEqual([]));

    // The authorizing fact arrives locally (e.g. via a sibling subscribe), and
    // the watch's inverse listeners deliver the row.
    await act(async () => {
      await j.fact(new Item(root, new Date(1000)));
    });

    await waitFor(() => expect(result.current.data?.length).toBe(1));
    expect(result.current.failure).toBeNull();
    expect(result.current.loading).toBe(false);
    expect(result.current.pending).toBe(true);
  });
});
