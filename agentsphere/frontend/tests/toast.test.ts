import { afterEach, describe, expect, it, vi } from "vitest";
import { dismissToast, getToasts, subscribeToasts, toast } from "@/lib/toast";

afterEach(() => getToasts().forEach((t) => dismissToast(t.id)));

describe("toast", () => {
  it("keeps the newest three", () => {
    ["a", "b", "c", "d"].forEach((message) => toast(message));
    expect(getToasts().map((t) => t.message)).toEqual(["b", "c", "d"]);
  });

  it("tells subscribers about real changes only", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeToasts(listener);
    const id = toast("saved", "success");
    dismissToast(id);
    dismissToast(id);
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
    toast("later");
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
