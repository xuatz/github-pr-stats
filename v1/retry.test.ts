import { describe, expect, test } from "bun:test";
import { EmptyResponseError, fetchWithRetry } from "./retry.ts";

const noSleep = async () => {};
const valid = (r: { ok: boolean }) => r.ok;

describe("fetchWithRetry", () => {
  test("returns the first valid response without retrying", async () => {
    const sizes: number[] = [];
    const res = await fetchWithRetry(async (n) => (sizes.push(n), { ok: true }), {
      isValid: valid, sizes: [50, 25], sleep: noSleep, warn: () => {},
    });
    expect(res).toEqual({ ok: true });
    expect(sizes).toEqual([50]);
  });

  test("retries an empty (timed-out) response with the next page size", async () => {
    const sizes: number[] = [];
    const warnings: string[] = [];
    const res = await fetchWithRetry(
      async (n) => (sizes.push(n), sizes.length < 3 ? undefined : { ok: true }),
      { isValid: valid, sizes: [50, 50, 25], sleep: noSleep, warn: (m) => warnings.push(m) },
    );
    expect(res).toEqual({ ok: true });
    expect(sizes).toEqual([50, 50, 25]);
    expect(warnings).toEqual([
      "  ! a GitHub search page timed out; retrying with 50 per page",
      "  ! a GitHub search page timed out; retrying with 25 per page",
    ]);
  });

  test("treats a response that fails isValid like an empty one", async () => {
    let calls = 0;
    const res = await fetchWithRetry(async () => (++calls === 1 ? { ok: false } : { ok: true }), {
      isValid: valid, sizes: [50, 25], sleep: noSleep, warn: () => {},
    });
    expect(res).toEqual({ ok: true });
    expect(calls).toBe(2);
  });

  test("retries 502/504 errors", async () => {
    let calls = 0;
    const res = await fetchWithRetry(async () => {
      if (++calls === 1) throw Object.assign(new Error("bad gateway"), { status: 502 });
      return { ok: true };
    }, { isValid: valid, sizes: [50, 25], sleep: noSleep, warn: () => {} });
    expect(res).toEqual({ ok: true });
  });

  test("throws other errors at once", async () => {
    let calls = 0;
    const err = Object.assign(new Error("bad credentials"), { status: 401 });
    await expect(fetchWithRetry(async () => { calls++; throw err; }, {
      isValid: valid, sizes: [50, 25], sleep: noSleep, warn: () => {},
    })).rejects.toBe(err);
    expect(calls).toBe(1);
  });

  test("throws the last retryable error when every size fails", async () => {
    let calls = 0;
    await expect(fetchWithRetry(async () => (calls++, undefined), {
      isValid: valid, sizes: [50, 25, 10], sleep: noSleep, warn: () => {},
    })).rejects.toBeInstanceOf(EmptyResponseError);
    expect(calls).toBe(3);
  });
});
