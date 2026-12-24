import { describe, expect, it } from "vitest";
import { isLinkedinPerson, readPlan } from "./platforms";

describe("LinkedIn read plans", () => {
  it("distinguishes a company page from a personal profile", () => {
    expect(isLinkedinPerson("routeloop")).toBe(false);
    expect(isLinkedinPerson("in/routeloop")).toBe(true);
  });

  it("prices a company page read and a personal profile's two calls", () => {
    expect(readPlan("linkedin", "routeloop")).toEqual({
      requests: 1,
      dollars: 0.008,
    });
    expect(readPlan("linkedin", "in/routeloop")).toEqual({
      requests: 2,
      dollars: 0.058,
    });
  });
});
