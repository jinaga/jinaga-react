import { act, renderHook, waitFor } from "@testing-library/react";
import { DistributionDeniedError, Jinaga } from "jinaga";
import { SpecificationFailure, SpecificationResult, onSpecificationFailure, useSpecification } from "../../src";
import { Item, Root, model } from "../model";
import { ControllableNetwork, makeJinaga } from "./controllableNetwork";

const itemsInRoot = model.given(Root).match((root, facts) =>
  facts.ofType(Item).join(item => item.root, root)
);
const root = new Root("root-identifier");

function observer(cached: () => Promise<boolean>, loaded: () => Promise<void>) {
  return { cached, loaded, onDiagnostic: jest.fn(), stop: jest.fn() };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe("useSpecification failures", () => {
  let unsubscribe: () => void;
  afterEach(() => unsubscribe?.());

  it("still accepts application-created failures without context", () => {
    const failure: SpecificationFailure = { error: new Error("offline"), retry: null, retrying: false };
    const result: SpecificationResult<Item> = { data: null, loading: false, failure };
    expect(result.failure?.context).toBeUndefined();
  });

  it("offers a retry when cached rejects and loaded never settles", async () => {
    const error = new Error("cache boom");
    const first = observer(() => Promise.reject(error), () => new Promise(() => {}));
    const next = observer(async () => false, async () => {});
    const j = { watch: jest.fn().mockReturnValueOnce(first).mockReturnValue(next) } as unknown as Jinaga;

    const { result } = renderHook(() => useSpecification(j, itemsInRoot, root));
    await waitFor(() => expect(result.current.failure?.error).toBe(error));
    expect(result.current.loading).toBe(false);
    expect(result.current.data).toBeNull();
    act(() => result.current.failure!.retry!());
    await waitFor(() => expect(result.current.data).toEqual([]));
    expect(result.current.failure).toBeNull();
    expect(first.stop).toHaveBeenCalledTimes(1);
  });

  it("reports each failed read once, with its specification and given types", async () => {
    const network = new ControllableNetwork();
    network.failing = true;
    const j = makeJinaga(network);
    const report = jest.fn();
    unsubscribe = onSpecificationFailure(failure => report(failure, failure.context.givenTypes));

    const { result, rerender } = renderHook(() => useSpecification(j, itemsInRoot, root));
    await waitFor(() => expect(report).toHaveBeenCalledTimes(1));
    expect(report.mock.calls[0][0]).toBe(result.current.failure);
    expect(report.mock.calls[0][1]).toEqual([Root.Type]);
    expect(result.current.failure?.context.specification).toBe(itemsInRoot.toDescriptiveString(0));
    expect(result.current.failure?.context).toEqual({
      specification: itemsInRoot.toDescriptiveString(0),
      givenTypes: [Root.Type]
    });
    expect(JSON.stringify(result.current.failure?.context)).not.toContain(root.identifier);
    rerender();
    const release = network.hold();
    act(() => result.current.failure!.retry!());
    await waitFor(() => expect(network.held).toBe(1));
    expect(report).toHaveBeenCalledTimes(1);
    await act(async () => release());
    await waitFor(() => expect(report).toHaveBeenCalledTimes(2));
    expect(report.mock.calls[1][0]).toBe(result.current.failure);

    unsubscribe();
    act(() => result.current.failure!.retry!());
    await waitFor(() => expect(result.current.failure?.retrying).toBe(false));
    expect(report).toHaveBeenCalledTimes(2);
  });

  it("does not report a second rejection for the same attempt", async () => {
    const error = new Error("cache boom");
    const load = deferred<void>();
    const j = { watch: () => observer(() => Promise.reject(error), () => load.promise) } as unknown as Jinaga;
    const report = jest.fn();
    unsubscribe = onSpecificationFailure(report);
    const { result } = renderHook(() => useSpecification(j, itemsInRoot, root));
    await waitFor(() => expect(result.current.failure?.error).toBe(error));
    await act(async () => load.reject(error));
    expect(report).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["not-authenticated", { statusCode: 401, message: "Sign in" }],
    ["no-matching-rule", new DistributionDeniedError([{
      operation: "watch", specification: itemsInRoot.toDescriptiveString(0),
      decision: "denied", code: "no-matching-rule", reactive: false, reason: "No rule"
    }])]
  ] as const)("replaces a cache failure with a %s load denial", async (code, rejection) => {
    const load = deferred<void>();
    const j = { watch: () => observer(() => Promise.reject(new Error("cache boom")), () => load.promise) } as unknown as Jinaga;
    const report = jest.fn();
    unsubscribe = onSpecificationFailure(report);
    const { result } = renderHook(() => useSpecification(j, itemsInRoot, root));
    await waitFor(() => expect(result.current.failure?.retry).toBeInstanceOf(Function));

    await act(async () => load.reject(rejection));
    expect(result.current.failure?.retry).toBeNull();
    const error = result.current.failure!.error;
    expect(error).toBeInstanceOf(DistributionDeniedError);
    expect((error as DistributionDeniedError).diagnostics[0].code).toBe(code);
    expect(report).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenLastCalledWith(result.current.failure);
  });

  it("recognizes a plain 401 response when the cache is empty", async () => {
    const j = { watch: () => observer(async () => false, () => Promise.reject({ statusCode: 401, message: "Sign in" })) } as unknown as Jinaga;
    const { result } = renderHook(() => useSpecification(j, itemsInRoot, root));
    await waitFor(() => expect(result.current.failure).not.toBeNull());
    expect(result.current.failure?.retry).toBeNull();
    expect((result.current.failure!.error as DistributionDeniedError).diagnostics[0]).toMatchObject({
      code: "not-authenticated", reason: "Sign in"
    });
  });

  it("keeps the same handler subscribed until both registrations are removed", async () => {
    const j = { watch: () => observer(() => Promise.reject(new Error("cache")), () => new Promise(() => {})) } as unknown as Jinaga;
    const report = jest.fn();
    const first = onSpecificationFailure(report);
    unsubscribe = onSpecificationFailure(report);
    const { result } = renderHook(() => useSpecification(j, itemsInRoot, root));
    await waitFor(() => expect(report).toHaveBeenCalledTimes(1));
    first();
    first();
    act(() => result.current.failure!.retry!());
    await waitFor(() => expect(result.current.failure?.retrying).toBe(false));
    expect(report).toHaveBeenCalledTimes(2);
  });

  it("turns a non-Error cache rejection into a retryable Error", async () => {
    const j = { watch: () => observer(() => Promise.reject("cache unavailable"), () => new Promise(() => {})) } as unknown as Jinaga;
    const { result } = renderHook(() => useSpecification(j, itemsInRoot, root));
    await waitFor(() => expect(result.current.failure?.error).toBeInstanceOf(Error));
    expect(result.current.failure?.error.message).toBe("cache unavailable");
    expect(result.current.failure?.retry).toBeInstanceOf(Function);
  });

  it("can still recover when the load succeeds after a cache error", async () => {
    const load = deferred<void>();
    const j = { watch: () => observer(() => Promise.reject(new Error("cache boom")), () => load.promise) } as unknown as Jinaga;
    const { result } = renderHook(() => useSpecification(j, itemsInRoot, root));
    await waitFor(() => expect(result.current.failure).not.toBeNull());
    await act(async () => load.resolve());
    expect(result.current).toEqual({ data: [], loading: false, failure: null });
  });

  it("ignores late cache errors from a stopped watch and from a successful load", async () => {
    const oldCache = deferred<boolean>();
    const newCache = deferred<boolean>();
    const first = observer(() => oldCache.promise, () => new Promise(() => {}));
    const next = observer(() => newCache.promise, async () => {});
    const j = { watch: jest.fn().mockReturnValueOnce(first).mockReturnValue(next) } as unknown as Jinaga;
    const report = jest.fn();
    unsubscribe = onSpecificationFailure(report);
    const { result, rerender } = renderHook(given => useSpecification(j, itemsInRoot, given), { initialProps: root });
    rerender(new Root("another-root"));
    await waitFor(() => expect(result.current.data).toEqual([]));
    await act(async () => {
      oldCache.reject(new Error("stale"));
      newCache.reject(new Error("late"));
    });
    expect(result.current.failure).toBeNull();
    expect(report).not.toHaveBeenCalled();
  });
});
