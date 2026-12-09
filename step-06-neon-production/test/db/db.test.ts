import { describe, expect, it } from "vitest";
import { withDb } from "../../src/db";

describe("withDb", () => {
  it("reaches this run's Postgres from the Workers runtime, with parameters", async () => {
    const { rows } = await withDb((client) => client.query<{ sum: number }>("SELECT $1::int + $2::int AS sum", [2, 3]));
    expect(rows).toEqual([{ sum: 5 }]);
  });

  it("closes the connection even when the work fails", async () => {
    await expect(withDb((client) => client.query("SELECT * FROM no_such_table"))).rejects.toThrow("no_such_table");
    // A failed query didn't leave anything broken: the next call works.
    const { rows } = await withDb((client) => client.query("SELECT 1 AS one"));
    expect(rows).toEqual([{ one: 1 }]);
  });

  it("refuses any write, because the tools only read", async () => {
    await expect(withDb((client) => client.query("DELETE FROM orders"))).rejects.toThrow("read-only transaction");
    await expect(withDb((client) => client.query("CREATE TABLE sneaky (id int)"))).rejects.toThrow("read-only transaction");
  });

  it("sets a 10 second limit on each query", async () => {
    const { rows } = await withDb((client) => client.query<{ timeout: string }>("SELECT current_setting('statement_timeout') AS timeout"));
    expect(rows).toEqual([{ timeout: "10s" }]);
  });
});
